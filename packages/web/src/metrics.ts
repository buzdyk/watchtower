import type { MetricsPr, MetricsRework, MetricsRun, RunKind } from "@watchtower/contract";

// The version groups (WT-931). Each run goes in the group of its own bundle version, or in none. The
// totals of a PR go in the group of the version of all its runs, in mixed when its runs have two versions or more,
// and in none when no run has a version.
export const MIXED = "mixed";
export const NONE = "none";

export const versionKey = (run: MetricsRun): string =>
  run.bundleVersion ? `${run.bundleVersion.bundle} v${run.bundleVersion.number}` : NONE;

export function prGroup(pr: MetricsPr): string {
  const keys = new Set(pr.runs.map(versionKey));
  if (keys.size > 1) return MIXED;
  return [...keys][0] ?? NONE;
}

// The value at the rank ceil(p * n) of the values in order (the nearest rank). Null with no value.
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

export type Spread = { p50: number | null; p90: number | null };
export const spread = (values: number[]): Spread => ({ p50: percentile(values, 0.5), p90: percentile(values, 0.9) });

export const tokensOf = (run: MetricsRun) =>
  run.usage ? run.usage.inputTokens + run.usage.outputTokens + run.usage.cacheReadTokens + run.usage.cacheCreationTokens : 0;
export const costOf = (run: MetricsRun) => run.usage?.costUsd ?? 0;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

// The time and the cost of a set of runs. timed: the runs with a span. estimate: a resumed run with a span counts in spanMs, so spanMs includes
// the waits between its turns. open: the runs that are not over (no endedAt). Such a run has no span and can get more usage, so spanMs, tokens
// and costUsd are at least the values. queued: the open runs with no claim. Such a run has no slot wait, so slotWaitMs is at least the value.
export type RunTotals = {
  runs: number;
  timed: number;
  failed: number;
  open: number;
  queued: number;
  slotWaitMs: number;
  spanMs: number;
  estimate: boolean;
  tokens: number;
  costUsd: number;
};

export function runTotals(runs: MetricsRun[]): RunTotals {
  const open = runs.filter((r) => r.endedAt === null);
  return {
    runs: runs.length,
    timed: runs.filter((r) => r.spanMs !== null).length,
    failed: runs.filter((r) => r.status === "failed").length,
    open: open.length,
    queued: open.filter((r) => r.claimedAt === null).length,
    slotWaitMs: sum(runs.map((r) => r.slotWaitMs ?? 0)),
    spanMs: sum(runs.map((r) => r.spanMs ?? 0)),
    estimate: runs.some((r) => r.resumed && r.spanMs !== null),
    tokens: sum(runs.map(tokensOf)),
    costUsd: sum(runs.map(costOf)),
  };
}

// The run kinds in the order of the work.
export const KIND_ORDER: RunKind[] = ["scoping", "dev", "review", "handoff", "answer", "merge", "check", "ops", "chat"];

// The runs by kind, in the order of KIND_ORDER, only the kinds with a run.
export function byKind<T>(runs: MetricsRun[], of: (runs: MetricsRun[]) => T): { kind: RunKind; value: T }[] {
  return KIND_ORDER.flatMap((kind) => {
    const list = runs.filter((r) => r.kind === kind);
    return list.length === 0 ? [] : [{ kind, value: of(list) }];
  });
}

// A merged PR with its totals. otherMs: the time to merge that is not a slot wait and not a run span, for example the
// waits for a person and for the merge. otherClamped: the slot waits and the spans are longer than the time to merge,
// for example with the waits of a resumed run or with a run after the merge, so otherMs is 0. otherEstimate: a run is
// not over, so otherMs includes a part of its time, or otherClamped.
export type PrStats = {
  pr: MetricsPr;
  group: string;
  timeToMergeMs: number;
  otherMs: number;
  otherClamped: boolean;
  otherEstimate: boolean;
  totals: RunTotals;
};

export function prStats(pr: MetricsPr): PrStats {
  const totals = runTotals(pr.runs);
  const timeToMergeMs = Date.parse(pr.mergedAt) - Date.parse(pr.createdAt);
  const otherMs = timeToMergeMs - totals.slotWaitMs - totals.spanMs;
  return {
    pr,
    group: prGroup(pr),
    timeToMergeMs,
    otherMs: Math.max(0, otherMs),
    otherClamped: otherMs < 0,
    otherEstimate: totals.open > 0 || otherMs < 0,
    totals,
  };
}

