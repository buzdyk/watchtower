import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkHandoffFiles, HANDOFF_TABLE, pickHandoffShape } from "./handoff-table.ts";

// The default handoff files of the runner, at their paths in a bundle, and the skills that the default table loads.
const DIR = new URL("../../runner/src/handoff/", import.meta.url);
const DEFAULTS = readdirSync(DIR)
  .filter((name) => name.endsWith(".md") || name === "shapes.json")
  .map((name) => ({ path: `handoff/${name}`, content: readFileSync(new URL(name, DIR), "utf8") }));
const SKILLS = ["grill-pr", "grill-pr-review", "proof-pr"].map((name) => ({ path: `docs/skills/${name}/SKILL.md`, content: "# skill\n" }));
const TABLE = JSON.parse(DEFAULTS.find((f) => f.path === HANDOFF_TABLE)!.content);

// The default files with a changed table, a changed or dropped block, and the skills.
function version({ table = TABLE, drop = [], blocks = {}, skills = SKILLS }: { table?: unknown; drop?: string[]; blocks?: Record<string, string>; skills?: typeof SKILLS } = {}) {
  const files = DEFAULTS.filter((f) => !drop.includes(f.path)).map((f) => (f.path === HANDOFF_TABLE ? { ...f, content: JSON.stringify(table) } : f));
  for (const [name, content] of Object.entries(blocks)) {
    const path = `handoff/${name}.md`;
    const at = files.findIndex((f) => f.path === path);
    if (at >= 0) files[at] = { path, content };
    else files.push({ path, content });
  }
  return [...files, ...skills];
}
const errorsOf = (files: { path: string; content: string }[]) => {
  const checked = checkHandoffFiles(files);
  return checked && "errors" in checked ? checked.errors : [];
};
const withRules = (axis: "review" | "proof", rules: unknown[]) => ({ ...TABLE, rules: { ...TABLE.rules, [axis]: rules } });

