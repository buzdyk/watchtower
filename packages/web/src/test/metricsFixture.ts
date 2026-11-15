import type { JevAgreement, MetricsPr, MetricsRework, MetricsRun, MetricsTurn } from "@watchtower/contract";
import { usage } from "./fixtures.ts";

const MIN = 60_000;
const at = (iso: string, plusMs: number) => new Date(Date.parse(iso) + plusMs).toISOString();

// A run with no turns (turns null) created at createdAt, with a claim after waitMin and an end after spanMin more. waitMin null: no claim.
export function metricsRun(
  id: string,
  createdAt: string,
  waitMin: number | null,
  spanMin: number,
  over: Partial<MetricsRun> = {},
): MetricsRun {
  const claimedAt = waitMin === null ? null : at(createdAt, waitMin * MIN);
  const endedAt = at(claimedAt ?? createdAt, spanMin * MIN);
  return {
    id,
    kind: "dev",
    status: "done",
    error: null,
    createdAt,
    claimedAt,
    endedAt,
    slotWaitMs: waitMin === null ? null : waitMin * MIN,
    spanMs: waitMin === null ? null : spanMin * MIN,
    resumed: false,
    bundleVersion: null,
    settingsVersion: null,
    modelSetting: null,
    usedModels: [],
    usage: null,
    turns: null,
    ...over,
  };
}

const v1 = { bundle: "wt", number: 1 };
const v2 = { bundle: "wt", number: 2 };
const cost = (costUsd: number) => usage({ inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd, queries: 1 });

// The rework of a PR: no rework, with the counts of more.
export const rework = (more: Partial<MetricsRework> = {}): MetricsRework => ({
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
  ...more,
});

const pr = (n: number, createdAt: string, mergedAt: string, runs: MetricsRun[], more: Partial<MetricsRework> = {}): MetricsPr => ({
  watchId: `w${n}`,
  issue: `WT-${n}`,
  prUrl: `https://github.com/buzdyk/watchtower/pull/${n}`,
  createdAt,
  prOpenedAt: null,
  mergedAt,
  runs,
  rework: rework(more),
});

// The PRs of the tests, newest merge first:
// WT-4: all runs on wt v1, 3 h to merge, slot wait 1 min, runs 5 min.
// WT-2: runs on wt v1 and wt v2, so mixed. Its review failed in the queue.
// WT-1: all runs on wt v1, 2 h to merge, slot wait 6 min, runs 40 min with a resumed dev run.
// WT-3: a run with no version, so none.
// The rework: WT-4 had two rounds, a hand-back and a second handoff run, and one of its handoff runs has an outcome. WT-1
// had one round, one handoff run with no outcome, one merge run, one filed extraction and one question. A PR with no
// handoff outcome has no re-grill blockers and no proof defects (null).
export const METRICS_PRS: MetricsPr[] = [
  pr(4, "2026-11-14T15:00:00.000Z", "2026-11-14T18:00:00.000Z", [
    metricsRun("r41", "2026-11-14T15:00:00.000Z", 1, 5, { kind: "scoping", bundleVersion: v1, usage: cost(0.25) }),
  ], {
    rounds: 2,
    blockingFindings: 3,
    regrillBlocking: 1,
    proofDefects: 2,
    handoffRuns: 2,
    outcomes: 1,
    mergeRuns: 1,
    answerRuns: 1,
    handBacks: 1,
    extractions: { recorded: 4, filed: 2, dropped: 1, fixed: 1 },
    questions: 3,
    notTaken: { user: 1, overseer: 1 },
  }),
  pr(2, "2026-11-14T14:00:00.000Z", "2026-11-14T15:00:00.000Z", [
    metricsRun("r21", "2026-11-14T14:00:00.000Z", 2, 8, { kind: "scoping", bundleVersion: v1, usage: cost(0.5) }),
    metricsRun("r22", "2026-11-14T14:10:00.000Z", 3, 20, { bundleVersion: v2, usage: cost(2) }),
    metricsRun("r23", "2026-11-14T14:40:00.000Z", null, 5, { kind: "review", status: "failed", error: "no slot", bundleVersion: null, usage: cost(0.1) }),
  ]),
  pr(1, "2026-11-14T10:00:00.000Z", "2026-11-14T12:00:00.000Z", [
    metricsRun("r11", "2026-11-14T10:00:00.000Z", 5, 10, { kind: "scoping", bundleVersion: v1, usage: cost(0.5) }),
    metricsRun("r12", "2026-11-14T10:15:00.000Z", 1, 30, { bundleVersion: v1, resumed: true, usage: cost(1.5) }),
  ], { rounds: 1, handoffRuns: 1, mergeRuns: 1, extractions: { recorded: 1, filed: 1, dropped: 0, fixed: 0 }, questions: 1 }),
  pr(3, "2026-11-13T06:00:00.000Z", "2026-11-13T10:00:00.000Z", [metricsRun("r31", "2026-11-13T06:00:00.000Z", 10, 40)]),
];

const s2 = { team: "WT", number: 2 };
const opusHigh = { model: "claude-opus-5-5", effort: "high" } as const;
// Version 2 has no entry for scoping.
const noEntry = { model: null, effort: null };

