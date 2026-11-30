import { randomUUID } from "node:crypto";
import { and, count, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  DEV_STATUSES,
  DONE_WAITS,
  isClosed,
  TEST_WATCH_FIRST_RUN,
  unfiledBlock,
  type Actor,
  type StartedWatch,
  type StartKind,
  type Team,
  type Via,
  type Watch,
} from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { type DoneReason, draftDocs, drafts, extractions, findings, issues, questions, reviews, runs, sightings, wakeups, watchFields, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now } from "../http.ts";
import { issueTeam } from "../row-team.ts";
import { dropChecks } from "../routes/checks.ts";
import { messageWaits } from "../routes/messages.ts";
import { ofWatch } from "../routes/owner.ts";
import { requireRunnerTeam } from "../routes/runner.ts";
import { active, insertRun, requireRun, stopRun, withStack } from "./runs.ts";

export async function requireWatch(store: Reader, id: string): Promise<Watch> {
  const row = await first(store.select(watchFields).from(watches).where(eq(watches.id, id)).limit(1));
  if (!row) throw notFound("watch");
  return row;
}

// Throws 409 when the watch is done. A done watch gets no new run, no new extraction and no new ask.
export function requireNotDone(watch: Watch) {
  if (watch.doneAt) throw conflict("the watch is done");
}

// The issue of a watch that takes a run. Call it after requireRunFits, which gives 400 to a watch without an issue.
export function issueOf(watch: Watch): string {
  if (watch.issue === null) throw new Error(`watch ${watch.id} has no issue`);
  return watch.issue;
}

// The watch on the issue that is not done, if there is one.
async function openWatchOf(store: Reader, issue: string): Promise<{ id: string } | undefined> {
  return first(
    store
      .select({ id: watches.id })
      .from(watches)
      .where(and(eq(watches.issue, issue), isNull(watches.doneAt)))
      .limit(1),
  );
}

// Throws 409 when another watch on the issue is not done. An issue has one watch that is not done at most.
export async function requireNoOpenWatch(store: Reader, issue: string) {
  const other = await openWatchOf(store, issue);
  if (other) throw conflict(`issue ${issue} already has a watch that is not done: ${other.id}`);
}

// True when the issue left its team (ADR 0033): the issue store has no row of the key, and a stored issue had the key
// before it moved to another team (previousKeys). An issue that is not synced yet, or that Linear deleted, did not
// leave its team.
export async function leftTeam(store: Reader, issue: string): Promise<boolean> {
  const row = await first(store.select({ key: issues.key }).from(issues).where(eq(issues.key, issue)).limit(1));
  if (row) return false;
  const moved = await first(
    store
      .select({ key: issues.key })
      .from(issues)
      .where(sql`${issues.previousKeys} @> ${JSON.stringify([issue])}::jsonb`)
      .limit(1),
  );
  return Boolean(moved);
}

// An ops watch holds one ops run: it takes no other run, no issue and no message (ADR 0017).
export async function isOps(store: Reader, watchId: string): Promise<boolean> {
  return hasRunOfKind(store, watchId, "ops");
}

// A check watch holds one check run of a release (ADR 0024): it takes no other run and no issue.
export async function isCheck(store: Reader, watchId: string): Promise<boolean> {
  return hasRunOfKind(store, watchId, "check");
}

async function hasRunOfKind(store: Reader, watchId: string, kind: "ops" | "check"): Promise<boolean> {
  const row = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.watchId, watchId), eq(runs.kind, kind)))
      .limit(1),
  );
  return Boolean(row);
}

