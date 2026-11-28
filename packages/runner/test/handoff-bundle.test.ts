import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type HandoffShape, REVIEW_PATHS_MAX, type ReviewRange } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { DEFAULT_HANDOFF, defaultHandoffFiles, handoffSkills } from "../src/handoff/blocks.ts";
import { createHandoffConfigs } from "../src/handoff/configs.ts";
import { pickShape } from "../src/handoff-shape.ts";
import type { HandoffAnswer } from "../src/jev.ts";
import { handoffPrompt } from "../src/prompts.ts";

// The default files give the first message of main (sha256 fixture) and the shape of main's pickShape for each case.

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

describe("the default handoff files (WT-949)", () => {
  it("give the first message of main for each shape, with and without a range, for each round cap", () => {
    const hashes = JSON.parse(readFileSync(new URL("./fixtures/handoff-prompts.sha256.json", import.meta.url), "utf8")) as Record<string, string>;
    const range = { ...RANGE(["x.ts"]), commits: ["c".repeat(40), "d".repeat(40)] };
    expect(Object.keys(hashes)).toHaveLength(24);
    for (const [key, hash] of Object.entries(hashes)) {
      const [review, proof, ranged, rounds] = key.split("-") as ["full" | "light" | "skim", "shots" | "output", string, string];
      const prompt = handoffPrompt(42, { review, proof, maxRounds: Number(rounds), ...(ranged === "range" ? { range } : {}) });
      expect(createHash("sha256").update(prompt).digest("hex"), key).toBe(hash);
    }
  });

  it("give the skills of main for each review", () => {
    expect(handoffSkills({ proof: "shots", review: "full" })).toEqual(["grill-pr", "proof-pr"]);
    expect(handoffSkills({ proof: "shots", review: "light" })).toEqual(["grill-pr-review", "proof-pr"]);
    expect(handoffSkills({ proof: "output", review: "skim" })).toEqual(["proof-pr"]);
  });

  it("give the shape of main for each case of a pick", () => {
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
                  expect(pickShape(facts), JSON.stringify(facts)).toEqual(mainPickShape(facts));
                  cases++;
                }
    expect(cases).toBe(2 * 10 * 2 * 2 * 2 * 4 * 2);
  });
});

describe("createHandoffConfigs", () => {
  const skills = ["grill-pr", "grill-pr-review", "proof-pr"].map((name) => ({ path: `docs/skills/${name}/SKILL.md`, content: "# skill\n" }));
  const files = (close: string) => [...defaultHandoffFiles().map((f) => (f.path === "handoff/close.md" ? { ...f, content: close } : f)), ...skills];
  const version = (id: string, number: number, f: { path: string; content: string }[], bundle = "wt") => ({ id, number, bundle, files: f });

  it("gives the config of the handoff files of a version, and reads a version once", () => {
    const configs = createHandoffConfigs({ log: () => {} });
    const v = version("v1", 1, files("## 6. Close it, PR #{{pr}}"));
    const config = configs.forVersion(v);
    expect(config.blocks.close).toBe("## 6. Close it, PR #{{pr}}");
    v.files = [];
    expect(configs.forVersion(v)).toBe(config);
  });

  it("gives the default files to a version with no handoff files, and logs it", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    expect(configs.forVersion(version("v1", 1, skills))).toBe(DEFAULT_HANDOFF);
    expect(lines).toEqual(["bundle: version 1 of wt has no handoff files: the handoff runs get the default files of the runner"]);
  });

  it("keeps the last good version for a version whose handoff files fail the checks, and logs the errors", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    const bad = (id: string, number: number) => version(id, number, files("Close {{sha}}"));
    expect(configs.forVersion(bad("v0", 1))).toBe(DEFAULT_HANDOFF);
    const good = configs.forVersion(version("v2", 2, files("Close #{{pr}}")));
    expect(configs.forVersion(bad("v3", 3))).toBe(good);
    expect(lines).toEqual([
      "bundle: version 1 of wt: the handoff files fail the checks, so the handoff runs get the default handoff files of the runner: the block handoff/close.md has the unknown placeholder {{sha}}",
      "bundle: version 3 of wt: the handoff files fail the checks, so the handoff runs get the handoff files of version 2 of wt: the block handoff/close.md has the unknown placeholder {{sha}}",
    ]);
  });

  it("a fresh runner gives the default files to a version that fails the checks", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    expect(configs.forVersion(version("v9", 9, files("Close {{sha}}")))).toBe(DEFAULT_HANDOFF);
    expect(lines).toEqual([
      "bundle: version 9 of wt: the handoff files fail the checks, so the handoff runs get the default handoff files of the runner: the block handoff/close.md has the unknown placeholder {{sha}}",
    ]);
  });

  it("keeps the last good version of each bundle apart: a bad version gets the last good version of its own bundle", () => {
    const lines: string[] = [];
    const configs = createHandoffConfigs({ log: (line) => lines.push(line) });
    configs.forVersion(version("wt40", 40, files("Close wt #{{pr}}")));
    const x3 = configs.forVersion(version("x3", 3, files("Close x #{{pr}}"), "x"));
    expect(configs.forVersion(version("x4", 4, files("Close {{sha}}"), "x"))).toBe(x3);
    expect(x3.blocks.close).toBe("Close x #{{pr}}");
    expect(lines).toEqual([
      "bundle: version 4 of x: the handoff files fail the checks, so the handoff runs get the handoff files of version 3 of x: the block handoff/close.md has the unknown placeholder {{sha}}",
    ]);
  });
});
