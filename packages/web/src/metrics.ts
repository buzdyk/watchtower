import type { MetricsPr, MetricsRework, MetricsRun, RunKind, TurnEndStatus, WakeupReason } from "@watchtower/contract";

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

// The label of the reason of a wait between two turns: the reason of the wakeup of the next turn.
const REASON_LABELS: Record<WakeupReason, string> = {
  "question-answered": "answer",
  "review-answered": "review answered",
  "review-disputed": "review disputed",
  "file-extraction": "file extraction",
  "chat-reply": "message",
  "runner-restarted": "restart",
  "scoping-complete": "scoping complete",
  "usage-limit": "usage limit",
  "send-replies": "send replies",
  "run-stopped": "stop",
  drained: "drain",
};
export const reasonLabel = (reason: WakeupReason | null) => (reason === null ? "no wakeup" : REASON_LABELS[reason]);

// The end statuses of a turn after which the run waits for its next turn.
const PAUSES: ReadonlySet<TurnEndStatus> = new Set<TurnEndStatus>(["waiting", "interrupted"]);

const between = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from));

// A wait between two turns of a run, by the reason of the next turn.
export type TurnWait = { reason: string; ms: number };

// The time parts of a run. With turns: slotWaitMs is the sum of the slot waits of the turns, spanMs the sum of the work
// of the ended turns, and waits the waits after a turn that ended waiting or interrupted. A turn after a done or failed
// turn is new work, so the time before it is not a wait between turns. With turns null (a run from before the turn
// log): the slot wait and the span of the run, and estimate when the span of a resumed run includes the waits between
// its turns. Null: no claim, or no ended turn.
export type RunTime = { slotWaitMs: number | null; spanMs: number | null; waits: TurnWait[]; estimate: boolean };

export function runTime(run: MetricsRun): RunTime {
  const turns = run.turns;
  if (turns === null) return { slotWaitMs: run.slotWaitMs, spanMs: run.spanMs, waits: [], estimate: run.resumed && run.spanMs !== null };
  const ended = turns.filter((t) => t.endedAt !== null);
  return {
    slotWaitMs: turns.length === 0 ? null : sum(turns.map((t) => between(t.queuedAt, t.startedAt))),
    spanMs: ended.length === 0 ? null : sum(ended.map((t) => between(t.startedAt, t.endedAt!))),
    waits: turns.slice(1).flatMap((t, i) => {
      const before = turns[i]!;
      const paused = before.endedAt !== null && before.endStatus !== null && PAUSES.has(before.endStatus);
      return paused ? [{ reason: reasonLabel(t.wakeupReason), ms: between(before.endedAt!, t.queuedAt) }] : [];
    }),
    estimate: false,
  };
}

// The time and the cost of a set of runs. timed: the runs with a span. logged: the runs with a turn log (turns not
// null). betweenMs: the waits between the turns of the logged runs; with no logged run, the waits are not known.
// estimate: a resumed run from before the turn log (turns null) with a span counts in spanMs, so spanMs includes the
// waits between its turns. betweenEstimate: a run from before the turn log (turns null) that resumed or is open is in
// the set with a logged run, so betweenMs does not include the waits between the turns of that run. open: the runs that are not over
// (no endedAt). Such a run can get more time and usage, so spanMs, betweenMs, tokens and costUsd are at least the
// values. queued: the open runs with no claim. Such a run has no slot wait, so slotWaitMs is at least the value.
export type RunTotals = {
  runs: number;
  timed: number;
  logged: number;
  failed: number;
  open: number;
  queued: number;
  slotWaitMs: number;
  spanMs: number;
  betweenMs: number;
  estimate: boolean;
  betweenEstimate: boolean;
  tokens: number;
  costUsd: number;
};

export function runTotals(runs: MetricsRun[]): RunTotals {
  const times = runs.map(runTime);
  const open = runs.filter((r) => r.endedAt === null);
  return {
    runs: runs.length,
    timed: times.filter((t) => t.spanMs !== null).length,
    logged: runs.filter((r) => r.turns !== null).length,
    failed: runs.filter((r) => r.status === "failed").length,
    open: open.length,
    queued: open.filter((r) => r.claimedAt === null).length,
    slotWaitMs: sum(times.map((t) => t.slotWaitMs ?? 0)),
    spanMs: sum(times.map((t) => t.spanMs ?? 0)),
    betweenMs: sum(times.flatMap((t) => t.waits.map((w) => w.ms))),
    estimate: times.some((t) => t.estimate),
    betweenEstimate: runs.some((r) => r.turns !== null) && runs.some((r) => r.turns === null && (r.resumed || r.endedAt === null)),
    tokens: sum(runs.map(tokensOf)),
    costUsd: sum(runs.map(costOf)),
  };
}

// The waits between the turns of the runs by reason, the reason with the most waits first: the count, and the p50 and
// the p90 of the waits.
export function waitsByReason(runs: MetricsRun[]): { reason: string; waits: number; spread: Spread }[] {
  const reasons = new Map<string, number[]>();
  for (const w of runs.flatMap((r) => runTime(r).waits)) reasons.set(w.reason, [...(reasons.get(w.reason) ?? []), w.ms]);
  return [...reasons.entries()]
    .sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1))
    .map(([reason, values]) => ({ reason, waits: values.length, spread: spread(values) }));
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

// A merged PR with its totals. otherMs: the time to merge that is not a slot wait, a run span or a wait between turns,
// for example the waits between the runs and for the merge. otherClamped: the slot waits, the spans and the waits
// between turns are longer than the time to merge, for example with the waits of a resumed run or with a run after the
// merge, so otherMs is 0. otherEstimate: a run is not over, so otherMs includes a part of its time, or otherClamped.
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
  const otherMs = timeToMergeMs - totals.slotWaitMs - totals.spanMs - totals.betweenMs;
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
// span and the waits between turns are at least the values. queued: a PR of the day has a run with no claim that is
// not over, so the slot wait is at least the value. between: only the PRs with a logged run, null with none.
// betweenEstimate: a PR of the day has a betweenEstimate, so the waits between turns are an estimate. otherEstimate and
// otherClamped: a PR of the day has that flag, so the other time is an estimate.
export type DayRow = {
  day: string;
  prs: number;
  timeToMerge: Spread;
  slotWait: Spread;
  span: Spread;
  between: Spread;
  other: Spread;
  estimate: boolean;
  betweenEstimate: boolean;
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
      between: spread(list.filter((p) => p.totals.logged > 0).map((p) => p.totals.betweenMs)),
      other: spread(list.map((p) => p.otherMs)),
      estimate: list.some((p) => p.totals.estimate),
      betweenEstimate: list.some((p) => p.totals.betweenEstimate),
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
