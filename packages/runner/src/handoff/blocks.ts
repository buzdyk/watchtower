import { readFileSync } from "node:fs";
import type { HandoffShape } from "@watchtower/contract";

// The instruction blocks of a handoff run (ADR 0031). The first message of the run is the blocks of its shape, in
// the order of the steps 0 to 6. The full review and the shots proof keep the steps of docs/skills/handoff-pr/SKILL.md,
// with the runner tools. A change to the steps of /handoff-pr goes to these blocks too: test/handoff-blocks.test.ts
// checks the step headings. {{pr}} in a block is the number of the PR. In a scope block, {{since}} is the head that the
// round of the last handoff run covers, and {{commits}} the list of the commits of the scope.

export type Shape = Pick<HandoffShape, "proof" | "review"> & Partial<Pick<HandoffShape, "mergeScope">>;

const read = (name: string) => readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8").trim();

export const BLOCKS = {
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
  // The scope merge (WT-895): before the review of each value, and before the proof of each value.
  mergeScopeReview: read("merge-scope-review"),
  mergeScopeReviewEmpty: read("merge-scope-review-empty"),
  mergeScopeProof: read("merge-scope-proof"),
};

// The blocks of a shape, in order, with the PR number in place. Only a cheap value of an axis gets its cheap block.
// Each other value gets the block of the safe value (ADR 0031). A shape with a merge scope gets a scope block before
// the review and before the proof.
export function handoffBlocks(pr: number, shape: Shape): string[] {
  const scope = shape.mergeScope ?? null;
  const commits = scope?.commits.length ? scope.commits.map((sha) => `- ${sha}`).join("\n") : "- no commit";
  return [
    BLOCKS.mergeBase,
    ...(scope ? [scope.commits.length ? BLOCKS.mergeScopeReview : BLOCKS.mergeScopeReviewEmpty] : []),
    shape.review === "skim" ? BLOCKS.skimReview : shape.review === "light" ? BLOCKS.lightReview : BLOCKS.fullReview,
    BLOCKS.outstanding,
    ...(scope ? [BLOCKS.mergeScopeProof] : []),
    shape.proof === "output" ? BLOCKS.outputProof : BLOCKS.shotsProof,
    BLOCKS.close,
  ].map((block) =>
    block
      .replaceAll("{{pr}}", String(pr))
      .replaceAll("{{since}}", scope?.since ?? "")
      .replaceAll("{{commits}}", commits),
  );
}

// The skills that the blocks of a shape call. The instructions come from the first message, so the session does not
// list handoff-pr. A light review runs no /grill-pr agent. A skim review runs no grill skill: the main agent applies
// the review lens itself.
export function handoffSkills(shape: Shape): string[] {
  if (shape.review === "skim") return ["proof-pr"];
  return [...(shape.review === "light" ? [] : ["grill-pr"]), "grill-pr-review", "proof-pr"];
}
