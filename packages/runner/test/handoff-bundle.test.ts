import { type HandoffShape, REVIEW_PATHS_MAX, type ReviewRange } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { handoffSkills } from "../src/handoff/blocks.ts";
import { createHandoffConfigs } from "../src/handoff/configs.ts";
import { pickShape } from "../src/handoff-shape.ts";
import type { HandoffAnswer } from "../src/jev.ts";
import { FIXTURE_SKILLS, FIXTURE_TABLE, fixtureHandoffFiles } from "../../contract/src/handoff-fixture.ts";
import { HANDOFF_CONFIG } from "./fakes.ts";

// The table of the test fixture gives the shape of main's pickShape for each case. handoff-blocks.test.ts checks the
// first message of each shape.

type ShapeThresholds = { output: number; light: number; skimMaxLines: number };
type BranchLines = { code: number; test: number };

// pickShape of main at a3704b53, before the shape table.
const SAFE = {
  proof: "shots",
  review: "full",
  model: null,
  pOutput: null,
  pLight: null,
  outputThreshold: null,
  lightThreshold: null,
  skimMaxLines: null,
  reviewPaths: null,
  codeLines: null,
  testLines: null,
} as const;
function mainPickShape({
  fullHandoff,
  answer,
  small = false,
  reviewPaths = [],
  thresholds,
  lines = { code: 0, test: 0 },
  range,
  mergeOnly = false,
  maxRounds,
}: {
  fullHandoff: boolean;
  answer: HandoffAnswer | null;
  maxRounds: number;
  small?: boolean;
  reviewPaths?: string[];
  thresholds?: ShapeThresholds;
  lines?: BranchLines;
  range?: ReviewRange;
  mergeOnly?: boolean;
}): HandoffShape {
  if (fullHandoff) return { ...SAFE, proofReason: "user", reviewReason: "user", maxRounds };
  const ranged = range ? { range } : {};
  const paths = reviewPaths.slice(0, REVIEW_PATHS_MAX);
  const mergeRule = range !== undefined && mergeOnly;
  const fixed =
    reviewPaths.length > 0
      ? ({ review: "full", reviewReason: "review-path" } as const)
      : mergeRule
        ? ({ review: "skim", reviewReason: "merge" } as const)
        : null;
  if (!answer || !thresholds) {
    if (!fixed || !mergeRule || !range?.files) return { ...SAFE, proofReason: "no-jev", reviewReason: "no-jev", maxRounds, ...ranged };
    return { ...SAFE, proofReason: "no-jev", ...fixed, reviewPaths: paths, codeLines: lines.code, testLines: lines.test, maxRounds, range };
  }
  const { model, pOutput, pLight } = answer;
  const output = pOutput >= thresholds.output;
  const review =
    fixed ??
    (output && small
      ? ({ review: "skim", reviewReason: "size" } as const)
      : pLight >= thresholds.light
        ? ({ review: "light", reviewReason: "jev" } as const)
        : ({ review: "full", reviewReason: "jev-unsure" } as const));
  return {
    ...(output ? { proof: "output", proofReason: "jev" } : { proof: "shots", proofReason: "jev-unsure" }),
    ...review,
    model,
    pOutput,
    pLight,
    outputThreshold: thresholds.output,
    lightThreshold: thresholds.light,
    skimMaxLines: thresholds.skimMaxLines,
    reviewPaths: paths,
    maxRounds,
    codeLines: lines.code,
    testLines: lines.test,
    ...ranged,
  };
}

const RANGE = (files: string[] | null): ReviewRange => ({ from: "a".repeat(40), to: "b".repeat(40), commits: ["c".repeat(40), "d".repeat(40)], files });

