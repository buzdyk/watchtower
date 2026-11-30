import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  CANCELED_BY_OVERSEER,
  CANCELED_BY_USER,
  type ExtractionAction,
  type HandoffOutcome,
  type HandoffShape,
  type JevAgreement,
  type JevExtractionRow,
  type JevHandoffRow,
  METRICS_DEFAULT_DAYS,
  MetricsQuery,
  type MetricsPr,
  type MetricsRework,
  type MetricsRun,
  ModelKind,
  type RunKind,
  StoredTeamSettingsObject,
} from "@watchtower/contract";
import type { Api, Reader } from "../db/index.ts";
import {
  bundleVersions,
  extractionHints,
  extractions,
  findings,
  questions,
  reviews,
  runs,
  runUsage,
  teamSettingsVersions,
  wakeups,
  watches,
} from "../db/schema.ts";
import { teamQuery, validate } from "../http.ts";
import { TURN_REASONS } from "./feed.ts";
import { turnsOf } from "./turns.ts";
import { runUsageSums, toUsage } from "./usage.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
// The earliest default from. The store does not take a time before the year 1.
const EARLIEST = Date.parse("0001-01-01T00:00:00.000Z");

// The end of a run: its statusAt when it is done or failed.
const endOf = (status: string, statusAt: string) => (status === "done" || status === "failed" ? statusAt : null);

// The runModels of a stored settings version, read as GET /teams/:team/settings reads them (ADR 0036, Read).
const runModelsOf = (settings: unknown) => StoredTeamSettingsObject.shape.runModels.parse((settings as { runModels?: unknown } | null)?.runModels);

const gap = (from: string | null, to: string | null) => (from === null || to === null ? null : Date.parse(to) - Date.parse(from));

// The range of a query: to defaults to now, from to to - METRICS_DEFAULT_DAYS days, not before EARLIEST.
function rangeOf(query: { from?: string; to?: string }) {
  const to = query.to ?? new Date().toISOString();
  const from = query.from ?? new Date(Math.max(EARLIEST, Date.parse(to) - METRICS_DEFAULT_DAYS * DAY_MS)).toISOString();
  return { from, to };
}

// The Monday of the UTC week of the time, as YYYY-MM-DD.
export function weekOf(at: string): string {
  const day = new Date(at);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

// The action with the highest probability. On a tie, the first in the order of ExtractionAction.
const ACTIONS: ExtractionAction[] = ["file", "drop", "fix", "scope", "dev"];
export const topAction = (probabilities: Partial<Record<ExtractionAction, number>>): ExtractionAction =>
  ACTIONS.reduce((top, action) => ((probabilities[action] ?? 0) > (probabilities[top] ?? 0) ? action : top));

// The final action of a decided extraction: drop, fix, or for a filed one the start after the filing, else file.
const finalOf = (status: string, then: string | null): ExtractionAction =>
  status === "dropped" ? "drop" : status === "fixed" ? "fix" : then === "scope" || then === "dev" ? then : "file";

// Found: the slice grill of a full review found a blocker, the re-grills found a blocker, or the proof showed a defect.
// ADR 0031: a full run with a slice-grill blocker is the proxy for a blocker that a light review misses.
const outcomeOf = (o: HandoffOutcome) =>
  (o.sliceBlocking ?? 0) > 0 || o.regrillBlocking > 0 || o.proofDefects > 0 ? "found" : "clean";

// Counts the equal rows. The newest week first, then the other keys in the order of the row.
function countBy<T extends { week: string }>(rows: T[]): (T & { count: number })[] {
  const counts = new Map<string, T & { count: number }>();
  for (const row of rows) {
    const key = JSON.stringify(row);
    const seen = counts.get(key);
    if (seen) seen.count += 1;
    else counts.set(key, { ...row, count: 1 });
  }
  const keysOf = (row: T) => Object.entries(row).flatMap(([k, v]) => (k === "week" || k === "count" ? [] : [String(v)]));
  return [...counts.values()].sort((a, b) => {
    if (a.week !== b.week) return a.week < b.week ? 1 : -1;
    const [ka, kb] = [keysOf(a), keysOf(b)];
    const i = ka.findIndex((v, n) => v !== kb[n]);
    return i < 0 ? 0 : ka[i]! < kb[i]! ? -1 : 1;
  });
}

// The largest value of a Postgres integer, the type of reviews.pr.
const MAX_PR = 2147483647;

// The repo (owner/name, in lower case) and the number of a GitHub PR URL. Null for another URL, and for a number above
// MAX_PR: no review has that number, and Postgres does not accept it as an integer.
function prKey(prUrl: string): string | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(prUrl);
  if (!match || Number(match[2]) > MAX_PR) return null;
  return `${match[1]!.toLowerCase()}#${Number(match[2])}`;
}