// Starts the watch and its first run. startedBy: who starts it. An open sighting of the issue becomes watched, with the
// prompt as its message. A scoping run needs an issue that is not closed in the store (requireOpenIssue). The team of
// a watch is the team of the row of its issue (WT-1076). With no row: team, the team of the request, and 400 with no
// team. Each watch of a team other than WT gets 400
// while the team has no runner report: no runner claims its runs (ADR 0033). A watch always has an issue: a chat
// starts at POST /chats (ADR 0038). branch: the branch of the first run. stopFirstRun: the first run stops at once, so
// the watch is open with no active run (the watch of the test PR, ADR 0027).
export async function startWatch(
  store: Store,
  input: {
    issue: string;
    team?: Team | undefined;
    kind: StartKind;
    prompt: string;
    fromSighting: boolean;
    startedBy: Actor;
    startedVia?: Via;
    branch?: string;
    stopFirstRun?: boolean;
  },
): Promise<StartedWatch> {
  const team = (await issueTeam(store, input.issue)) ?? input.team;
  if (team === undefined) {
    const error = `issue ${input.issue} is not synced: give the team of the watch`;
    throw new HttpError(400, { error, issues: [{ path: "team", message: error }] });
  }
  await requireRunnerTeam(store, team, "issue");
  if (input.kind === "scoping") await requireOpenIssue(store, input.issue);
  await requireNoOpenWatch(store, input.issue);
  const at = now();
  const [watch] = await store
    .insert(watches)
    .values({
      id: randomUUID(),
      issue: input.issue,
      team,
      createdAt: at,
      startedBy: input.startedBy,
      startedVia: input.startedVia ?? null,
      testPr: input.stopFirstRun === true,
    })
    .returning(watchFields);
  const queued = await insertRun(store, watch!, input.kind, input.prompt, { branch: input.branch ?? null, fromSighting: input.fromSighting });
  // The watch of the test PR (ADR 0027): the first run only holds the branch, and stops in the same write, so no claim
  // takes it.
  const run = input.stopFirstRun
    ? await withStack(store, await stopRun(store, await requireRun(store, queued.id), TEST_WATCH_FIRST_RUN, { actor: "watchtower", via: null }))
    : queued;
  await store
    .update(sightings)
    .set({ status: "watched", message: input.prompt.trim() ? input.prompt : null, watchId: watch!.id, decidedAt: at })
    .where(and(eq(sightings.issue, input.issue), eq(sightings.status, "open")));
  return { watch: watch!, run };
}

// A run of a done watch asked a question, so the watch is open again: the run waits for the answer,
// and the page shows the question and Mark done. When another watch on the issue is not done, the watch
// stays done, because an issue has one watch that is not done at most. A watch on an issue that left its team
// (leftTeam) stays done too. The question is still stored and shows on its watch and
// its issue.
export async function reopenForRun(store: Store, run: { watchId: string | null }) {
  if (run.watchId === null) return;
  const watch = await requireWatch(store, run.watchId);
  if (!watch.doneAt) return;
  if (watch.issue && ((await leftTeam(store, watch.issue)) || (await openWatchOf(store, watch.issue)))) return;
  await store.update(watches).set({ doneAt: null, doneBy: null, doneVia: null, doneReason: null }).where(eq(watches.id, watch.id));
}

// True while an answer to a question or to the findings of a review waits for its run: the runner did not give it
// to the agent yet. A disputed verdict on an answer of the run also counts as an answer.
export async function answerWaits(store: Reader, watchId: string): Promise<boolean> {
  const answer = await first(
    store
      .select({ id: wakeups.id })
      .from(wakeups)
      .innerJoin(runs, eq(runs.id, wakeups.runId))
      .where(
        and(
          eq(runs.watchId, watchId),
          inArray(wakeups.reason, ["question-answered", "review-answered", "review-disputed"]),
          isNull(wakeups.ackedAt),
        ),
      )
      .limit(1),
  );
  return answer !== undefined;
}

// A later round on the same repo and PR as the outer reviews row, in the order of GET /reviews (createdAt, then seq).
// The repo matches with no regard to letter case, as in GET /reviews.
function laterRound(store: Store) {
  const later = alias(reviews, "later_reviews");
  return store
    .select({ id: later.id })
    .from(later)
    .where(
      and(
        sql`lower(${later.repo}) = lower(${reviews.repo})`,
        eq(later.pr, reviews.pr),
        or(gt(later.createdAt, reviews.createdAt), and(eq(later.createdAt, reviews.createdAt), gt(later.seq, reviews.seq))),
      ),
    );
}