describe("checkHandoffFiles (ADR 0031, ADR 0034)", () => {
  it("passes the default files with the skills, and gives their table and blocks", () => {
    const checked = checkHandoffFiles(version());
    expect(checked && "config" in checked).toBe(true);
    if (!checked || !("config" in checked)) return;
    expect(checked.config.table).toEqual(TABLE);
    expect(Object.keys(checked.config.blocks).sort()).toEqual(DEFAULTS.filter((f) => f.path.endsWith(".md")).map((f) => f.path.slice(8, -3)).sort());
  });

  it("gives null for a version with no handoff files", () => {
    expect(checkHandoffFiles(SKILLS)).toBeNull();
  });

  it("refuses a version with handoff files and no table, or a table that is not JSON or not a table", () => {
    expect(errorsOf(version({ drop: [HANDOFF_TABLE] }))).toEqual([`${HANDOFF_TABLE} is missing`]);
    expect(errorsOf(version({ table: undefined }).map((f) => (f.path === HANDOFF_TABLE ? { ...f, content: "{" } : f)))[0]).toMatch(/is not JSON/);
    expect(errorsOf(version({ table: { ...TABLE, extra: 1 } }))[0]).toMatch(/shapes\.json: \(root\)/);
  });

  it("refuses a missing block that a shape or a step uses", () => {
    expect(errorsOf(version({ drop: ["handoff/light-review.md"] }))).toEqual(["the block handoff/light-review.md is missing"]);
    expect(errorsOf(version({ drop: ["handoff/close.md"] }))).toEqual(["the block handoff/close.md is missing"]);
    expect(errorsOf(version({ table: { ...TABLE, steps: ["merge-base", "review", "proof", "lint"] } }))).toEqual(["the block handoff/lint.md is missing"]);
    expect(errorsOf(version({ table: { ...TABLE, steps: ["merge-base", "review", "close"] } }))).toEqual([`${HANDOFF_TABLE}: steps has no "proof"`]);
  });

  it("refuses a block with an unknown placeholder, and {{from}} or {{commits}} out of the range block", () => {
    expect(errorsOf(version({ blocks: { close: "Close PR #{{pr}} at {{sha}}." } }))).toEqual(["the block handoff/close.md has the unknown placeholder {{sha}}"]);
    expect(errorsOf(version({ blocks: { close: "Close {{commits}}." } }))).toEqual(["the block handoff/close.md has the unknown placeholder {{commits}}"]);
    expect(errorsOf(version({ blocks: { "round-cap": "{{roundCap}}" } }))).toEqual(["the block handoff/round-cap.md has the unknown placeholder {{roundCap}}"]);
    expect(errorsOf(version({ blocks: { range: "From {{from}}: {{commits}}, PR #{{pr}}." } }))).toEqual([]);
  });

  it("refuses a rule with an unknown predicate, or a shape that does not exist", () => {
    expect(errorsOf(version({ table: withRules("review", [{ when: ["tiny"], value: "skim", reason: "size" }, ...TABLE.rules.review]) }))[0]).toMatch(/rules\.review\.0\.when\.0/);
    expect(errorsOf(version({ table: withRules("review", [{ when: ["light"], value: "none", reason: "jev" }, ...TABLE.rules.review]) }))[0]).toMatch(/rules\.review\.0\.value/);
    expect(errorsOf(version({ table: { ...TABLE, reviews: { ...TABLE.reviews, none: { block: "close", skills: [] } } } }))[0]).toMatch(/reviews/);
  });

  it("refuses a table whose last rule has a condition", () => {
    const proof = TABLE.rules.proof.slice(0, -1);
    expect(errorsOf(version({ table: withRules("proof", proof) }))).toEqual([`${HANDOFF_TABLE}: the last proof rule has a condition: the last rule is the default`]);
  });

  it("refuses a review that loads a skill the bundle does not have", () => {
    expect(errorsOf(version({ skills: SKILLS.filter((s) => !s.path.includes("/grill-pr-review/")) }))).toEqual([
      `${HANDOFF_TABLE}: the light review loads the skill grill-pr-review, which the bundle does not have`,
    ]);
    expect(checkHandoffFiles(version({ skills: [] }), null)).toHaveProperty("config");
  });

  it("refuses rules that give a shape that the contract refuses", () => {
    // With no light rule, the default jev-unsure would come with a pLight at or above the threshold.
    const review = TABLE.rules.review.filter((r: { reason: string }) => r.reason !== "jev");
    expect(errorsOf(version({ table: withRules("review", review) }))[0]).toMatch(/jev-unsure needs a probability below the threshold/);
    // The size rule gives skim, not light.
    const size = TABLE.rules.review.map((r: { reason: string }) => (r.reason === "size" ? { ...r, value: "light" } : r));
    expect(errorsOf(version({ table: withRules("review", size) }))[0]).toMatch(/size gives the skim review/);
  });

  it("refuses a light rule before rule 4: a matched path needs review-path", () => {
    const light = TABLE.rules.review.find((r: { reason: string }) => r.reason === "jev");
    const reorder = TABLE.rules.review.filter((r: unknown) => r !== light);
    expect(errorsOf(version({ table: withRules("review", [reorder[0], { ...light }, ...reorder.slice(1)]) }))[0]).toMatch(/review-path/);
  });

  it("passes a size rule that also needs a sure light review", () => {
    const size = TABLE.rules.review.map((r: { reason: string; when: string[] }) => (r.reason === "size" ? { ...r, when: ["output", "small", "light"] } : r));
    expect(errorsOf(version({ table: withRules("review", size) }))).toEqual([]);
  });

  it("refuses a rule that gives size without small, or merge without merge", () => {
    const at = TABLE.rules.review.findIndex((r: { reason: string }) => r.reason === "size");
    const size = TABLE.rules.review.map((r: { reason: string }, i: number) => (i === at ? { when: ["output"], value: "skim", reason: "size" } : r));
    expect(errorsOf(version({ table: withRules("review", size) }))).toContain(`${HANDOFF_TABLE}: rules.review.${at} gives the reason size also when small does not hold: size needs output and small`);
    const mergeAt = TABLE.rules.review.findIndex((r: { reason: string; when: string[] }) => r.reason === "merge" && r.when.length === 1);
    const merge = TABLE.rules.review.map((r: { reason: string }, i: number) => (i === mergeAt ? { when: ["range"], value: "skim", reason: "merge" } : r));
    expect(errorsOf(version({ table: withRules("review", merge) }))).toContain(`${HANDOFF_TABLE}: rules.review.${mergeAt} gives the reason merge also when merge does not hold: merge needs merge`);
  });

  it("refuses a block that calls a skill which a review that can use the block does not load", () => {
    // A review block: its review.
    const light = { ...TABLE, reviews: { ...TABLE.reviews, light: { ...TABLE.reviews.light, skills: ["proof-pr"] } } };
    expect(errorsOf(version({ table: light }))).toEqual(["the block handoff/light-review.md calls /grill-pr-review, which the light review does not load"]);
    // A proof block: each review that the rules combine with the proof. The merge rule gives skim with each proof.
    const skim = { ...TABLE, reviews: { ...TABLE.reviews, skim: { ...TABLE.reviews.skim, skills: [] } } };
    expect(errorsOf(version({ table: skim })).sort()).toEqual([
      "the block handoff/output-proof.md calls /proof-pr, which the skim review does not load",
      "the block handoff/range-output-proof.md calls /proof-pr, which the skim review does not load",
      "the block handoff/shots-proof.md calls /proof-pr, which the skim review does not load",
    ]);
    // A shared step block: each review.
    expect(errorsOf(version({ blocks: { close: "Close PR #{{pr}}: run `/grill-pr` once more." } })).sort()).toEqual([
      "the block handoff/close.md calls /grill-pr, which the light review does not load",
      "the block handoff/close.md calls /grill-pr, which the skim review does not load",
    ]);
  });
});

describe("pickHandoffShape", () => {
  it("gives the rule of the first match on each axis, and records the facts of the pick", () => {
    const thresholds = { output: 0.8, light: 0.8, skimMaxLines: 50 };
    expect(pickHandoffShape(TABLE, { fullHandoff: false, answer: { model: "m", pOutput: 0.9, pLight: 0.9 }, thresholds, small: true, maxRounds: 2, lines: { code: 3, test: 1 } })).toEqual({
      proof: "output",
      proofReason: "jev",
      review: "skim",
      reviewReason: "size",
      model: "m",
      pOutput: 0.9,
      pLight: 0.9,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 50,
      reviewPaths: [],
      maxRounds: 2,
      codeLines: 3,
      testLines: 1,
    });
  });
});
