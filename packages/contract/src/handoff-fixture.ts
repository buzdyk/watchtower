import { HANDOFF_DIR, HANDOFF_TABLE, type HandoffTable } from "./handoff-table.ts";

// A test fixture: a set of handoff files that pass checkHandoffFiles, in words of the tests only (ADR 0031, ADR 0034).
// The runner has no handoff files of its own: a bundle version gives them. The index does not export the file.

// The table of the fixture: the rules of the pick of main before the shape table.
export const FIXTURE_TABLE: HandoffTable = {
  header: "header",
  range: "range",
  roundCap: "round-cap",
  steps: ["merge-base", "review", "outstanding", "proof", "close"],
  reviews: {
    full: { block: "full-review", skills: ["grill-pr", "proof-pr"] },
    light: { block: "light-review", skills: ["grill-pr-review", "proof-pr"] },
    skim: { block: "skim-review", skills: ["proof-pr"] },
  },
  proofs: {
    shots: { block: "shots-proof", rangeBlock: "shots-proof" },
    output: { block: "output-proof", rangeBlock: "range-output-proof" },
  },
  rules: {
    review: [
      { when: ["fullHandoff"], value: "full", reason: "user" },
      { when: ["noJev", "rangeRead", "merge", "reviewPath"], value: "full", reason: "review-path" },
      { when: ["noJev", "rangeRead", "merge"], value: "skim", reason: "merge" },
      { when: ["noJev"], value: "full", reason: "no-jev" },
      { when: ["reviewPath"], value: "full", reason: "review-path" },
      { when: ["merge"], value: "skim", reason: "merge" },
      { when: ["output", "small"], value: "skim", reason: "size" },
      { when: ["light"], value: "light", reason: "jev" },
      { when: [], value: "full", reason: "jev-unsure" },
    ],
    proof: [
      { when: ["fullHandoff"], value: "shots", reason: "user" },
      { when: ["noJev"], value: "shots", reason: "no-jev" },
      { when: ["output"], value: "output", reason: "jev" },
      { when: [], value: "shots", reason: "jev-unsure" },
    ],
  },
};

// The blocks of the fixture by name.
export const FIXTURE_BLOCKS: Record<string, string> = {
  header: "Handoff of PR #{{pr}}. Proof: {{proof}}. Review: {{review}}. Cap: {{rounds}}.",
  range: "Range from {{from}}:\n{{commits}}",
  "round-cap": "Fix for {{rounds}} rounds at most.",
  "merge-base": "## A. Base\n\nBring the base into PR #{{pr}}.",
  "full-review": "## B. Full\n\nCall `/grill-pr` on PR #{{pr}}. {{roundCap}}",
  "light-review": "## B. Light\n\nCall `/grill-pr-review` on PR #{{pr}}. {{roundCap}}",
  "skim-review": "## B. Skim\n\nRead PR #{{pr}} yourself. {{roundCap}}",
  outstanding: "## C. Open\n\nSettle the open items of PR #{{pr}}.",
  "shots-proof": "## D. Shots\n\nCall `/proof-pr {{pr}}`.",
  "output-proof": "## D. Output\n\nCall `/proof-pr {{pr}} output`.",
  "range-output-proof": "## D. Range output\n\nCall `/proof-pr {{pr}} output` for the range.",
  close: "## E. Close\n\nClose the round of PR #{{pr}}.",
};

// The skills that the table of the fixture loads, as files of a bundle.
export const FIXTURE_SKILLS = ["grill-pr", "grill-pr-review", "proof-pr"].map((name) => ({ path: `docs/skills/${name}/SKILL.md`, content: "# skill\n", executable: false }));

// The handoff files of the fixture, at their paths in a bundle, sorted. table and blocks replace parts of them.
export function fixtureHandoffFiles({ table = FIXTURE_TABLE, blocks = {} }: { table?: unknown; blocks?: Record<string, string> } = {}) {
  const all = { ...FIXTURE_BLOCKS, ...blocks };
  return [
    ...Object.keys(all).map((name) => ({ path: `${HANDOFF_DIR}${name}.md`, content: `${all[name]}\n`, executable: false })),
    { path: HANDOFF_TABLE, content: `${JSON.stringify(table, null, 2)}\n`, executable: false },
  ].sort((a, b) => (a.path < b.path ? -1 : 1));
}
