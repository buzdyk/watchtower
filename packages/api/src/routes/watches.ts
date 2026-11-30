import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateMessage,
  CreateWatch,
  DEV_STATUSES,
  DigestQuery,
  DONE_WAITS,
  DropChecks,
  MergedWatch,
  PutMergeVerdict,
  SetFullHandoff,
  SetWatchPr,
  SetWatchPrState,
  StartWatchRun,
  Watch,
  WatchListQuery,
  isClosed,
  samePr,
  unfiledBlock,
  type Activity,
  type Actor,
  type Ask,
  type Check,
  type Digest,
  type Extraction,
  type MergedWatchResult,
  type Message,
  type ReplyRound,
  type Run,
  type RunDocument,
  type StartKind,
  type StartedWatch,
  type UnsettledPr,
  type Team,
  TeamFilter,
  type WatchWithRuns,
  TEST_WATCH_FIRST_RUN,
  type Via,
  type WatchPr,
  type WatchPath,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import {
  type DoneReason,
  draftDocs,
  drafts,
  extractions,
  fields,
  findings,
  issues,
  questions,
  reviews,
  runs,
  sightings,
  wakeups,
  watchFields,
  watchPrFields,
  watchPrs,
  watches,
} from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, teamOf, teamQuery, tokenTeamOf, validate } from "../http.ts";
import { issueTeam } from "../row-team.ts";
import { startedBy, writerOf } from "../writer.ts";
import { ACTIVITY_RETENTION_DAYS, listWatchActivity } from "./activity.ts";
import { listAsks } from "./asks.ts";
import { dropChecks, dropChecksOfPr, listChecks } from "./checks.ts";
import { watchDigest } from "./digest.ts";
import { listExtractions, unfixMerged } from "./extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { ofWatch } from "./owner.ts";
import { watchPath } from "./path.ts";
import { listReplyRounds } from "./reply-rounds.ts";
import { listWatchDocuments } from "./run-documents.ts";
import { active, insertRun, requireRun, requireRunFits, selectRuns, stopRun, toRuns, withStack } from "../store/runs.ts";
import { watchUsageTotals } from "./usage.ts";
import { listSearches } from "./searches.ts";
import { requireRunnerTeam } from "./runner.ts";
import { listSuggestions } from "./suggestions.ts";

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
async function requireNoOpenWatch(store: Reader, issue: string) {
  const other = await openWatchOf(store, issue);
  if (other) throw conflict(`issue ${issue} already has a watch that is not done: ${other.id}`);
}

