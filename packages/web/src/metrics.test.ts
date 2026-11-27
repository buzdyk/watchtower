import type { MetricsRun, MetricsTurn } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { byDay, byRunKey, groupsOf, keyRuns, modelKeys, otherModels, percentile, prGroup, prStats, reworkTotals, runKey, runTime, runTotals, waitsByReason } from "./metrics.ts";
import { usage } from "./test/fixtures.ts";
import { METRICS_PRS, MODEL_PRS, metricsRun, TURN_PRS } from "./test/metricsFixture.ts";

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

  it("does not make a PR mixed on an ops run with no bundle version, and keeps the ops run in none", () => {
    const at = "2026-11-14T15:30:00.000Z";
    const dev = metricsRun("d", at, 1, 1, { bundleVersion: { bundle: "wt", number: 1 } });
    // The supervisor runs ops: no bundle version.
    const ops = metricsRun("o", at, 1, 1, { kind: "ops" });
    const pr4 = { ...METRICS_PRS[0]!, runs: [dev, ops] };
    expect(prGroup(pr4)).toBe("wt v1");
    expect(groupsOf([pr4]).map((g) => [g.key, g.prs.map((p) => p.pr.issue), g.runs.map((r) => r.id)])).toEqual([
      ["wt v1", ["WT-4"], ["d"]],
      ["none", [], ["o"]],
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
  const [pr7, pr6, pr5, pr8, pr9] = MODEL_PRS;
  const S2 = "wt v1 · settings v2";

  it("with bundle, groups as by the bundle version alone", () => {
    expect(MODEL_PRS.map((p) => prGroup(p))).toEqual(["wt v1", "wt v1", "wt v1", "wt v1", "wt v1"]);
    expect(groupsOf(MODEL_PRS, "bundle").map((g) => [g.key, g.prs.length])).toEqual([["wt v1", 5]]);
  });

  it("keys a run on its bundle version, its kind, and the model and the effort of its setting", () => {
    expect(runKey(pr7!.runs[1]!, "model")).toBe("wt v1 · dev claude-opus-5-5 high");
    expect(runKey(pr8!.runs[0]!, "model")).toBe("wt v1 · dev claude-sonnet-5-5 default");
    expect(runKey(pr7!.runs[1]!)).toBe("wt v1");
  });

  it("gives default for the model and the effort of a run with no settings version", () => {
    expect(pr9!.runs[0]!.settingsVersion).toBeNull();
    expect(runKey(pr9!.runs[0]!, "model")).toBe("wt v1 · scoping default default");
  });

  it("gives — for the model and the effort of a kind that is not a model kind", () => {
    const ops = metricsRun("o", "2026-11-14T10:00:00.000Z", 1, 1, { kind: "ops", usedModels: ["claude-opus-5-5"] });
    expect(runKey(ops, "model")).toBe("none · ops — —");
    expect(otherModels(ops)).toEqual([]);
  });

  it("puts a PR whose runs have one bundle version and one settings version in that pair, else in mixed", () => {
    expect(MODEL_PRS.map((p) => prGroup(p, "model"))).toEqual([S2, "mixed", S2, "wt v1 · settings v4", "wt v1 · no settings version"]);
    // Two bundle versions are mixed also with model.
    expect(prGroup(METRICS_PRS[1]!, "model")).toBe("mixed");
    // A run with no settings version and a run with a settings version are mixed.
    expect(prGroup({ ...pr7!, runs: [...pr7!.runs, pr9!.runs[0]!] }, "model")).toBe("mixed");
    expect(prGroup({ ...pr7!, runs: [] }, "model")).toBe("none");
    // The runs go in the group of their PR, also in mixed. The groups of one bundle version are in the order of their
    // settings versions, the newest first and no settings version last.
    expect(groupsOf(MODEL_PRS, "model").map((g) => [g.key, g.prs.map((p) => p.pr.issue), g.runs.map((r) => r.id)])).toEqual([
      ["wt v1 · settings v4", ["WT-8"], ["r81"]],
      [S2, ["WT-7", "WT-5"], ["r71", "r72", "r73", "r51", "r52"]],
      ["wt v1 · no settings version", ["WT-9"], ["r91"]],
      ["mixed", ["WT-6"], ["r61", "r62"]],
    ]);
  });

  it("does not split the PRs of one pair on an answer run or a run of a kind that is not a model kind", () => {
    const at = "2026-11-14T10:00:00.000Z";
    const answer = metricsRun("a", at, 1, 1, {
      kind: "answer",
      bundleVersion: { bundle: "wt", number: 1 },
      settingsVersion: { team: "WT", number: 2 },
      modelSetting: { model: null, effort: null },
    });
    // The supervisor runs ops: no bundle version and no settings version. A review run has no setting.
    const ops = metricsRun("o", at, 1, 1, { kind: "ops" });
    const review = metricsRun("v", at, 1, 1, { kind: "review", bundleVersion: { bundle: "wt", number: 2 }, settingsVersion: { team: "WT", number: 9 } });
    const more = { ...pr5!, runs: [...pr5!.runs, answer, ops, review] };
    expect(prGroup(more, "model")).toBe(S2);
    expect(groupsOf([pr7!, more], "model").map((g) => [g.key, g.prs.length])).toEqual([[S2, 2]]);
    // Two settings versions give two groups.
    expect(groupsOf([pr7!, more, pr8!], "model").map((g) => [g.key, g.prs.length])).toEqual([
      ["wt v1 · settings v4", 1],
      [S2, 2],
    ]);
    // A PR with only runs of other kinds is in none.
    expect(prGroup({ ...pr5!, runs: [ops, review] }, "model")).toBe("none");
  });

  it("orders the groups by bundle version, then by settings version, then mixed, then none", () => {
    const at = "2026-11-10T10:00:00.000Z";
    const on = (n: number, over: Partial<MetricsRun>) => ({ ...pr8!, watchId: `w${n}`, issue: `WT-${n}`, runs: [metricsRun(`r${n}`, at, 1, 1, over)] });
    const v2 = on(10, { bundleVersion: { bundle: "wt", number: 2 }, settingsVersion: { team: "WT", number: 2 } });
    // A run with no bundle version.
    const none = on(11, { settingsVersion: { team: "WT", number: 2 } });
    expect(groupsOf([none, ...MODEL_PRS, v2], "model").map((g) => g.key)).toEqual([
      "wt v2 · settings v2",
      "wt v1 · settings v4",
      "wt v1 · settings v2",
      "wt v1 · no settings version",
      "mixed",
      "none",
    ]);
  });

  it("gives the key of each model kind of the runs in the order of the work", () => {
    expect(modelKeys([...pr7!.runs].reverse())).toBe("scoping default default, dev claude-opus-5-5 high");
    expect(modelKeys([metricsRun("o", "2026-11-14T10:00:00.000Z", 1, 1, { kind: "ops" })])).toBe("");
  });

  it("gives the models of the usage that are not the model of the setting, and none for a default model", () => {
    expect(otherModels(pr7!.runs[1]!)).toEqual(["claude-haiku-5-5"]);
    expect(otherModels(pr7!.runs[2]!)).toEqual([]);
    expect(otherModels(metricsRun("x", "2026-11-14T10:00:00.000Z", 1, 1, { usedModels: ["claude-opus-5-5"] }))).toEqual([]);
  });

  it("splits the runs by key in the order of the work, with the other models of each key", () => {
    expect(byRunKey(pr6!.runs.concat(pr7!.runs), (runs) => runs.map((r) => r.id))).toEqual([
      { kind: "scoping", bundle: "wt v1", settings: "settings v2", model: "default", effort: "default", otherModels: [], value: ["r71"] },
      { kind: "dev", bundle: "wt v1", settings: "settings v2", model: "claude-opus-5-5", effort: "high", otherModels: ["claude-haiku-5-5"], value: ["r61", "r72", "r73"] },
      { kind: "dev", bundle: "wt v1", settings: "settings v3", model: "claude-opus-5-5", effort: "low", otherModels: [], value: ["r62"] },
    ]);
  });
});

describe("a run with no key (WT-964)", () => {
  const at = "2026-11-15T10:00:00.000Z";
  const v7 = { bundle: "wt", number: 7 };
  const v8 = { bundle: "wt", number: 8 };
  const s5 = { team: "WT", number: 5 };
  const scoping = metricsRun("s", at, 1, 5, { kind: "scoping", bundleVersion: v8, settingsVersion: s5, usage: usage({ costUsd: 1 }) });
  const dev = metricsRun("d", at, 1, 10, {
    bundleVersion: v8,
    settingsVersion: s5,
    modelSetting: { model: "claude-opus-5-5", effort: "high" },
    usage: usage({ costUsd: 2 }),
  });
  // A handoff run that failed before a turn loaded a bundle: the claim set no version, and it has no usage.
  const failed = metricsRun("f", at, 2, 3, { kind: "handoff", status: "failed", error: "boom" });
  const pr = (...runs: MetricsRun[]) => ({ ...METRICS_PRS[0]!, runs });
  const rows = (prs: ReturnType<typeof pr>[], by: "bundle" | "model") =>
    groupsOf(prs, by).map((g) => [g.key, g.prs.map((p) => p.pr.issue), g.runs.map((r) => r.id)]);

  it("leaves it out of the key of its PR, and keeps it in the totals of its PR and in the runs of none", () => {
    const both = pr(scoping, dev, failed);
    expect(prGroup(both)).toBe("wt v8");
    expect(rows([both], "bundle")).toEqual([
      ["wt v8", ["WT-4"], ["s", "d"]],
      ["none", [], ["f"]],
    ]);
    const stats = groupsOf([both]).find((g) => g.key === "wt v8")!.prs[0]!;
    expect(stats.totals).toMatchObject({ runs: 3, failed: 1, spanMs: 18 * MIN });
    expect(stats.totals.costUsd).toBeCloseTo(3);
  });

  it("with model, gives the pair of the runs with a version, and keeps the run in the group of its PR", () => {
    const both = pr(scoping, dev, failed);
    expect(prGroup(both, "model")).toBe("wt v8 · settings v5");
    expect(rows([both], "model")).toEqual([["wt v8 · settings v5", ["WT-4"], ["s", "d", "f"]]]);
    const group = groupsOf([both], "model")[0]!;
    expect(keyRuns(group.runs).map((r) => r.id)).toEqual(["s", "d"]);
    expect(modelKeys(keyRuns(group.runs))).toBe("scoping default default, dev claude-opus-5-5 high");
    expect(modelKeys(group.runs)).toContain("handoff default default");
  });

  it("puts a PR with only runs with no key in none", () => {
    expect(prGroup(pr(failed))).toBe("none");
    expect(prGroup(pr(failed), "model")).toBe("none");
    expect(rows([pr(failed)], "bundle")).toEqual([["none", ["WT-4"], ["f"]]]);
  });

  it("keeps a PR mixed with a run with no version and with usage", () => {
    const old = metricsRun("o", at, 1, 4, { usage: usage({ costUsd: 1 }) });
    expect(prGroup(pr(scoping, dev, old))).toBe("mixed");
    expect(prGroup(pr(scoping, dev, old), "model")).toBe("mixed");
  });

  it("keeps a PR of two versions mixed", () => {
    const v7dev = { ...dev, id: "d7", bundleVersion: v7 };
    expect(prGroup(pr(scoping, v7dev, failed))).toBe("mixed");
    expect(prGroup(pr(scoping, v7dev, failed), "model")).toBe("mixed");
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
