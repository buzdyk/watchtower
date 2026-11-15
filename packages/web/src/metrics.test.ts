import type { MetricsTurn } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { byDay, groupsOf, percentile, prGroup, prStats, reworkTotals, runTime, runTotals, waitsByReason } from "./metrics.ts";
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
        between: { p50: null, p90: null },
        other: { p50: 74 * MIN, p90: 174 * MIN },
        estimate: true,
        betweenEstimate: false,
        open: false,
        slotOpen: false,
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

  it("counts the time after a done turn in the other time, and not as a wait between turns", () => {
    const iso = (hm: string) => `2026-11-12T${hm}:00.000Z`;
    const t = (n: number, queuedAt: string, startedAt: string, endedAt: string, endStatus: MetricsTurn["endStatus"], wakeupReason: MetricsTurn["wakeupReason"]): MetricsTurn => ({
      n,
      queuedAt: iso(queuedAt),
      startedAt: iso(startedAt),
      endedAt: iso(endedAt),
      endStatus,
      wakeupReason,
    });
    // The review run ends done. An answer run works, then a review-answered wakeup starts the review run again.
    const review = metricsRun("r61", iso("10:00"), 0, 40, {
      kind: "review",
      turns: [t(1, "10:00", "10:00", "10:10", "done", null), t(2, "10:30", "10:31", "10:40", "done", "review-answered")],
    });
    const answer = metricsRun("r62", iso("10:10"), 2, 18, { kind: "answer", turns: [t(1, "10:10", "10:12", "10:30", "done", null)] });
    const pr = { ...TURN_PRS[0]!, createdAt: iso("10:00"), mergedAt: iso("12:00"), runs: [review, answer] };
    expect(prStats(pr)).toMatchObject({ otherMs: 80 * MIN, otherClamped: false, totals: { slotWaitMs: 3 * MIN, spanMs: 37 * MIN, betweenMs: 0 } });
    expect(waitsByReason(pr.runs)).toEqual([]);
  });

  it("makes the waits between turns an estimate only with a run from before the turn log that resumed or is not over", () => {
    const [dev, review] = TURN_PRS[0]!.runs;
    const ended = { ...review!, resumed: false };
    expect(runTotals([dev!, ended]).betweenEstimate).toBe(false);
    expect(runTotals([dev!, { ...ended, resumed: true }]).betweenEstimate).toBe(true);
    expect(runTotals([dev!, { ...ended, status: "running", endedAt: null }]).betweenEstimate).toBe(true);
  });

  it("counts the waits between turns out of the other time of the PR", () => {
    const stats = prStats(TURN_PRS[0]!);
    // The review run is from before the turn log: betweenMs does not include its waits between turns.
    expect(stats.totals).toMatchObject({ logged: 1, slotWaitMs: 6 * MIN, spanMs: 70 * MIN, betweenMs: 2 * H, estimate: true, betweenEstimate: true });
    expect(stats.otherMs).toBe(44 * MIN);
    const devOnly = prStats({ ...TURN_PRS[0]!, runs: [TURN_PRS[0]!.runs[0]!] });
    expect(devOnly.totals.betweenEstimate).toBe(false);
    expect(byDay([devOnly])[0]!.betweenEstimate).toBe(false);
    // A PR with no logged run has no known waits between turns: the day leaves it out of the spread.
    const old = prStats({ ...METRICS_PRS[3]!, mergedAt: TURN_PRS[0]!.mergedAt });
    expect(old.totals).toMatchObject({ logged: 0, betweenMs: 0, betweenEstimate: false });
    expect(byDay([stats, old])[0]!).toMatchObject({ between: { p50: 2 * H, p90: 2 * H }, betweenEstimate: true });
    expect(byDay([devOnly, old])[0]!.betweenEstimate).toBe(false);
    expect(byDay([old])[0]!.between).toEqual({ p50: null, p90: null });
    expect(waitsByReason(TURN_PRS[0]!.runs)).toEqual([
      { reason: "answer", waits: 1, spread: { p50: H, p90: H } },
      { reason: "usage limit", waits: 1, spread: { p50: H, p90: H } },
    ]);
  });
});

describe("waitsByReason", () => {
  it("counts the waits of each reason, the reason with the most waits first, reasons with the same count by name, and a turn with no wakeup as no wakeup", () => {
    const dev = TURN_PRS[0]!.runs[0]!;
    const t = (n: number, queuedAt: string, startedAt: string, endedAt: string, wakeupReason: MetricsTurn["wakeupReason"]): MetricsTurn => ({
      n,
      queuedAt: `2026-11-12T${queuedAt}:00.000Z`,
      startedAt: `2026-11-12T${startedAt}:00.000Z`,
      endedAt: `2026-11-12T${endedAt}:00.000Z`,
      endStatus: "waiting",
      wakeupReason,
    });
    // A wait of 30 min for a usage limit, and a wait of 20 min with no wakeup.
    const turns = [t(1, "09:00", "09:00", "09:10", null), t(2, "09:40", "09:41", "09:50", "usage-limit"), t(3, "10:10", "10:10", "10:20", null)];
    const other = { ...dev, id: "r53", turns };
    expect(waitsByReason([dev, other])).toEqual([
      { reason: "usage limit", waits: 2, spread: { p50: 30 * MIN, p90: H } },
      { reason: "answer", waits: 1, spread: { p50: H, p90: H } },
      { reason: "no wakeup", waits: 1, spread: { p50: 20 * MIN, p90: 20 * MIN } },
    ]);
    // A wait for a stop, then a wait for a drain: the same count, so drain comes first.
    const cut = [t(1, "09:00", "09:00", "09:10", null), t(2, "09:20", "09:20", "09:30", "run-stopped"), t(3, "10:00", "10:00", "10:10", "drained")];
    expect(waitsByReason([{ ...dev, id: "r54", turns: cut }])).toEqual([
      { reason: "drain", waits: 1, spread: { p50: 30 * MIN, p90: 30 * MIN } },
      { reason: "stop", waits: 1, spread: { p50: 10 * MIN, p90: 10 * MIN } },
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

describe("prStats", () => {
  it("counts a run that is not over as open, and marks the other time as an estimate", () => {
    const running = metricsRun("r13", "2026-11-14T11:00:00.000Z", 2, 0, { status: "running", endedAt: null, spanMs: null });
    const queued = metricsRun("r14", "2026-11-14T11:30:00.000Z", null, 0, { status: "queued", endedAt: null });
    const pr1 = METRICS_PRS[2]!;
    const stats = prStats({ ...pr1, runs: [...pr1.runs, running] });
    expect(stats.totals).toMatchObject({ runs: 3, timed: 2, open: 1, slotOpen: 0, spanMs: 40 * MIN });
    expect(stats.otherEstimate).toBe(true);
    expect(prStats(pr1)).toMatchObject({ otherEstimate: false, totals: { open: 0, slotOpen: 0 } });
    const day = byDay([prStats({ ...pr1, runs: [...pr1.runs, running, queued] })])[0]!;
    expect(day).toMatchObject({ open: true, slotOpen: true });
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
