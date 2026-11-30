import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateMessage,
  CreateWatch,
  DEV_STATUSES,
  DigestQuery,
  DropChecks,
  MergedWatch,
  PutMergeVerdict,
  SetFullHandoff,
  SetWatchPr,
  SetWatchPrState,
  StartWatchRun,
  Watch,
  WatchListQuery,
  samePr,
  type Activity,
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
  TeamFilter,
  type WatchWithRuns,
  type WatchPr,
  type WatchPath,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import {
  extractions,
  issues,
  questions,
  runs,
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
import { listExtractions, unfixMerged } from "../store/extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { ofWatch } from "./owner.ts";
import { watchPath } from "./path.ts";
import { listReplyRounds } from "./reply-rounds.ts";
import { listWatchDocuments } from "./run-documents.ts";
import { active, insertRun, requireRunFits, selectRuns, toRuns } from "../store/runs.ts";
import { watchUsageTotals } from "./usage.ts";
import { listSearches } from "./searches.ts";
import { requireRunnerTeam } from "./runner.ts";
import { listSuggestions } from "./suggestions.ts";
import {
  answerWaits,
  doneBlocker,
  type DoneBy,
  draftWaitRun,
  isOps,
  issueOf,
  issueStatus,
  leftTeam,
  requireDevStatus,
  requireNoOpenWatch,
  requireNotDone,
  requireOpenIssue,
  requireWatch,
  startWatch,
} from "../store/watches.ts";

// Throws 409 when the issue of the watch left its team (leftTeam): the runner of the team of the watch cannot reach
// the issue, so the watch stays done.
async function requireIssueInTeam(store: Reader, issue: string) {
  if (await leftTeam(store, issue)) throw conflict(`issue ${issue} left its team: it has another key now`);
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
