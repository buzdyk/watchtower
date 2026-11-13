import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNull, ne, notExists, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateMessage,
  CreateSuggestion,
  CreateWatch,
  LinkWatch,
  DEV_STATUSES,
  DONE_WAITS,
  DropChecks,
  MergedWatch,
  PutMergeVerdict,
  SetFullHandoff,
  SetWatchPr,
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
  type Extraction,
  type MergedWatchResult,
  type Message,
  type ReplyRound,
  type Run,
  type RunDocument,
  type StartKind,
  type StartedWatch,
  type Suggestion,
  type Team,
  type WatchWithRuns,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import {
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
  watches,
} from "../db/schema.ts";
import { conflict, HttpError, issueHasActiveRun, notFound, now, readBody, teamOfKey, validate } from "../http.ts";
import { ACTIVITY_RETENTION_DAYS, listWatchActivity } from "./activity.ts";
import { listAsks } from "./asks.ts";
import { dropChecks, dropChecksOfPr, listChecks } from "./checks.ts";
import { listExtractions } from "./extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { listReplyRounds } from "./reply-rounds.ts";
import { listWatchDocuments } from "./run-documents.ts";
import { active, insertRun, requireChatFits, selectRuns, toRuns } from "./runs.ts";
import { listSearches } from "./searches.ts";
import { requireRunnerTeam } from "./runner.ts";
import { addSuggestion, listSuggestions } from "./suggestions.ts";

export async function requireWatch(store: Reader, id: string): Promise<Watch> {
  const row = await first(store.select(fields(watches)).from(watches).where(eq(watches.id, id)).limit(1));
  if (!row) throw notFound("watch");
  return row;
}

// requireWatch with a row lock (`for update`) until the commit. A link of an issue and a create of a question
// in the watch take it before they read the issue or write a run: a create does not keep a null issue during a
// link, and the two do not deadlock. Each write runs in db.write, which first takes the global write lock
// (ADR 0014), so the writes run one at a time on any pool or api process: the row lock is a second protection.
export async function lockWatch(store: Store, id: string): Promise<Watch> {
  const row = await first(store.select(fields(watches)).from(watches).where(eq(watches.id, id)).limit(1).for("update"));
  if (!row) throw notFound("watch");
  return row;
}

