import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { CANCELED_BY_OVERSEER, CANCELED_BY_USER, Run, STOPPED_BY_OVERSEER, STOPPED_BY_USER } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { fields, runs, wakeups } from "../db/schema.ts";
import { conflict, now } from "../http.ts";
import { requireRun, type RunRow, stopRun, withStack } from "../store/runs.ts";
import { writerOf } from "../writer.ts";

// The statuses of a run that the user can stop.
const stoppable: ReadonlySet<RunRow["status"]> = new Set(["running", "waiting", "interrupted"]);

// The stop, the cancel and the start now of a run, by the user or the overseer. runRoutes mounts them.
export function runStopRoutes(db: Api) {
  return new Hono()
    // The user or the overseer (writerOf) stops the run. The error is STOPPED_BY_OVERSEER for a stop of the overseer,
    // else STOPPED_BY_USER. stoppedAt is the lock: no later change of status, heartbeat or wakeup makes the run
    // active again. Each wakeup that the stop acks gets delivered false: no agent got it. A chat-reply message
    // goes to a later run of the watch. An ops run is the supervisor's: no stop. While a publish of the draft of the
    // run waits for the runner (a scoping-complete wakeup of the run), the stop gets 409: an ack of that wakeup
    // would end the publish while the runner does its steps.
    .post("/:id/stop", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot be stopped");
        if (!stoppable.has(run.status)) {
          throw conflict(`only a running, waiting or interrupted run can be stopped; the run is ${run.status}`);
        }
        const publish = await first(
          tx
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(and(eq(wakeups.runId, run.id), eq(wakeups.reason, "scoping-complete"), isNull(wakeups.ackedAt)))
            .limit(1),
        );
        if (publish) throw conflict("a publish of the draft waits for the runner");
        const writer = writerOf(c);
        const error = writer.actor === "overseer" ? STOPPED_BY_OVERSEER : STOPPED_BY_USER;
        return withStack(tx, await stopRun(tx, run, error, writer));
      });
      return c.json(row satisfies Run);
    })
    // A cancel is a stop before the claim (stopRun). The global write lock (ADR 0014) orders it after a claim that came
    // first: the run is then running, and the cancel gets 409. An ops run is the supervisor's: no cancel, as no stop.
    .post("/:id/cancel", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot be canceled");
        if (run.status !== "queued") throw conflict(`only a queued run can be canceled; the run is ${run.status}`);
        const writer = writerOf(c);
        const error = writer.actor === "overseer" ? CANCELED_BY_OVERSEER : CANCELED_BY_USER;
        return withStack(tx, await stopRun(tx, run, error, writer));
      });
      return c.json(row satisfies Run);
    })
    // The user starts a queued run now, past max_runs (WT-817): the run gets forcedAt, and the runner gives it a free
    // slot or its one forced slot. The force holds until the run ends. A forced run keeps its first forcedAt, so a second
    // press does not move it back in the order of the forced runs. An ops run is the supervisor's: no start now.
    .post("/:id/start-now", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot start now");
        if (run.status !== "queued") throw conflict(`only a queued run can start now; the run is ${run.status}`);
        if (run.forcedAt !== null) return withStack(tx, run);
        const at = now();
        const [row] = await tx.update(runs).set({ forcedAt: at, updatedAt: at }).where(eq(runs.id, run.id)).returning(fields(runs));
        return withStack(tx, row!);
      });
      return c.json(row satisfies Run);
    });
}
