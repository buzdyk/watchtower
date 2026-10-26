import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateActivity,
  CreateAgentMessage,
  CreateRun,
  INTERRUPT_LIMIT,
  InterruptRun,
  PutRunStack,
  Run,
  UpdateRun,
  type Activity,
  type Message,
  type RunStack,
  type RunStatus,
  type StartKind,
  type Watch,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { runStacks, runs, wakeups, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { ACTIVITY_RETENTION_DAYS, insertActivity, listRunActivity } from "./activity.ts";
import { insertMessage, wakeForWaitingMessages } from "./messages.ts";
import { addWakeup } from "./wakeups.ts";
import { requireNotDone, requireWatch } from "./watches.ts";

// A waiting run is active: the answer to its question resumes it. An interrupted run is active: its
// runner-restarted wakeup resumes it.
export const active: RunStatus[] = ["queued", "running", "waiting", "interrupted"];

const ListQuery = Run.pick({ issue: true, status: true }).partial();

type RunRow = typeof runs.$inferSelect;

export function requireRun(store: Store, id: string): RunRow {
  const row = store.select().from(runs).where(eq(runs.id, id)).get();
  if (!row) throw notFound("run");
  return row;
}

type StackRow = typeof runStacks.$inferSelect;

// The run with its last stack report, or with null when the run has no report.
export function toRun({ run, stack }: { run: RunRow; stack: StackRow | null }): Run {
  if (!stack) return { ...run, stack: null };
  const { runId: _, ...report } = stack;
  return { ...run, stack: report satisfies RunStack };
}

// The runs, each with its last stack report in the same row. One join, so the count of runs has no limit.
export const selectRuns = (store: Store) =>
  store.select({ run: runs, stack: runStacks }).from(runs).leftJoin(runStacks, eq(runStacks.runId, runs.id));

export const withStack = (store: Store, row: RunRow): Run =>
  toRun({ run: row, stack: store.select().from(runStacks).where(eq(runStacks.runId, row.id)).get() ?? null });

// A service of the stack is running: the stack is up.
const hasRunningService = sql`exists (select 1 from json_each(${runStacks.services}) where json_extract(value, '$.state') = 'running')`;

// No later run works in the worktree of the run: the runner sends the stack reports of the worktree to this
// run (ADR 0010). The report of an older run of the worktree is old.
const later = alias(runs, "later");
const newestOfWorktree = (store: Store) =>
  notExists(
    store
      .select({ id: later.id })
      .from(later)
      .where(
        and(
          eq(later.worktree, runs.worktree),
          or(
            gt(later.createdAt, runs.createdAt),
            and(eq(later.createdAt, runs.createdAt), gt(sql`${later}.rowid`, sql`${runs}.rowid`)),
          ),
        ),
      ),
  );

// Throws 409 when another active run exists for the issue or in the watch.
function requireNoActiveRun(store: Store, run: { watchId: string; issue: string | null }, exceptId?: string) {
  const taken = (column: typeof runs.issue | typeof runs.watchId, value: string) =>
    store
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(column, value), inArray(runs.status, active), exceptId ? ne(runs.id, exceptId) : undefined))
      .get();
  if (run.issue && taken(runs.issue, run.issue)) {
    throw conflict(`issue ${run.issue} already has a queued, running, waiting or interrupted run`);
  }
  if (taken(runs.watchId, run.watchId)) throw conflict("the watch already has a queued, running, waiting or interrupted run");
}

// The runner-restarted wakeups of the run since its last other wakeup. A file-extraction wakeup and a
// scoping-complete wakeup start no agent turn, so they do not count. A waiting run runs again only on an
// answer or a chat message, and each of them makes a wakeup, so a wait also starts the count again.
function interruptsInARow(store: Store, runId: string): number {
  const reasons = store
    .select({ reason: wakeups.reason })
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), notInArray(wakeups.reason, ["file-extraction", "scoping-complete"])))
    .orderBy(desc(wakeups.createdAt), desc(sql`rowid`))
    .all();
  const other = reasons.findIndex((w) => w.reason !== "runner-restarted");
  return other === -1 ? reasons.length : other;
}

// Queues a run in the watch. The run takes the issue of the watch. A done watch gets no run.
export function insertRun(store: Store, watch: Watch, kind: StartKind, prompt: string, baseSha: string | null = null): Run {
  requireNotDone(watch);
  // An implementation run builds an issue: it needs its spec, its branch and its worktree. A handoff run
  // and a merge run work on the PR of the branch of the issue.
  if (kind !== "scoping" && !watch.issue) {
    const error = `${kind === "implementation" ? "an" : "a"} ${kind} run needs a watch with an issue`;
    throw new HttpError(400, { error, issues: [{ path: "kind", message: error }] });
  }
  // Without an issue, the prompt is the only message to the agent.
  if (!watch.issue && !prompt.trim()) {
    throw new HttpError(400, {
      error: "a run in a watch without an issue needs a prompt",
      issues: [{ path: "prompt", message: "a run in a watch without an issue needs a prompt" }],
    });
  }
  const run = { watchId: watch.id, issue: watch.issue };
  requireNoActiveRun(store, run);
  const at = now();
  const row = store
    .insert(runs)
    .values({ id: randomUUID(), ...run, kind, prompt, baseSha, status: "queued", createdAt: at, updatedAt: at })
    .returning()
    .get();
  return { ...row, stack: null };
}

export type RunRouteOptions = {
  // The API lists an activity row for this many days, and deletes it after that.
  activityRetentionDays?: number;
};

