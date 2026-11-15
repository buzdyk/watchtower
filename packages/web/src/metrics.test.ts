import { describe, expect, it } from "vitest";
import { byDay, groupsOf, percentile, prGroup, prStats, runTime, waitsByReason } from "./metrics.ts";
import { METRICS_PRS, metricsRun, TURN_PRS } from "./test/metricsFixture.ts";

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
        between: { p50: 0, p90: 0 },
        other: { p50: 74 * MIN, p90: 174 * MIN },
        estimate: true,
        open: false,
        queued: false,
      },
    ]);
    expect(byDay(groupsOf(METRICS_PRS).flatMap((g) => g.prs)).map((d) => [d.day, d.prs])).toEqual([
      ["2026-11-14", 3],
      ["2026-11-13", 1],
    ]);
  });
});

describe("runTime", () => {
  const [dev, review] = TURN_PRS[0]!.runs;

  it("splits a run with turns into the slot waits, the work of the turns and the waits between turns by reason", () => {
    expect(runTime(dev!)).toEqual({
      slotWaitMs: 5 * MIN,
      spanMs: 50 * MIN,
      waits: [
        { reason: "answer", ms: H },
        { reason: "usage limit", ms: H },
      ],
      estimate: false,
    });
  });

  it("keeps the slot wait and the span of a run with turns null, an estimate when it resumed", () => {
    expect(runTime(review!)).toEqual({ slotWaitMs: MIN, spanMs: 20 * MIN, waits: [], estimate: true });
    expect(runTime({ ...review!, resumed: false }).estimate).toBe(false);
  });

  it("gives no slot wait for a run with no turn, and no work while the first turn runs", () => {
    expect(runTime({ ...dev!, turns: [] })).toMatchObject({ slotWaitMs: null, spanMs: null, waits: [] });
    const open = { ...dev!.turns![0]!, endedAt: null, endStatus: null };
    expect(runTime({ ...dev!, turns: [open] })).toMatchObject({ slotWaitMs: 2 * MIN, spanMs: null, waits: [] });
  });

  it("counts the waits between turns out of the other time of the PR", () => {
    const stats = prStats(TURN_PRS[0]!);
    expect(stats.totals).toMatchObject({ slotWaitMs: 6 * MIN, spanMs: 70 * MIN, betweenMs: 2 * H, estimate: true });
    expect(stats.otherMs).toBe(44 * MIN);
    expect(waitsByReason(TURN_PRS[0]!.runs)).toEqual([
      { reason: "answer", waits: 1, spread: { p50: H, p90: H } },
      { reason: "usage limit", waits: 1, spread: { p50: H, p90: H } },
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
});
