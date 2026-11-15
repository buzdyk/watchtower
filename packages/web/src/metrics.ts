import { MODEL_KINDS, type MetricsPr, type MetricsRework, type MetricsRun, type RunKind } from "@watchtower/contract";

// The version groups (WT-931). Each run goes in the group of its own bundle version, or in none. The
// totals of a PR go in the group of the version of all its runs of a model kind (see pairRuns), in mixed when these runs
// have two versions or more, and in none when they have no version.
export const MIXED = "mixed";
export const NONE = "none";

export const versionKey = (run: MetricsRun): string =>
  run.bundleVersion ? `${run.bundleVersion.bundle} v${run.bundleVersion.number}` : NONE;

// What the page groups by (WT-955). bundle: the bundle version, as above. model: the experiment key, the bundle version
// and the settings version, which gives the model and the effort of each run kind.
export type GroupBy = "bundle" | "model";
export const DEFAULT = "default";

// The model and the effort of a run of a kind that is not a model kind.
export const NO_SETTING = "—";

// The kinds whose runs read run_models. Not ops and not review: they have no model setting.
export const isModelKind = (kind: RunKind) => (MODEL_KINDS as readonly RunKind[]).includes(kind);

// The model and the effort of the setting of the run: the runModels entry of its kind in its settings version. A null
// field, and a run with no settings version (from before it), give "default". A kind that is not a model kind gives
// NO_SETTING: the run does not read run_models, so "default" is not true for it.
export const modelSettingOf = (run: MetricsRun) =>
  isModelKind(run.kind)
    ? { model: run.modelSetting?.model ?? DEFAULT, effort: run.modelSetting?.effort ?? DEFAULT }
    : { model: NO_SETTING, effort: NO_SETTING };

// The kind, the model and the effort of the run, for example "dev claude-opus-5-5 high".
export const kindModelKey = (run: MetricsRun) => {
  const { model, effort } = modelSettingOf(run);
  return `${run.kind} ${model} ${effort}`;
};

// The key of a run: its bundle version, then with model its kind, model and effort.
export const runKey = (run: MetricsRun, by: GroupBy = "bundle"): string =>
  by === "bundle" ? versionKey(run) : `${versionKey(run)} · ${kindModelKey(run)}`;

// The models of the usage of the run that are not the model of its setting, for example the model of a subagent or of
// an internal call of the SDK. A setting with the default model does not name a model, so it gives none. A kind that is
// not a model kind has no setting (modelSetting null), so it also gives none.
export const otherModels = (run: MetricsRun): string[] =>
  run.modelSetting?.model ? run.usedModels.filter((m) => m !== run.modelSetting!.model) : [];

// The settings version of a run, for example "settings v5". A run from before the settings version has none.
export const NO_SETTINGS = "no settings version";
export const settingsKey = (run: MetricsRun): string => (run.settingsVersion ? `settings v${run.settingsVersion.number}` : NO_SETTINGS);

// The runs that give the version of a PR, with bundle and with model: the runs of a model kind. A run of another kind
// (ops, review) does not read run_models, and the runner gives it no bundle version and no settings version, so it does
// not split the PRs of one version or make a PR mixed.
const pairRuns = (pr: MetricsPr) => pr.runs.filter((r) => isModelKind(r.kind));

// The group of the totals of a PR, from its runs of a model kind. With bundle: the version of all these runs, else
// mixed. With model: the version pair of all these runs, for example "wt v3 · settings v5", else mixed. A run with no
// settings version is a pair of its own, so a PR with such a run and a run with a settings version is mixed. In none: a
// PR with no run of a model kind, or with no bundle version.
export function prGroup(pr: MetricsPr, by: GroupBy = "bundle"): string {
  const keyed = pairRuns(pr);
  const keys = new Set(keyed.map((r) => (by === "bundle" ? versionKey(r) : `${versionKey(r)} · ${settingsKey(r)}`)));
  if (keys.size > 1) return MIXED;
  const key = [...keys][0];
  if (key === undefined || keyed[0]!.bundleVersion === null) return NONE;
  return key;
}