export function runRoutes(db: Db, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: RunRouteOptions = {}) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateRun);
      const row = db.transaction((tx) =>
        insertRun(tx, requireWatch(tx, input.watchId), input.kind, input.prompt, input.baseSha),
      );
      return c.json(row satisfies Run, 201);
    })
    .get("/", (c) => {
      const { issue, status } = validate(ListQuery, c.req.query());
      const rows = selectRuns(db)
        .where(and(issue ? eq(runs.issue, issue) : undefined, status ? eq(runs.status, status) : undefined))
        .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
        .all();
      return c.json(rows.map(toRun) satisfies Run[]);
    })
    // The stacks that stay up after their watch: each run that is the newest run of its worktree, of a done
    // watch, whose last report has a running service. Newest report first.
    .get("/stacks", (c) => {
      const rows = db
        .select({ run: runs, stack: runStacks })
        .from(runStacks)
        .innerJoin(runs, eq(runs.id, runStacks.runId))
        .innerJoin(watches, eq(watches.id, runs.watchId))
        .where(and(newestOfWorktree(db), isNotNull(watches.doneAt), hasRunningService))
        .orderBy(desc(runStacks.reportedAt), desc(sql`${runs}.rowid`))
        .all();
      return c.json(rows.map(toRun) satisfies Run[]);
    })
    // One statement selects and updates the run, so two claims never get the same run.
    .post("/claim", (c) => {
      const at = now();
      const oldest = db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.status, "queued"))
        .orderBy(asc(runs.createdAt), asc(sql`rowid`))
        .limit(1);
      const row = db
        .update(runs)
        .set({ status: "running", claimedAt: at, updatedAt: at })
        .where(eq(runs.id, oldest))
        .returning()
        .get();
      if (!row) return c.body(null, 204);
      return c.json(withStack(db, row) satisfies Run);
    })
    .get("/:id", (c) => c.json(withStack(db, requireRun(db, c.req.param("id"))) satisfies Run))
    .patch("/:id", async (c) => {
      const input = await readBody(c, UpdateRun);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        if (input.status && active.includes(input.status)) {
          // A done or failed run that becomes active again, for example on a chat message or an answer,
          // is work in the watch again.
          requireNotDone(requireWatch(tx, run.watchId));
          requireNoActiveRun(tx, run, run.id);
        }
        const row = tx
          .update(runs)
          .set({ ...input, updatedAt: now() })
          .where(eq(runs.id, run.id))
          .returning()
          .get();
        // The agent of the run has its first Agent SDK session: it can resume. Each user message of the
        // watch that waits then gets a chat-reply wakeup for the run.
        if (!run.sdkSessionId && row.sdkSessionId) wakeForWaitingMessages(tx, row);
        return withStack(tx, row);
      });
      return c.json(row satisfies Run);
    })
    // The runner stopped before the turn of the run ended. The run is interrupted and gets a wakeup, so a
    // poll resumes it, or it fails after INTERRUPT_LIMIT interrupts in a row, so that a run that stops the
    // runner each time does not loop.
    .post("/:id/interrupt", async (c) => {
      const { reason } = await readBody(c, InterruptRun);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        if (run.status !== "running") throw conflict(`only a running run can be interrupted; the run is ${run.status}`);
        if (interruptsInARow(tx, run.id) >= INTERRUPT_LIMIT) {
          const error = `Interrupted ${INTERRUPT_LIMIT} times in a row.`;
          const row = tx.update(runs).set({ status: "failed", error, updatedAt: now() }).where(eq(runs.id, run.id)).returning().get();
          return withStack(tx, row);
        }
        addWakeup(tx, { reason: "runner-restarted", runId: run.id, refId: run.id });
        const row = tx
          .update(runs)
          .set({ status: "interrupted", error: reason, updatedAt: now() })
          .where(eq(runs.id, run.id))
          .returning()
          .get();
        return withStack(tx, row);
      });
      return c.json(row satisfies Run);
    })
    .post("/:id/heartbeat", (c) => {
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        const row = tx
          .update(runs)
          .set({ lastHeartbeatAt: now() })
          .where(eq(runs.id, run.id))
          .returning()
          .get();
        return withStack(tx, row);
      });
      return c.json(row satisfies Run);
    })
    // The runner reports the stack of the worktree of the run (ADR 0010). The report replaces the last one.
    // The route takes a run id, never a project name. A run without a worktree has no stack: 409.
    .put("/:id/stack", async (c) => {
      const input = await readBody(c, PutRunStack);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        if (!run.worktree) throw conflict("the run has no worktree");
        const report = { ...input, reportedAt: now() };
        tx.insert(runStacks)
          .values({ runId: run.id, ...report })
          .onConflictDoUpdate({ target: runStacks.runId, set: report })
          .run();
        return withStack(tx, run);
      });
      return c.json(row satisfies Run);
    })
    // The text of the agent goes into the chat of the watch of the run.
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateAgentMessage);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        const { text, subagent } = input;
        return insertMessage(tx, { watchId: run.watchId, author: "agent", runId: run.id, text, subagent });
      });
      return c.json(row satisfies Message, 201);
    })
    // The runner records what the agent of the run does. A run in each status takes it: the runner can
    // send the last activity of a turn after the run ended.
    .post("/:id/activity", async (c) => {
      const input = await readBody(c, CreateActivity);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        return insertActivity(tx, run.id, input, activityRetentionDays);
      });
      return c.json(row satisfies Activity, 201);
    })
    .get("/:id/activity", (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const run = requireRun(db, c.req.param("id"));
      return c.json(listRunActivity(db, run.id, limit, activityRetentionDays) satisfies Activity[]);
    });
}