// True when the issue left its team (ADR 0033): the issue store has no row of the key, and a stored issue had the key
// before it moved to another team (previousKeys). An issue that is not synced yet, or that Linear deleted, did not
// leave its team.
async function leftTeam(store: Reader, issue: string): Promise<boolean> {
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

// Throws 409 when the issue of the watch left its team (leftTeam): the runner of the team of the watch cannot reach
// the issue, so the watch stays done.
async function requireIssueInTeam(store: Reader, issue: string) {
  if (await leftTeam(store, issue)) throw conflict(`issue ${issue} left its team: it has another key now`);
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

// The user or the overseer (by) ends the watch, after the checks of doneBlocker. A done watch stays as it is. A run
// that waits only for the publish of its draft (draftWaitRun) ends done with the watch, and the draft stays
// unpublished. A watch with no PR drops its waiting checks (ADR 0024). A watch with a PR keeps them for the merged-PR
// poll of the runner.
async function markDone(store: Store, id: string, by: DoneBy): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (watch.doneAt) return watch;
  const draftWait = await draftWaitRun(store, watch.id);
  const blocked = await doneBlocker(store, watch, draftWait ?? undefined);
  if (blocked) throw conflict(blocked);
  if (draftWait) {
    const at = now();
    await store
      .update(runs)
      .set({ status: "done", turnWakeupId: null, heldBy: [], heldByPaths: [], forcedAt: null, updatedAt: at, statusAt: at })
      .where(eq(runs.id, draftWait));
  }
  await dropChecks(store, watch);
  const [done] = await store
    .update(watches)
    .set({ doneAt: now(), doneBy: by.actor, doneVia: by.via, doneReason: null })
    .where(eq(watches.id, watch.id))
    .returning(watchFields);
  return done!;
}

// The runner saw the merge of the PR at prUrl. On an open watch, each call first sets each fixing extraction back to
// unfiled (unfixMerged), so the runner files it as a leftover, and then ends the watch when the checks of Mark done
// pass. A failed check keeps the watch open for a later call. prMergedAt keeps its first value. A done watch keeps
// its doneAt and gets no mergeDoneAt. After mergeDoneAt, also after a reopen, or for a prUrl that is not the PR of the
// watch (samePr, as the runner compares), the call writes nothing.
async function markMerged(store: Store, id: string, prUrl: string, mergedAt: string): Promise<MergedWatchResult> {
  const watch = await requireWatch(store, id);
  if (!watch.prUrl || !samePr(watch.prUrl, prUrl) || watch.mergeDoneAt) return { watch, blocked: null };
  if (!watch.doneAt) await unfixMerged(store, watch.id);
  const blocked = watch.doneAt ? null : await doneBlocker(store, watch);
  const prMergedAt = watch.prMergedAt ?? mergedAt;
  if (watch.doneAt || blocked) {
    if (watch.prMergedAt) return { watch, blocked };
    const [row] = await store.update(watches).set({ prMergedAt }).where(eq(watches.id, watch.id)).returning(watchFields);
    await logMerge(store, watch.id, watch.prUrl, prMergedAt);
    return { watch: row!, blocked };
  }
  await logMerge(store, watch.id, watch.prUrl, prMergedAt);
  const at = now();
  const [done] = await store
    .update(watches)
    .set({ prMergedAt, mergeDoneAt: at, doneAt: at, doneBy: null, doneVia: null, doneReason: null })
    .where(eq(watches.id, watch.id))
    .returning(watchFields);
  return { watch: done!, blocked: null };
}

// The user opens a done watch again, to start more runs or send more messages in it. The runs stay as
// they are. An open watch stays as it is. A watch on an issue that left its team stays done
// (requireIssueInTeam). A watch of a team with no runner stays done (requireRunnerTeam), for example after the delete
// of its team (ADR 0033): no runner claims its runs.
async function reopen(store: Store, id: string): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (!watch.doneAt) return watch;
  await requireRunnerTeam(store, watch.team, "team");
  if (watch.issue) {
    await requireIssueInTeam(store, watch.issue);
    await requireNoOpenWatch(store, watch.issue);
  }
  const [row] = await store
    .update(watches)
    .set({ doneAt: null, doneBy: null, doneVia: null, doneReason: null })
    .where(eq(watches.id, watch.id)).returning(watchFields);
  return row!;
}

