import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  type OpsAction,
  type OpsState,
  PutSupervisor,
  type Run,
  StartOps,
  type SupervisorReport,
} from "@watchtower/contract";
import { type Api, first, type Reader } from "../db/index.ts";
import { fields, runs, supervisorReport, watches } from "../db/schema.ts";
import { now, readBody } from "../http.ts";
import { addRelease } from "./releases.ts";
import { activeOpsRun, selectRuns, toRun } from "./runs.ts";

// The newest ops run of the action, or null.
const lastOf = async (store: Reader, action: OpsAction): Promise<Run | null> => {
  const row = await first(
    selectRuns(store)
      .where(and(eq(runs.kind, "ops"), eq(runs.opsAction, action)))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
  return row ? toRun(row, null) : null;
};

const supervisor = async (store: Reader): Promise<SupervisorReport | null> =>
  (await first(store.select({ pid: supervisorReport.pid, reportedAt: supervisorReport.reportedAt }).from(supervisorReport).limit(1))) ??
  null;

// The ops actions (ADR 0017, ADR 0023). Each press of a button makes an ops run in a new watch without an issue. Only the
// supervisor claims it. At most one ops run is active at a time.
export function opsRoutes(db: Api) {
  return new Hono()
    // The check and the inserts run in one write (ADR 0014), so two presses run one at a time, and the check of
    // the second sees the run of the first. 409 with the active ops run. A release run gets its release in the
    // same write.
    .post("/", async (c) => {
      const { action } = await readBody(c, StartOps);
      const result = await db.write(async (tx) => {
        const busy = await activeOpsRun(tx);
        if (busy) return { run: busy, started: false };
        const at = now();
        // An ops watch is of WT until POST /ops takes a team.
        const [watch] = await tx.insert(watches).values({ id: randomUUID(), issue: null, team: "WT", createdAt: at, startedBy: "user" }).returning(fields(watches));
        const [row] = await tx
          .insert(runs)
          .values({
            id: randomUUID(),
            watchId: watch!.id,
            issue: null,
            kind: "ops",
            opsAction: action,
            prompt: "",
            status: "queued",
            createdAt: at,
            updatedAt: at,
          })
          .returning(fields(runs));
        if (action === "release") await addRelease(tx, row!.id, at);
        // A new run has no stack report and no bundle version.
        return { run: toRun({ run: row!, stack: null, version: null }, null), started: true };
      });
      return c.json(result.run satisfies Run, result.started ? 201 : 409);
    })
    .get("/", async (c) => {
      const [runner, pull, up, release] = await Promise.all([
        lastOf(db, "runner"),
        lastOf(db, "pull"),
        lastOf(db, "up"),
        lastOf(db, "release"),
      ]);
      return c.json({ supervisor: await supervisor(db), last: { runner, pull, up, release } } satisfies OpsState);
    });
}

// The API stamps the time with its own clock, as it does for the report of the runner.
export function supervisorRoutes(db: Api) {
  return new Hono().put("/", async (c) => {
    const { pid } = await readBody(c, PutSupervisor);
    const row = { pid, reportedAt: now() };
    await db.write((tx) =>
      tx
        .insert(supervisorReport)
        .values({ id: 1, ...row })
        .onConflictDoUpdate({ target: supervisorReport.id, set: row }),
    );
    return c.json(row satisfies SupervisorReport);
  });
}
