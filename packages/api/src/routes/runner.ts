import { Hono } from "hono";
import { type RunnerReport, type RunnerState, ReportRunner } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { runnerReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last report of the state of the claim of the runner. A new report replaces it.
export function runnerRoutes(db: Api) {
  const state = async (): Promise<RunnerState> => {
    const row = await first(db.select().from(runnerReport).limit(1));
    if (!row) return { report: null };
    const { claimStopReason: reason, claimStopSince: since, claimRetryAt: retryAt, reportedAt } = row;
    const claimStop = reason !== null && since !== null && retryAt !== null ? { reason, since, retryAt } : null;
    return { report: { claimStop, reportedAt } satisfies RunnerReport };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the report of the checkout.
      .put("/", async (c) => {
        const { claimStop } = await readBody(c, ReportRunner);
        const row = {
          claimStopReason: claimStop?.reason ?? null,
          claimStopSince: claimStop?.since ?? null,
          claimRetryAt: claimStop?.retryAt ?? null,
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
  );
}