// Throws 409 when the watch is done. A done watch gets no new run, no new extraction and no new ask.
export function requireNotDone(watch: Watch) {
  if (watch.doneAt) throw conflict("the watch is done");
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

// A watch with a chat run is a chat (ADR 0011).
export async function isChat(store: Reader, watchId: string): Promise<boolean> {
  return hasRunOfKind(store, watchId, "chat");
}

// An ops watch holds one ops run: it takes no other run, no issue and no message (ADR 0017).
export async function isOps(store: Reader, watchId: string): Promise<boolean> {
  return hasRunOfKind(store, watchId, "ops");
}

// A check watch holds one check run of a release (ADR 0024): it takes no other run and no issue.
export async function isCheck(store: Reader, watchId: string): Promise<boolean> {
  return hasRunOfKind(store, watchId, "check");
}

async function hasRunOfKind(store: Reader, watchId: string, kind: "chat" | "ops" | "check"): Promise<boolean> {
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
// prompt as its message. More than one chat can be open (ADR 0019). A scoping run needs an issue that is
// not closed in the store (requireOpenIssue). The team of a watch with an issue is the team of the issue (the refine
// of CreateWatch gates it). A watch without an issue takes the team of the input, WT without it. Each watch of a team
// other than WT gets 400 while the team has no runner report: no runner claims its runs (ADR 0033).
export async function startWatch(
  store: Store,
  input: { issue: string | null; kind: StartKind; prompt: string; fromSighting: boolean; startedBy: Actor; team?: Team },
): Promise<StartedWatch> {
  const team = input.issue ? teamOfKey(input.issue) : (input.team ?? "WT");
  await requireRunnerTeam(store, team, input.issue ? "issue" : "team");
  if (input.issue && input.kind === "scoping") await requireOpenIssue(store, input.issue);
  if (input.issue) await requireNoOpenWatch(store, input.issue);
  const at = now();
  const [watch] = await store
    .insert(watches)
    .values({ id: randomUUID(), issue: input.issue, team, createdAt: at, startedBy: input.startedBy })
    .returning(fields(watches));
  const run = await insertRun(store, watch!, input.kind, input.prompt, { fromSighting: input.fromSighting });
  if (input.issue) {
    await store
      .update(sightings)
      .set({ status: "watched", message: input.prompt.trim() ? input.prompt : null, watchId: watch!.id, decidedAt: at })
      .where(and(eq(sightings.issue, input.issue), eq(sightings.status, "open")));
  }
  return { watch: watch!, run };
}

// A run of a done watch asked a question, so the watch is open again: the run waits for the answer,
// and the page shows the question and Mark done. When another watch on the issue is not done, the watch
// stays done, because an issue has one watch that is not done at most. A watch on an issue that left its team
// (leftTeam) stays done too. The question is still stored and shows on its watch and
// its issue.
export async function reopenForRun(store: Store, run: { watchId: string }) {
  const watch = await requireWatch(store, run.watchId);
  if (!watch.doneAt) return;
  if (watch.issue && ((await leftTeam(store, watch.issue)) || (await openWatchOf(store, watch.issue)))) return;
  await store.update(watches).set({ doneAt: null }).where(eq(watches.id, watch.id));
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

// The check of Mark done that keeps the watch open, with the text of its 409. Null when all the checks pass.
// A queued run would start after the end, so it blocks the same as a running, waiting or interrupted run. An
// open question blocks, because its answer resumes the run. An open question of a stopped run does not block: its
// answer is stored, and it resumes no run. An open finding in a review of a run of the watch
// blocks: a finding with no answer, or a finding with a disputed answer. An open finding of a review whose reviewer
// run is stopped does not block: no verdict comes from that run. A message that waits for the agent
// blocks, because it resumes the run. An answer that waits for its run blocks, because the resume of a done watch
// fails. A chat skips these two checks, because a person leads it (closeWaits). An extraction that the runner
// files is still unfiled. The unfiled check is last, and the merged-PR check of the runner matches its text with
// isUnfiledBlock: when it is the block, the runner files the leftover extractions (ADR 0016).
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
      .where(and(eq(runs.watchId, watch.id), eq(findings.status, "open"), isNull(runs.stoppedAt)))
      .limit(1),
  );
  if (finding) return "a review of the watch has an open finding";
  const chat = await isChat(store, watch.id);
  if (!chat && (await messageWaits(store, watch.id))) return DONE_WAITS.messageWaits;
  if (!chat && (await answerWaits(store, watch.id))) return DONE_WAITS.answerWaits;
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

// The user ends the watch, after the checks of doneBlocker. A done watch stays as it is. A run that waits only for
// the publish of its draft (draftWaitRun) ends done with the watch, and the draft stays unpublished. A watch with no
// PR drops its waiting checks (ADR 0024). A watch with a PR keeps them for the merged-PR poll of the runner.
async function markDone(store: Store, id: string): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (watch.doneAt) return watch;
  const draftWait = await draftWaitRun(store, watch.id);
  const blocked = await doneBlocker(store, watch, draftWait ?? undefined);
  if (blocked) throw conflict(blocked);
  if (await isChat(store, watch.id)) await closeWaits(store, watch.id);
  if (draftWait) {
    await store
      .update(runs)
      .set({ status: "done", turnWakeupId: null, heldBy: [], updatedAt: now() })
      .where(eq(runs.id, draftWait));
  }
  await dropChecks(store, watch);
  const [done] = await store.update(watches).set({ doneAt: now() }).where(eq(watches.id, watch.id)).returning(fields(watches));
  return done!;
}

// The runner saw the merge of the PR at prUrl. The merge ends the watch after the checks of Mark done,
// and only once: when mergeDoneAt is set, also after a reopen, the call writes nothing. A failed check keeps
// the watch open, and a later call tries again. prMergedAt keeps its first value. A watch that the user
// marked done keeps its doneAt and gets no mergeDoneAt. When prUrl is not the PR of the watch, the call
// writes nothing: the watch got a new PR after the runner read its list. samePr compares the PRs as the
// runner does, so a rename of the repo keeps the merge.
async function markMerged(store: Store, id: string, prUrl: string, mergedAt: string): Promise<MergedWatchResult> {
  const watch = await requireWatch(store, id);
  if (!watch.prUrl || !samePr(watch.prUrl, prUrl) || watch.mergeDoneAt) return { watch, blocked: null };
  const blocked = watch.doneAt ? null : await doneBlocker(store, watch);
  const prMergedAt = watch.prMergedAt ?? mergedAt;
  if (watch.doneAt || blocked) {
    if (watch.prMergedAt) return { watch, blocked };
    const [row] = await store.update(watches).set({ prMergedAt }).where(eq(watches.id, watch.id)).returning(fields(watches));
    return { watch: row!, blocked };
  }
  if (await isChat(store, watch.id)) await closeWaits(store, watch.id);
  const at = now();
  const [done] = await store
    .update(watches)
    .set({ prMergedAt, mergeDoneAt: at, doneAt: at })
    .where(eq(watches.id, watch.id))
    .returning(fields(watches));
  return { watch: done!, blocked: null };
}

// The user opens a done watch again, to start more runs or send more messages in it. The runs stay as
// they are. An open watch stays as it is. A watch on an issue that left its team stays done
// (requireIssueInTeam).
async function reopen(store: Store, id: string): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (!watch.doneAt) return watch;
  if (watch.issue) {
    await requireIssueInTeam(store, watch.issue);
    await requireNoOpenWatch(store, watch.issue);
  }
  const [row] = await store.update(watches).set({ doneAt: null }).where(eq(watches.id, watch.id)).returning(fields(watches));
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

// True when the issue is closed in the store, the same check as linkIssue. An issue that is not in the store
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
  await requireChatFits(store, watch, input.kind);
  if (input.kind === "scoping" && watch.issue) await requireOpenIssue(store, watch.issue);
  if (input.kind === "implementation") {
    if (!watch.issue) throw conflict("a dev run needs a watch with an issue");
    await requireDevStatus(store, watch.issue);
  }
  return insertRun(store, watch, input.kind, input.prompt, { fromSighting: false });
}

