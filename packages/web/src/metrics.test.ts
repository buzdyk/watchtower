import { describe, expect, it } from "vitest";
import { byDay, byRunKey, groupsOf, otherModels, percentile, prGroup, prStats, runKey } from "./metrics.ts";
import { METRICS_PRS, MODEL_PRS, metricsRun } from "./test/metricsFixture.ts";

const MIN = 60_000;
const H = 60 * MIN;

describe("percentile", () => {
  it("gives the nearest rank, and null with no value", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([3, 1, 2], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9)).toBe(10);
  });
});

describe("groupsOf", () => {
  it("puts each run in the group of its version, and the totals of a PR in the version of all its runs, or in mixed", () => {
    const [pr4, pr2, pr1, pr3] = METRICS_PRS;
    expect([pr4, pr2, pr1, pr3].map((p) => prGroup(p!))).toEqual(["wt v1", "mixed", "wt v1", "none"]);
    const groups = groupsOf(METRICS_PRS);
    expect(groups.map((g) => [g.key, g.prs.map((p) => p.pr.issue), g.runs.map((r) => r.id)])).toEqual([
      ["wt v2", [], ["r22"]],
      ["wt v1", ["WT-4", "WT-1"], ["r41", "r21", "r11", "r12"]],
      ["mixed", ["WT-2"], []],
      ["none", ["WT-3"], ["r23", "r31"]],
    ]);
  });

  it("puts a PR with no run in none", () => {
    expect(prGroup({ ...METRICS_PRS[0]!, runs: [] })).toBe("none");
  });

  it("counts a failed run with no claim in the cost and not in the time", () => {
    const mixed = groupsOf(METRICS_PRS).find((g) => g.key === "mixed")!.prs[0]!;
    expect(mixed.totals).toMatchObject({ runs: 3, failed: 1, slotWaitMs: 5 * MIN, spanMs: 28 * MIN, estimate: false });
    expect(mixed.totals.costUsd).toBeCloseTo(2.6);
  });
});

describe("group by model", () => {
  const [pr7, pr6, pr5, pr8] = MODEL_PRS;
  const OPUS = "wt v1 · scoping default default, dev claude-opus-5-5 high";

  it("with bundle, groups as by the bundle version alone", () => {
    expect(MODEL_PRS.map((p) => prGroup(p))).toEqual(["wt v1", "wt v1", "wt v1", "wt v1"]);
    expect(groupsOf(MODEL_PRS, "bundle").map((g) => [g.key, g.prs.length])).toEqual([["wt v1", 4]]);
  });

  it("keys a run on its bundle version, its kind, and the model and the effort of its setting", () => {
    expect(runKey(pr7!.runs[1]!, "model")).toBe("wt v1 · dev claude-opus-5-5 high");
    expect(runKey(pr8!.runs[0]!, "model")).toBe("wt v1 · dev claude-sonnet-5-5 default");
    expect(runKey(pr7!.runs[1]!)).toBe("wt v1");
  });

  it("gives default for the model and the effort of a run with no settings version", () => {
    expect(pr7!.runs[0]!.settingsVersion).toBeNull();
    expect(runKey(pr7!.runs[0]!, "model")).toBe("wt v1 · scoping default default");
  });

  it("puts a PR whose runs have one key for each kind in the key of its version and kinds, else in mixed", () => {
    expect([pr7, pr6, pr5, pr8].map((p) => prGroup(p!, "model"))).toEqual([OPUS, "mixed", OPUS, "wt v1 · dev claude-sonnet-5-5 default"]);
    // Two bundle versions are mixed also with model.
    expect(prGroup(METRICS_PRS[1]!, "model")).toBe("mixed");
    expect(prGroup({ ...pr7!, runs: [] }, "model")).toBe("none");
    // The runs go in the group of their PR, also in mixed. The groups of one version are in the order of their keys.
    expect(groupsOf(MODEL_PRS, "model").map((g) => [g.key, g.prs.map((p) => p.pr.issue), g.runs.map((r) => r.id)])).toEqual([
      ["wt v1 · dev claude-sonnet-5-5 default", ["WT-8"], ["r81"]],
      [OPUS, ["WT-7", "WT-5"], ["r71", "r72", "r73", "r51", "r52"]],
      ["mixed", ["WT-6"], ["r61", "r62"]],
    ]);
  });

  it("gives the models of the usage that are not the model of the setting, and none for a default model", () => {
    expect(otherModels(pr7!.runs[1]!)).toEqual(["claude-haiku-5-5"]);
    expect(otherModels(pr7!.runs[2]!)).toEqual([]);
    expect(otherModels(metricsRun("x", "2026-11-14T10:00:00.000Z", 1, 1, { usedModels: ["claude-opus-5-5"] }))).toEqual([]);
  });

  it("splits the runs by key in the order of the work, with the other models of each key", () => {
    expect(byRunKey(pr6!.runs.concat(pr7!.runs), (runs) => runs.map((r) => r.id))).toEqual([
      { kind: "scoping", bundle: "wt v1", model: "default", effort: "default", otherModels: [], value: ["r71"] },
      { kind: "dev", bundle: "wt v1", model: "claude-opus-5-5", effort: "high", otherModels: ["claude-haiku-5-5"], value: ["r61", "r72", "r73"] },
      { kind: "dev", bundle: "wt v1", model: "claude-opus-5-5", effort: "low", otherModels: [], value: ["r62"] },
    ]);
  });
});