const noRework = (): MetricsRework => ({
  rounds: 0,
  blockingFindings: 0,
  regrillBlocking: null,
  proofDefects: null,
  handoffRuns: 0,
  outcomes: 0,
  mergeRuns: 0,
  answerRuns: 0,
  handBacks: 0,
  extractions: { recorded: 0, filed: 0, dropped: 0, fixed: 0 },
  questions: 0,
  notTaken: { user: 0, overseer: 0 },
});

type ReworkRun = { watchId: string; kind: RunKind; handoffOutcome: HandoffOutcome | null; handedBack: boolean };

// The rework of each watch (MetricsRework), by watch id. The runs are the runs of the watches, other than chat.
async function reworkOf(db: Reader, watchList: { watchId: string; prUrl: string }[], runList: ReworkRun[]) {
  const ids = watchList.map((w) => w.watchId);
  const byWatch = new Map(ids.map((id) => [id, noRework()]));
  const at = (id: string) => byWatch.get(id)!;
  for (const r of runList) {
    const rework = at(r.watchId);
    if (r.kind === "merge") rework.mergeRuns++;
    if (r.kind === "answer") rework.answerRuns++;
    if (r.kind !== "handoff") continue;
    rework.handoffRuns++;
    if (r.handedBack) rework.handBacks++;
    // A handoff run with no outcome adds no count: a 0 would show a PR with no known count as clean.
    if (r.handoffOutcome === null) continue;
    rework.outcomes++;
    rework.regrillBlocking = (rework.regrillBlocking ?? 0) + r.handoffOutcome.regrillBlocking;
    rework.proofDefects = (rework.proofDefects ?? 0) + r.handoffOutcome.proofDefects;
  }

  // The rounds match the repo and the number of the PR, with no regard to letter case in the repo, as in GET /reviews.
  // So a round from before the current PR URL of the watch counts when it is on the same PR.
  const watchesOfPr = new Map<string, string[]>();
  for (const w of watchList) {
    const key = prKey(w.prUrl);
    if (key !== null) watchesOfPr.set(key, [...(watchesOfPr.get(key) ?? []), w.watchId]);
  }
  if (watchesOfPr.size > 0) {
    const pairs = [...watchesOfPr.keys()].map((key) => {
      const [repo, pr] = key.split("#");
      return sql`(${repo}, ${Number(pr)})`;
    });
    const rounds = await db
      .select({
        repo: reviews.repo,
        pr: reviews.pr,
        blocking: sql<number>`count(${findings.id}) filter (where ${findings.severity} = 'blocking')`.mapWith(Number),
      })
      .from(reviews)
      .leftJoin(findings, eq(findings.reviewId, reviews.id))
      .where(sql`(lower(${reviews.repo}), ${reviews.pr}) in (${sql.join(pairs, sql`, `)})`)
      .groupBy(reviews.id);
    for (const round of rounds) {
      for (const id of watchesOfPr.get(`${round.repo.toLowerCase()}#${round.pr}`) ?? []) {
        at(id).rounds++;
        at(id).blockingFindings += round.blocking;
      }
    }
  }

  const extractionRows = await db
    .select({ watchId: extractions.watchId, status: extractions.status, n: count() })
    .from(extractions)
    .where(inArray(extractions.watchId, ids))
    .groupBy(extractions.watchId, extractions.status);
  for (const e of extractionRows) {
    const counts = at(e.watchId!).extractions;
    counts.recorded += e.n;
    if (e.status === "filed" || e.status === "dropped" || e.status === "fixed") counts[e.status] += e.n;
  }

  // A row of record_decision is answered at its creation by the agent of the run: it is not a question.
  const questionRows = await db
    .select({
      watchId: runs.watchId,
      status: questions.status,
      recommendation: questions.recommendation,
      answerOptionKey: questions.answerOptionKey,
      answeredBy: questions.answeredBy,
    })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .where(and(inArray(runs.watchId, ids), sql`${questions.answeredBy} is distinct from 'agent'`));
  // An answer from watchtower closes the question of a failed run or of a closed chat: no person answered it, so it is a
  // question and it is not in notTaken.
  for (const q of questionRows) {
    const rework = at(q.watchId!);
    rework.questions++;
    if (q.status !== "answered" || q.answerOptionKey === q.recommendation) continue;
    if (q.answeredBy === "overseer") rework.notTaken.overseer++;
    else if (q.answeredBy === "user") rework.notTaken.user++;
  }
  return byWatch;
}