// The Linear status of the issue in the issue store. Null when the store has no row for the key.
async function issueStatus(store: Reader, issue: string | null): Promise<string | null> {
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

// A run that the user starts in the watch. A dev run needs an issue in DEV_STATUSES (requireDevStatus), and a
// scoping run an issue that is not closed (requireOpenIssue). insertRun refuses a watch with an active run.
async function startRun(store: Store, id: string, input: { kind: StartKind; prompt: string }): Promise<Run> {
  const watch = await requireWatch(store, id);
  requireNotDone(watch);
  await requireRunFits(store, watch, input.kind);
  if (input.kind === "scoping") await requireOpenIssue(store, issueOf(watch));
  if (input.kind === "dev") await requireDevStatus(store, issueOf(watch));
  return insertRun(store, watch, input.kind, input.prompt, { fromSighting: false });
}

// The PR of the watch. A new PR clears prMergedAt, mergeDoneAt and mergeVerdict: its merge can end the watch.
// A new URL of the same PR (samePr), for example after a rename of the repo, keeps them. The same URL writes nothing.
// A done watch takes it too: it starts no run. The time is openedAt, else the time of the call.
// With expectedPrUrl, it writes only while the stored URL is exactly expectedPrUrl, else it gives the stored watch:
// a PR that another call set after the caller's read stays. A null expectedPrUrl writes only while the watch has no PR.
// testPr: the PR is the test PR of the release checks, and the watch gets testPr (ADR 0027), also with the same URL.
async function setPr(
  store: Store,
  id: string,
  { prUrl, openedAt, expectedPrUrl, testPr }: { prUrl: string; openedAt?: string; expectedPrUrl?: string | null; testPr?: true },
): Promise<Watch> {
  const stored = await requireWatch(store, id);
  if (expectedPrUrl !== undefined && stored.prUrl !== expectedPrUrl) return stored;
  const watch = testPr && !stored.testPr ? await markTestPr(store, stored.id) : stored;
  if (watch.prUrl === prUrl) return watch;
  const merge = watch.prUrl && samePr(watch.prUrl, prUrl) ? {} : { prMergedAt: null, mergeDoneAt: null, mergeVerdict: null };
  const [row] = await store
    .update(watches)
    .set({ prUrl, prOpenedAt: openedAt ?? now(), ...merge })
    .where(and(eq(watches.id, watch.id), expected(expectedPrUrl)))
    .returning(watchFields);
  if (!row) return requireWatch(store, id);
  await logPr(store, row.id, watch.prUrl, prUrl, row.prOpenedAt!);
  return row;
}

// Gives the watch testPr (ADR 0027). Nothing clears it.
async function markTestPr(store: Store, id: string): Promise<Watch> {
  const [row] = await store.update(watches).set({ testPr: true }).where(eq(watches.id, id)).returning(watchFields);
  return row!;
}

// The condition of the expectedPrUrl of setPr on the stored PR URL: none for undefined, no PR for null.
function expected(expectedPrUrl: string | null | undefined): SQL | undefined {
  if (expectedPrUrl === undefined) return undefined;
  return expectedPrUrl === null ? isNull(watches.prUrl) : eq(watches.prUrl, expectedPrUrl);
}

// The PR log of the watch (watchPrs) after setPr wrote url in place of previous. A URL with a row keeps its row and
// its times. When url is a new URL of the same PR as previous (samePr, the rule of setPr), the row of previous gets
// url and keeps its times. Else url gets a new row with openedAt. Only the row of previous moves: a row of another
// PR with the same number stays.
async function logPr(store: Store, watchId: string, previous: string | null, url: string, openedAt: string): Promise<void> {
  const at = (u: string) => and(eq(watchPrs.watchId, watchId), eq(watchPrs.url, u));
  if (await first(store.select({ url: watchPrs.url }).from(watchPrs).where(at(url)).limit(1))) return;
  if (previous && samePr(previous, url)) {
    const moved = await store.update(watchPrs).set({ url }).where(at(previous)).returning({ url: watchPrs.url });
    if (moved.length) return;
  }
  await store.insert(watchPrs).values({ watchId, url, openedAt });
}

// The merge of the PR at url in the PR log of the watch. mergedAt keeps its first value.
async function logMerge(store: Store, watchId: string, url: string, mergedAt: string): Promise<void> {
  await store
    .update(watchPrs)
    .set({ mergedAt })
    .where(and(eq(watchPrs.watchId, watchId), eq(watchPrs.url, url), isNull(watchPrs.mergedAt)));
}

// The runner saw the PR at prUrl closed with no merge (closed), or open again after a close (open). closed sets
// closedAt once: a closed PR keeps the time of the first close. open sets it back to null. A state that the row
// already has writes nothing. 404 when the PR log of the watch has no row at prUrl.
async function setPrState(store: Store, id: string, input: SetWatchPrState): Promise<WatchPr> {
  const watch = await requireWatch(store, id);
  const where = and(eq(watchPrs.watchId, watch.id), eq(watchPrs.url, input.prUrl));
  const pr = await first(store.select(watchPrFields).from(watchPrs).where(where).limit(1));
  if (!pr) throw notFound("PR of the watch");
  const closedAt = input.state === "closed" ? input.at : null;
  if ((pr.closedAt === null) === (closedAt === null)) return pr;
  const [row] = await store.update(watchPrs).set({ closedAt }).where(where).returning(watchPrFields);
  return row!;
}

// Sets or clears the fullHandoff flag of the watch (ADR 0031). A done watch takes it too: the flag starts no run.
// The same value again writes nothing, so it sends no change event.
async function setFullHandoff(store: Store, id: string, fullHandoff: boolean): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (watch.fullHandoff === fullHandoff) return watch;
  const [row] = await store.update(watches).set({ fullHandoff }).where(eq(watches.id, watch.id)).returning(watchFields);
  return row!;
}

