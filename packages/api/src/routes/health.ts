import { Hono } from "hono";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { HEARTBEAT_GAP_MS, type Health, HealthQuery, RunKind } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { runnerLeaseLog, runnerReport, runs } from "../db/schema.ts";
import { pathTeamOf, validate } from "../http.ts";
import { activeCheckRun, ofTeam } from "../store/runs.ts";

const HOUR_MS = 60 * 60_000;
// The window of the restarts and the heartbeat gaps when the query gives no since.
const DEFAULT_WINDOW_MS = 24 * HOUR_MS;

const noRuns = (): Record<RunKind, number> =>
  Object.fromEntries(RunKind.options.map((kind) => [kind, 0])) as Record<RunKind, number>;

// The group key of an error text: the api replaces the UUIDs, the SHAs (7 to 64 hex characters with a digit) and the
// numbers with a placeholder, so that errors that differ only in them are one group.
export const errorGroup = (error: string) =>
  error
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, "<sha>")
    .replace(/\d+(\.\d+)?/g, "<n>");

// GET /teams/:team/health: the live state of the runner of the team. See Health.
export function healthRoutes(db: Api) {
  return new Hono().get("/:team/health", async (c) => {
    const team = pathTeamOf(c);
    const at = Date.now();
    const since = validate(HealthQuery, c.req.query()).since ?? new Date(at - DEFAULT_WINDOW_MS).toISOString();

    const row = await first(
      db
        .select({
          reportedAt: runnerReport.reportedAt,
          maxRuns: runnerReport.slotsMaxRuns,
          forced: runnerReport.slotsForced,
          heartbeatAt: runnerReport.heartbeatAt,
        })
        .from(runnerReport)
        .where(eq(runnerReport.team, team))
        .limit(1),
    );
    // A row that only the lease or a drain made is not a report, as in GET /runner.
    const report = row?.reportedAt ? row : undefined;

    const open = await db
      .select({ kind: runs.kind, status: runs.status, statusAt: runs.statusAt, heldBy: runs.heldBy, heldByPaths: runs.heldByPaths, forcedAt: runs.forcedAt })
      .from(runs)
      .where(and(inArray(runs.status, ["running", "queued"]), ofTeam(team)));
    const active = noRuns();
    const queued = noRuns();
    for (const run of open) if (run.kind) (run.status === "running" ? active : queued)[run.kind]++;
    // A queued check run waits for the active check run of the team (Run.waitsForCheck), so it is not free while one is active.
    const checkWaits = open.some((r) => r.kind === "check" && r.status === "queued") && (await activeCheckRun(db, team)) !== null;
    // The supervisor claims the ops runs (ofClaimer), so an ops run does not wait for a slot of the runner. A run
    // can go back to queued, so its wait starts at its statusAt.
    const free = open.filter(
      (r) => r.status === "queued" && r.kind !== "ops" && r.heldBy.length === 0 && (r.heldByPaths.length === 0 || r.forcedAt !== null) && !(checkWaits && r.kind === "check"),
    );
    const oldestQueuedAt = free.reduce<string | null>(
      (oldest, r) => (oldest === null || Date.parse(r.statusAt) < Date.parse(oldest) ? r.statusAt : oldest),
      null,
    );

    const failed = await db
      .select({ id: runs.id, error: runs.error })
      .from(runs)
      .where(and(eq(runs.status, "failed"), gte(runs.statusAt, new Date(at - HOUR_MS).toISOString()), ofTeam(team)))
      .orderBy(desc(runs.statusAt), desc(runs.seq));
    // The Map keeps the order of the first run of each group: the newest failure first.
    const groups = new Map<string, Health["failedLastHour"][number]>();
    for (const run of failed) {
      const error = errorGroup(run.error ?? "");
      const group = groups.get(error) ?? { error, count: 0, runIds: [] };
      group.count++;
      group.runIds.push(run.id);
      groups.set(error, group);
    }

    const log = await db
      .select({ at: runnerLeaseLog.at, runner: runnerLeaseLog.runner, pid: runnerLeaseLog.pid, restart: runnerLeaseLog.restart, gapFrom: runnerLeaseLog.gapFrom })
      .from(runnerLeaseLog)
      .where(and(eq(runnerLeaseLog.team, team), gte(runnerLeaseLog.at, since)))
      .orderBy(desc(runnerLeaseLog.at), desc(runnerLeaseLog.seq));

    // A runner that took the lease and stopped writes no gap row until the next take: its gap is open.
    const heartbeatAt = row?.heartbeatAt ?? null;
    const openGap = heartbeatAt !== null && at - Date.parse(heartbeatAt) > HEARTBEAT_GAP_MS ? [{ from: heartbeatAt, to: null }] : [];

    return c.json({
      slots: { maxRuns: report?.maxRuns ?? null, forced: report?.forced ?? null, active, queued, oldestQueuedAt },
      failedLastHour: [...groups.values()],
      restarts: log.filter((r) => r.restart).map(({ at, runner, pid }) => ({ at, runner, pid })),
      heartbeatGaps: [...openGap, ...log.flatMap((r) => (r.gapFrom === null ? [] : [{ from: r.gapFrom, to: r.at }]))],
    } satisfies Health);
  });
}
