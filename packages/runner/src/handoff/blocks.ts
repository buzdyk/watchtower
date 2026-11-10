import { readFileSync } from "node:fs";
import type { HandoffShape } from "@watchtower/contract";

// The instruction blocks of a handoff run (ADR 0031). The first message of the run is the blocks of its shape, in
// order: step 0, the review (steps 1 to 3), the outstanding items (step 4), the proof (step 5) and step 6. The full
// review and the shots proof keep the steps of docs/skills/handoff-pr/SKILL.md, with the writes of the runner
// tools. A change to the steps of /handoff-pr goes to these blocks too, and test/handoff-blocks.test.ts checks that
// the step headings agree.
// {{pr}} in a block is the number of the PR.

export type Shape = Pick<HandoffShape, "proof" | "review">;

const read = (name: string) => readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8").trim();

export const BLOCKS = {
  mergeBase: read("merge-base"),
  fullReview: read("full-review"),
  lightReview: read("light-review"),
  // Step 4 of both reviews: the items that steps 1 to 3 left, and the check of the round before the close.
  outstanding: read("outstanding"),
  shotsProof: read("shots-proof"),
  outputProof: read("output-proof"),
  close: read("close"),
};

// The blocks of a shape, in order, with the PR number in place. Only the cheap value of an axis gets its cheap block.
// Each other value gets the block of the safe value (ADR 0031).
export function handoffBlocks(pr: number, shape: Shape): string[] {
  return [
    BLOCKS.mergeBase,
    shape.review === "light" ? BLOCKS.lightReview : BLOCKS.fullReview,
    BLOCKS.outstanding,
    shape.proof === "output" ? BLOCKS.outputProof : BLOCKS.shotsProof,
    BLOCKS.close,
  ].map((block) => block.replaceAll("{{pr}}", String(pr)));
}

// The skills that the blocks of a shape call. The instructions come from the first message, so the session does not
// list handoff-pr. A light review runs no /grill-pr agent.
export function handoffSkills(shape: Shape): string[] {
  return [...(shape.review === "light" ? [] : ["grill-pr"]), "grill-pr-review", "proof-pr"];
}