export type WatchRouteOptions = {
  // The API lists an activity row for this many days.
  activityRetentionDays?: number;
};

export function watchRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: WatchRouteOptions = {}) {
  return new Hono()
    // Starts the watch and its first run in one transaction.
    .post("/", async (c) => {
      const input = await readBody(c, CreateWatch);
      // The team of the request: of the body, else of the query, else of the team token. 403 for a team token of
      // another team.
      const team = input.team !== undefined ? tokenTeamOf(c, input.team) : validate(TeamFilter, teamQuery(c)).team;
      const started = await db.write(async (tx) => {
        // The team of a watch is the team of the row of its issue: a team token starts a watch of its team only, and
        // another team of the body gives 400.
        const rowTeam = await issueTeam(tx, input.issue);
        if (rowTeam !== undefined) {
          tokenTeamOf(c, rowTeam);
          if (input.team !== undefined && input.team !== rowTeam) {
            const error = `the team of a watch with an issue is the team of the issue: ${rowTeam}`;
            throw new HttpError(400, { error, issues: [{ path: "team", message: error }] });
          }
        }
        if (input.kind === "dev" && input.issue) await requireDevStatus(tx, input.issue);
        return startWatch(tx, { ...input, team, ...startedBy(input.startedBy, writerOf(c)), fromSighting: false });
      });
      return c.json(started satisfies StartedWatch, 201);
    })
    .get("/", async (c) => {
      const { issue, issues, team } = validate(WatchListQuery, teamQuery(c));
      const rows = await db
        .select(watchFields)
        .from(watches)
        .where(
          and(
            issue ? eq(watches.issue, issue) : undefined,
            issues ? inArray(watches.issue, issues) : undefined,
            team ? eq(watches.team, team) : undefined,
          ),
        )
        .orderBy(desc(watches.createdAt), desc(watches.seq));
      return c.json(rows satisfies Watch[]);
    })
    // The done watches of the team whose row of their current PR in the PR log has no merge and no close, the oldest
    // watch first. Before /:id, which matches the same path.
    .get("/unsettled-prs", async (c) => {
      const team = teamOf(c);
      const rows = await db
        .select({ watchId: watches.id, prUrl: watchPrs.url })
        .from(watches)
        .innerJoin(watchPrs, and(eq(watchPrs.watchId, watches.id), eq(watchPrs.url, watches.prUrl)))
        .where(and(eq(watches.team, team), isNotNull(watches.doneAt), isNull(watchPrs.mergedAt), isNull(watchPrs.closedAt)))
        .orderBy(asc(watches.createdAt), asc(watches.seq));
      return c.json(rows satisfies UnsettledPr[]);
    })
    .get("/:id", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      const list = await selectRuns(db)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(runs.seq));
      return c.json({
        ...watch,
        runs: await toRuns(db, list),
        suggestions: await listSuggestions(db, ofWatch(watch.id)),
        messageWaits: await messageWaits(db, ofWatch(watch.id)),
        answerWaits: await answerWaits(db, watch.id),
        latestRunUnstarted: await latestRunUnstarted(db, ofWatch(watch.id)),
        draftWaitRunId: await draftWaitRun(db, watch.id),
        issueStatus: await issueStatus(db, watch.issue),
        searches: await listSearches(db, ofWatch(watch.id)),
        usage: await watchUsageTotals(db, watch.id),
      } satisfies WatchWithRuns);
    })
    // The activity of all the runs of the watch, newest first.
    .get("/:id/activity", async (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listWatchActivity(db, ofWatch(watch.id), limit, activityRetentionDays)) satisfies Activity[]);
    })
    // The facts of the runs of the watch created before the run before, oldest first (WT-948). 404 when the run is not
    // in the watch.
    .get("/:id/digest", async (c) => {
      const { before } = validate(DigestQuery, c.req.query());
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await watchDigest(db, watch.id, before)) satisfies Digest);
    })
    .post("/:id/runs", async (c) => {
      const input = await readBody(c, StartWatchRun);
      const run = await db.write((tx) => startRun(tx, c.req.param("id"), input));
      return c.json(run satisfies Run, 201);
    })
    .get("/:id/messages", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listMessages(db, ofWatch(watch.id))) satisfies Message[]);
    })
    // A done watch gets no message: no run resumes in it. An ops watch gets no message: the ops agent reads
    // only the answers to its questions (ADR 0017).
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateMessage);
      const row = await db.write(async (tx) => {
        const watch = await requireWatch(tx, c.req.param("id"));
        requireNotDone(watch);
        if (await isOps(tx, watch.id)) throw conflict("an ops watch takes no message");
        return addUserMessage(tx, ofWatch(watch.id), input.text, writerOf(c));
      });
      return c.json(row satisfies Message, 201);
    })
    .get("/:id/extractions", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listExtractions(db, ofWatch(watch.id))) satisfies Extraction[]);
    })
    .get("/:id/asks", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listAsks(db, watch.id)) satisfies Ask[]);
    })
    .get("/:id/checks", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listChecks(db, watch.id)) satisfies Check[]);
    })
    .get("/:id/documents", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listWatchDocuments(db, watch.id)) satisfies RunDocument[]);
    })
    // The runner drops the waiting checks of the watch (ADR 0024): see dropChecksOfPr.
    .post("/:id/checks/drop", async (c) => {
      const { prUrl, reason } = await readBody(c, DropChecks);
      const dropped = await db.write(async (tx) => dropChecksOfPr(tx, await requireWatch(tx, c.req.param("id")), prUrl, reason));
      return c.json(dropped satisfies Check[]);
    })
    .get("/:id/path", async (c) => c.json((await watchPath(db, c.req.param("id"))) satisfies WatchPath))
    .get("/:id/reply-rounds", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listReplyRounds(db, watch.id)) satisfies ReplyRound[]);
    })
    .post("/:id/done", async (c) => {
      const watch = await db.write((tx) => markDone(tx, c.req.param("id"), writerOf(c)));
      return c.json(watch satisfies Watch);
    })
    // The runner saw the merge of the PR of the watch: see markMerged.
    .post("/:id/merged", async (c) => {
      const { prUrl, mergedAt } = await readBody(c, MergedWatch);
      const result = await db.write((tx) => markMerged(tx, c.req.param("id"), prUrl, mergedAt));
      return c.json(result satisfies MergedWatchResult);
    })
    // The runner stores the verdict of its merge check (ADR 0021). The API sets its time. Each call writes: the
    // runner sends only a verdict that is not the stored one. When prUrl is not the PR of the watch, for example
    // after the user set a new PR during the check, the call writes nothing and returns the watch.
    .put("/:id/merge-verdict", async (c) => {
      const { prUrl, ...verdict } = await readBody(c, PutMergeVerdict);
      const watch = await db.write(async (tx) => {
        const before = await requireWatch(tx, c.req.param("id"));
        if (!before.prUrl || !samePr(before.prUrl, prUrl)) return before;
        const [row] = await tx
          .update(watches)
          .set({ mergeVerdict: { ...verdict, at: now() } })
          .where(eq(watches.id, before.id))
          .returning(watchFields);
        return row!;
      });
      return c.json(watch satisfies Watch);
    })
    .post("/:id/reopen", async (c) => {
      const watch = await db.write((tx) => reopen(tx, c.req.param("id")));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/pr", async (c) => {
      const input = await readBody(c, SetWatchPr);
      const watch = await db.write((tx) => setPr(tx, c.req.param("id"), input));
      return c.json(watch satisfies Watch);
    })
    // The runner saw the PR of the watch closed with no merge, or open again: see setPrState.
    .post("/:id/pr-state", async (c) => {
      const input = await readBody(c, SetWatchPrState);
      const pr = await db.write((tx) => setPrState(tx, c.req.param("id"), input));
      return c.json(pr satisfies WatchPr);
    })
    .post("/:id/full-handoff", async (c) => {
      const { fullHandoff } = await readBody(c, SetFullHandoff);
      const watch = await db.write((tx) => setFullHandoff(tx, c.req.param("id"), fullHandoff));
      return c.json(watch satisfies Watch);
    });
}
