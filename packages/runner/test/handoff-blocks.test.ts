import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BLOCKS, handoffBlocks, handoffSkills, SAFE_SHAPE, type Shape } from "../src/handoff/blocks.ts";
import { handoffPrompt, mergePrompt } from "../src/prompts.ts";

const SKILL = readFileSync(new URL("../../../docs/skills/handoff-pr/SKILL.md", import.meta.url), "utf8");
// The step headings of a markdown text, for example "## 0. Merge the base".
const steps = (text: string) => text.match(/^## \d+\. .+$/gm) ?? [];

const SHAPES: { shape: Shape; blocks: string[]; skills: string[] }[] = [
  {
    shape: { proof: "shots", review: "full" },
    blocks: [BLOCKS.mergeBase, BLOCKS.fullReview, BLOCKS.outstanding, BLOCKS.shotsProof, BLOCKS.close],
    skills: ["grill-pr", "grill-pr-review", "proof-pr"],
  },
  {
    shape: { proof: "output", review: "full" },
    blocks: [BLOCKS.mergeBase, BLOCKS.fullReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["grill-pr", "grill-pr-review", "proof-pr"],
  },
  {
    shape: { proof: "shots", review: "light" },
    blocks: [BLOCKS.mergeBase, BLOCKS.lightReview, BLOCKS.outstanding, BLOCKS.shotsProof, BLOCKS.close],
    skills: ["grill-pr-review", "proof-pr"],
  },
  {
    shape: { proof: "output", review: "light" },
    blocks: [BLOCKS.mergeBase, BLOCKS.lightReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["grill-pr-review", "proof-pr"],
  },
];

describe("the blocks of a handoff run (ADR 0031)", () => {
  for (const { shape, blocks, skills } of SHAPES) {
    it(`give the ${shape.proof} ${shape.review} shape its blocks in order, and the skills that they call`, () => {
      const expected = blocks.map((b) => b.replaceAll("{{pr}}", "42"));
      expect(handoffBlocks(42, shape)).toEqual(expected);
      const prompt = handoffPrompt(42, shape);
      const at = expected.map((b) => prompt.indexOf(b));
      expect(at.every((i) => i > -1)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(steps(prompt).map((s) => s.slice(3, 5))).toEqual(["0.", "1.", "2.", "3.", "4.", "5.", "6."]);
      expect(handoffSkills(shape)).toEqual(skills);
      // The steps come from the runner, so the session does not list the skill of the repo.
      expect(handoffSkills(shape)).not.toContain("handoff-pr");
      // Each skill that a block calls is in the session.
      for (const skill of ["grill-pr", "grill-pr-review", "proof-pr"]) {
        if (new RegExp(`\`/${skill}[ \`]`).test(prompt)) expect(skills).toContain(skill);
      }
    });
  }

  it("take shots and full as the safe shape", () => {
    expect(SAFE_SHAPE).toEqual({ proof: "shots", review: "full" });
  });

  it("give the full shape the steps of /handoff-pr, with the same headings in the same order", () => {
    expect(steps(SKILL)).toHaveLength(7);
    expect(steps(handoffPrompt(42, { proof: "shots", review: "full" }))).toEqual(steps(SKILL));
  });

  it("give the full review the slice agents of step 1 of /handoff-pr", () => {
    const table = (text: string) => text.match(/^\| (State|Geo and data|External edges|Tests and records) \|.*$/gm);
    expect(table(BLOCKS.fullReview)).toEqual(table(SKILL));
    expect(table(BLOCKS.fullReview)).toHaveLength(4);
    expect(BLOCKS.lightReview).not.toContain("/grill-pr`");
  });

  it("give the merge base block the actions of mergePrompt for one merge", () => {
    const merge = mergePrompt(42, "main");
    for (const action of [
      "When the repo has no `make down`, skip it.",
      "When the merge fails with an error that is not a conflict, run `git merge --abort`.",
      "When git says that there is no merge to abort, run `git reset --hard HEAD`.",
      "The tree was clean before the merge, so this removes only the changes of the failed try.",
    ]) {
      expect(merge).toContain(action);
      expect(BLOCKS.mergeBase.replace(/\n\s*/g, " ")).toContain(action);
    }
  });

  it("let a light review open, answer, give verdicts on and close its round, so the merge rule can pass", () => {
    const light = handoffPrompt(42, { proof: "output", review: "light" });
    const order = ["open_review", "post_finding", "answer_finding", "resolve_finding", "get_review", "close_review"];
    const at = order.map((tool) => light.indexOf(`\`${tool}`));
    expect(at.every((i) => i > -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // The seats: one reviewer agent posts, the main agent answers, and a new reviewer agent gives the verdicts.
    expect(BLOCKS.lightReview).toContain("One reviewer agent runs `/grill-pr-review`");
    expect(BLOCKS.lightReview).toContain("You, the main agent, hold the seat of the author.");
    expect(BLOCKS.lightReview).toContain("A new reviewer agent, not the agent of step 1,");
  });

  it("let output proof take no screenshots, and let shots proof pick the kind as /proof-pr does", () => {
    expect(BLOCKS.outputProof).toContain("`/proof-pr {{pr}} output`");
    expect(BLOCKS.outputProof).toContain("It takes no screenshots and no video");
    expect(BLOCKS.shotsProof).toContain("`/proof-pr {{pr}}`");
  });

  it("write the GitHub actions of the steps with the runner tools", () => {
    const prompt = handoffPrompt(42, { proof: "shots", review: "full" });
    expect(prompt).not.toMatch(/gh api -X PATCH|gh pr ready|git push|git fetch origin`/);
    expect(prompt).toContain("`update_pr({ ready: true })`");
    expect(prompt).toContain("`push_branch()`");
  });
});