// The key of each model kind of the runs, in the order of the work, for example "scoping default default, dev
// claude-opus-5-5 high". One settings version gives one key for each kind.
export const modelKeys = (runs: MetricsRun[]): string =>
  KIND_ORDER.filter(isModelKind)
    .flatMap((kind) => [...new Set(runs.filter((r) => r.kind === kind).map(kindModelKey))])
    .join(", ");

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

export function prStats(pr: MetricsPr, by: GroupBy = "bundle"): PrStats {
  const totals = runTotals(pr.runs);
  const timeToMergeMs = Date.parse(pr.mergedAt) - Date.parse(pr.createdAt);
  const otherMs = timeToMergeMs - totals.slotWaitMs - totals.spanMs;
  return {
    pr,
    group: prGroup(pr, by),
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

// A group: the PRs whose totals go in it, and its runs. With bundle: the runs of its version (none: the runs with no
// version, mixed: no run). With model: the runs of its PRs, also for mixed. version: the bundle version of the group,
// null for mixed and none. settings: with model the settings number of the group, null for a group with no settings
// version, for mixed and for none.
export type Group = {
  key: string;
  version: { bundle: string; number: number } | null;
  settings: number | null;
  prs: PrStats[];
  runs: MetricsRun[];
};

// The groups by bundle, the newest number first, then with model by settings version, the newest number first and no
// settings version last, then by key, then mixed, then none. With model, a group of runs with no version is after mixed.
// A group shows when it has a PR or a run.
export function groupsOf(prs: MetricsPr[], by: GroupBy = "bundle"): Group[] {
  const groups = new Map<string, Group>();
  const at = (key: string, version: Group["version"], settings: number | null = null) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, version, settings, prs: [], runs: [] }));
    return g;
  };
  for (const pr of prs) {
    const stats = prStats(pr, by);
    // The runs of a model kind of a PR in the group of a version have all the same version, and with model the same pair.
    const first = stats.group === MIXED || stats.group === NONE ? undefined : pairRuns(pr)[0];
    const group = at(stats.group, first?.bundleVersion ?? null, by === "model" ? (first?.settingsVersion?.number ?? null) : null);
    group.prs.push(stats);
    for (const run of pr.runs) {
      if (by === "model") group.runs.push(run);
      else at(versionKey(run), run.bundleVersion).runs.push(run);
    }
  }
  // Mixed before the groups with no version.
  const rank = (g: Group) => g.version ?? { bundle: "\uffff", number: g.key === MIXED ? 1 : 0 };
  return [...groups.values()].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    if (ra.bundle !== rb.bundle) return ra.bundle < rb.bundle ? -1 : 1;
    if (ra.number !== rb.number) return rb.number - ra.number;
    if (a.settings !== b.settings) return (b.settings ?? 0) - (a.settings ?? 0);
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

// The settings version of a run in a key row: settingsKey for a model kind, NO_SETTING for another kind, which does not
// read run_models.
const keySettings = (run: MetricsRun) => (isModelKind(run.kind) ? settingsKey(run) : NO_SETTING);

// The runs by key in the order of the work: by kind, then by bundle version, model, effort and settings version.
// bundle: the version key of the runs. settings: their settings version, so that two settings versions with the same
// model and effort give two rows that a person can tell apart, for example in mixed. otherModels: the models of their
// usage that are not the model of the setting.
export type KeyRow<T> = { kind: RunKind; bundle: string; settings: string; model: string; effort: string; otherModels: string[]; value: T };

export function byRunKey<T>(runs: MetricsRun[], of: (runs: MetricsRun[]) => T): KeyRow<T>[] {
  return byKind(runs, (list) => list).flatMap(({ kind, value: list }) => {
    const keys = new Map<string, MetricsRun[]>();
    for (const run of list) {
      const key = `${runKey(run, "model")} · ${keySettings(run)}`;
      keys.set(key, [...(keys.get(key) ?? []), run]);
    }
    return [...keys.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, group]) => ({
        kind,
        bundle: versionKey(group[0]!),
        settings: keySettings(group[0]!),
        ...modelSettingOf(group[0]!),
        otherModels: [...new Set(group.flatMap(otherModels))].sort(),
        value: of(group),
      }));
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
