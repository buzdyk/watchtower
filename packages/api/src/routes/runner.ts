import { Hono } from "hono";
import { and, asc, desc, eq, isNotNull, lt, type SQL, sql } from "drizzle-orm";
import {
  DRAIN_MS,
  EndDrainQuery,
  HEARTBEAT_GAP_MS,
  LEASE_TTL_MS,
  ReleaseLease,
  type RunnerDrain,
  type RunnerLease,
  type RunnerReport,
  type RunnerList,
  type RunnerState,
  ReportRunner,
  StartDrain,
  StopDrainQuery,
  TakeLease,
  type Team,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { runnerLeaseLog, runnerReport } from "../db/schema.ts";
import { HttpError, readBody, teamOf, teamQuery, validate } from "../http.ts";
import { ACTIVITY_RETENTION_DAYS, cutoff } from "./activity.ts";
import { activeOpsRun } from "../store/runs.ts";
import { requireTeamRow } from "./teams.ts";

type LeaseRow = { leaseRunner: string | null; leasePid: number | null; leaseExpiresAt: string | null };
const leaseOf = (row: LeaseRow): RunnerLease => ({
  runner: row.leaseRunner!,
  pid: row.leasePid!,
  expiresAt: row.leaseExpiresAt!,
});
const leaseColumns = {
  leaseRunner: runnerReport.leaseRunner,
  leasePid: runnerReport.leasePid,
  leaseExpiresAt: runnerReport.leaseExpiresAt,
};

// The drain record of the row, or null when the row has none or its until passed.
function drainOf(row: typeof runnerReport.$inferSelect | undefined): RunnerDrain | null {
  if (!row?.drainRunner || !row.drainSince || !row.drainUntil || Date.parse(row.drainUntil) <= Date.now()) return null;
  return { opsRunId: row.drainOpsRunId, runner: row.drainRunner, since: row.drainSince, until: row.drainUntil, stopAt: row.drainStopAt };
}

const noDrain = { drainOpsRunId: null, drainRunner: null, drainSince: null, drainUntil: null, drainStopAt: null };

// The state of the runner of the team from its row. No row: no report, no lease, no drain and no heartbeat.
function stateOf(team: Team, row: typeof runnerReport.$inferSelect | undefined): RunnerState {
  // A lease with no expiry is not a lease that a runner holds: the next take gets it.
  const lease = row?.leaseRunner && row.leasePid !== null && row.leaseExpiresAt ? leaseOf(row) : null;
  const drain = drainOf(row);
  const heartbeatAt = row?.heartbeatAt ?? null;
  // A row that only the lease or the drain made has no report.
  if (!row?.reportedAt) return { team, report: null, lease, drain, heartbeatAt };
  const { claimStopReason: reason, claimStopSince: since, claimRetryAt: retryAt, reportedAt, repo, contract, host } = row;
  const claimStop = reason !== null && since !== null && retryAt !== null ? { reason, since, retryAt } : null;
  const { usageLimitSince, usageLimitResetsAt: resetsAt, usageLimitType: limit } = row;
  const usageLimit = usageLimitSince !== null && resetsAt !== null ? { since: usageLimitSince, resetsAt, limit } : null;
  const { slotsMaxRuns: maxRuns, slotsActive: active, slotsForced: forced, slotsChats: chats } = row;
  const slots = maxRuns !== null && active !== null && forced !== null ? { maxRuns, active, forced, chats: chats ?? 0 } : null;
  // A code with both columns null reads as null: the code is unknown.
  const code = row.codeCommit !== null || row.codeDigest !== null ? { commit: row.codeCommit, digest: row.codeDigest } : null;
  const { openPrsCount, openPrsLimit } = row;
  const openPrs = openPrsCount !== null && openPrsLimit !== null ? { count: openPrsCount, limit: openPrsLimit } : null;
  // A stored row with no unmatchedPaths gets null, the default of the field.
  const targetRepo = row.targetRepo ? { ...row.targetRepo, unmatchedPaths: row.targetRepo.unmatchedPaths ?? null } : null;
  const linear = row.linear ?? null;
  const report = { claimStop, usageLimit, repo, contract, slots, host, code, openPrs, targetRepo, linear, reportedAt } satisfies RunnerReport;
  return { team, report, lease, drain, heartbeatAt };
}

// The lease log row for a take at at: a restart (the runner or pid differs from the last log row by seq, or from the
// lease of runner_report when the team has no log row), or a take more than HEARTBEAT_GAP_MS after the last heartbeat.
// Else null. It runs before the upsert, so it reads the heartbeat from before the take.
async function leaseLogRow(tx: Store, team: Team, { runner, pid }: TakeLease, at: Date) {
  const last = await first(
    tx
      .select({ runner: runnerLeaseLog.runner, pid: runnerLeaseLog.pid })
      .from(runnerLeaseLog)
      .where(eq(runnerLeaseLog.team, team))
      .orderBy(desc(runnerLeaseLog.seq))
      .limit(1),
  );
  const row = await first(
    tx
      .select({ heartbeatAt: runnerReport.heartbeatAt, ...leaseColumns })
      .from(runnerReport)
      .where(eq(runnerReport.team, team))
      .limit(1),
  );
  const before = last ?? { runner: row?.leaseRunner ?? null, pid: row?.leasePid ?? null };
  const restart = before.runner !== runner || before.pid !== pid;
  const heartbeatAt = row?.heartbeatAt ?? null;
  const gapFrom = heartbeatAt !== null && at.getTime() - Date.parse(heartbeatAt) > HEARTBEAT_GAP_MS ? heartbeatAt : null;
  if (!restart && gapFrom === null) return null;
  return { team, at: at.toISOString(), runner, pid, restart, gapFrom };
}

// The team has a runner report. A row that only the lease made is not a report.
export const hasRunnerReport = async (store: Reader, team: Team) =>
  Boolean(
    await first(
      store
        .select({ team: runnerReport.team })
        .from(runnerReport)
        .where(and(eq(runnerReport.team, team), isNotNull(runnerReport.reportedAt)))
        .limit(1),
    ),
  );

// Throws 400 on path when the team is not WT and has no runner report: no runner works for it (ADR 0033). WT has
// a runner also before its first report.
export async function requireRunnerTeam(store: Reader, team: Team, path: string) {
  if (team === "WT" || (await hasRunnerReport(store, team))) return;
  const error = `team ${team} has no runner`;
  throw new HttpError(400, { error, issues: [{ path, message: error }] });
}

// Clears the drain record of the rows of where. Only a row with a record changes, so a write with no record sends no
// change event.
export const clearDrain = (tx: Store, where: SQL | undefined) =>
  tx.update(runnerReport).set(noDrain).where(and(where, isNotNull(runnerReport.drainRunner)));

// GET /runners: the runner of each team that has a runner report, in the order of team. The teams of the api are the
// rows of GET /teams (ADR 0033): a team with a row and no report is not in this list. A team with only a lease or a drain record is not in the list. A team token gets the whole
// state only of its team, and only the team key of the others: the runner offers them to record_extraction.
export function runnersRoutes(db: Api) {
  return new Hono().get("/", async (c) => {
    const token = c.get("tokenTeam");
    const rows = await db.select().from(runnerReport).where(isNotNull(runnerReport.reportedAt)).orderBy(asc(runnerReport.team));
    return c.json(rows.map((row) => (!token || row.team === token.team ? stateOf(row.team, row) : { team: row.team })) satisfies RunnerList);
  });
}

// The last report of the state of the claim of the runner of each team, and of its pause at a usage limit. A new
// report of the team replaces it.
// The runner lease of the team is on the same row: one runner process of each team works at a time (WT-436,
// ADR 0033).
// activityRetentionDays: a take that writes a row of runner_lease_log deletes the rows of the team that are older than
// this many days, in the same write, as insertActivity does for the activity. The row of the take is new, so it stays.
export type RunnerRouteOptions = {
  activityRetentionDays?: number;
};

export function runnerRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: RunnerRouteOptions = {}) {
  const state = async (team: Team): Promise<RunnerState> =>
    stateOf(team, await first(db.select().from(runnerReport).where(eq(runnerReport.team, team)).limit(1)));

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the report of the checkout. A team with no row of
      // the teams table gets 400: the runner does not make the team (requireTeamRow).
      // A report that names its runner is one conditional upsert with the condition of the take of the lease. The
      // upsert and the read of the holder run in one write (ADR 0014). When the upsert changes no row, the API answers
      // 409 with the holder. A report with no runner, from an older runner, has no check.
      .put("/", async (c) => {
        const team = teamOf(c);
        const { claimStop, usageLimit, repo, contract, slots, host, code, runner, openPrs, targetRepo, linear } = await readBody(c, ReportRunner);
        const row = {
          claimStopReason: claimStop?.reason ?? null,
          claimStopSince: claimStop?.since ?? null,
          claimRetryAt: claimStop?.retryAt ?? null,
          usageLimitSince: usageLimit?.since ?? null,
          usageLimitResetsAt: usageLimit?.resetsAt ?? null,
          usageLimitType: usageLimit?.limit ?? null,
          repo,
          contract,
          slotsMaxRuns: slots?.maxRuns ?? null,
          slotsActive: slots?.active ?? null,
          slotsForced: slots?.forced ?? null,
          slotsChats: slots?.chats ?? null,
          host,
          codeCommit: code?.commit ?? null,
          codeDigest: code?.digest ?? null,
          openPrsCount: openPrs?.count ?? null,
          openPrsLimit: openPrs?.limit ?? null,
          targetRepo,
          linear,
        };
        // The lease can expire between the upsert and the check of the holder. Then the report runs again.
        for (;;) {
          const at = new Date();
          const set = { ...row, reportedAt: at.toISOString() };
          const setWhere =
            runner === null
              ? undefined
              : sql`${runnerReport.leaseRunner} is null or ${runnerReport.leaseExpiresAt} is null or ${runnerReport.leaseExpiresAt} <= ${at.toISOString()} or ${runnerReport.leaseRunner} = ${runner}`;
          const { written, holder } = await db.write(async (tx) => {
            await requireTeamRow(tx, team);
            const written = await first(
              tx
                .insert(runnerReport)
                .values({ team, ...set })
                .onConflictDoUpdate({ target: runnerReport.team, set, setWhere })
                .returning({ team: runnerReport.team }),
            );
            if (written) return { written, holder: undefined };
            return {
              written,
              holder: await first(tx.select(leaseColumns).from(runnerReport).where(eq(runnerReport.team, team)).limit(1)),
            };
          });
          if (written) return c.json(await state(team));
          if (holder?.leaseRunner && Date.parse(holder.leaseExpiresAt!) > Date.now()) return c.json(leaseOf(holder), 409);
        }
      })
      .get("/", async (c) => c.json(await state(teamOf(c))))
      // One conditional upsert: the caller takes the lease when no runner holds it, when it expired or has no
      // expiry, or when the caller holds it. Else the update changes no row, and the API answers 409 with the holder. The
      // upsert and the read of the holder run in one write (ADR 0014), so two takes run one at a time, and the
      // condition of the second sees the lease of the first.
      // The lease of one team does not stop the take of the lease of another team.
      // Each take writes the runner_report row, so the trigger notifies runner_report at each renew (each
      // LEASE_RENEW_MS of the runner). Each web client then reads GET /runner again, and that read is small.
      // A runner that waits for the lease wakes on the same notify, so it takes a released lease at once.
      // A take that holds sets heartbeatAt to the time of the take: the renew of the lease is the heartbeat of the
      // runner. A 409 changes no column. A team with no row gets 400, as for the report.
      .put("/lease", async (c) => {
        const team = teamOf(c);
        const { runner, pid } = await readBody(c, TakeLease);
        // The lease can expire between the upsert and the check of the holder. Then the take runs again.
        for (;;) {
          const at = new Date();
          const set = {
            leaseRunner: runner,
            leasePid: pid,
            leaseExpiresAt: new Date(at.getTime() + LEASE_TTL_MS).toISOString(),
            heartbeatAt: at.toISOString(),
          };
          const { taken, holder } = await db.write(async (tx) => {
            await requireTeamRow(tx, team);
            // The log reads the heartbeat before the upsert, and writes only for a take that holds.
            const log = await leaseLogRow(tx, team, { runner, pid }, at);
            const taken = await first(
              tx
                .insert(runnerReport)
                .values({ team, ...set })
                .onConflictDoUpdate({
                  target: runnerReport.team,
                  set,
                  setWhere: sql`${runnerReport.leaseRunner} is null or ${runnerReport.leaseExpiresAt} is null or ${runnerReport.leaseExpiresAt} <= ${at.toISOString()} or ${runnerReport.leaseRunner} = ${runner}`,
                })
                .returning(leaseColumns),
            );
            if (taken) {
              if (log) {
                await tx.insert(runnerLeaseLog).values(log);
                await tx
                  .delete(runnerLeaseLog)
                  .where(and(eq(runnerLeaseLog.team, team), lt(runnerLeaseLog.at, cutoff(activityRetentionDays, at.getTime()))));
              }
              return { taken, holder: undefined };
            }
            return {
              taken,
              holder: await first(tx.select(leaseColumns).from(runnerReport).where(eq(runnerReport.team, team)).limit(1)),
            };
          });
          if (taken) return c.json(leaseOf(taken));
          if (holder?.leaseRunner && Date.parse(holder.leaseExpiresAt!) > Date.now()) return c.json(leaseOf(holder), 409);
        }
      })
      // Removes the lease only when the caller holds it, so that a runner that lost the lease does not
      // remove the lease of the next one.
      .delete("/lease", async (c) => {
        const team = teamOf(c);
        const { runner } = await readBody(c, ReleaseLease);
        await db.write((tx) =>
          tx
            .update(runnerReport)
            .set({ leaseRunner: null, leasePid: null, leaseExpiresAt: null })
            .where(and(eq(runnerReport.team, team), eq(runnerReport.leaseRunner, runner))),
        );
        return c.body(null, 204);
      })
      // The drain record of the team (WT-818). It replaces the current record. The API sets since with its own clock.
      // A record with an ops run names the active ops run of the team, so that the write that ends that run clears it
      // (endOpsWatch). Each write changes the runner_report row, so the trigger notifies runner_report.
      .put("/drain", async (c) => {
        const team = teamOf(c);
        const { opsRunId, runner } = await readBody(c, StartDrain);
        const drain = await db.write(async (tx) => {
          if (opsRunId !== null && (await activeOpsRun(tx, team))?.id !== opsRunId) {
            const error = `run ${opsRunId} is not the active ops run of team ${team}`;
            throw new HttpError(400, { error, issues: [{ path: "opsRunId", message: error }] });
          }
          const at = new Date();
          const since = at.toISOString();
          const until = new Date(at.getTime() + DRAIN_MS).toISOString();
          const set = { drainOpsRunId: opsRunId, drainRunner: runner, drainSince: since, drainUntil: until, drainStopAt: null };
          await tx.insert(runnerReport).values({ team, ...set }).onConflictDoUpdate({ target: runnerReport.team, set });
          return { opsRunId, runner, since, until, stopAt: null } satisfies RunnerDrain;
        });
        return c.json(drain);
      })
      // Removes the drain record of the team. With since, only the record with that since goes, so that a late end of
      // an older drain does not remove the record of a newer drain. With no since, any record goes. 200 with the record
      // that goes, also after its until: its stopAt tells the drain that a person stopped it (WT-997). The read and the
      // removal are in one write, and each write takes the write lock, so a stop comes before both or gets 404. 204
      // when no record goes: then the write changes no row and sends no event.
      .delete("/drain", async (c) => {
        const { team, since } = validate(EndDrainQuery, teamQuery(c));
        const ofSince = since === undefined ? undefined : eq(runnerReport.drainSince, since);
        const removed = await db.write(async (tx) => {
          const where = and(eq(runnerReport.team, team), ofSince, isNotNull(runnerReport.drainRunner));
          const row = await first(tx.select().from(runnerReport).where(where).limit(1));
          if (!row?.drainRunner || !row.drainSince || !row.drainUntil) return null;
          await clearDrain(tx, where);
          return { opsRunId: row.drainOpsRunId, runner: row.drainRunner, since: row.drainSince, until: row.drainUntil, stopAt: row.drainStopAt } satisfies RunnerDrain;
        });
        return removed ? c.json(removed) : c.body(null, 204);
      })
      // Stops the drain record of the team with that since (WT-997): sets its stopAt by the clock of the API. The drain
      // of the ops run of the record reads it, removes the record and skips the restart. 404 when the team has no
      // record with that since, also after its until. 409 when the record has no ops run: a drain of make runner or make
      // up in a console reads no stop. A second stop keeps the first stopAt.
      .post("/drain/stop", async (c) => {
        const { team, since } = validate(StopDrainQuery, teamQuery(c));
        const drain = await db.write(async (tx) => {
          const row = await first(tx.select().from(runnerReport).where(eq(runnerReport.team, team)).limit(1));
          const current = drainOf(row);
          if (!current || Date.parse(current.since) !== Date.parse(since)) throw new HttpError(404, { error: `team ${team} has no drain record with since ${since}` });
          if (current.opsRunId === null) throw new HttpError(409, { error: "the drain record has no ops run: only a drain of an op can stop" });
          if (current.stopAt !== null) return current;
          const stopAt = new Date().toISOString();
          await tx.update(runnerReport).set({ drainStopAt: stopAt }).where(and(eq(runnerReport.team, team), eq(runnerReport.drainSince, since)));
          return { ...current, stopAt } satisfies RunnerDrain;
        });
        return c.json(drain);
      })
  );
}
