import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  type OpsAction,
  type OpsState,
  PutSupervisor,
  type Run,
  StartOps,
  SUPERVISOR_STALE_MS,
  type SupervisorReport,
  type Team,
} from "@watchtower/contract";
import { type Api, first, type Reader } from "../db/index.ts";
import { fields, runs, supervisorReport, watchFields, watches } from "../db/schema.ts";
import { HttpError, now, readBody, teamOf, tokenTeamOf } from "../http.ts";
import { addRelease } from "./releases.ts";
import { activeOpsRun, ofTeam, selectRuns, toRun } from "../store/runs.ts";

// The newest ops run of the team for the action, or null.
const lastOf = async (store: Reader, team: Team, action: OpsAction): Promise<Run | null> => {
  const row = await first(
    selectRuns(store)
      .where(and(eq(runs.kind, "ops"), eq(runs.opsAction, action), ofTeam(team)))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
  return row ? toRun(row, null) : null;
};

const supervisor = async (store: Reader, team: Team): Promise<SupervisorReport | null> =>
  (await first(
    store
      .select({ pid: supervisorReport.pid, reportedAt: supervisorReport.reportedAt })
      .from(supervisorReport)
      .where(eq(supervisorReport.team, team))
      .limit(1),
  )) ?? null;

const badOps = (path: string, error: string) => new HttpError(400, { error, issues: [{ path, message: error }] });

// Throws 400 when the team cannot run the action (ADR 0033). pull and up act on the stack of Watch Tower, so they are
// only of WT. A team other than WT can run runner and release, with a current supervisor report of the team, with the
// limit of the web app: only a supervisor claims an ops run, so an ops run of a team with no supervisor stays queued.
async function requireOpsTeam(store: Reader, team: Team, action: OpsAction) {
  if (team === "WT") return;
  if (action === "pull" || action === "up") throw badOps("action", `${action} is only of team WT`);
  const report = await supervisor(store, team);
  if (!report || Date.parse(now()) - Date.parse(report.reportedAt) > SUPERVISOR_STALE_MS)
    throw badOps("team", `team ${team} has no current supervisor report`);
}

// The ops actions (ADR 0017, ADR 0023). Each press of a button makes an ops run in a new watch without an issue. Only the
// supervisor of its team claims it. At most one ops run of each team is active at a time (ADR 0033).
export function opsRoutes(db: Api) {
  return new Hono()
    // The check and the inserts run in one write (ADR 0014), so two presses run one at a time, and the check of
    // the second sees the run of the first. 409 with the active ops run of the team. A release run gets its release of
    // the team in the same write. The ops watch gets the team of the ops run.
    .post("/", async (c) => {
      const { action, team: asked } = await readBody(c, StartOps);
      const team = tokenTeamOf(c, asked);
      const result = await db.write(async (tx) => {
        await requireOpsTeam(tx, team, action);
        const busy = await activeOpsRun(tx, team);
        if (busy) return { run: busy, started: false };
        const at = now();
        const [watch] = await tx.insert(watches).values({ id: randomUUID(), issue: null, team, createdAt: at, startedBy: "user" }).returning(watchFields);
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
            statusAt: at,
          })
          .returning(fields(runs));
        if (action === "release") await addRelease(tx, row!.id, team, at);
        // A new run has no stack report, no bundle version and no settings version.
        return { run: toRun({ run: row!, stack: null, version: null, settings: null, usage: null }, null), started: true };
      });
      return c.json(result.run satisfies Run, result.started ? 201 : 409);
    })
    // The supervisor report of the team, and the newest ops run of the team for each action.
    .get("/", async (c) => {
      const team = teamOf(c);
      const [runner, pull, up, release] = await Promise.all([
        lastOf(db, team, "runner"),
        lastOf(db, team, "pull"),
        lastOf(db, team, "up"),
        lastOf(db, team, "release"),
      ]);
      return c.json({ supervisor: await supervisor(db, team), last: { runner, pull, up, release } } satisfies OpsState);
    });
}

// The API stamps the time with its own clock, as it does for the report of the runner. A report of the team replaces
// only the report of that team.
export function supervisorRoutes(db: Api) {
  return new Hono().put("/", async (c) => {
    const team = teamOf(c);
    const { pid } = await readBody(c, PutSupervisor);
    const row = { pid, reportedAt: now() };
    await db.write((tx) =>
      tx
        .insert(supervisorReport)
        .values({ team, ...row })
        .onConflictDoUpdate({ target: supervisorReport.team, set: row }),
    );
    return c.json(row satisfies SupervisorReport);
  });
}
