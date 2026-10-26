import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateMessage,
  CreateSuggestion,
  CreateWatch,
  LinkWatch,
  SCOPED_STATUS,
  SetWatchPr,
  StartWatchRun,
  Watch,
  isClosed,
  type Activity,
  type Extraction,
  type Message,
  type Run,
  type StartKind,
  type StartedWatch,
  type Suggestion,
  type WatchWithRuns,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { extractions, issues, questions, runs, sightings, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { ACTIVITY_RETENTION_DAYS, listWatchActivity } from "./activity.ts";
import { listExtractions } from "./extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { active, insertRun, selectRuns, toRun } from "./runs.ts";
import { addSuggestion, listSuggestions } from "./suggestions.ts";

const ListQuery = Watch.pick({ issue: true }).partial();

export function requireWatch(store: Store, id: string): Watch {
  const row = store.select().from(watches).where(eq(watches.id, id)).get();
  if (!row) throw notFound("watch");
  return row;
}

// Throws 409 when the user marked the watch done. A done watch gets no new run and no new extraction.
export function requireNotDone(watch: Watch) {
  if (watch.doneAt) throw conflict("the watch is done");
}

// Starts the watch and its first run. An open sighting of the issue becomes watched, with the
// prompt as its message.
export function startWatch(
  store: Store,
  input: { issue: string | null; kind: StartKind; prompt: string },
): StartedWatch {
  const at = now();
  const watch = store.insert(watches).values({ id: randomUUID(), issue: input.issue, createdAt: at }).returning().get();
  const run = insertRun(store, watch, input.kind, input.prompt);
  if (input.issue) {
    store
      .update(sightings)
      .set({ status: "watched", message: input.prompt.trim() ? input.prompt : null, watchId: watch.id, decidedAt: at })
      .where(and(eq(sightings.issue, input.issue), eq(sightings.status, "open")))
      .run();
  }
  return { watch, run };
}

// A run of a done watch asked a question, so the watch is open again: the run waits for the answer,
// and the page shows the question and Mark done.
export function reopenForRun(store: Store, run: { watchId: string }) {
  store.update(watches).set({ doneAt: null }).where(eq(watches.id, run.watchId)).run();
}

// The user ends the watch. A queued run would start after the end, so it blocks the same as a running,
// waiting or interrupted run. An open question blocks, because its answer resumes the run. A message that waits for
// the agent blocks, because it resumes the run. An extraction that the runner files is still unfiled.
// A done watch stays as it is.
function markDone(store: Store, id: string): Watch {
  const watch = requireWatch(store, id);
  if (watch.doneAt) return watch;
  const run = store
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.watchId, watch.id), inArray(runs.status, active)))
    .get();
  if (run) throw conflict("the watch has a queued, running, waiting or interrupted run");
  const question = store
    .select({ id: questions.id })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(and(eq(runs.watchId, watch.id), eq(questions.status, "open")))
    .get();
  if (question) throw conflict("a run of the watch has an open question");
  if (messageWaits(store, watch.id)) throw conflict("a message waits for the agent");
  const unfiled = store
    .select({ count: sql<number>`count(*)` })
    .from(extractions)
    .where(and(eq(extractions.watchId, watch.id), eq(extractions.status, "unfiled")))
    .get();
  const count = unfiled?.count ?? 0;
  if (count) throw conflict(`the watch has ${count} unfiled ${count === 1 ? "extraction" : "extractions"}`);
  return store.update(watches).set({ doneAt: now() }).where(eq(watches.id, watch.id)).returning().get();
}

// The user opens a done watch again, to start more runs or send more messages in it. The runs stay as
// they are. An open watch stays as it is.
function reopen(store: Store, id: string): Watch {
  const watch = requireWatch(store, id);
  if (!watch.doneAt) return watch;
  return store.update(watches).set({ doneAt: null }).where(eq(watches.id, watch.id)).returning().get();
}

// The Linear status of the issue in the issue store. Null when the store has no row for the key.
function issueStatus(store: Store, issue: string | null): string | null {
  if (!issue) return null;
  return store.select({ status: issues.status }).from(issues).where(eq(issues.key, issue)).get()?.status ?? null;
}

// A run that the user starts in the watch. A dev run needs an issue that has passed scoping: the issue is
// in Todo. insertRun refuses a watch with an active run.
function startRun(store: Store, id: string, input: { kind: StartKind; prompt: string }): Run {
  const watch = requireWatch(store, id);
  requireNotDone(watch);
  if (input.kind === "implementation") {
    if (!watch.issue) throw conflict("a dev run needs a watch with an issue");
    const status = issueStatus(store, watch.issue);
    if (status !== SCOPED_STATUS) {
      throw conflict(`issue ${watch.issue} has not passed scoping: it is ${status ?? "not synced"}, not ${SCOPED_STATUS}`);
    }
  }
  return insertRun(store, watch, input.kind, input.prompt);
}

