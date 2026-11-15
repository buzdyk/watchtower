import { describe, expect, it } from "vitest";
import { byDay, groupsOf, percentile, prGroup, reworkTotals } from "./metrics.ts";
import { METRICS_PRS } from "./test/metricsFixture.ts";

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
        other: { p50: 74 * MIN, p90: 174 * MIN },
        estimate: true,
      },
    ]);
    expect(byDay(groupsOf(METRICS_PRS).flatMap((g) => g.prs)).map((d) => [d.day, d.prs])).toEqual([
      ["2026-11-14", 3],
      ["2026-11-13", 1],
    ]);
  });
});

describe("reworkTotals", () => {
  it("gives the p50, the p90 and the total of each count over the PRs of the group", () => {
    const v1 = groupsOf(METRICS_PRS).find((g) => g.key === "wt v1")!;
    const rows = Object.fromEntries(reworkTotals(v1.prs).map(({ label, ...row }) => [label, row]));
    expect(rows["Review rounds"]).toEqual({ p50: 1, p90: 2, total: 3 });
    expect(rows["Handoff runs"]).toEqual({ p50: 1, p90: 2, total: 3 });
    expect(rows["Handoff runs with an outcome"]).toEqual({ p50: 0, p90: 1, total: 1 });
    expect(rows["Hand-backs"]).toEqual({ p50: 0, p90: 1, total: 1 });
    expect(rows["Extractions filed"]).toEqual({ p50: 1, p90: 2, total: 3 });
    expect(rows["Not taken by the overseer"]).toEqual({ p50: 0, p90: 1, total: 1 });
    // No PR: no PR has a known count.
    expect(reworkTotals([])[0]).toEqual({ label: "Review rounds", p50: null, p90: null, total: null });
  });

  it("takes only the PRs with a known count, and gives null when no PR has one", () => {
    const v1 = groupsOf(METRICS_PRS).find((g) => g.key === "wt v1")!;
    const rows = Object.fromEntries(reworkTotals(v1.prs).map(({ label, ...row }) => [label, row]));
    // Only the PR with a handoff outcome counts: WT-4, and not WT-1.
    expect(rows["Re-grill blockers"]).toEqual({ p50: 1, p90: 1, total: 1 });
    expect(rows["Proof defects"]).toEqual({ p50: 2, p90: 2, total: 2 });
    const none = groupsOf(METRICS_PRS).find((g) => g.key === "none")!;
    const noneRows = Object.fromEntries(reworkTotals(none.prs).map(({ label, ...row }) => [label, row]));
    expect(noneRows["Re-grill blockers"]).toEqual({ p50: null, p90: null, total: null });
    expect(noneRows["Proof defects"]).toEqual({ p50: null, p90: null, total: null });
  });
});