// The runs of the watch and its questions without an issue take the issue. An open sighting of the
// issue becomes watched, as in startWatch. The same issue again gives the watch as it is, also when
// the issue closed after the link: the request writes nothing. The issue must be in the issue store
// and not closed, and of the team of the watch (ADR 0033).
// The lock comes first: a question that a create inserts in the watch during the link gets the issue. A create
// of a question also locks the watch before it writes the run, so the two requests do not deadlock.
async function linkIssue(store: Store, id: string, issue: string): Promise<Watch> {
  const watch = await lockWatch(store, id);
  if (watch.issue === issue) return watch;
  if (watch.issue) throw conflict(`the watch already has issue ${watch.issue}`);
  if (await isOps(store, watch.id)) throw conflict("an ops watch takes no issue");
  if (await isCheck(store, watch.id)) throw conflict("a check watch takes no issue");
  requireNotDone(watch);
  if (teamOfKey(issue) !== watch.team) throw conflict(`issue ${issue} is not of the team of the watch, ${watch.team}`);
  const row = await first(store.select().from(issues).where(eq(issues.key, issue)).limit(1));
  if (!row) throw new HttpError(404, { error: `issue ${issue} is not synced or does not exist` });
  if (isClosed(row)) throw conflict(`issue ${issue} is closed`);
  await requireNoOpenWatch(store, issue);
  // An issue has one active run at most, also when no watch holds the issue.
  const run = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.issue, issue), inArray(runs.status, active)))
      .limit(1),
  );
  if (run) throw issueHasActiveRun(issue);
  const at = now();
  // A finished run keeps its updatedAt: the run card shows it as the end of the run.
  await store.update(runs).set({ issue, updatedAt: at }).where(and(eq(runs.watchId, watch.id), inArray(runs.status, active)));
  await store.update(runs).set({ issue }).where(and(eq(runs.watchId, watch.id), notInArray(runs.status, active)));
  const runIds = store.select({ id: runs.id }).from(runs).where(eq(runs.watchId, watch.id));
  await store.update(questions).set({ issue }).where(and(inArray(questions.runId, runIds), isNull(questions.issue)));
  await store
    .update(sightings)
    .set({ status: "watched", watchId: watch.id, decidedAt: at })
    .where(and(eq(sightings.issue, issue), eq(sightings.status, "open")));
  const [linked] = await store.update(watches).set({ issue }).where(eq(watches.id, watch.id)).returning(fields(watches));
  return linked!;
}

// The PR of the watch. A new URL replaces the PR and its time. A new PR also clears prMergedAt, mergeDoneAt and mergeVerdict:
// the merge of the new PR can end the watch. A new URL of the same PR (samePr), for example after a rename of
// the repo, keeps them. The same URL again writes nothing. A done watch takes it too: the PR is a record of the
// watch, and starts no run. The time is openedAt when the caller gives it, else the time of the call.
async function setPr(store: Store, id: string, prUrl: string, openedAt?: string): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (watch.prUrl === prUrl) return watch;
  const merge = watch.prUrl && samePr(watch.prUrl, prUrl) ? {} : { prMergedAt: null, mergeDoneAt: null, mergeVerdict: null };
  const [row] = await store
    .update(watches)
    .set({ prUrl, prOpenedAt: openedAt ?? now(), ...merge })
    .where(eq(watches.id, watch.id))
    .returning(fields(watches));
  return row!;
}

