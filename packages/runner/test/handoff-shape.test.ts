import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TEAM_SETTINGS, HandoffShape } from "@watchtower/contract";
import { createGitHub } from "../src/github.ts";
import {
  branchLineCounts,
  branchLines,
  createHandoffShape,
  markTests,
  pickShape as pickWith,
  rangeLineCounts,
  rangeMergesOnly,
  type ShapeThresholds,
  smallBranch,
  teamHandoffShape,
} from "../src/handoff-shape.ts";
import { afterRound, reviewRange } from "../src/review-range.ts";
import { AFTER_MERGE_STATE, AFTER_ROUND_STATE, type BranchFile, createJev, type HandoffAnswer, handoffFilesText, handoffState, type JevPort } from "../src/jev.ts";
import handoff from "../src/jev-handoff.json" with { type: "json" };
import { FIXTURE_TABLE } from "../../contract/src/handoff-fixture.ts";

// The thresholds and the size limit of DEFAULT_TEAM_SETTINGS, as the runner reads them from the settings of the team.
const THRESHOLDS: ShapeThresholds = {
  output: DEFAULT_TEAM_SETTINGS.outputProofThreshold,
  light: DEFAULT_TEAM_SETTINGS.lightReviewThreshold,
  skimMaxLines: DEFAULT_TEAM_SETTINGS.skimMaxLines,
};

const REVIEW_PATHS = ["docs/adrs/**", "packages/api/migrations/**"];
const FILES: BranchFile[] = [
  { path: "packages/runner/src/claim.ts", added: 12, removed: 3 },
  { path: "packages/runner/test/claim.test.ts", added: 40, removed: 0 },
];
const ISSUE = { title: "Runner: the shape", description: "Pick the shape." };
// The pick with the shape table of the test fixture: a bundle version gives the table.
const pickShape = (facts: Parameters<typeof pickWith>[0]) => pickWith(facts, FIXTURE_TABLE);
const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, ...ISSUE };

function setup({
  answer,
  files = FILES,
  jev = true,
  reviewPaths = () => REVIEW_PATHS,
  // No test globs by default: each file counts as code.
  testPaths = () => [],
  thresholds = () => THRESHOLDS,
  maxRounds = () => DEFAULT_TEAM_SETTINGS.maxHandoffRounds,
  // The read of the parents of the range: by default each commit is a merge of the base.
  mergeOnly = true,
}: {
  answer?: HandoffAnswer | Error;
  files?: BranchFile[] | Error;
  jev?: boolean;
  reviewPaths?: () => string[];
  testPaths?: () => string[];
  thresholds?: () => ShapeThresholds;
  maxRounds?: () => number;
  mergeOnly?: boolean | Error;
} = {}) {
  const port = {
    routing: vi.fn(),
    extraction: vi.fn(),
    injection: vi.fn(),
    handoff: vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer ?? { model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.9 };
    }),
  } satisfies JevPort;
  const lineCounts = vi.fn(async () => {
    if (files instanceof Error) throw files;
    return { files, paths: files.map((f) => f.path) };
  });
  // The read of the own changes of a range: the same files.
  const rangeCounts = vi.fn(async (_worktree: string, _commits: string[]) => lineCounts());
  const mergesOnly = vi.fn(async (_worktree: string, _commits: string[], _base: string) => {
    if (mergeOnly instanceof Error) throw mergeOnly;
    return mergeOnly;
  });
  const lines: string[] = [];
  const pick = createHandoffShape({ jev: jev ? port : undefined, reviewPaths, testPaths, thresholds, maxRounds, lineCounts, rangeCounts, mergesOnly, log: (m) => lines.push(m) });
  return { pick, port, lineCounts, rangeCounts, mergesOnly, lines };
}

const jevAnswer = (pOutput: number, pLight: number): HandoffAnswer => ({ model: "jev-latest@1.14.0", pOutput, pLight });