// The PRs of the tests of the group by model, all runs on wt v1, newest merge first. Settings version 2 gives opus high
// to dev, version 3 opus low, version 4 sonnet with the default effort.
// WT-7: scoping and two dev runs on settings version 2. A dev run used haiku too, for example in a subagent or in an
// internal call of the SDK.
// WT-6: two dev runs on settings versions 2 and 3, so mixed.
// WT-5: the same pair as WT-7.
// WT-8: a dev run on settings version 4.
// WT-9: a scoping run from before the settings version (default default).
export const MODEL_PRS: MetricsPr[] = [
  pr(7, "2026-11-14T10:00:00.000Z", "2026-11-14T12:00:00.000Z", [
    metricsRun("r71", "2026-11-14T10:00:00.000Z", 1, 10, { kind: "scoping", bundleVersion: v1, settingsVersion: s2, modelSetting: noEntry, usage: cost(0.5) }),
    metricsRun("r72", "2026-11-14T10:20:00.000Z", 1, 20, {
      bundleVersion: v1,
      settingsVersion: s2,
      modelSetting: opusHigh,
      usedModels: ["claude-haiku-5-5", "claude-opus-5-5"],
      usage: cost(2),
    }),
    metricsRun("r73", "2026-11-14T11:00:00.000Z", 1, 20, { bundleVersion: v1, settingsVersion: s2, modelSetting: opusHigh, usedModels: ["claude-opus-5-5"], usage: cost(1) }),
  ]),
  pr(6, "2026-11-14T09:00:00.000Z", "2026-11-14T11:00:00.000Z", [
    metricsRun("r61", "2026-11-14T09:00:00.000Z", 1, 10, { bundleVersion: v1, settingsVersion: s2, modelSetting: opusHigh, usage: cost(1) }),
    metricsRun("r62", "2026-11-14T09:30:00.000Z", 1, 10, {
      bundleVersion: v1,
      settingsVersion: { team: "WT", number: 3 },
      modelSetting: { model: "claude-opus-5-5", effort: "low" },
      usage: cost(0.5),
    }),
  ]),
  pr(5, "2026-11-13T10:00:00.000Z", "2026-11-13T11:00:00.000Z", [
    metricsRun("r51", "2026-11-13T10:00:00.000Z", 2, 5, { kind: "scoping", bundleVersion: v1, settingsVersion: s2, modelSetting: noEntry, usage: cost(0.25) }),
    metricsRun("r52", "2026-11-13T10:10:00.000Z", 2, 30, { bundleVersion: v1, settingsVersion: s2, modelSetting: opusHigh, usedModels: ["claude-opus-5-5"], usage: cost(3) }),
  ]),
  pr(8, "2026-11-12T10:00:00.000Z", "2026-11-12T11:00:00.000Z", [
    metricsRun("r81", "2026-11-12T10:00:00.000Z", 1, 15, {
      bundleVersion: v1,
      settingsVersion: { team: "WT", number: 4 },
      modelSetting: { model: "claude-sonnet-5-5", effort: null },
      usedModels: ["claude-sonnet-5-5"],
      usage: cost(0.75),
    }),
  ]),
  pr(9, "2026-11-11T10:00:00.000Z", "2026-11-11T11:00:00.000Z", [
    metricsRun("r91", "2026-11-11T10:00:00.000Z", 1, 5, { kind: "scoping", bundleVersion: v1, usage: cost(0.25) }),
  ]),
];

// A turn that waits from queuedAt, starts after waitMin and ends after workMin more.
const turn = (n: number, queuedAt: string, waitMin: number, workMin: number, endStatus: MetricsTurn["endStatus"], wakeupReason: MetricsTurn["wakeupReason"]): MetricsTurn => ({
  n,
  queuedAt,
  startedAt: at(queuedAt, waitMin * MIN),
  endedAt: at(queuedAt, (waitMin + workMin) * MIN),
  endStatus,
  wakeupReason,
});

const v3 = { bundle: "wt", number: 3 };

// The PR of the turn tests, on wt v3: 4 h to merge. Its dev run has three turns: slot waits 2, 1 and 2 min, work 30, 10 and 10 min, a wait of
// 60 min for an answer and a wait of 60 min for a usage limit. Its review run is from before the turn log, resumed:
// slot wait 1 min, span 20 min, an estimate. Other: 240 - 6 - 70 - 120 = 44 min.
export const TURN_PRS: MetricsPr[] = [
  pr(5, "2026-11-12T09:00:00.000Z", "2026-11-12T13:00:00.000Z", [
    metricsRun("r51", "2026-11-12T09:00:00.000Z", 2, 173, {
      bundleVersion: v3,
      resumed: true,
      turns: [
        turn(1, "2026-11-12T09:00:00.000Z", 2, 30, "waiting", null),
        turn(2, "2026-11-12T10:32:00.000Z", 1, 10, "interrupted", "question-answered"),
        turn(3, "2026-11-12T11:43:00.000Z", 2, 10, "done", "usage-limit"),
      ],
    }),
    metricsRun("r52", "2026-11-12T12:00:00.000Z", 1, 20, { kind: "review", bundleVersion: v3, resumed: true }),
  ]),
];

// Two weeks of hints and handoff shapes of two Jev models.
export const METRICS_JEV: JevAgreement = {
  extraction: [
    { model: "jev-latest@1.14.0", week: "2026-11-09", hint: "drop", final: "drop", count: 3 },
    { model: "jev-latest@1.14.0", week: "2026-11-09", hint: "file", final: "dev", count: 1 },
    { model: "jev-latest@1.13.0", week: "2026-11-02", hint: "fix", final: "fix", count: 2 },
  ],
  handoff: [
    { model: "jev-latest@1.14.0", week: "2026-11-09", review: "light", proof: "output", outcome: "clean", count: 4 },
    { model: "jev-latest@1.14.0", week: "2026-11-09", review: "light", proof: "output", outcome: "found", count: 1 },
    { model: "jev-latest@1.13.0", week: "2026-11-02", review: "full", proof: "shots", outcome: "clean", count: 2 },
    { model: "jev-latest@1.13.0", week: "2026-11-02", review: "full", proof: "shots", outcome: "found", count: 1 },
  ],
};
