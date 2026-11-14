import { and, desc, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { CreateUsage, UsagePr, UsageTotals } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { runs, runUsage, watches } from "../db/schema.ts";

const total = (column: AnyPgColumn, alias: string) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number).as(alias);

// The sums of the usage rows. queries: the number of keys of each run. Each sum has an alias, so a subquery can
// select it.
export const usageSums = {
  inputTokens: total(runUsage.inputTokens, "input_tokens"),
  outputTokens: total(runUsage.outputTokens, "output_tokens"),
  cacheReadTokens: total(runUsage.cacheReadTokens, "cache_read_tokens"),
  cacheCreationTokens: total(runUsage.cacheCreationTokens, "cache_creation_tokens"),
  costUsd: total(runUsage.costUsd, "cost_usd"),
  queries: sql<number>`count(distinct (${runUsage.runId}, ${runUsage.key}))`.mapWith(Number).as("queries"),
};

// The totals of the rows, or null when no row counts.
export const toUsage = (sums: UsageTotals | null): UsageTotals | null => (sums && sums.queries > 0 ? sums : null);

// The usage rows of a run in each select of runs: a lateral join gives one row of sums for each run.
export const runUsageSums = (store: Reader) =>
  store
    .select(usageSums)
    .from(runUsage)
    .where(eq(runUsage.runId, runs.id))
    .as("usage");

export async function runUsageTotals(store: Reader, runId: string): Promise<UsageTotals | null> {
  return toUsage((await first(store.select(usageSums).from(runUsage).where(eq(runUsage.runId, runId)))) ?? null);
}

// The totals of all the runs of the watch, or null when no run of the watch has a row.
export async function watchUsageTotals(store: Reader, watchId: string): Promise<UsageTotals | null> {
  const row = await first(
    store.select(usageSums).from(runUsage).innerJoin(runs, eq(runs.id, runUsage.runId)).where(eq(runs.watchId, watchId)),
  );
  return toUsage(row ?? null);
}

// The tolerance of the cost compare: a sum of doubles can be a little above the total of the SDK.
const COST_EPSILON = 1e-9;

// Stores the usage of one query of the run: one row for each model. False when the run already has the key: a retry
// adds no row, also when its models differ. The run exists: the caller read it.
// The body has the totals of the SDK session (CreateUsage), so each row gets the difference to the sums of the rows
// of the same run, session and model. A reset: a /clear starts the totals of the session again, and the result of a
// crash can have zeros. When one field of a model is below its sum, the model had a reset: its row gets the values
// of the body for all the fields, not a difference. The rule is per model, so the other models of the query keep
// their differences.
export async function insertUsage(tx: Store, runId: string, input: CreateUsage): Promise<boolean> {
  const known = await first(
    tx.select({ key: runUsage.key }).from(runUsage).where(and(eq(runUsage.runId, runId), eq(runUsage.key, input.key))).limit(1),
  );
  if (known) return false;
  const stored = await tx
    .select({
      model: runUsage.model,
      inputTokens: usageSums.inputTokens,
      outputTokens: usageSums.outputTokens,
      cacheReadTokens: usageSums.cacheReadTokens,
      cacheCreationTokens: usageSums.cacheCreationTokens,
      costUsd: usageSums.costUsd,
    })
    .from(runUsage)
    .where(and(eq(runUsage.runId, runId), eq(runUsage.sessionId, input.sessionId)))
    .groupBy(runUsage.model);
  const before = new Map(stored.map((row) => [row.model, row]));
  await tx.insert(runUsage).values(
    Object.entries(input.models).map(([model, m]) => {
      const now = {
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadInputTokens,
        cacheCreationTokens: m.cacheCreationInputTokens,
        costUsd: m.costUsd,
      };
      const sums = before.get(model);
      const whole =
        !sums ||
        now.inputTokens < sums.inputTokens ||
        now.outputTokens < sums.outputTokens ||
        now.cacheReadTokens < sums.cacheReadTokens ||
        now.cacheCreationTokens < sums.cacheCreationTokens ||
        now.costUsd < sums.costUsd - COST_EPSILON;
      const values = whole
        ? now
        : {
            inputTokens: now.inputTokens - sums.inputTokens,
            outputTokens: now.outputTokens - sums.outputTokens,
            cacheReadTokens: now.cacheReadTokens - sums.cacheReadTokens,
            cacheCreationTokens: now.cacheCreationTokens - sums.cacheCreationTokens,
            costUsd: Math.max(0, now.costUsd - sums.costUsd),
          };
      return { runId, key: input.key, sessionId: input.sessionId, model, source: input.source, ...values, costBasis: m.costBasis, at: input.at };
    }),
  );
  return true;
}

export function usageRoutes(db: Api) {
  // The watches with a merged PR, newest merge first, each with the totals of all its runs. Zeros for a watch whose
  // runs have no row.
  return new Hono().get("/prs", async (c) => {
    const byWatch = db
      .select({ watchId: sql<string>`${runs.watchId}`.as("watch_id"), ...usageSums })
      .from(runUsage)
      .innerJoin(runs, eq(runs.id, runUsage.runId))
      .groupBy(runs.watchId)
      .as("usage");
    const zero = (column: SQL.Aliased<number>) => sql<number>`coalesce(${column}, 0)`.mapWith(Number);
    const rows = await db
      .select({
        watchId: watches.id,
        issue: watches.issue,
        prUrl: watches.prUrl,
        mergedAt: watches.prMergedAt,
        inputTokens: zero(byWatch.inputTokens),
        outputTokens: zero(byWatch.outputTokens),
        cacheReadTokens: zero(byWatch.cacheReadTokens),
        cacheCreationTokens: zero(byWatch.cacheCreationTokens),
        costUsd: zero(byWatch.costUsd),
        queries: zero(byWatch.queries),
      })
      .from(watches)
      .leftJoin(byWatch, eq(byWatch.watchId, watches.id))
      .where(and(isNotNull(watches.prMergedAt), isNotNull(watches.prUrl)))
      .orderBy(desc(watches.prMergedAt), desc(watches.seq));
    // The where above keeps only the rows with a PR and a merge.
    const list = rows.map(({ watchId, issue, prUrl, mergedAt, ...usage }) => ({ watchId, issue, prUrl: prUrl!, mergedAt: mergedAt!, usage }));
    return c.json(list satisfies UsagePr[]);
  });
}
