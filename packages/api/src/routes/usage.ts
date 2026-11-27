import { and, desc, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type CreateUsage, MAX_USAGE_TOKENS, TeamFilter, type UsagePr, type UsageTotals } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { runs, runUsage, watches } from "../db/schema.ts";
import { teamQuery, validate } from "../http.ts";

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

const clamp = (n: number) => Math.min(n, MAX_USAGE_TOKENS);

// Stores the usage of one query of the run: one row for each model. False when the run already has the key: a retry
// adds no row, also when its models differ. The run exists: the caller read it.
//
// Each row keeps the session totals of the body. The baseline is the newest body (by at, then seq) of the same run and
// session that is not late: a new model starts at zero. A resume continues from the totals that the transcript saved.
// A reset (a /clear, a crash with zeroed usage, or a resume with no saved totals) sets all the models back, so when one
// field of one model is below its baseline, or a model of the baseline is not in the body, all the rows take the body
// as is. Else each row gets the difference.
//
// A late body (at before the baseline, or the same at and a reset) stores zeros and is not a baseline. insertUsage
// clamps each token field of a row to MAX_USAGE_TOKENS. The session fields keep the body.
export async function insertUsage(tx: Store, runId: string, input: CreateUsage): Promise<boolean> {
  const known = await first(
    tx.select({ key: runUsage.key }).from(runUsage).where(and(eq(runUsage.runId, runId), eq(runUsage.key, input.key))).limit(1),
  );
  if (known) return false;
  const session = and(eq(runUsage.runId, runId), eq(runUsage.sessionId, input.sessionId));
  const newest = await first(
    tx
      .select({ key: runUsage.key, at: runUsage.at })
      .from(runUsage)
      .where(and(session, eq(runUsage.late, false)))
      .orderBy(desc(runUsage.at), desc(runUsage.seq))
      .limit(1),
  );
  const baseline = newest
    ? await tx
        .select({
          model: runUsage.model,
          inputTokens: runUsage.sessionInputTokens,
          outputTokens: runUsage.sessionOutputTokens,
          cacheReadTokens: runUsage.sessionCacheReadTokens,
          cacheCreationTokens: runUsage.sessionCacheCreationTokens,
          costUsd: runUsage.sessionCostUsd,
        })
        .from(runUsage)
        .where(and(session, eq(runUsage.key, newest.key)))
    : [];
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };
  const before = new Map(baseline.map(({ model, ...totals }) => [model, totals]));
  const bodies = Object.entries(input.models).map(([model, m]) => {
    const now = {
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadInputTokens,
      cacheCreationTokens: m.cacheCreationInputTokens,
      costUsd: m.costUsd,
    };
    return { model, m, now, last: before.get(model) ?? zero };
  });
  const reset =
    [...before.keys()].some((model) => !Object.hasOwn(input.models, model)) ||
    bodies.some(
      ({ now, last }) =>
        now.inputTokens < last.inputTokens ||
        now.outputTokens < last.outputTokens ||
        now.cacheReadTokens < last.cacheReadTokens ||
        now.cacheCreationTokens < last.cacheCreationTokens ||
        now.costUsd < last.costUsd,
    );
  const gap = newest ? Date.parse(input.at) - Date.parse(newest.at) : 1;
  const late = gap < 0 || (gap === 0 && reset);
  await tx.insert(runUsage).values(
    bodies.map(({ model, m, now, last }) => {
      const values = late
        ? zero
        : reset
          ? now
          : {
              inputTokens: now.inputTokens - last.inputTokens,
              outputTokens: now.outputTokens - last.outputTokens,
              cacheReadTokens: now.cacheReadTokens - last.cacheReadTokens,
              cacheCreationTokens: now.cacheCreationTokens - last.cacheCreationTokens,
              costUsd: now.costUsd - last.costUsd,
            };
      return {
        runId,
        key: input.key,
        sessionId: input.sessionId,
        model,
        source: input.source,
        inputTokens: clamp(values.inputTokens),
        outputTokens: clamp(values.outputTokens),
        cacheReadTokens: clamp(values.cacheReadTokens),
        cacheCreationTokens: clamp(values.cacheCreationTokens),
        costUsd: values.costUsd,
        costBasis: m.costBasis,
        at: input.at,
        sessionInputTokens: now.inputTokens,
        sessionOutputTokens: now.outputTokens,
        sessionCacheReadTokens: now.cacheReadTokens,
        sessionCacheCreationTokens: now.cacheCreationTokens,
        sessionCostUsd: now.costUsd,
        late,
      };
    }),
  );
  return true;
}

export function usageRoutes(db: Api) {
  // The watches with a merged PR, newest merge first, each with the totals of all its runs. Zeros for a watch whose
  // runs have no row. With team: only the watches of the team.
  return new Hono().get("/prs", async (c) => {
    const { team } = validate(TeamFilter, teamQuery(c));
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
      .where(and(isNotNull(watches.prMergedAt), isNotNull(watches.prUrl), team ? eq(watches.team, team) : undefined))
      .orderBy(desc(watches.prMergedAt), desc(watches.seq));
    // The where above keeps only the rows with a PR and a merge.
    const list = rows.map(({ watchId, issue, prUrl, mergedAt, ...usage }) => ({ watchId, issue, prUrl: prUrl!, mergedAt: mergedAt!, usage }));
    return c.json(list satisfies UsagePr[]);
  });
}