describe("the pick of the shape of a handoff run (the first Contract table of WT-758)", () => {
  it("watch.fullHandoff is true: shots and full with the reason user, with no git read and no Jev call", async () => {
    const { pick, port, lineCounts } = setup({ files: [{ path: "docs/adrs/0031.md", added: 1, removed: 0 }] });
    expect(await pick("run1", { ...input, fullHandoff: true })).toEqual({
      proof: "shots",
      proofReason: "user",
      review: "full",
      reviewReason: "user",
      model: null,
      pOutput: null,
      pLight: null,
      outputThreshold: null,
      lightThreshold: null,
      skimMaxLines: null,
      reviewPaths: null,
      maxRounds: 2,
      codeLines: null,
      testLines: null,
    });
    expect(port.handoff).not.toHaveBeenCalled();
    expect(lineCounts).not.toHaveBeenCalled();
  });

  it("no JEV_API_TOKEN: shots and full with the reason no-jev, with no git read", async () => {
    const { pick, lines, lineCounts } = setup({ jev: false });
    expect(await pick("run1", input)).toEqual({
      proof: "shots",
      proofReason: "no-jev",
      review: "full",
      reviewReason: "no-jev",
      model: null,
      pOutput: null,
      pLight: null,
      outputThreshold: null,
      lightThreshold: null,
      skimMaxLines: null,
      reviewPaths: null,
      maxRounds: 2,
      codeLines: null,
      testLines: null,
    });
    expect(lines).toEqual([]);
    expect(lineCounts).not.toHaveBeenCalled();
  });

  it("the Jev call fails: one log line, and shots and full with the reason no-jev", async () => {
    const { pick, lines } = setup({ answer: new Error("Jev: HTTP 503") });
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", model: null });
    expect(lines).toEqual(["run run1: jev handoff: Jev: HTTP 503. The handoff gets the safe shape."]);
  });

  it("a stop during the Jev call: the pick rejects with the stop, and logs no safe shape", async () => {
    const { pick, port, lines } = setup();
    const controller = new AbortController();
    const stop = new Error("the user stopped the run");
    port.handoff.mockImplementationOnce(async () => {
      controller.abort(stop);
      throw stop;
    });
    await expect(pick("run1", input, controller.signal)).rejects.toBe(stop);
    expect(lines).toEqual([]);
  });

  it("the read of the branch files fails: one log line, no Jev call, and the safe shape", async () => {
    const { pick, port, lines } = setup({ files: new Error("fatal: Not a valid object name origin/main") });
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev" });
    expect(port.handoff).not.toHaveBeenCalled();
    expect(lines).toEqual([
      "run run1: the branch files against origin/main: fatal: Not a valid object name origin/main. The handoff gets the safe shape.",
    ]);
  });

  it("asks Jev once with the issue and the branch files, each marked by the test globs", async () => {
    const { pick, port, lineCounts } = setup({ testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths });
    const signal = new AbortController().signal;
    await pick("run1", input, signal);
    expect(lineCounts).toHaveBeenCalledWith("/wt", "origin/main");
    expect(port.handoff).toHaveBeenCalledExactlyOnceWith({ ...ISSUE, files: [{ ...FILES[0]!, test: false }, { ...FILES[1]!, test: true }] }, signal);
  });

  it("Jev answers, pOutput ≥ threshold: output with the reason jev", async () => {
    const { pick } = setup({ answer: jevAnswer(0.8, 0.1) });
    expect(await pick("run1", input)).toMatchObject({ proof: "output", proofReason: "jev", model: "jev-latest@1.14.0", pOutput: 0.8, pLight: 0.1 });
  });

  it("Jev answers, pOutput < threshold: shots with the reason jev-unsure", async () => {
    const { pick } = setup({ answer: jevAnswer(0.79, 0.1) });
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", proofReason: "jev-unsure", pOutput: 0.79 });
  });

  it("Jev answers, pLight ≥ threshold: light with the reason jev", async () => {
    const { pick } = setup({ answer: jevAnswer(0.1, 0.8) });
    expect(await pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev", pLight: 0.8 });
  });

  it("Jev answers, pLight < threshold: full with the reason jev-unsure", async () => {
    const { pick } = setup({ answer: jevAnswer(0.1, 0.79) });
    expect(await pick("run1", input)).toMatchObject({ review: "full", reviewReason: "jev-unsure", pLight: 0.79 });
  });

  it("a branch path matches a full review path: full with the reason review-path wins over Jev, the shape lists the matches, and the proof stays as Jev gives it", async () => {
    const files = [...FILES, { path: "docs/adrs/0031-the-shape.md", added: 80, removed: 0 }];
    const { pick, port } = setup({ files, answer: jevAnswer(0.95, 0.99) });
    expect(await pick("run1", input)).toEqual({
      proof: "output",
      proofReason: "jev",
      review: "full",
      reviewReason: "review-path",
      model: "jev-latest@1.14.0",
      pOutput: 0.95,
      pLight: 0.99,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 50,
      reviewPaths: ["docs/adrs/0031-the-shape.md"],
      maxRounds: 2,
      codeLines: 135,
      testLines: 0,
    });
    expect(port.handoff).toHaveBeenCalledOnce();
  });

  it("no path matches: rule 3 picks the review, and reviewPaths is []", async () => {
    expect(await setup({ answer: jevAnswer(0.95, 0.99) }).pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev", reviewPaths: [] });
  });

  // The default lists: docs/adrs/** and the migrations hold the merge, but they are not full review paths (WT-845).
  it("a branch path matches only a merge hold path of the default settings: rule 4 does not apply", async () => {
    const files = [
      { path: "docs/adrs/0031-the-shape.md", added: 80, removed: 0 },
      { path: "packages/api/migrations/20261114_x.sql", added: 3, removed: 0 },
      { path: "packages/contract/src/client.ts", added: 3, removed: 0 },
    ];
    const reviewPaths = () => DEFAULT_TEAM_SETTINGS.fullReviewPaths;
    expect(await setup({ files, answer: jevAnswer(0.95, 0.99), reviewPaths }).pick("run1", input)).toMatchObject({
      review: "light",
      reviewReason: "jev",
      reviewPaths: [],
      maxRounds: 2,
    });
    expect(await setup({ files, answer: jevAnswer(0.95, 0.5), reviewPaths }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "jev-unsure",
      reviewPaths: [],
      maxRounds: 2,
    });
    const tools = [...files, { path: "packages/runner/src/tools.ts", added: 1, removed: 0 }];
    expect(await setup({ files: tools, answer: jevAnswer(0.95, 0.99), reviewPaths }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "review-path",
      reviewPaths: ["packages/runner/src/tools.ts"],
      maxRounds: 2,
    });
  });

  it("an empty fullReviewPaths: rule 4 never applies", async () => {
    const files = [{ path: "docs/adrs/0031-the-shape.md", added: 80, removed: 0 }];
    expect(await setup({ files, answer: jevAnswer(0.95, 0.99), reviewPaths: () => [] }).pick("run1", input)).toMatchObject({
      review: "light",
      reviewReason: "jev",
      reviewPaths: [],
      maxRounds: 2,
    });
  });

  it("records the matched paths sorted, with no repeats, and at most 20", async () => {
    const files = Array.from({ length: 25 }, (_, i) => ({ path: `docs/adrs/${String(24 - i).padStart(4, "0")}.md`, added: 1, removed: 0 }));
    const { pick } = setup({ files, answer: jevAnswer(0.95, 0.99) });
    const shape = await pick("run1", input);
    expect(shape.reviewPaths).toEqual(Array.from({ length: 20 }, (_, i) => `docs/adrs/${String(i).padStart(4, "0")}.md`));
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  // The full review paths come from the settings of the team, which change with no restart: each pick reads them again.
  it("a new full_review_paths applies to the next pick: full with the reason review-path", async () => {
    let reviewPaths = REVIEW_PATHS;
    const { pick } = setup({ answer: jevAnswer(0.95, 0.99), reviewPaths: () => reviewPaths });
    expect(await pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev", reviewPaths: [] });
    reviewPaths = ["packages/runner/src/*.ts"];
    expect(await pick("run1", input)).toMatchObject({ review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/claim.ts"] });
  });

  // Rule 4 applies only after rule 3: with no Jev answer, the pick ends at rule 2.
  it("a branch path matches a full review path with no JEV_API_TOKEN: shots and full with the reason no-jev, and no review paths", async () => {
    const { pick } = setup({ jev: false, files: [{ path: "packages/api/migrations/20261110_x.sql", added: 3, removed: 0 }] });
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", reviewPaths: null });
  });

  it("a branch path matches a full review path and the Jev call fails: shots and full with the reason no-jev", async () => {
    const files = [{ path: "packages/api/migrations/20261110_x.sql", added: 3, removed: 0 }];
    const { pick, port } = setup({ files, answer: new Error("Jev: HTTP 503") });
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", reviewPaths: null });
    expect(port.handoff).toHaveBeenCalledOnce();
  });

  // The thresholds come from the settings of the team (WT-814): a threshold that is not 0.8 on each axis, below and
  // above the probability of Jev, and the shape records them.
  it.for([
    { p: [0.77, 0.83], shape: { proof: "output", proofReason: "jev", review: "full", reviewReason: "jev-unsure" } },
    { p: [0.74, 0.86], shape: { proof: "shots", proofReason: "jev-unsure", review: "light", reviewReason: "jev" } },
  ] as const)("reads outputProofThreshold and lightReviewThreshold of the settings: p $p", async ({ p, shape }) => {
    const { pick } = setup({ answer: jevAnswer(p[0], p[1]), thresholds: () => ({ output: 0.75, light: 0.85, skimMaxLines: 50 }) });
    expect(await pick("run1", input)).toEqual({
      ...shape,
      model: "jev-latest@1.14.0",
      pOutput: p[0],
      pLight: p[1],
      outputThreshold: 0.75,
      lightThreshold: 0.85,
      skimMaxLines: 50,
      reviewPaths: [],
      maxRounds: 2,
      codeLines: 55,
      testLines: 0,
    });
  });

  it("a new settings version with other thresholds applies to the next pick, with no restart", async () => {
    let thresholds = THRESHOLDS;
    const { pick } = setup({ answer: jevAnswer(0.7, 0.7), thresholds: () => thresholds });
    expect(await pick("run1", input)).toMatchObject({ proofReason: "jev-unsure", reviewReason: "jev-unsure", outputThreshold: 0.8, lightThreshold: 0.8 });
    thresholds = { output: 0.6, light: 0.65, skimMaxLines: 50 };
    expect(await pick("run1", input)).toMatchObject({ proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", outputThreshold: 0.6, lightThreshold: 0.65 });
  });

  // The cap and the thresholds of a shape come from one version of the settings. The pick reads the settings before the
  // first await, the read of the git counts, so a version that comes during the Jev call changes neither.
  it("a settings version that comes during the Jev call changes neither the cap nor the skimMaxLines of the shape", async () => {
    let settings = { ...DEFAULT_TEAM_SETTINGS, maxHandoffRounds: 2, skimMaxLines: 50 };
    const jev = {
      routing: vi.fn(),
      extraction: vi.fn(),
      injection: vi.fn(),
      handoff: vi.fn(async () => {
        settings = { ...settings, maxHandoffRounds: 4, skimMaxLines: 80 };
        return jevAnswer(0.9, 0.9);
      }),
    } satisfies JevPort;
    const lineCounts = async () => ({ files: FILES, paths: FILES.map((f) => f.path) });
    const pick = teamHandoffShape({ jev, settings: () => settings, lineCounts, log: () => {} });
    expect(await pick("run1", input)).toMatchObject({ maxRounds: 2, skimMaxLines: 50 });
  });

  it("a full review path with a Jev answer records the light threshold, and full with the reason review-path", async () => {
    const files = [{ path: "docs/adrs/0031-the-shape.md", added: 80, removed: 0 }];
    const { pick } = setup({ files, answer: jevAnswer(0.5, 0.99), thresholds: () => ({ output: 0.3, light: 0.4, skimMaxLines: 50 }) });
    expect(await pick("run1", input)).toMatchObject({ proof: "output", review: "full", reviewReason: "review-path", outputThreshold: 0.3, lightThreshold: 0.4 });
  });

  it("each shape that the pick gives parses as a HandoffShape", async () => {
    for (const answer of [jevAnswer(0.8, 0.8), jevAnswer(0.79, 0.79), new Error("Jev: HTTP 503")]) {
      expect(HandoffShape.safeParse(await setup({ answer }).pick("run1", input)).success).toBe(true);
      const files = [...FILES, { path: "docs/adrs/0031-the-shape.md", added: 1, removed: 0 }];
      expect(HandoffShape.safeParse(await setup({ answer, files }).pick("run1", input)).success).toBe(true);
    }
  });
});

// The size rule of ADR 0031 (WT-825): after rule 3, before rule 4.
describe("the size rule of the pick of the shape", () => {
  // A branch of this many added and removed lines, in two files with line counts.
  const sized = (lines: number): BranchFile[] => [
    { path: "packages/runner/src/claim.ts", added: lines - 10, removed: 4 },
    { path: "packages/runner/test/claim.test.ts", added: 6, removed: 0 },
  ];
  const skim = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size" };

  it("rule 1: watch.fullHandoff on a small branch gives full with the reason user", async () => {
    const { pick } = setup({ files: sized(10), answer: jevAnswer(0.95, 0.5) });
    expect(await pick("run1", { ...input, fullHandoff: true })).toMatchObject({ review: "full", reviewReason: "user" });
  });

  it("rule 2: no Jev answer on a small branch gives full with the reason no-jev", async () => {
    expect(await setup({ files: sized(10), jev: false }).pick("run1", input)).toMatchObject({ review: "full", reviewReason: "no-jev" });
    expect(await setup({ files: sized(10), answer: new Error("Jev: HTTP 503") }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "no-jev",
    });
  });

  it("output proof and 50 lines: skim with the reason size, at a low and at a high pLight", async () => {
    for (const pLight of [0.1, 0.56, 0.95]) {
      expect(await setup({ files: sized(50), answer: jevAnswer(0.9, pLight) }).pick("run1", input)).toEqual({
        ...skim,
        model: "jev-latest@1.14.0",
        pOutput: 0.9,
        pLight,
        outputThreshold: 0.8,
        lightThreshold: 0.8,
        skimMaxLines: 50,
        reviewPaths: [],
        maxRounds: 2,
        codeLines: 50,
        testLines: 0,
      });
    }
  });

  it("output proof and 51 lines: rule 3 as before, light or full by pLight", async () => {
    expect(await setup({ files: sized(51), answer: jevAnswer(0.9, 0.9) }).pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev" });
    expect(await setup({ files: sized(51), answer: jevAnswer(0.9, 0.5) }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "jev-unsure",
    });
  });

  it("output proof and a binary file in a small branch: rule 3 as before", async () => {
    const files = [...sized(10), { path: "packages/web/public/logo.png", added: null, removed: null }];
    expect(await setup({ files, answer: jevAnswer(0.9, 0.9) }).pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev" });
    expect(await setup({ files, answer: jevAnswer(0.9, 0.5) }).pick("run1", input)).toMatchObject({ review: "full", reviewReason: "jev-unsure" });
  });

  it("shots proof on a small branch: rule 3 as before", async () => {
    expect(await setup({ files: sized(10), answer: jevAnswer(0.79, 0.9) }).pick("run1", input)).toMatchObject({
      proof: "shots",
      review: "light",
      reviewReason: "jev",
    });
    expect(await setup({ files: sized(10), answer: jevAnswer(0.79, 0.5) }).pick("run1", input)).toMatchObject({
      proof: "shots",
      review: "full",
      reviewReason: "jev-unsure",
    });
  });

  it("a small branch that matches a full review path: full with the reason review-path, and the proof stays output", async () => {
    const files = [{ path: "packages/api/migrations/20261114_x.sql", added: 3, removed: 0 }];
    expect(await setup({ files, answer: jevAnswer(0.9, 0.9) }).pick("run1", input)).toMatchObject({
      proof: "output",
      proofReason: "jev",
      review: "full",
      reviewReason: "review-path",
      reviewPaths: ["packages/api/migrations/20261114_x.sql"],
      maxRounds: 2,
    });
  });

  // The size rule reads the proof that rule 3 gives with the output threshold of the settings of the team (WT-814).
  it("a small branch gets skim only when pOutput is at or above the output threshold of the settings", async () => {
    const thresholds = () => ({ output: 0.6, light: 0.9, skimMaxLines: 50 });
    expect(await setup({ files: sized(10), answer: jevAnswer(0.6, 0.3), thresholds }).pick("run1", input)).toEqual({
      ...skim,
      model: "jev-latest@1.14.0",
      pOutput: 0.6,
      pLight: 0.3,
      outputThreshold: 0.6,
      lightThreshold: 0.9,
      skimMaxLines: 50,
      reviewPaths: [],
      maxRounds: 2,
      codeLines: 10,
      testLines: 0,
    });
    expect(await setup({ files: sized(10), answer: jevAnswer(0.59, 0.3), thresholds }).pick("run1", input)).toMatchObject({
      proof: "shots",
      proofReason: "jev-unsure",
      review: "full",
      reviewReason: "jev-unsure",
      outputThreshold: 0.6,
    });
    // 0.7 is below the default 0.8: with the default, the same answer gives no skim.
    expect(await setup({ files: sized(10), answer: jevAnswer(0.7, 0.3), thresholds }).pick("run1", input)).toMatchObject(skim);
    expect(await setup({ files: sized(10), answer: jevAnswer(0.7, 0.3) }).pick("run1", input)).toMatchObject({ proof: "shots", review: "full" });
  });

  it("the size rule reads skimMaxLines of the settings, and the shape records it", async () => {
    const thresholds = () => ({ ...THRESHOLDS, skimMaxLines: 20 });
    expect(await setup({ files: sized(21), answer: jevAnswer(0.9, 0.5), thresholds }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "jev-unsure",
      skimMaxLines: 20,
      reviewPaths: [],
      maxRounds: 2,
    });
    expect(await setup({ files: sized(20), answer: jevAnswer(0.9, 0.5), thresholds }).pick("run1", input)).toEqual({
      ...skim,
      model: "jev-latest@1.14.0",
      pOutput: 0.9,
      pLight: 0.5,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 20,
      reviewPaths: [],
      maxRounds: 2,
      codeLines: 20,
      testLines: 0,
    });
    // 120 is over the default 50: with the default, the same branch gives no skim.
    const wide = () => ({ ...THRESHOLDS, skimMaxLines: 120 });
    expect(await setup({ files: sized(120), answer: jevAnswer(0.9, 0.5), thresholds: wide }).pick("run1", input)).toMatchObject({ ...skim, skimMaxLines: 120 });
    expect(await setup({ files: sized(120), answer: jevAnswer(0.9, 0.5) }).pick("run1", input)).toMatchObject({ review: "full", skimMaxLines: 50, reviewPaths: [], codeLines: 120, testLines: 0 });
  });

  it("a limit of 0 gives skim only to a branch with no changed lines", async () => {
    const thresholds = () => ({ ...THRESHOLDS, skimMaxLines: 0 });
    const empty = [{ path: "a.ts", added: 0, removed: 0 }];
    expect(await setup({ files: empty, answer: jevAnswer(0.9, 0.5), thresholds }).pick("run1", input)).toMatchObject({ ...skim, skimMaxLines: 0 });
    const one = [{ path: "a.ts", added: 1, removed: 0 }];
    expect(await setup({ files: one, answer: jevAnswer(0.9, 0.5), thresholds }).pick("run1", input)).toMatchObject({ review: "full", skimMaxLines: 0 });
    expect(await setup({ files: sized(11), answer: jevAnswer(0.9, 0.5), thresholds }).pick("run1", input)).toMatchObject({ review: "full", skimMaxLines: 0 });
  });

  it("a new skimMaxLines applies to the next pick, with no restart", async () => {
    let thresholds = THRESHOLDS;
    const { pick } = setup({ files: sized(80), answer: jevAnswer(0.9, 0.5), thresholds: () => thresholds });
    expect(await pick("run1", input)).toMatchObject({ review: "full", skimMaxLines: 50, reviewPaths: [], codeLines: 80, testLines: 0 });
    thresholds = { ...THRESHOLDS, skimMaxLines: 80 };
    expect(await pick("run1", input)).toMatchObject({ ...skim, skimMaxLines: 80 });
  });
});

describe("the Jev handoff call", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A repo with a main branch and a branch that changes a text file, adds a binary file, renames a file and adds a
  // file with a non-ASCII path under a full review path.
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "handoff-shape-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(dir, "a.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(dir, "old.md"), "notes\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.ts"), "one\nconst SECRET_CONTENT = 1;\nthree\nfour\n");
    writeFileSync(join(dir, "logo.png"), Buffer.from([0, 1, 2, 0, 255]));
    git("mv", "old.md", "new.md");
    mkdirSync(join(dir, "docs/adrs"), { recursive: true });
    writeFileSync(join(dir, "docs/adrs/0032-café.md"), "# Café\n");
    git("add", ".");
    git("commit", "-q", "-m", "change");
    return dir;
  }

  it("reads the paths and the line counts of the branch against the base, with a binary file, a rename and a non-ASCII path", async () => {
    const { files, paths } = await branchLineCounts(repo(), "main");
    expect(paths.sort()).toEqual(files.map((f) => f.path).sort());
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "a.ts", added: 2, removed: 1 },
      { path: "docs/adrs/0032-café.md", added: 1, removed: 0 },
      { path: "logo.png", added: null, removed: null },
      { path: "new.md", added: 1, removed: 0 },
      { path: "old.md", added: 0, removed: 1 },
    ]);
  });

  it("sends the filtered state: the context, the issue and the files with their counts, and no diff or file content (ADR 0015)", async () => {
    const answer = { model: "jev-1.14.0", answers: { proof: { probabilities: { shots: 0.2, output: 0.8 } }, review: { probabilities: { light: 0.3, full: 0.7 } } } };
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(answer)));
    const logs: string[] = [];
    const jev = createJev("t", { env: { GH_TOKEN: "runner-gh-value" }, log: (m) => logs.push(m), fetch });
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => REVIEW_PATHS, thresholds: () => THRESHOLDS, log: (m) => logs.push(m) });

    const shape = await pick("run1", { fullHandoff: false, worktree: repo(), base: "main", table: FIXTURE_TABLE, title: "Use runner-gh-value", description: "Spec." });

    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(body.questions).toEqual(handoff.questions);
    expect(body.state).toEqual([
      handoff.context,
      "Title: Use [redacted]\n\nDescription:\nSpec.",
      "Branch files: 5 (1 binary, not in the line counts), code files: 5, +4 -2 lines, test files: 0, +0 -0 lines\n+2 -1 a.ts\n+1 -0 docs/adrs/0032-café.md\nbinary logo.png\n+1 -0 new.md\n+0 -1 old.md",
    ]);
    const sent = String(fetch.mock.calls[0]![1]?.body);
    expect(sent).not.toContain("SECRET_CONTENT");
    expect(sent).not.toContain("@@");
    expect(logs).toEqual(["jev handoff: 1 redactions"]);
    // The branch adds an ADR, so the review is full with the reason review-path.
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path", model: "jev-latest@1.14.0" });
  });

  // A stacked branch: feature starts on stack, stack is amended after that, so the merge base of feature and
  // stack is the commit of main. The stack PR adds a migration, a full review path. With content, the amend also
  // changes the migration. With reset, a force-push takes the commit of the stack PR out of stack, and stack is main again.
  // The stack PR also adds src/big.ts, a file that is not a full review path.
  function stackedRepo({ content = false, reset = false }: { content?: boolean; reset?: boolean } = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "handoff-shape-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(dir, "a.ts"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "stack");
    mkdirSync(join(dir, "packages/api/migrations"), { recursive: true });
    writeFileSync(join(dir, "packages/api/migrations/0001_x.sql"), "create table x;\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/big.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
    git("add", ".");
    git("commit", "-q", "-m", "stack");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "feat.ts"), "export const x = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "feature");
    git("checkout", "-q", "stack");
    if (content) writeFileSync(join(dir, "packages/api/migrations/0001_x.sql"), "create table x;\ncreate index y on x;\n");
    if (reset) git("reset", "-q", "--hard", "main");
    else git("commit", "-q", "-a", "--amend", "-m", "stack, amended");
    git("checkout", "-q", "feature");
    return dir;
  }

  it("a stacked base that was amended after the branch: only the paths of the branch, not the paths of the base PR", async () => {
    const dir = stackedRepo();
    expect(await branchLineCounts(dir, "stack")).toEqual({ files: [{ path: "feat.ts", added: 1, removed: 0 }], paths: ["feat.ts"] });
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async (_call: { files: BranchFile[] }, _signal?: AbortSignal) => jevAnswer(0.9, 0.9)) } satisfies JevPort;
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => REVIEW_PATHS, thresholds: () => THRESHOLDS, log: () => {} });
    expect(await pick("run1", { fullHandoff: false, worktree: dir, base: "stack", table: FIXTURE_TABLE, ...ISSUE })).toMatchObject({ review: "skim", reviewReason: "size" });
  });

  // With no reflog of stack, git finds no fork point, and the files start at the merge base, the commit of main.
  it("a stacked base that was amended after the branch, with no fork point: only the paths that differ from the base", async () => {
    const dir = stackedRepo();
    execFileSync("git", ["reflog", "expire", "--expire=now", "--all"], { cwd: dir, stdio: "pipe" });
    expect(await branchLineCounts(dir, "stack")).toEqual({ files: [{ path: "feat.ts", added: 1, removed: 0 }], paths: ["feat.ts"] });
  });

  // The paths keep the migration: the branch has a version of it that differs from the base. Rule 4 gives the full
  // review then, so the error is on the safe side.
  it("a stacked base that was amended with a change of its files after the branch: only the files of the branch go to Jev", async () => {
    expect(await branchLineCounts(stackedRepo({ content: true }), "stack")).toEqual({
      files: [{ path: "feat.ts", added: 1, removed: 0 }],
      paths: ["feat.ts", "packages/api/migrations/0001_x.sql"],
    });
  });

  it("a stacked base reset to drop a commit with a migration that the branch has: review full, reason review-path", async () => {
    const dir = stackedRepo({ reset: true });
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async (_call: { files: BranchFile[] }, _signal?: AbortSignal) => jevAnswer(0.9, 0.9)) } satisfies JevPort;
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => REVIEW_PATHS, thresholds: () => THRESHOLDS, log: () => {} });
    expect(await pick("run1", { fullHandoff: false, worktree: dir, base: "stack", table: FIXTURE_TABLE, ...ISSUE })).toMatchObject({
      review: "full",
      reviewReason: "review-path",
      reviewPaths: ["packages/api/migrations/0001_x.sql"],
      maxRounds: 2,
    });
  });

  // The reset takes src/big.ts out of stack, so the PR brings it after step 0 merges the base, and Jev gets it.
  it("a stacked base reset to drop a commit that the branch has: Jev gets the files of that commit with their counts", async () => {
    expect(await branchLineCounts(stackedRepo({ reset: true }), "stack")).toEqual({
      files: [
        { path: "feat.ts", added: 1, removed: 0 },
        { path: "packages/api/migrations/0001_x.sql", added: 1, removed: 0 },
        { path: "src/big.ts", added: 3, removed: 0 },
      ],
      paths: ["feat.ts", "packages/api/migrations/0001_x.sql", "src/big.ts"],
    });
  });

  it("a non-ASCII path under a full review path gives the full review with the reason review-path", async () => {
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async (_call: { files: BranchFile[] }, _signal?: AbortSignal) => jevAnswer(0.9, 0.9)) } satisfies JevPort;
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => REVIEW_PATHS, thresholds: () => THRESHOLDS, log: () => {} });
    const shape = await pick("run1", { fullHandoff: false, worktree: repo(), base: "main", table: FIXTURE_TABLE, ...ISSUE });
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path", reviewPaths: ["docs/adrs/0032-café.md"] });
    expect(jev.handoff.mock.calls[0]![0].files.map((f) => f.path)).toContain("docs/adrs/0032-café.md");
  });

  it("refuses an answer with no probability for output or light", async () => {
    const reply = (answers: unknown) => vi.fn(async () => new Response(JSON.stringify({ model: "jev-1.14.0", answers })));
    const call = { ...ISSUE, files: markTests(FILES, DEFAULT_TEAM_SETTINGS.testPaths) };
    await expect(createJev("t", { env: {}, fetch: reply({ review: { probabilities: { light: 1 } } }) }).handoff(call)).rejects.toMatchObject({ failure: "rejected" });
    await expect(createJev("t", { env: {}, fetch: reply({ proof: { probabilities: { output: 1 } } }) }).handoff(call)).rejects.toMatchObject({ failure: "rejected" });
  });

  it("lists at most 100 files, with the totals over all of them", () => {
    const many = Array.from({ length: 102 }, (_, i) => ({ path: `f${i}.ts`, added: 1, removed: 1, test: i % 2 === 1 }));
    const text = handoffFilesText(many).split("\n");
    expect(text[0]).toBe("Branch files: 102, code files: 51, +51 -51 lines, test files: 51, +51 -51 lines");
    expect(text).toHaveLength(102);
    expect(text.at(-1)).toBe("… 2 more …");
    expect(handoffFilesText([])).toBe("No branch files.");
  });

  it("counts the binary files in the totals line, also a binary file after the cut, and adds no count with no binary file", () => {
    const many = [
      ...Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.ts`, added: 1, removed: 1, test: false })),
      { path: "logo.png", added: null, removed: null, test: false },
    ];
    expect(handoffFilesText(many).split("\n")[0]).toBe("Branch files: 102 (1 binary, not in the line counts), code files: 102, +101 -101 lines, test files: 0, +0 -0 lines");
    expect(handoffFilesText(many)).not.toContain("logo.png");
    expect(handoffFilesText([{ path: "a.ts", added: 2, removed: 1, test: false }])).toBe("Branch files: 1, code files: 1, +2 -1 lines, test files: 0, +0 -0 lines\n+2 -1 a.ts");
  });

  it("gives the code lines and the test lines apart, and marks the line of each test file (WT-916)", () => {
    const files = [
      { path: "packages/runner/src/a.ts", added: 30, removed: 10, test: false },
      { path: "packages/runner/test/a.test.ts", added: 120, removed: 0, test: true },
      { path: "packages/runner/test/fixture.png", added: null, removed: null, test: true },
    ];
    expect(handoffFilesText(files)).toBe(
      [
        "Branch files: 3 (1 binary, not in the line counts), code files: 1, +30 -10 lines, test files: 2, +120 -0 lines",
        "+30 -10 packages/runner/src/a.ts",
        "test +120 -0 packages/runner/test/a.test.ts",
        "test binary packages/runner/test/fixture.png",
      ].join("\n"),
    );
  });
});

describe("the test files of the pick of the shape", () => {
  const TESTS = DEFAULT_TEAM_SETTINGS.testPaths;
  // 40 code lines and 120 test lines: 160 lines in all.
  const FIX: BranchFile[] = [
    { path: "packages/runner/src/handoff-shape.ts", added: 30, removed: 10 },
    { path: "packages/runner/test/handoff-shape.test.ts", added: 120, removed: 0 },
  ];

  it("marks a path that matches a glob of testPaths as a test file", () => {
    expect(markTests(FIX, TESTS).map((f) => f.test)).toEqual([false, true]);
    expect(markTests(FIX, []).map((f) => f.test)).toEqual([false, false]);
  });

  it("smallBranch counts only the code lines: 40 code lines and 120 test lines are small at 50", () => {
    expect(smallBranch(markTests(FIX, TESTS), 50)).toBe(true);
    expect(smallBranch(markTests(FIX, []), 50)).toBe(false);
    expect(smallBranch(markTests(FIX, TESTS), 39)).toBe(false);
  });

  it("smallBranch skips a binary test file, and a binary code file still fails the size rule", () => {
    const fixture = { path: "packages/runner/test/fixture.png", added: null, removed: null };
    expect(smallBranch(markTests([...FIX, fixture], TESTS), 50)).toBe(true);
    expect(smallBranch(markTests([...FIX, { ...fixture, path: "packages/web/public/logo.png" }], TESTS), 50)).toBe(false);
  });

  it("a branch with 40 code lines and 120 test lines gets skim at skimMaxLines 50, and the shape records the lines", async () => {
    const { pick } = setup({ files: FIX, answer: jevAnswer(0.9, 0.5), testPaths: () => TESTS });
    const shape = await pick("run1", input);
    expect(shape).toEqual({
      proof: "output",
      proofReason: "jev",
      review: "skim",
      reviewReason: "size",
      model: "jev-latest@1.14.0",
      pOutput: 0.9,
      pLight: 0.5,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 50,
      reviewPaths: [],
      codeLines: 40,
      testLines: 120,
      maxRounds: 2,
    });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
    // With no test globs, the same branch is 160 code lines.
    expect(await setup({ files: FIX, answer: jevAnswer(0.9, 0.5), testPaths: () => [] }).pick("run1", input)).toMatchObject({
      review: "full",
      reviewReason: "jev-unsure",
      codeLines: 160,
      testLines: 0,
    });
  });

  it("pickShape gives skim to a branch that the size rule passes, and records the lines that it gets", () => {
    const files = markTests(FIX, TESTS);
    expect(
      pickShape({ fullHandoff: false, answer: jevAnswer(0.9, 0.5), small: smallBranch(files, 50), thresholds: THRESHOLDS, lines: branchLines(files), maxRounds: 2 }),
    ).toMatchObject({ review: "skim", reviewReason: "size", codeLines: 40, testLines: 120 });
  });

  it("the Jev request of JevPort.handoff carries the code lines and the test lines apart", async () => {
    const answer = { model: "jev-1.14.0", answers: { proof: { probabilities: { output: 0.9 } }, review: { probabilities: { light: 0.5 } } } };
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(answer)));
    await createJev("t", { env: {}, fetch }).handoff({ ...ISSUE, files: markTests(FIX, TESTS) });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(body.state.at(-1)).toBe(
      [
        "Branch files: 2, code files: 1, +30 -10 lines, test files: 1, +120 -0 lines",
        "+30 -10 packages/runner/src/handoff-shape.ts",
        "test +120 -0 packages/runner/test/handoff-shape.test.ts",
      ].join("\n"),
    );
    expect(body.state[0]).toContain("the tests of a change do not make it large");
  });

  it("teamHandoffShape reads testPaths of the settings at each pick", async () => {
    let testPaths = TESTS;
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => jevAnswer(0.9, 0.5)) } satisfies JevPort;
    const lineCounts = async () => ({ files: FIX, paths: FIX.map((f) => f.path) });
    const pick = teamHandoffShape({ jev, settings: () => ({ ...DEFAULT_TEAM_SETTINGS, testPaths }), lineCounts, log: () => {} });
    expect(await pick("run1", input)).toMatchObject({ review: "skim", codeLines: 40, testLines: 120 });
    testPaths = ["docs/**"];
    expect(await pick("run2", input)).toMatchObject({ review: "full", codeLines: 160, testLines: 0 });
  });

  it("teamHandoffShape reads one version of the settings for a pick, also when a version comes during the Jev call", async () => {
    const v1 = { ...DEFAULT_TEAM_SETTINGS, testPaths: TESTS, skimMaxLines: 30 };
    const v2 = { ...DEFAULT_TEAM_SETTINGS, testPaths: [], skimMaxLines: 45 };
    let current = v1;
    const handoff = vi.fn(async () => {
      current = v2;
      return jevAnswer(0.9, 0.5);
    });
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff } satisfies JevPort;
    const lineCounts = async () => ({ files: FIX, paths: FIX.map((f) => f.path) });
    const pick = teamHandoffShape({ jev, settings: () => current, lineCounts, log: () => {} });
    // v1: 40 code lines on a limit of 30. v2 alone: 160 code lines on a limit of 45. Neither version gives skim.
    expect(await pick("run1", input)).toMatchObject({ review: "full", reviewReason: "jev-unsure", skimMaxLines: 30, codeLines: 40, testLines: 120 });
    expect(handoff).toHaveBeenCalledTimes(1);
  });
});

// The case of WT-833 in real git: a reused worktree whose branch is behind origin/<branch> by a commit of 300 added
// lines. The pick reads the counts of HEAD, so it gives skim before the fast-forward and full after it.
describe("the branch before the pick (WT-833)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const gitIn = (cwd: string) => (...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" });
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `export const l${i} = ${i};\n`).join("");

  // origin has main and the branch with two commits: 3 added lines, then 300. The worktree is a clone with the branch
  // at the first commit, and a fetch that brought the second: its HEAD is behind origin/<branch> by one commit.
  function behindWorktree(): string {
    const origin = mkdtempSync(join(tmpdir(), "handoff-ff-origin-"));
    const worktree = mkdtempSync(join(tmpdir(), "handoff-ff-worktree-"));
    dirs.push(origin, worktree);
    const o = gitIn(origin);
    o("init", "-q", "-b", "main");
    writeFileSync(join(origin, "a.ts"), "one\n");
    o("add", ".");
    o("commit", "-q", "-m", "base");
    o("checkout", "-q", "-b", "feature");
    writeFileSync(join(origin, "feat.ts"), lines(3));
    o("add", ".");
    o("commit", "-q", "-m", "three lines");
    const w = gitIn(worktree);
    w("clone", "-q", "-b", "feature", origin, ".");
    writeFileSync(join(origin, "big.ts"), lines(300));
    o("add", ".");
    o("commit", "-q", "-m", "300 lines");
    o("checkout", "-q", "main");
    w("fetch", "-q", "origin");
    return worktree;
  }

  const added = ({ files }: { files: BranchFile[] }) => files.reduce((sum, f) => sum + (f.added ?? 0), 0);
  // Jev is sure of output and unsure of light, so the review is skim at most 50 lines and full above.
  const pickOf = () => {
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => jevAnswer(0.9, 0.5)) } satisfies JevPort;
    return createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => [], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), log: () => {} });
  };
  const pickInput = (worktree: string) => ({ fullHandoff: false, worktree, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE });

  it("before the fast-forward, the counts miss the 300 lines and the pick gives skim", async () => {
    const worktree = behindWorktree();
    expect(added(await branchLineCounts(worktree, "origin/main"))).toBe(3);
    expect(await pickOf()("run1", pickInput(worktree))).toMatchObject({ review: "skim", reviewReason: "size" });
  });

  it("fastForward moves the branch to origin/<branch>, then the counts have the 300 lines and the pick gives full", async () => {
    const worktree = behindWorktree();
    expect(await createGitHub({ env: gitEnv }).fastForward({ cwd: worktree, branch: "feature" })).toEqual({ ahead: 0, behind: 1 });
    expect(added(await branchLineCounts(worktree, "origin/main"))).toBe(303);
    expect(await pickOf()("run1", pickInput(worktree))).toMatchObject({ review: "full", reviewReason: "jev-unsure" });
  });
});

// The handoff after a merge run (#510 B1) in real git: the round covers the head of the branch, and the merge run
// merges main into it. A clean merge has no commit with changes of its own. A merge with a conflict fix has one, and
// the pick reads only its own changes: not the 300 lines of the branch, and not the files that main brought.
describe("the range of a handoff run after a closed round", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `export const l${i} = ${i};\n`).join("");
  const github = createGitHub({ env: gitEnv });

  // main and a branch with 300 lines in feat.ts and an edit of a.ts. The round covers the head of the branch. Then
  // main adds other.ts, and with conflict also edits a.ts. The merge run merges origin/main into the branch, and
  // resolves a conflict with a line of its own. extra: after the round and before the merge, a commit with one parent
  // (for example of an answer run) adds 300 lines in fix.ts.
  function mergedRepo({ conflict, extra = false }: { conflict: boolean; extra?: boolean }): { dir: string; covers: string } {
    const dir = mkdtempSync(join(tmpdir(), "handoff-range-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "pipe" }).toString().trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.ts"), "one\ntwo\nthree\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "feat.ts"), lines(300));
    writeFileSync(join(dir, "a.ts"), "one\nbranch\nthree\n");
    git("add", ".");
    git("commit", "-q", "-m", "feature");
    const covers = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "other.ts"), lines(20));
    if (conflict) writeFileSync(join(dir, "a.ts"), "one\nmain\nthree\n");
    git("add", ".");
    git("commit", "-q", "-m", "main moves");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
    if (extra) {
      writeFileSync(join(dir, "fix.ts"), lines(300));
      git("add", ".");
      git("commit", "-q", "-m", "answer");
    }
    try {
      git("merge", "-q", "--no-edit", "origin/main");
    } catch {
      writeFileSync(join(dir, "a.ts"), "one\nbranch and main\nthree\n");
      git("add", "a.ts");
      git("commit", "-q", "--no-edit");
    }
    return { dir, covers };
  }

  const after = (dir: string, covers: string) =>
    afterRound({ rounds: async () => [{ coversSha: covers, reviewerRunId: "run2" }], github, cwd: dir, prUrl: "https://github.com/o/r/pull/9", head: "HEAD", base: "main" });

  it("a clean merge of main has no commit with changes of its own after the round", async () => {
    const { dir, covers } = mergedRepo({ conflict: false });
    const result = await after(dir, covers);
    expect(result).toMatchObject({ kind: "commits", from: covers, commits: [] });
    expect(reviewRange(result)).toBeUndefined();
  });

  it("a merge with a conflict fix is the range, and the pick reads only its own changes", async () => {
    const { dir, covers } = mergedRepo({ conflict: true });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
    const range = reviewRange(await after(dir, covers));
    expect(range).toEqual({ from: covers, to: head, commits: [head] });
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => jevAnswer(0.9, 0.9)) } satisfies JevPort;
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => ["feat.ts", "other.ts"], thresholds: () => THRESHOLDS, log: () => {} });
    const shape = await pick("run1", { fullHandoff: false, worktree: dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range });
    // The own changes of the merge against the merge that git makes again: the conflict and its fix in a.ts.
    expect(jev.handoff).toHaveBeenCalledWith({ ...ISSUE, files: [{ path: "a.ts", added: 1, removed: 5, test: false }], range: "merge" }, undefined);
    // The state of Jev says that the run reviews again only the changes of the merge.
    expect(handoffState({ ...ISSUE, files: [], range: "merge" })).toContain(AFTER_MERGE_STATE);
    expect(handoffState({ ...ISSUE, files: [], range: "merge" })).not.toContain(AFTER_ROUND_STATE);
    expect(handoffState({ ...ISSUE, files: [] })).not.toContain(AFTER_MERGE_STATE);
    // feat.ts and other.ts are not in the range, so no full review path matches: the merge rule gives skim.
    expect(shape).toMatchObject({ review: "skim", reviewReason: "merge", reviewPaths: [], range: { ...range, files: ["a.ts"] } });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("a 300-line commit with one parent before a clean merge: no merge rule, so Jev pLight 0.1 gives full with the reason jev-unsure, and no Jev the safe shape", async () => {
    const { dir, covers } = mergedRepo({ conflict: false, extra: true });
    const range = reviewRange(await after(dir, covers));
    // The clean merge is not in the range: only the commit with one parent.
    expect(range?.commits).toHaveLength(1);
    expect(await rangeMergesOnly(dir, range!.commits, "origin/main")).toBe(false);
    const handoff = vi.fn(async () => jevAnswer(0.9, 0.1));
    const settings = { maxRounds: () => 2, testPaths: () => [], reviewPaths: () => [], thresholds: () => THRESHOLDS, log: () => {} };
    const pick = createHandoffShape({ jev: { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff }, ...settings });
    const shape = await pick("run1", { fullHandoff: false, worktree: dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range });
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "jev-unsure", codeLines: 300, range: { ...range, files: ["fix.ts"] } });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
    const noJev = await createHandoffShape({ jev: undefined, ...settings })("run1", { fullHandoff: false, worktree: dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range });
    expect(noJev).toMatchObject({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", reviewPaths: null, range: { ...range, files: null } });
    expect(HandoffShape.safeParse(noJev).success).toBe(true);
  });

  it("a range with a conflict merge and a commit with one parent: no merge rule; a range with only the conflict merge: the merge rule", async () => {
    const mixed = mergedRepo({ conflict: true, extra: true });
    const range = reviewRange(await after(mixed.dir, mixed.covers));
    expect(range?.commits).toHaveLength(2);
    expect(await rangeMergesOnly(mixed.dir, range!.commits, "origin/main")).toBe(false);
    const pick = createHandoffShape({ jev: undefined, maxRounds: () => 2, testPaths: () => [], reviewPaths: () => [], thresholds: () => THRESHOLDS, log: () => {} });
    expect(await pick("run1", { fullHandoff: false, worktree: mixed.dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range })).toMatchObject({ review: "full", reviewReason: "no-jev" });
    const merged = mergedRepo({ conflict: true });
    const only = reviewRange(await after(merged.dir, merged.covers));
    expect(await rangeMergesOnly(merged.dir, only!.commits, "origin/main")).toBe(true);
    expect(await pick("run1", { fullHandoff: false, worktree: merged.dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range: only })).toMatchObject({ review: "skim", reviewReason: "merge" });
  });

  it("rangeMergesOnly: a merge of a branch that is not on the base is not a merge of the base, and a commit that git cannot read throws", async () => {
    const { dir } = mergedRepo({ conflict: false });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "pipe" }).toString().trim();
    git("checkout", "-q", "-b", "side", "HEAD~1");
    writeFileSync(join(dir, "side.ts"), "side\n");
    git("add", ".");
    git("commit", "-q", "-m", "side");
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-edit", "side");
    expect(await rangeMergesOnly(dir, [git("rev-parse", "HEAD")], "origin/main")).toBe(false);
    await expect(rangeMergesOnly(dir, ["c".repeat(40)], "origin/main")).rejects.toThrow();
  });

  it("the own changes of a commit with one parent are its diff against the parent, and a path in two commits adds its counts", async () => {
    const { dir } = mergedRepo({ conflict: false });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "pipe" }).toString().trim();
    writeFileSync(join(dir, "a.ts"), "one\nfix\nthree\nfour\n");
    git("commit", "-q", "-am", "fix");
    const first = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "a.ts"), "one\nfix\nthree\nfour\nfive\n");
    git("commit", "-q", "-am", "fix again");
    expect(await rangeLineCounts(dir, [git("rev-parse", "HEAD"), first])).toEqual({ files: [{ path: "a.ts", added: 3, removed: 1 }], paths: ["a.ts"] });
  });

  // A handoff run after a dev run (Fix here) with a closed round (WT-1022): the round covers the 300-line branch, and
  // the fix after it changes 2 lines.
  it("a fix after the round is the range: Jev gets the round line and only the files of the fix, and a sure answer gives output and skim", async () => {
    const { dir } = mergedRepo({ conflict: false });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "pipe" }).toString().trim();
    const covers = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "a.ts"), "one\nfix\nthree\n");
    git("commit", "-q", "-am", "fix the font size");
    const fix = git("rev-parse", "HEAD");
    const range = reviewRange(await after(dir, covers));
    expect(range).toEqual({ from: covers, to: fix, commits: [fix] });
    expect(await rangeMergesOnly(dir, range!.commits, "origin/main")).toBe(false);
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => jevAnswer(0.9, 0.1)) } satisfies JevPort;
    const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => [], reviewPaths: () => [], thresholds: () => THRESHOLDS, log: () => {} });
    const shape = await pick("run1", { fullHandoff: false, worktree: dir, base: "origin/main", table: FIXTURE_TABLE, ...ISSUE, range });
    expect(jev.handoff).toHaveBeenCalledWith({ ...ISSUE, files: [{ path: "a.ts", added: 1, removed: 1, test: false }], range: "round" }, undefined);
    const state = handoffState({ ...ISSUE, files: [], range: "round" });
    expect(state).toContain(AFTER_ROUND_STATE);
    expect(state).not.toContain(AFTER_MERGE_STATE);
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", codeLines: 2, range: { ...range, files: ["a.ts"] } });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("the user override has no range", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: null };
    expect(pickShape({ fullHandoff: true, answer: null, maxRounds: 2, range }).range).toBeUndefined();
    expect(HandoffShape.safeParse({ ...pickShape({ fullHandoff: true, answer: null, maxRounds: 2 }), range }).success).toBe(false);
  });
});

// The handoff after a merge run gets the skim review with the reason merge (WT-1012): the rows of its Contract table.
describe("the merge rule of the pick of the shape", () => {
  const RANGE = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)] };
  const ranged = { ...input, range: RANGE };
  const read = { ...RANGE, files: FILES.map((f) => f.path) };
  // 15 code lines and 40 code lines: FILES with no test globs is 55 lines, over the limit of the size rule.
  const lines = { codeLines: 55, testLines: 0 };
  const noJevKeys = { model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null };

  it("watch.fullHandoff: shots and full with the reason user, no range, no git read and no Jev call", async () => {
    const { pick, port, rangeCounts, lineCounts, mergesOnly } = setup();
    const shape = await pick("run1", { ...ranged, fullHandoff: true });
    expect(shape).toMatchObject({ proof: "shots", proofReason: "user", review: "full", reviewReason: "user" });
    expect("range" in shape).toBe(false);
    expect(rangeCounts).not.toHaveBeenCalled();
    expect(lineCounts).not.toHaveBeenCalled();
    expect(mergesOnly).not.toHaveBeenCalled();
    expect(port.handoff).not.toHaveBeenCalled();
  });

  it("no range: rule 2 and the size rule apply as with no merge run", async () => {
    const { pick, rangeCounts, mergesOnly } = setup({ files: [{ path: "a.ts", added: 5, removed: 0 }], answer: jevAnswer(0.9, 0.1) });
    expect(await pick("run1", input)).toMatchObject({ review: "skim", reviewReason: "size" });
    expect(rangeCounts).not.toHaveBeenCalled();
    expect(mergesOnly).not.toHaveBeenCalled();
    const noToken = setup({ jev: false });
    expect(await noToken.pick("run1", input)).toMatchObject({ proofReason: "no-jev", reviewReason: "no-jev", reviewPaths: null });
    expect(noToken.lineCounts).not.toHaveBeenCalled();
  });

  it("the read of the range files fails: shots and full with the reason no-jev, and no files in the range", async () => {
    for (const jev of [true, false]) {
      const { pick, port, lines: log } = setup({ jev, files: new Error("git show failed") });
      const shape = await pick("run1", ranged);
      expect(shape).toEqual({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", ...noJevKeys, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2, range: { ...RANGE, files: null } });
      expect(port.handoff).not.toHaveBeenCalled();
      expect(log).toEqual([`run run1: the files of aaaaaaa..bbbbbbb: git show failed. The handoff gets the safe shape.`]);
      expect(HandoffShape.safeParse(shape).success).toBe(true);
    }
  });

  it("a range file matches a full review path and Jev answers: the proof of rule 3, and full with the reason review-path", async () => {
    const { pick } = setup({ reviewPaths: () => ["packages/runner/src/**"], answer: jevAnswer(0.9, 0.95) });
    const shape = await pick("run1", ranged);
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/claim.ts"], range: read });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("a range file matches a full review path with no Jev answer: shots with the reason no-jev, and full with the reason review-path", async () => {
    for (const arrange of [{ jev: false }, { answer: new Error("jev down") }]) {
      const { pick, rangeCounts } = setup({ ...arrange, reviewPaths: () => ["packages/runner/src/**"] });
      const shape = await pick("run1", ranged);
      expect(shape).toEqual({
        proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "review-path", ...noJevKeys,
        reviewPaths: ["packages/runner/src/claim.ts"], ...lines, maxRounds: 2, range: read,
      });
      expect(rangeCounts).toHaveBeenCalledWith("/wt", RANGE.commits);
      expect(HandoffShape.safeParse(shape).success).toBe(true);
    }
  });

  it("no JEV_API_TOKEN: the runner reads the range files, and the shape is shots with the reason no-jev and skim with the reason merge", async () => {
    const { pick, port, rangeCounts, lineCounts } = setup({ jev: false });
    const shape = await pick("run1", ranged);
    expect(shape).toEqual({ proof: "shots", proofReason: "no-jev", review: "skim", reviewReason: "merge", ...noJevKeys, reviewPaths: [], ...lines, maxRounds: 2, range: read });
    expect(rangeCounts).toHaveBeenCalledWith("/wt", RANGE.commits);
    expect(lineCounts).toHaveBeenCalledTimes(1);
    expect(port.handoff).not.toHaveBeenCalled();
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("the Jev call fails: one log line, shots with the reason no-jev, and skim with the reason merge", async () => {
    const { pick, lines: log } = setup({ answer: new Error("jev down") });
    const shape = await pick("run1", ranged);
    expect(shape).toEqual({ proof: "shots", proofReason: "no-jev", review: "skim", reviewReason: "merge", ...noJevKeys, reviewPaths: [], ...lines, maxRounds: 2, range: read });
    expect(log).toEqual(["run run1: jev handoff: jev down. The handoff gets the shots proof."]);
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("Jev answers: the proof of rule 3, and skim with the reason merge whatever pLight, skimMaxLines and the line counts", async () => {
    for (const [pOutput, proof, proofReason] of [[0.9, "output", "jev"], [0.1, "shots", "jev-unsure"]] as const) {
      for (const pLight of [0, 0.5, 1]) {
        for (const skimMaxLines of [0, 50, 1000]) {
          const { pick, port } = setup({ answer: jevAnswer(pOutput, pLight), thresholds: () => ({ ...THRESHOLDS, skimMaxLines }) });
          const shape = await pick("run1", ranged);
          expect(shape).toEqual({
            proof, proofReason, review: "skim", reviewReason: "merge", model: "jev-latest@1.14.0", pOutput, pLight,
            outputThreshold: THRESHOLDS.output, lightThreshold: THRESHOLDS.light, skimMaxLines, reviewPaths: [], ...lines, maxRounds: 2, range: read,
          });
          expect(port.handoff).toHaveBeenCalledWith(expect.objectContaining({ range: "merge" }), undefined);
          expect(HandoffShape.safeParse(shape).success).toBe(true);
        }
      }
    }
  });

  it("pickShape: a range with no files read and no answer is the safe shape; a range with files read and no answer takes the merge rule", () => {
    expect(pickShape({ fullHandoff: false, answer: null, maxRounds: 2, range: { ...RANGE, files: null } })).toMatchObject({ proofReason: "no-jev", reviewReason: "no-jev", reviewPaths: null });
    expect(pickShape({ fullHandoff: false, answer: null, maxRounds: 2, range: { ...RANGE, files: [] }, mergeOnly: true, lines: { code: 3, test: 1 } })).toMatchObject({
      proofReason: "no-jev", review: "skim", reviewReason: "merge", reviewPaths: [], codeLines: 3, testLines: 1,
    });
    // No range: rule 2 ends the pick, also with a matched path.
    expect(pickShape({ fullHandoff: false, answer: null, maxRounds: 2, reviewPaths: ["a.ts"] })).toMatchObject({ reviewReason: "no-jev", reviewPaths: null });
    expect(pickShape({ fullHandoff: false, answer: jevAnswer(0.9, 0.1), small: true, thresholds: THRESHOLDS, maxRounds: 2, range: { ...RANGE, files: [] }, mergeOnly: true })).toMatchObject({
      review: "skim", reviewReason: "merge",
    });
  });

  it("pickShape: a range that is not only merges of the base gets rule 3 and the size rule with an answer, and the safe shape with none", () => {
    const range = { ...RANGE, files: ["a.ts"] };
    const at = { fullHandoff: false, thresholds: THRESHOLDS, maxRounds: 2, range };
    expect(pickShape({ ...at, answer: jevAnswer(0.9, 0.1) })).toMatchObject({ review: "full", reviewReason: "jev-unsure", range });
    expect(pickShape({ ...at, answer: jevAnswer(0.9, 0.9) })).toMatchObject({ review: "light", reviewReason: "jev" });
    expect(pickShape({ ...at, answer: jevAnswer(0.9, 0.1), small: true })).toMatchObject({ review: "skim", reviewReason: "size" });
    expect(pickShape({ ...at, answer: jevAnswer(0.9, 0.1), reviewPaths: ["a.ts"] })).toMatchObject({ review: "full", reviewReason: "review-path" });
    for (const reviewPaths of [[], ["a.ts"]]) {
      expect(pickShape({ fullHandoff: false, answer: null, maxRounds: 2, range, reviewPaths, lines: { code: 3, test: 0 } })).toMatchObject({
        proofReason: "no-jev", reviewReason: "no-jev", reviewPaths: null, codeLines: null, range,
      });
    }
  });

  it("a range that is not only merges of the base and Jev answers: rule 3 and the size rule, as with no merge rule", async () => {
    const big = setup({ mergeOnly: false, answer: jevAnswer(0.9, 0.1) });
    const shape = await big.pick("run1", ranged);
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "jev-unsure", ...lines, range: read });
    expect(big.mergesOnly).toHaveBeenCalledWith("/wt", RANGE.commits, "origin/main");
    expect(big.port.handoff).toHaveBeenCalledWith(expect.objectContaining({ range: "round" }), undefined);
    expect(HandoffShape.safeParse(shape).success).toBe(true);
    const small = setup({ mergeOnly: false, files: [{ path: "a.ts", added: 5, removed: 0 }], answer: jevAnswer(0.9, 0.1) });
    expect(await small.pick("run1", ranged)).toMatchObject({ review: "skim", reviewReason: "size" });
    const path = setup({ mergeOnly: false, reviewPaths: () => ["packages/runner/src/**"], answer: jevAnswer(0.9, 0.95) });
    expect(await path.pick("run1", ranged)).toMatchObject({ review: "full", reviewReason: "review-path" });
  });

  it("a range that is not only merges of the base and no JEV_API_TOKEN: the safe shape, with no read of the range files", async () => {
    const { pick, rangeCounts, lines: log } = setup({ jev: false, mergeOnly: false, reviewPaths: () => ["packages/runner/src/**"] });
    const shape = await pick("run1", ranged);
    expect(shape).toEqual({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", ...noJevKeys, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2, range: { ...RANGE, files: null } });
    expect(rangeCounts).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("a range that is not only merges of the base and the Jev call fails: the safe shape, with the files of the range", async () => {
    const { pick, lines: log } = setup({ mergeOnly: false, answer: new Error("jev down"), reviewPaths: () => ["packages/runner/src/**"] });
    const shape = await pick("run1", ranged);
    expect(shape).toEqual({ proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", ...noJevKeys, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2, range: read });
    expect(log).toEqual(["run run1: jev handoff: jev down. The handoff gets the safe shape."]);
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("the read of the parents of the range fails: one log line, and the merge rule does not apply", async () => {
    const answered = setup({ mergeOnly: new Error("git rev-list failed"), answer: jevAnswer(0.9, 0.1) });
    expect(await answered.pick("run1", ranged)).toMatchObject({ review: "full", reviewReason: "jev-unsure", range: read });
    expect(answered.lines).toEqual(["run run1: the parents of aaaaaaa..bbbbbbb: git rev-list failed. The merge rule does not apply."]);
    const noToken = setup({ jev: false, mergeOnly: new Error("git rev-list failed") });
    expect(await noToken.pick("run1", ranged)).toMatchObject({ review: "full", reviewReason: "no-jev", range: { ...RANGE, files: null } });
    expect(noToken.rangeCounts).not.toHaveBeenCalled();
  });
});

// A handoff run after a closed round with a range that is not only merges of the base (WT-1022): the rows of its
// Contract table. Jev judges the range, and the size rule reads the lines of the range.
describe("the range after a closed round", () => {
  const RANGE = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)] };
  const ranged = { ...input, range: RANGE };
  const small: BranchFile[] = [{ path: "packages/web/src/a.css", added: 1, removed: 1 }];

  it("Jev sure: output with the reason jev, and skim with the reason size on the lines of the range", async () => {
    const { pick, port } = setup({ mergeOnly: false, files: small, answer: jevAnswer(0.9, 0.1) });
    const shape = await pick("run1", ranged);
    expect(port.handoff).toHaveBeenCalledWith({ ...ISSUE, files: [{ ...small[0], test: false }], range: "round" }, undefined);
    expect(shape).toMatchObject({ proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", codeLines: 2, range: { ...RANGE, files: ["packages/web/src/a.css"] } });
    expect(HandoffShape.safeParse(shape).success).toBe(true);
  });

  it("Jev sure with a range over the size rule: rule 3 gives the review; a full review path wins", async () => {
    expect(await setup({ mergeOnly: false, answer: jevAnswer(0.9, 0.9) }).pick("run1", ranged)).toMatchObject({ proof: "output", review: "light", reviewReason: "jev" });
    expect(await setup({ mergeOnly: false, answer: jevAnswer(0.9, 0.1) }).pick("run1", ranged)).toMatchObject({ proof: "output", review: "full", reviewReason: "jev-unsure" });
    const path = setup({ mergeOnly: false, files: small, reviewPaths: () => ["packages/web/**"], answer: jevAnswer(0.9, 0.9) });
    expect(await path.pick("run1", ranged)).toMatchObject({ proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path" });
  });

  it("Jev not sure: shots with the reason jev-unsure, and the review of rule 3 or rule 4", async () => {
    const light = await setup({ mergeOnly: false, files: small, answer: jevAnswer(0.01, 0.9) }).pick("run1", ranged);
    expect(light).toMatchObject({ proof: "shots", proofReason: "jev-unsure", review: "light", reviewReason: "jev", range: { ...RANGE, files: ["packages/web/src/a.css"] } });
    expect(await setup({ mergeOnly: false, files: small, answer: jevAnswer(0.01, 0.1) }).pick("run1", ranged)).toMatchObject({ proof: "shots", review: "full", reviewReason: "jev-unsure" });
    const path = setup({ mergeOnly: false, files: small, reviewPaths: () => ["packages/web/**"], answer: jevAnswer(0.01, 0.9) });
    expect(await path.pick("run1", ranged)).toMatchObject({ proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "review-path" });
  });

  it("the Jev state: a round line for a round range, a merge line for a range of merges of the base, and no line with no range", () => {
    const state = (range?: "merge" | "round") => handoffState({ ...ISSUE, files: [], ...(range ? { range } : {}) });
    expect([state("round").includes(AFTER_ROUND_STATE), state("round").includes(AFTER_MERGE_STATE)]).toEqual([true, false]);
    expect([state("merge").includes(AFTER_ROUND_STATE), state("merge").includes(AFTER_MERGE_STATE)]).toEqual([false, true]);
    expect([state().includes(AFTER_ROUND_STATE), state().includes(AFTER_MERGE_STATE)]).toEqual([false, false]);
    // The line comes after the issue and before the files.
    expect(state("round").indexOf(AFTER_ROUND_STATE)).toBe(2);
  });
});
