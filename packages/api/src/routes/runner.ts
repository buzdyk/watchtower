import { Hono } from "hono";
import { sql } from "drizzle-orm";
import {
  LEASE_TTL_MS,
  ReleaseLease,
  type RunnerLease,
  type RunnerReport,
  type RunnerState,
  ReportRunner,
  TakeLease,
} from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { runnerReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last report of the state of the claim of the runner, and of its pause at a usage limit. A new report
// replaces it.
// The runner lease is on the same row: one runner process works at a time (WT-436).
export function runnerRoutes(db: Api) {
  const state = async (): Promise<RunnerState> => {
    const row = await first(db.select().from(runnerReport).limit(1));
    // A lease with no expiry is not a lease that a runner holds: the next take gets it.
    const lease = row?.leaseRunner && row.leasePid !== null && row.leaseExpiresAt ? leaseOf(row) : null;
    // A row that only the lease made has no report.
    if (!row?.reportedAt) return { report: null, lease };
    const { claimStopReason: reason, claimStopSince: since, claimRetryAt: retryAt, reportedAt } = row;
    const claimStop = reason !== null && since !== null && retryAt !== null ? { reason, since, retryAt } : null;
    const { usageLimitSince, usageLimitResetsAt: resetsAt, usageLimitType: limit } = row;
    const usageLimit =
      usageLimitSince !== null && resetsAt !== null ? { since: usageLimitSince, resetsAt, limit } : null;
    return { report: { claimStop, usageLimit, reportedAt } satisfies RunnerReport, lease };
  };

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

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the report of the checkout.
      .put("/", async (c) => {
        const { claimStop, usageLimit } = await readBody(c, ReportRunner);
        const row = {
          claimStopReason: claimStop?.reason ?? null,
          claimStopSince: claimStop?.since ?? null,
          claimRetryAt: claimStop?.retryAt ?? null,
          usageLimitSince: usageLimit?.since ?? null,
          usageLimitResetsAt: usageLimit?.resetsAt ?? null,
          usageLimitType: usageLimit?.limit ?? null,
          reportedAt: now(),
        };
        await db.write((tx) =>
          tx
            .insert(runnerReport)
            .values({ id: 1, ...row })
            .onConflictDoUpdate({ target: runnerReport.id, set: row }),
        );
        return c.json(await state());
      })
      .get("/", async (c) => c.json(await state()))
      // One conditional upsert: the caller takes the lease when no runner holds it, when it expired or has no
      // expiry, or when the caller holds it. Else the update changes no row, and the API answers 409 with the holder. The
      // upsert and the read of the holder run in one write (ADR 0014), so two takes run one at a time, and the
      // condition of the second sees the lease of the first.
      // Each take writes the runner_report row, so the trigger notifies runner_report at each renew (each
      // LEASE_RENEW_MS of the runner). Each web client then reads GET /runner again, and that read is small.
      // A runner that waits for the lease wakes on the same notify, so it takes a released lease at once.
      .put("/lease", async (c) => {
        const { runner, pid } = await readBody(c, TakeLease);
        // The lease can expire between the upsert and the check of the holder. Then the take runs again.
        for (;;) {
          const at = new Date();
          const set = { leaseRunner: runner, leasePid: pid, leaseExpiresAt: new Date(at.getTime() + LEASE_TTL_MS).toISOString() };
          const { taken, holder } = await db.write(async (tx) => {
            const taken = await first(
              tx
                .insert(runnerReport)
                .values({ id: 1, ...set })
                .onConflictDoUpdate({
                  target: runnerReport.id,
                  set,
                  setWhere: sql`${runnerReport.leaseRunner} is null or ${runnerReport.leaseExpiresAt} is null or ${runnerReport.leaseExpiresAt} <= ${at.toISOString()} or ${runnerReport.leaseRunner} = ${runner}`,
                })
                .returning(leaseColumns),
            );
            if (taken) return { taken, holder: undefined };
            return { taken, holder: await first(tx.select(leaseColumns).from(runnerReport).limit(1)) };
          });
          if (taken) return c.json(leaseOf(taken));
          if (holder?.leaseRunner && Date.parse(holder.leaseExpiresAt!) > Date.now()) return c.json(leaseOf(holder), 409);
        }
      })
      // Removes the lease only when the caller holds it, so that a runner that lost the lease does not
      // remove the lease of the next one.
      .delete("/lease", async (c) => {
        const { runner } = await readBody(c, ReleaseLease);
        await db.write((tx) =>
          tx
            .update(runnerReport)
            .set({ leaseRunner: null, leasePid: null, leaseExpiresAt: null })
            .where(sql`${runnerReport.leaseRunner} = ${runner}`),
        );
        return c.body(null, 204);
      })
  );
}