// The check of Mark done that keeps the watch open, with the text of its 409. Null when all the checks pass.
// A queued run would start after the end, so it blocks the same as a running, waiting or interrupted run. An open
// question blocks, because its answer resumes the run. An open question of a stopped run does not block: its answer is
// stored, and it resumes no run. An open finding in a review of a run of the watch blocks: a finding with no answer, or
// a finding with a disputed answer. An open finding of a review whose reviewer run is stopped does not block: no
// verdict comes from that run. An open finding of a round with a later round on the same repo and PR does not block:
// the later round replaces it, as in the merge check of the runner. A message that waits for the agent blocks, because
// it resumes the run (messageWaits: after a merge, or while the store has the issue closed, only a message with a
// wakeup that waits). An answer that waits for its run blocks, because the resume of a done watch fails. An
// extraction that the runner files is still unfiled. The unfiled check is last, and the merged-PR check of the
// runner matches its text with isUnfiledBlock: when it is the block, the runner files the leftover extractions
// (ADR 0016).
// skip: a run that does not block.
export async function doneBlocker(store: Store, watch: Watch, skip?: string): Promise<string | null> {
  const run = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.watchId, watch.id), inArray(runs.status, active), skip ? ne(runs.id, skip) : undefined))
      .limit(1),
  );
  if (run) return "the watch has a queued, running, waiting or interrupted run";
  const question = await first(
    store
      .select({ id: questions.id })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(eq(runs.watchId, watch.id), eq(questions.status, "open"), isNull(runs.stoppedAt)))
      .limit(1),
  );
  if (question) return "a run of the watch has an open question";
  const finding = await first(
    store
      .select({ id: findings.id })
      .from(findings)
      .innerJoin(reviews, eq(reviews.id, findings.reviewId))
      .innerJoin(runs, eq(runs.id, reviews.reviewerRunId))
      .where(
        and(
          eq(runs.watchId, watch.id),
          eq(findings.status, "open"),
          isNull(runs.stoppedAt),
          notExists(laterRound(store)),
        ),
      )
      .limit(1),
  );
  if (finding) return "a review of the watch has an open finding";
  if (await messageWaits(store, ofWatch(watch.id))) return DONE_WAITS.messageWaits;
  if (await answerWaits(store, watch.id)) return DONE_WAITS.answerWaits;
  const unfiled = await first(
    store
      .select({ count: count() })
      .from(extractions)
      .where(and(eq(extractions.watchId, watch.id), eq(extractions.status, "unfiled"))),
  );
  const n = unfiled?.count ?? 0;
  if (n) return unfiledBlock(n);
  return null;
}

// Each chat-reply, answer or review-disputed wakeup with no ack gets an ack with delivered false, so the runner does
// not resume a run of the done watch. An active run blocks Mark done, so no turn is in progress. After Resume, a
// message waits again.
export async function closeWaits(store: Store, watchId: string) {
  const ofWatch = store.select({ id: runs.id }).from(runs).where(eq(runs.watchId, watchId));
  await store
    .update(wakeups)
    .set({ ackedAt: now(), delivered: false })
    .where(
      and(
        inArray(wakeups.runId, ofWatch),
        inArray(wakeups.reason, ["chat-reply", "question-answered", "review-answered", "review-disputed"]),
        isNull(wakeups.ackedAt),
      ),
    );
}

// Who marks a watch done: the actor and the via of doneBy and doneVia.
export type DoneBy = { actor: Actor; via: Via };

// The watch closes with no PR after the checks of Mark done (doneBlocker), with the close steps of Mark done: the
// waits close (closeWaits), and a watch with no PR drops its waiting checks (dropChecks). A done watch keeps its
// doneAt. A blocker keeps the watch open: a later event tries the close again. True when the watch closed.
// The close is a close of Watch Tower (ADR 0040): doneBy is watchtower and doneVia is null. The act that comes
// before it, for example the Drop of the user, keeps its own writer. reason: the doneReason of the close, null by
// default.
export async function closeIfNoBlocker(tx: Store, watchId: string, at: string, reason: DoneReason | null = null): Promise<boolean> {
  const watch = await requireWatch(tx, watchId);
  if (watch.doneAt || (await doneBlocker(tx, watch))) return false;
  await closeWaits(tx, watch.id);
  await dropChecks(tx, watch);
  await tx
    .update(watches)
    .set({ doneAt: at, doneBy: "watchtower", doneVia: null, doneReason: reason })
    .where(eq(watches.id, watch.id));
  return true;
}