// Sets or clears the fullHandoff flag of the watch (ADR 0031). A done watch takes it too: the flag starts no run.
// The same value again writes nothing, so it sends no change event.
async function setFullHandoff(store: Store, id: string, fullHandoff: boolean): Promise<Watch> {
  const watch = await requireWatch(store, id);
  if (watch.fullHandoff === fullHandoff) return watch;
  const [row] = await store.update(watches).set({ fullHandoff }).where(eq(watches.id, watch.id)).returning(fields(watches));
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
      const started = await db.write(async (tx) => {
        if (input.kind === "implementation" && input.issue) await requireDevStatus(tx, input.issue);
        return startWatch(tx, { ...input, fromSighting: false });
      });
      return c.json(started satisfies StartedWatch, 201);
    })
    .get("/", async (c) => {
      const { issue, issues } = validate(WatchListQuery, c.req.query());
      const rows = await db
        .select(fields(watches))
        .from(watches)
        .where(and(issue ? eq(watches.issue, issue) : undefined, issues ? inArray(watches.issue, issues) : undefined))
        .orderBy(desc(watches.createdAt), desc(watches.seq));
      return c.json(rows satisfies Watch[]);
    })
    .get("/:id", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      const list = await selectRuns(db)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(runs.seq));
      return c.json({
        ...watch,
        runs: await toRuns(db, list),
        suggestions: await listSuggestions(db, watch.id),
        messageWaits: await messageWaits(db, watch.id),
        answerWaits: await answerWaits(db, watch.id),
        latestRunUnstarted: await latestRunUnstarted(db, watch.id),
        draftWaitRunId: await draftWaitRun(db, watch.id),
        issueStatus: await issueStatus(db, watch.issue),
        searches: await listSearches(db, watch.id),
      } satisfies WatchWithRuns);
    })
    // The activity of all the runs of the watch, newest first.
    .get("/:id/activity", async (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listWatchActivity(db, watch.id, limit, activityRetentionDays)) satisfies Activity[]);
    })
    .post("/:id/runs", async (c) => {
      const input = await readBody(c, StartWatchRun);
      const run = await db.write((tx) => startRun(tx, c.req.param("id"), input));
      return c.json(run satisfies Run, 201);
    })
    .get("/:id/messages", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listMessages(db, watch.id)) satisfies Message[]);
    })
    // A done watch gets no message: no run resumes in it. An ops watch gets no message: the ops agent reads
    // only the answers to its questions (ADR 0017).
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateMessage);
      const row = await db.write(async (tx) => {
        const watch = await requireWatch(tx, c.req.param("id"));
        requireNotDone(watch);
        if (await isOps(tx, watch.id)) throw conflict("an ops watch takes no message");
        return addUserMessage(tx, watch.id, input.text);
      });
      return c.json(row satisfies Message, 201);
    })
    // An issue list of the agent of a run of the watch. A done watch also takes it: it starts no run.
    .post("/:id/suggestions", async (c) => {
      const input = await readBody(c, CreateSuggestion);
      const { row, repeat } = await db.write(async (tx) =>
        addSuggestion(tx, (await requireWatch(tx, c.req.param("id"))).id, input),
      );
      return c.json(row satisfies Suggestion, repeat ? 200 : 201);
    })
    .get("/:id/extractions", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listExtractions(db, watch.id)) satisfies Extraction[]);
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
    .get("/:id/reply-rounds", async (c) => {
      const watch = await requireWatch(db, c.req.param("id"));
      return c.json((await listReplyRounds(db, watch.id)) satisfies ReplyRound[]);
    })
    .post("/:id/done", async (c) => {
      const watch = await db.write((tx) => markDone(tx, c.req.param("id")));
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
          .returning(fields(watches));
        return row!;
      });
      return c.json(watch satisfies Watch);
    })
    .post("/:id/reopen", async (c) => {
      const watch = await db.write((tx) => reopen(tx, c.req.param("id")));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/issue", async (c) => {
      const { issue } = await readBody(c, LinkWatch);
      const watch = await db.write((tx) => linkIssue(tx, c.req.param("id"), issue));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/pr", async (c) => {
      const { prUrl, openedAt } = await readBody(c, SetWatchPr);
      const watch = await db.write((tx) => setPr(tx, c.req.param("id"), prUrl, openedAt));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/full-handoff", async (c) => {
      const { fullHandoff } = await readBody(c, SetFullHandoff);
      const watch = await db.write((tx) => setFullHandoff(tx, c.req.param("id"), fullHandoff));
      return c.json(watch satisfies Watch);
    });
}