// The p50 and the p90 of the PRs that merged on one day (UTC). open: a PR of the day has a run that is not over, so the
// span is at least the value. queued: a PR of the day has a run with no claim that is not over, so the slot wait is at
// least the value. otherEstimate and otherClamped: a PR of the day has that flag, so the other time is an estimate.
export type DayRow = {
  day: string;
  prs: number;
  timeToMerge: Spread;
  slotWait: Spread;
  span: Spread;
  other: Spread;
  estimate: boolean;
  open: boolean;
  queued: boolean;
  otherEstimate: boolean;
  otherClamped: boolean;
};

export function byDay(prs: PrStats[]): DayRow[] {
  const days = new Map<string, PrStats[]>();
  for (const p of prs) {
    const day = p.pr.mergedAt.slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), p]);
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([day, list]) => ({
      day,
      prs: list.length,
      timeToMerge: spread(list.map((p) => p.timeToMergeMs)),
      slotWait: spread(list.map((p) => p.totals.slotWaitMs)),
      span: spread(list.map((p) => p.totals.spanMs)),
      other: spread(list.map((p) => p.otherMs)),
      estimate: list.some((p) => p.totals.estimate),
      open: list.some((p) => p.totals.open > 0),
      queued: list.some((p) => p.totals.queued > 0),
      otherEstimate: list.some((p) => p.otherEstimate),
      otherClamped: list.some((p) => p.otherClamped),
    }));
}

// A group: the PRs whose totals go in it, and the runs of its version (none: the runs with no version, mixed: no run).
export type Group = { key: string; prs: PrStats[]; runs: MetricsRun[] };

// The version groups by bundle, the newest number first, then mixed, then none. A group shows when it has a PR or a run.
export function groupsOf(prs: MetricsPr[]): Group[] {
  const groups = new Map<string, Group>();
  const at = (key: string) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, prs: [], runs: [] }));
    return g;
  };
  for (const pr of prs) {
    const stats = prStats(pr);
    at(stats.group).prs.push(stats);
    for (const run of pr.runs) at(versionKey(run)).runs.push(run);
  }
  const rank = (g: Group) => {
    if (g.key === MIXED) return { bundle: "￿", number: 1 };
    if (g.key === NONE) return { bundle: "￿", number: 0 };
    const run = g.runs[0]!;
    return run.bundleVersion!;
  };
  return [...groups.values()].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    return ra.bundle === rb.bundle ? rb.number - ra.number : ra.bundle < rb.bundle ? -1 : 1;
  });
}

// The rework counts of a PR, in the order of the Rework tab. Null: the count of the PR is not known.
export const REWORK_COUNTS: { label: string; of: (r: MetricsRework) => number | null }[] = [
  { label: "Review rounds", of: (r) => r.rounds },
  { label: "Blocking findings", of: (r) => r.blockingFindings },
  { label: "Re-grill blockers", of: (r) => r.regrillBlocking },
  { label: "Proof defects", of: (r) => r.proofDefects },
  { label: "Handoff runs", of: (r) => r.handoffRuns },
  { label: "Handoff runs with an outcome", of: (r) => r.outcomes },
  { label: "Hand-backs", of: (r) => r.handBacks },
  { label: "Answer runs", of: (r) => r.answerRuns },
  { label: "Merge runs", of: (r) => r.mergeRuns },
  { label: "Extractions", of: (r) => r.extractions.recorded },
  { label: "Extractions filed", of: (r) => r.extractions.filed },
  { label: "Extractions dropped", of: (r) => r.extractions.dropped },
  { label: "Extractions fixed", of: (r) => r.extractions.fixed },
  { label: "Questions", of: (r) => r.questions },
  { label: "Not taken by the user", of: (r) => r.notTaken.user },
  { label: "Not taken by the overseer", of: (r) => r.notTaken.overseer },
];

// The p50, the p90 and the total of each rework count over the PRs of a group with a known count. Null when no PR has a
// known count.
export type ReworkRow = Spread & { label: string; total: number | null };

export const reworkTotals = (prs: PrStats[]): ReworkRow[] =>
  REWORK_COUNTS.map(({ label, of }) => {
    const values = prs.map((p) => of(p.pr.rework)).filter((v) => v !== null);
    return { label, ...spread(values), total: values.length === 0 ? null : sum(values) };
  });