// True when a scoping run of the watch ended done and its draft is published with at least one child: a doc with a
// ref other than the root, and not a cancel. The children get their own watches and the root gets no dev run (ADR
// 0020), so the watch has no more work. A watch with a PR or with a dev run is not a parent watch: it
// waits for the merge of its PR or for Mark done.
export async function isPublishedParent(store: Reader, watchId: string): Promise<boolean> {
  const row = await first(
    store
      .select({ root: drafts.root })
      .from(drafts)
      .innerJoin(runs, eq(runs.id, drafts.runId))
      .innerJoin(watches, eq(watches.id, runs.watchId))
      .where(
        and(
          eq(runs.watchId, watchId),
          isNull(watches.prUrl),
          notExists(
            store
              .select({ id: runs.id })
              .from(runs)
              .where(and(eq(runs.watchId, watchId), eq(runs.kind, "dev"))),
          ),
          eq(runs.kind, "scoping"),
          eq(runs.status, "done"),
          isNotNull(drafts.completedAt),
          exists(
            store
              .select({ ref: draftDocs.ref })
              .from(draftDocs)
              .where(and(eq(draftDocs.root, drafts.root), ne(draftDocs.ref, drafts.root), ne(draftDocs.action, "cancel"))),
          ),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

// Closes the watch when isPublishedParent holds and no blocker of Mark done remains.
export async function closePublishedParent(tx: Store, watchId: string, at: string): Promise<void> {
  if (await isPublishedParent(tx, watchId)) await closeIfNoBlocker(tx, watchId, at);
}

// An unfiled extraction is a blocker of Mark done. When an extraction is filed or dropped, a watch that closes with
// no PR tries the close again: a watch with an ops run or a check run, or a parent watch (isPublishedParent). A
// watch of another kind waits for the merge of its PR or for Mark done.
export async function closeAfterExtraction(tx: Store, watchId: string | null): Promise<void> {
  if (watchId === null) return;
  const opsRun = await first(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.watchId, watchId), inArray(runs.kind, ["ops", "check"])))
      .limit(1),
  );
  if (opsRun || (await isPublishedParent(tx, watchId))) await closeIfNoBlocker(tx, watchId, now());
}

// The waiting scoping run of the watch that waits only for the publish of its draft: the run holds the draft, the
// draft is not published, and no wakeup of the run waits. For example, the agent saved no spec, and the API refuses
// the publish of a draft with no spec. Null when the watch has no such run.
export async function draftWaitRun(store: Reader, watchId: string): Promise<string | null> {
  const row = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(drafts, eq(drafts.runId, runs.id))
      .where(
        and(
          eq(runs.watchId, watchId),
          eq(runs.kind, "scoping"),
          eq(runs.status, "waiting"),
          isNull(drafts.completedAt),
          notExists(
            store
              .select({ id: wakeups.id })
              .from(wakeups)
              .where(and(eq(wakeups.runId, runs.id), isNull(wakeups.ackedAt))),
          ),
        ),
      )
      .limit(1),
  );
  return row?.id ?? null;
}

// The Linear status of the issue in the issue store. Null when the store has no row for the key.
export async function issueStatus(store: Reader, issue: string | null): Promise<string | null> {
  if (!issue) return null;
  return (await first(store.select({ status: issues.status }).from(issues).where(eq(issues.key, issue)).limit(1)))?.status ?? null;
}

// Throws 409 when the issue is not in DEV_STATUSES. insertRun and startWatch do not call it: the Dev link of an
// extraction starts a dev run on an issue that is not synced yet.
export async function requireDevStatus(store: Reader, issue: string): Promise<void> {
  const status = await issueStatus(store, issue);
  if (!status || !DEV_STATUSES.includes(status)) {
    throw conflict(`issue ${issue} is ${status === null ? "not synced" : status || "unknown"}: a dev run needs ${DEV_STATUSES.join(" or ")}`);
  }
}

// True when the issue is closed in the store. An issue that is not in the store
// is not closed: the runner reads the live status at the claim.
export async function closedInStore(store: Reader, issue: string): Promise<boolean> {
  const row = await first(store.select().from(issues).where(eq(issues.key, issue)).limit(1));
  return row !== undefined && isClosed(row);
}

// Throws 409 when the issue is closed in the store (closedInStore).
export async function requireOpenIssue(store: Reader, issue: string): Promise<void> {
  if (await closedInStore(store, issue)) throw conflict(`issue ${issue} is closed`);
}
