import { readFileSync } from "node:fs";
import type { HandoffShape } from "@watchtower/contract";

// The instruction blocks of a handoff run (ADR 0031). The first message of the run is the blocks of its shape, in
// the order of the steps 0 to 6. The full review and the shots proof keep the steps of docs/skills/handoff-pr/SKILL.md,
// with the runner tools. A change to the steps of /handoff-pr goes to these blocks too: test/handoff-blocks.test.ts
// checks the step headings. {{pr}} in a block is the number of the PR. The range block has no step heading: it comes
// before step 0, and only a shape with a range gets it. {{rounds}} in a block is the round cap of the shape.

export type Shape = Pick<HandoffShape, "proof" | "review" | "range">;
// A shape with its round cap: the blocks need the cap. A stored shape from before WT-921 has no cap: the claim gives it
// the maxHandoffRounds of the current settings.
export type CappedShape = Shape & { maxRounds: number };

const read = (name: string) => readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8").trim();
// Step 3 of each review: at most {{rounds}} review rounds after the first review, then the open blockers go to the
// user (WT-921). {{roundCap}} in a review block is this text.
const ROUND_CAP = read("round-cap");
const withCap = (block: string) => block.replaceAll("{{roundCap}}", ROUND_CAP);

export const BLOCKS = {
  // The review and the proof read only the commits of the range (ADR 0031). {{from}} is the start of the range, and
  // {{commits}} the list of its commits.
  range: read("range"),
  mergeBase: read("merge-base"),
  fullReview: withCap(read("full-review")),
  lightReview: withCap(read("light-review")),
  // The main agent holds both seats and starts no subagent.
  skimReview: withCap(read("skim-review")),
  roundCap: ROUND_CAP,
  // Step 4 of each review: the items that steps 1 to 3 left, and the check of the round before the close.
  outstanding: read("outstanding"),
  shotsProof: read("shots-proof"),
  outputProof: read("output-proof"),
  // The output proof of a shape with a range (ADR 0031): it adds a section to the proof document of the earlier round,
  // and keeps its shots.
  rangeOutputProof: read("range-output-proof"),
  close: read("close"),
};

// A block with the PR number and the round cap in place.
export const fillBlock = (block: string, pr: number, rounds: number): string =>
  block.replaceAll("{{rounds}}", String(rounds)).replaceAll("{{pr}}", String(pr));

// The blocks of a shape, in order, with the PR number in place. Only a cheap value of an axis gets its cheap block.
// Each other value gets the block of the safe value (ADR 0031). A shape with a range starts with the range block, and
// its output proof adds to the proof document of the earlier round.
// Each block gets the round cap of the shape.
export function handoffBlocks(pr: number, shape: CappedShape): string[] {
  const rounds = shape.maxRounds;
  const range = shape.range
    ? [BLOCKS.range.replaceAll("{{from}}", `\`${shape.range.from}\``).replaceAll("{{commits}}", shape.range.commits.map((sha) => `- \`${sha}\``).join("\n"))]
    : [];
  return [
    ...range,
    BLOCKS.mergeBase,
    shape.review === "skim" ? BLOCKS.skimReview : shape.review === "light" ? BLOCKS.lightReview : BLOCKS.fullReview,
    BLOCKS.outstanding,
    shape.proof === "output" ? (shape.range ? BLOCKS.rangeOutputProof : BLOCKS.outputProof) : BLOCKS.shotsProof,
    BLOCKS.close,
  ].map((block) => fillBlock(block, pr, rounds));
}

// The skills that the blocks of a shape call. The instructions come from the first message, so the session does not
// list handoff-pr. A light review runs no /grill-pr agent. A full review runs no /grill-pr-review agent: the
// findings of its /grill-pr agents are the findings of the round. A skim review runs no grill skill: the main agent
// applies the review lens itself.
export function handoffSkills(shape: Shape): string[] {
  if (shape.review === "skim") return ["proof-pr"];
  return shape.review === "light" ? ["grill-pr-review", "proof-pr"] : ["grill-pr", "proof-pr"];
}