describe("the handoff files of a version (WT-949)", () => {
  it("give the skills of the table for each review", () => {
    expect(handoffSkills({ proof: "shots", review: "full" }, HANDOFF_CONFIG)).toEqual(["grill-pr", "proof-pr"]);
    expect(handoffSkills({ proof: "shots", review: "light" }, HANDOFF_CONFIG)).toEqual(["grill-pr-review", "proof-pr"]);
    expect(handoffSkills({ proof: "output", review: "skim" }, HANDOFF_CONFIG)).toEqual(["proof-pr"]);
  });

  it("give the shape of main for each case of a pick with the table of the fixture", () => {
    const thresholds = { output: 0.8, light: 0.7, skimMaxLines: 50 };
    let cases = 0;
    for (const fullHandoff of [false, true])
      for (const answer of [null, ...[0.9, 0.8, 0.1].flatMap((pOutput) => [0.9, 0.7, 0.1].map((pLight) => ({ model: "jev-latest@1.14.0", pOutput, pLight })))])
        for (const withThresholds of [true, false])
          for (const small of [false, true])
            for (const reviewPaths of [[], ["docs/adrs/a.md", "docs/adrs/b.md"]])
              for (const range of [undefined, RANGE(null), RANGE([]), RANGE(["a.ts"])])
                for (const mergeOnly of [false, true]) {
                  const facts = { fullHandoff, answer, maxRounds: 2, small, reviewPaths, ...(withThresholds ? { thresholds } : {}), lines: { code: 7, test: 3 }, ...(range ? { range } : {}), mergeOnly };
                  expect(pickShape(facts, FIXTURE_TABLE), JSON.stringify(facts)).toEqual(mainPickShape(facts));
                  cases++;
                }
    expect(cases).toBe(2 * 10 * 2 * 2 * 2 * 4 * 2);
  });
});

describe("createHandoffConfigs", () => {
  const files = (close: string) => [...fixtureHandoffFiles({ blocks: { close } }), ...FIXTURE_SKILLS];
  const version = (id: string, number: number, f: { path: string; content: string }[], bundle = "wt") => ({ id, number, bundle, files: f });
  const configOf = (result: ReturnType<ReturnType<typeof createHandoffConfigs>["forVersion"]>) => ("config" in result ? result.config : result.error);

  it("gives the config of the handoff files of a version, and reads a version once", () => {
    const configs = createHandoffConfigs({ log: () => {} });
    const v = version("v1", 1, files("## E. Close it, PR #{{pr}}"));
    const config = configOf(configs.forVersion(v));
    expect(config).toMatchObject({ table: FIXTURE_TABLE, blocks: { close: "## E. Close it, PR #{{pr}}" } });
    v.files = [];
    expect(configOf(configs.forVersion(v))).toBe(config);
  });

  it("gives an error that names the version, the bundle and /bundles/<name> to a version with no handoff files, and no built-in text", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    expect(configs.forVersion(version("v1", 1, FIXTURE_SKILLS, "x"))).toEqual({
      error: "No handoff files: version 1 of bundle x has no handoff files. A handoff run needs them: write them in /bundles/x.",
    });
    expect(lines).toEqual([]);
  });

  it("keeps the last good version for a version whose handoff files fail the checks, and logs the errors", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    const good = configOf(configs.forVersion(version("v2", 2, files("Close #{{pr}}"))));
    expect(configOf(configs.forVersion(version("v3", 3, files("Close {{sha}}"))))).toBe(good);
    expect(lines).toEqual([
      "bundle: version 3 of wt: the handoff files fail the checks, so the handoff runs get the handoff files of version 2 of wt: the block handoff/close.md has the unknown placeholder {{sha}}",
    ]);
  });

  it("gives an error to a version that fails the checks with no last good version, and the last good config after a good version", () => {
    const configs = createHandoffConfigs({ log: () => {} });
    const bad = version("v9", 9, files("Close {{sha}}"));
    expect(configs.forVersion(bad)).toEqual({
      error:
        "No handoff files: the handoff files of version 9 of bundle wt fail the checks, and the runner has no good version of the bundle since its start: the block handoff/close.md has the unknown placeholder {{sha}}. A handoff run needs them: write them in /bundles/wt.",
    });
    // The cache keeps no error.
    const good = configOf(configs.forVersion(version("v10", 10, files("Close #{{pr}}"))));
    expect(configOf(configs.forVersion(bad))).toBe(good);
  });

  it("keeps the last good version of each bundle apart: a bad version gets the last good version of its own bundle", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    configs.forVersion(version("wt40", 40, files("Close wt #{{pr}}")));
    const x3 = configOf(configs.forVersion(version("x3", 3, files("Close x #{{pr}}"), "x")));
    expect(configOf(configs.forVersion(version("x4", 4, files("Close {{sha}}"), "x")))).toBe(x3);
    expect(x3).toMatchObject({ blocks: { close: "Close x #{{pr}}" } });
    expect(configs.forVersion(version("y1", 1, files("Close {{sha}}"), "y"))).toHaveProperty("error");
    expect(lines).toEqual([
      "bundle: version 4 of x: the handoff files fail the checks, so the handoff runs get the handoff files of version 3 of x: the block handoff/close.md has the unknown placeholder {{sha}}",
    ]);
  });
});
