import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CANCELED_BY_OVERSEER, CANCELED_BY_USER, METRICS_DEFAULT_DAYS, MetricsQuery, type MetricsPr, type MetricsRun, type RunKind } from "@watchtower/contract";
import type { Api } from "../db/index.ts";
import { bundleVersions, runs, watches } from "../db/schema.ts";
import { validate } from "../http.ts";
import { TURN_REASONS } from "./feed.ts";
import { runUsageSums, toUsage } from "./usage.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
// The earliest default from. The store does not take a time before the year 1.
const EARLIEST = Date.parse("0001-01-01T00:00:00.000Z");

// The end of a run: its statusAt when it is done or failed.
const endOf = (status: string, statusAt: string) => (status === "done" || status === "failed" ? statusAt : null);

const gap = (from: string | null, to: string | null) => (from === null || to === null ? null : Date.parse(to) - Date.parse(from));

export function metricsRoutes(db: Api) {
  // The watches of the team with a prMergedAt in the range, newest merge first, each with all its runs other than chat
  // and other than a canceled run (isCanceled), oldest first. A new PR clears prMergedAt, so a watch whose PR is not
  // merged is not in the list.
  return new Hono().get("/prs", async (c) => {
    const query = validate(MetricsQuery, c.req.query());
    const to = query.to ?? new Date().toISOString();
    const from = query.from ?? new Date(Math.max(EARLIEST, Date.parse(to) - METRICS_DEFAULT_DAYS * DAY_MS)).toISOString();
    const merged = await db
      .select({
        watchId: watches.id,
        issue: watches.issue,
        prUrl: watches.prUrl,
        createdAt: watches.createdAt,
        prOpenedAt: watches.prOpenedAt,
        mergedAt: watches.prMergedAt,
      })
      .from(watches)
      .where(
        and(
          eq(watches.team, query.team),
          isNotNull(watches.prUrl),
          isNotNull(watches.prMergedAt),
          gte(watches.prMergedAt, from),
          lte(watches.prMergedAt, to),
        ),
      )
      .orderBy(desc(watches.prMergedAt), desc(watches.seq));
    if (merged.length === 0) return c.json([] satisfies MetricsPr[]);

    // The rule of the feed: the runner gave a turn wakeup to the agent after the claim and before the end. A run that
    // has not ended has no end to check.
    const resumed = sql<boolean>`(${runs.claimedAt} is not null and exists (
      select 1 from wakeups k where k.run_id = ${runs.id} and k.reason in (${sql.raw(TURN_REASONS)}) and k.acked_at is not null
        and k.delivered and k.created_at > ${runs.claimedAt}
        and (${runs.status} not in ('done', 'failed') or k.created_at <= ${runs.statusAt})
    ))`.mapWith(Boolean);
    const usage = runUsageSums(db);
    const rows = await db
      .select({
        id: runs.id,
        watchId: runs.watchId,
        kind: runs.kind,
        status: runs.status,
        error: runs.error,
        createdAt: runs.createdAt,
        claimedAt: runs.claimedAt,
        statusAt: runs.statusAt,
        resumed,
        bundle: bundleVersions.bundle,
        number: bundleVersions.number,
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          costUsd: usage.costUsd,
          queries: usage.queries,
        },
      })
      .from(runs)
      .leftJoin(bundleVersions, eq(bundleVersions.id, runs.bundleVersionId))
      .leftJoinLateral(usage, sql`true`)
      .where(
        and(
          inArray(
            runs.watchId,
            merged.map((w) => w.watchId),
          ),
          isNotNull(runs.kind),
          ne(runs.kind, "chat"),
          // A canceled run did no work: it is not a run of the metrics and not a failed run (WT-925).
          or(isNull(runs.stoppedAt), isNull(runs.error), notInArray(runs.error, [CANCELED_BY_USER, CANCELED_BY_OVERSEER])),
        ),
      )
      .orderBy(asc(runs.createdAt), asc(runs.seq));

    const byWatch = new Map<string, MetricsRun[]>();
    for (const r of rows) {
      const endedAt = endOf(r.status, r.statusAt);
      const run: MetricsRun = {
        id: r.id,
        kind: r.kind as RunKind,
        status: r.status,
        error: r.error,
        createdAt: r.createdAt,
        claimedAt: r.claimedAt,
        endedAt,
        slotWaitMs: gap(r.createdAt, r.claimedAt),
        spanMs: gap(r.claimedAt, endedAt),
        resumed: r.resumed,
        bundleVersion: r.bundle !== null && r.number !== null ? { bundle: r.bundle, number: r.number } : null,
        usage: toUsage(r.usage),
      };
      const list = byWatch.get(r.watchId!) ?? [];
      list.push(run);
      byWatch.set(r.watchId!, list);
    }
    // The where of the watches keeps only the rows with a PR and a merge.
    const list = merged.map((w) => ({
      watchId: w.watchId,
      issue: w.issue,
      prUrl: w.prUrl!,
      createdAt: w.createdAt,
      prOpenedAt: w.prOpenedAt,
      mergedAt: w.mergedAt!,
      runs: byWatch.get(w.watchId) ?? [],
    }));
    return c.json(list satisfies MetricsPr[]);
  });
}
