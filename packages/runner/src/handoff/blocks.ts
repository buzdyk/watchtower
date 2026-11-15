import { readFileSync } from "node:fs";
import type { HandoffShape } from "@watchtower/contract";

// The instruction blocks of a handoff run (ADR 0031). The first message of the run is the blocks of its shape, in
// the order of the steps 0 to 6. The full review and the shots proof keep the steps of docs/skills/handoff-pr/SKILL.md,
// with the runner tools. A change to the steps of /handoff-pr goes to these blocks too: test/handoff-blocks.test.ts
// checks the step headings. {{pr}} in a block is the number of the PR. The range block has no step heading: it comes
// before step 0, and only a shape with a range gets it.

export type Shape = Pick<HandoffShape, "proof" | "review" | "range">;

const read = (name: string) => readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8").trim();

export const BLOCKS = {
  // The review and the proof read only the commits of the range (ADR 0031). {{from}} is the start of the range, and
  // {{commits}} the list of its commits.
  range: read("range"),
  mergeBase: read("merge-base"),
  fullReview: read("full-review"),
  lightReview: read("light-review"),
  // The main agent holds both seats and starts no subagent.
  skimReview: read("skim-review"),
  // Step 4 of each review: the items that steps 1 to 3 left, and the check of the round before the close.
  outstanding: read("outstanding"),
  shotsProof: read("shots-proof"),
  outputProof: read("output-proof"),
  close: read("close"),
};

// The blocks of a shape, in order, with the PR number in place. Only a cheap value of an axis gets its cheap block.
// Each other value gets the block of the safe value (ADR 0031). A shape with a range starts with the range block.
export function handoffBlocks(pr: number, shape: Shape): string[] {
  const range = shape.range
    ? [BLOCKS.range.replaceAll("{{from}}", `\`${shape.range.from}\``).replaceAll("{{commits}}", shape.range.commits.map((sha) => `- \`${sha}\``).join("\n"))]
    : [];
  return [
    ...range,
    BLOCKS.mergeBase,
    shape.review === "skim" ? BLOCKS.skimReview : shape.review === "light" ? BLOCKS.lightReview : BLOCKS.fullReview,
    BLOCKS.outstanding,
    shape.proof === "output" ? BLOCKS.outputProof : BLOCKS.shotsProof,
    BLOCKS.close,
  ].map((block) => block.replaceAll("{{pr}}", String(pr)));
}

// The skills that the blocks of a shape call. The instructions come from the first message, so the session does not
// list handoff-pr. A light review runs no /grill-pr agent. A full review runs no /grill-pr-review agent: the
// findings of its /grill-pr agents are the findings of the round. A skim review runs no grill skill: the main agent
// applies the review lens itself.
export function handoffSkills(shape: Shape): string[] {
  if (shape.review === "skim") return ["proof-pr"];
  return shape.review === "light" ? ["grill-pr-review", "proof-pr"] : ["grill-pr", "proof-pr"];
}