// The runs of the watch take the issue. An open sighting of the issue becomes watched, as in startWatch.
// The same issue again gives the watch as it is, also when the issue closed after the link: the
// request writes nothing. The issue must be in the issue store and not closed.
function linkIssue(store: Store, id: string, issue: string): Watch {
  const watch = requireWatch(store, id);
  if (watch.issue === issue) return watch;
  if (watch.issue) throw conflict(`the watch already has issue ${watch.issue}`);
  requireNotDone(watch);
  const row = store.select().from(issues).where(eq(issues.key, issue)).get();
  if (!row) throw new HttpError(404, { error: `issue ${issue} is not synced or does not exist` });
  if (isClosed(row)) throw conflict(`issue ${issue} is closed`);
  const other = store
    .select({ id: watches.id })
    .from(watches)
    .where(and(eq(watches.issue, issue), isNull(watches.doneAt)))
    .get();
  if (other) throw conflict(`issue ${issue} already has a watch that is not done: ${other.id}`);
  // An issue has one active run at most, also when no watch holds the issue.
  const run = store
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.issue, issue), inArray(runs.status, active)))
    .get();
  if (run) throw conflict(`issue ${issue} already has a queued, running, waiting or interrupted run`);
  const at = now();
  store.update(runs).set({ issue, updatedAt: at }).where(eq(runs.watchId, watch.id)).run();
  store
    .update(sightings)
    .set({ status: "watched", watchId: watch.id, decidedAt: at })
    .where(and(eq(sightings.issue, issue), eq(sightings.status, "open")))
    .run();
  return store.update(watches).set({ issue }).where(eq(watches.id, watch.id)).returning().get();
}

// The PR of the watch. A new URL replaces the PR and its time. The same URL again writes nothing. A done watch
// takes it too: the PR is a record of the watch, and starts no run.
function setPr(store: Store, id: string, prUrl: string): Watch {
  const watch = requireWatch(store, id);
  if (watch.prUrl === prUrl) return watch;
  return store.update(watches).set({ prUrl, prOpenedAt: now() }).where(eq(watches.id, watch.id)).returning().get();
}

export type WatchRouteOptions = {
  // The API lists an activity row for this many days.
  activityRetentionDays?: number;
};

export function watchRoutes(db: Db, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: WatchRouteOptions = {}) {
  return new Hono()
    // Starts the watch and its first run in one transaction.
    .post("/", async (c) => {
      const input = await readBody(c, CreateWatch);
      const started = db.transaction((tx) => startWatch(tx, input));
      return c.json(started satisfies StartedWatch, 201);
    })
    .get("/", (c) => {
      const { issue } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(watches)
        .where(issue ? eq(watches.issue, issue) : undefined)
        .orderBy(desc(watches.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows satisfies Watch[]);
    })
    .get("/:id", (c) => {
      const watch = requireWatch(db, c.req.param("id"));
      const list = selectRuns(db)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(sql`${runs}.rowid`))
        .all();
      return c.json({
        ...watch,
        runs: list.map(toRun),
        suggestions: listSuggestions(db, watch.id),
        messageWaits: messageWaits(db, watch.id),
        latestRunUnstarted: latestRunUnstarted(db, watch.id),
        issueStatus: issueStatus(db, watch.issue),
      } satisfies WatchWithRuns);
    })
    // The activity of all the runs of the watch, newest first.
    .get("/:id/activity", (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const watch = requireWatch(db, c.req.param("id"));
      return c.json(listWatchActivity(db, watch.id, limit, activityRetentionDays) satisfies Activity[]);
    })
    .post("/:id/runs", async (c) => {
      const input = await readBody(c, StartWatchRun);
      const run = db.transaction((tx) => startRun(tx, c.req.param("id"), input));
      return c.json(run satisfies Run, 201);
    })
    .get("/:id/messages", (c) => {
      const watch = requireWatch(db, c.req.param("id"));
      return c.json(listMessages(db, watch.id) satisfies Message[]);
    })
    // A done watch gets no message: no run resumes in it.
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateMessage);
      const row = db.transaction((tx) => {
        const watch = requireWatch(tx, c.req.param("id"));
        requireNotDone(watch);
        return addUserMessage(tx, watch.id, input.text);
      });
      return c.json(row satisfies Message, 201);
    })
    // An issue list of the agent of a run of the watch. A done watch also takes it: it starts no run.
    .post("/:id/suggestions", async (c) => {
      const input = await readBody(c, CreateSuggestion);
      const { row, repeat } = db.transaction((tx) => addSuggestion(tx, requireWatch(tx, c.req.param("id")).id, input));
      return c.json(row satisfies Suggestion, repeat ? 200 : 201);
    })
    .get("/:id/extractions", (c) => {
      const watch = requireWatch(db, c.req.param("id"));
      return c.json(listExtractions(db, watch.id) satisfies Extraction[]);
    })
    .post("/:id/done", (c) => {
      const watch = db.transaction((tx) => markDone(tx, c.req.param("id")));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/reopen", (c) => {
      const watch = db.transaction((tx) => reopen(tx, c.req.param("id")));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/issue", async (c) => {
      const { issue } = await readBody(c, LinkWatch);
      const watch = db.transaction((tx) => linkIssue(tx, c.req.param("id"), issue));
      return c.json(watch satisfies Watch);
    })
    .post("/:id/pr", async (c) => {
      const { prUrl } = await readBody(c, SetWatchPr);
      const watch = db.transaction((tx) => setPr(tx, c.req.param("id"), prUrl));
      return c.json(watch satisfies Watch);
    });
}