export function metricsRoutes(db: Api) {
  return new Hono()
    // The watches of the team with a prMergedAt in the range, newest merge first, each with all its runs other than chat
    // and other than a canceled run (isCanceled), oldest first. A new PR clears prMergedAt, so a watch whose PR is not
    // merged is not in the list. Each PR has its rework (reworkOf).
    .get("/prs", async (c) => {
      const query = validate(MetricsQuery, teamQuery(c));
      const { from, to } = rangeOf(query);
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
      // The distinct models of the usage rows of the run, in code point order. The select reads them with the sums, in
      // one snapshot.
      const usedModels = sql<string[]>`array(
        select distinct ${runUsage.model} collate "C" from ${runUsage} where ${runUsage.runId} = ${runs.id} order by 1
      )`;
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
          handoffOutcome: runs.handoffOutcome,
          handedBack: runs.handedBack,
          bundle: bundleVersions.bundle,
          number: bundleVersions.number,
          settingsTeam: teamSettingsVersions.team,
          settingsNumber: teamSettingsVersions.number,
          settings: teamSettingsVersions.settings,
          usedModels,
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
        .leftJoin(teamSettingsVersions, eq(teamSettingsVersions.id, runs.settingsVersionId))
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

      // The turn log. A run with no claim has no turn. A claimed run with no turn is from before the log: null.
      const turns = await turnsOf(
        db,
        rows.map((r) => r.id),
      );
      const byWatch = new Map<string, MetricsRun[]>();
      for (const r of rows) {
        const settingsVersion = r.settingsTeam !== null && r.settingsNumber !== null ? { team: r.settingsTeam, number: r.settingsNumber } : null;
        // A kind that is not a model kind (ops, review) does not read run_models, so it has no setting.
        const kind = ModelKind.safeParse(r.kind);
        const entry = settingsVersion && kind.success ? runModelsOf(r.settings)[kind.data] : undefined;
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
          settingsVersion,
          modelSetting: settingsVersion && kind.success ? { model: entry?.model ?? null, effort: entry?.effort ?? null } : null,
          usedModels: r.usedModels,
          usage: toUsage(r.usage),
          turns: turns.get(r.id) ?? (r.claimedAt === null ? [] : null),
        };
        const list = byWatch.get(r.watchId!) ?? [];
        list.push(run);
        byWatch.set(r.watchId!, list);
      }
      // The where of the watches keeps only the rows with a PR and a merge.
      const prs = merged.map((w) => ({ watchId: w.watchId, prUrl: w.prUrl! }));
      const rework = await reworkOf(
        db,
        prs,
        rows.map((r) => ({ watchId: r.watchId!, kind: r.kind as RunKind, handoffOutcome: r.handoffOutcome, handedBack: r.handedBack })),
      );
      const list = merged.map((w) => ({
        watchId: w.watchId,
        issue: w.issue,
        prUrl: w.prUrl!,
        createdAt: w.createdAt,
        prOpenedAt: w.prOpenedAt,
        mergedAt: w.mergedAt!,
        runs: byWatch.get(w.watchId) ?? [],
        rework: rework.get(w.watchId)!,
      }));
      return c.json(list satisfies MetricsPr[]);
    })
    // The hints and the handoff shapes of Jev against the final decision, counted by Jev model and week.
    .get("/jev", async (c) => {
      const query = validate(MetricsQuery, teamQuery(c));
      const { from, to } = rangeOf(query);
      // The start after the filing: the then of the newest file-extraction wakeup of the extraction.
      const then = sql<string | null>`(select w.then_start from ${wakeups} w where w.reason = 'file-extraction'
        and w.ref_id = ${extractions.id} order by w.created_at desc, w.seq desc limit 1)`;
      const hints = await db
        .select({ model: extractionHints.model, probabilities: extractionHints.probabilities, status: extractions.status, decidedAt: extractions.decidedAt, then })
        .from(extractionHints)
        .innerJoin(extractions, eq(extractions.id, extractionHints.extractionId))
        .where(
          and(
            // The newest hint of each extraction, for any question, so each extraction counts one time. On the same
            // createdAt, the highest id. Only an unfiled extraction gets a hint, so no hint is after the decision.
            sql`${extractionHints.id} = (select h.id from ${extractionHints} h where h.extraction_id = ${extractions.id}
              order by h.created_at desc, h.id desc limit 1)`,
            eq(extractions.team, query.team),
            inArray(extractions.status, ["filed", "dropped", "fixed"]),
            // Only the decisions of the user: not an action of Jev (WATCHTOWER_EXTRACTION_AUTO) or of the overseer, and
            // not a leftover that the runner filed after the merge (ADR 0016) or that the supervisor filed for a
            // failed test file of op_resolve (ADR 0041).
            eq(extractions.decidedBy, "user"),
            gte(extractions.decidedAt, from),
            lte(extractions.decidedAt, to),
          ),
        );
      // The where keeps only the rows with a decidedAt.
      const extraction = countBy(
        hints.map((h) => ({ model: h.model, week: weekOf(h.decidedAt!), hint: topAction(h.probabilities), final: finalOf(h.status, h.then) })),
      ) satisfies JevExtractionRow[];

      const handoffs = await db
        .select({ shape: runs.handoffShape, outcome: runs.handoffOutcome, createdAt: runs.createdAt })
        .from(runs)
        .innerJoin(watches, eq(watches.id, runs.watchId))
        .where(
          and(
            eq(watches.team, query.team),
            eq(runs.kind, "handoff"),
            isNotNull(runs.handoffOutcome),
            sql`${runs.handoffShape}->>'model' is not null`,
            // Only a review that Jev picked: a review that a rule forced (size, review-path, hold-path) is not a pick of Jev.
            sql`${runs.handoffShape}->>'reviewReason' in ('jev', 'jev-unsure')`,
            gte(runs.createdAt, from),
            lte(runs.createdAt, to),
          ),
        );
      // The where keeps only the rows with a shape with a model, a review reason of Jev and an outcome.
      const handoff = countBy(
        handoffs.map((r) => {
          const shape = r.shape as HandoffShape;
          return { model: shape.model!, week: weekOf(r.createdAt), review: shape.review, proof: shape.proof, outcome: outcomeOf(r.outcome!) };
        }),
      ) satisfies JevHandoffRow[];
      return c.json({ extraction, handoff } satisfies JevAgreement);
    });
}