describe("byDay", () => {
  it("gives the p50 and the p90 of the time to merge and of each part, newest day first", () => {
    const v1 = groupsOf(METRICS_PRS).find((g) => g.key === "wt v1")!;
    expect(byDay(v1.prs)).toEqual([
      {
        day: "2026-11-14",
        prs: 2,
        timeToMerge: { p50: 2 * H, p90: 3 * H },
        slotWait: { p50: MIN, p90: 6 * MIN },
        span: { p50: 5 * MIN, p90: 40 * MIN },
        other: { p50: 74 * MIN, p90: 174 * MIN },
        estimate: true,
        open: false,
        queued: false,
        otherEstimate: false,
        otherClamped: false,
      },
    ]);
    expect(byDay(groupsOf(METRICS_PRS).flatMap((g) => g.prs)).map((d) => [d.day, d.prs])).toEqual([
      ["2026-11-14", 3],
      ["2026-11-13", 1],
    ]);
  });
});

describe("prStats", () => {
  it("counts a run that is not over as open, and marks the other time as an estimate", () => {
    const running = metricsRun("r13", "2026-11-14T11:00:00.000Z", 2, 0, { status: "running", endedAt: null, spanMs: null });
    const queued = metricsRun("r14", "2026-11-14T11:30:00.000Z", null, 0, { status: "queued", endedAt: null });
    const pr1 = METRICS_PRS[2]!;
    const stats = prStats({ ...pr1, runs: [...pr1.runs, running] });
    expect(stats.totals).toMatchObject({ runs: 3, timed: 2, open: 1, queued: 0, spanMs: 40 * MIN });
    expect(stats.otherEstimate).toBe(true);
    expect(prStats(pr1)).toMatchObject({ otherEstimate: false, totals: { open: 0, queued: 0 } });
    const day = byDay([prStats({ ...pr1, runs: [...pr1.runs, running, queued] })])[0]!;
    expect(day).toMatchObject({ open: true, queued: true });
  });

  it("marks the other time as an estimate, and not as a plain 0, when the runs are longer than the time to merge", () => {
    // The PR takes 4 h to merge. A run of 5 h after the merge, for example after a reopen, makes the runs longer.
    const pr3 = METRICS_PRS[3]!;
    const late = metricsRun("r32", "2026-11-13T11:00:00.000Z", 1, 300);
    const stats = prStats({ ...pr3, runs: [...pr3.runs, late] });
    expect(stats).toMatchObject({ otherMs: 0, otherClamped: true, otherEstimate: true, totals: { open: 0 } });
    expect(prStats(pr3)).toMatchObject({ otherClamped: false, otherEstimate: false });
    expect(byDay([stats])[0]).toMatchObject({ open: false, otherEstimate: true, otherClamped: true });
  });
});
