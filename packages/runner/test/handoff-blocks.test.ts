import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { SEED_COMMIT } from "../../api/src/bundle-seed.ts";
import { BLOCKS, handoffBlocks, handoffSkills, type Shape } from "../src/handoff/blocks.ts";
import { handoffPrompt, mergePrompt } from "../src/prompts.ts";

// The instruction files are in the store (ADR 0034). The test reads them at the pinned commit of the seed: the
// last commit of main with the files in git.
const atSeed = (path: string) => execFileSync("git", ["show", `${SEED_COMMIT}:${path}`], { cwd: import.meta.dirname }).toString();
const atSeedExists = (path: string) => spawnSync("git", ["cat-file", "-e", `${SEED_COMMIT}:${path}`], { cwd: import.meta.dirname }).status === 0;
const SKILL = atSeed("docs/skills/handoff-pr/SKILL.md");
const RUNNER_TOOLS = atSeed("docs/agents/runner-tools.md");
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
  {
    shape: { proof: "output", review: "skim" },
    blocks: [BLOCKS.mergeBase, BLOCKS.skimReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["proof-pr"],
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
      // Each of the handoff skills that a block calls is in the session.
      for (const skill of ["grill-pr", "grill-pr-review", "proof-pr"]) {
        if (new RegExp(`\`/${skill}[ \`]`).test(prompt)) expect(skills).toContain(skill);
      }
    });
  }

  // The scope merge: a scope block before the review and before the proof of each value.
  describe("the merge scope", () => {
    const since = "a".repeat(40);
    const commits = ["b".repeat(40), "c".repeat(40)];
    const fill = (block: string, list: string) => block.replaceAll("{{pr}}", "42").replaceAll("{{since}}", since).replaceAll("{{commits}}", list);
    const SCOPE_BLOCKS = [BLOCKS.mergeScopeReview, BLOCKS.mergeScopeReviewEmpty, BLOCKS.mergeScopeProof];

    for (const { shape, blocks } of SHAPES) {
      it(`give the ${shape.proof} ${shape.review} shape with commits a scope block before its review and before its proof`, () => {
        const list = commits.map((sha) => `- ${sha}`).join("\n");
        const expected = [blocks[0]!, BLOCKS.mergeScopeReview, blocks[1]!, blocks[2]!, BLOCKS.mergeScopeProof, blocks[3]!, blocks[4]!].map((b) => fill(b, list));
        const scoped = { ...shape, mergeScope: { since, commits } };
        expect(handoffBlocks(42, scoped)).toEqual(expected);
        const prompt = handoffPrompt(42, scoped);
        expect(prompt).toContain(`review ${shape.review}, scope the merge since ${since}.`);
        // The scope block names since and each commit, and the steps keep their headings.
        const out = handoffBlocks(42, scoped);
        for (const sha of [since, ...commits]) {
          expect(out[1]).toContain(sha);
          expect(out[4]).toContain(sha);
        }
        expect(steps(prompt).map((s) => s.slice(3, 5))).toEqual(["0.", "1.", "2.", "3.", "4.", "5.", "6."]);
        expect(handoffSkills(scoped)).toEqual(handoffSkills(shape));
      });
    }

    it("give a scope with no commit the empty review scope, which opens and closes the round with no finding", () => {
      const shape: Shape = { proof: "output", review: "skim", mergeScope: { since, commits: [] } };
      const blocks = handoffBlocks(42, shape);
      expect(blocks[1]).toBe(fill(BLOCKS.mergeScopeReviewEmpty, "- no commit"));
      expect(blocks[1]).toContain("`open_review` at the head");
      expect(blocks[1]).toContain("post no finding");
      expect(blocks[4]).toBe(fill(BLOCKS.mergeScopeProof, "- no commit"));
      expect(blocks).not.toContain(fill(BLOCKS.mergeScopeReview, "- no commit"));
      // The review and the proof name since.
      expect(blocks[1]).toContain(since);
      expect(blocks[4]).toContain(since);
    });

    it("tell the review to read the remerge diff of a merge commit, git show of another commit, and the commits of step 0", () => {
      expect(BLOCKS.mergeScopeReview).toContain("`git show --remerge-diff <sha>`");
      expect(BLOCKS.mergeScopeReview).toContain("`git show <sha>`");
      expect(BLOCKS.mergeScopeReview).toContain("the commits that step 0 adds");
      expect(BLOCKS.mergeScopeReviewEmpty).toContain("the commits that step 0 adds");
      expect(BLOCKS.mergeScopeProof).toContain("the commits that step 0 adds");
    });

    for (const { shape, blocks } of SHAPES) {
      it(`give the ${shape.proof} ${shape.review} shape with a null scope no scope block`, () => {
        const unscoped = handoffBlocks(42, { ...shape, mergeScope: null });
        expect(unscoped).toEqual(blocks.map((b) => b.replaceAll("{{pr}}", "42")));
        for (const block of SCOPE_BLOCKS) expect(unscoped).not.toContain(fill(block, "- no commit"));
        expect(handoffPrompt(42, { ...shape, mergeScope: null })).not.toContain("Scope of");
        expect(handoffPrompt(42, { ...shape, mergeScope: null })).not.toContain("scope the merge");
      });
    }
  });

  it("give each value but the cheap value of an axis the block of its safe value", () => {
    const unknown = { proof: "screenshots", review: "none" } as never;
    expect(handoffBlocks(42, unknown)).toEqual(handoffBlocks(42, { proof: "shots", review: "full" }));
    expect(handoffSkills(unknown)).toEqual(["grill-pr", "grill-pr-review", "proof-pr"]);
  });

  for (const { shape } of SHAPES) {
    it(`let the ${shape.proof} ${shape.review} shape open, answer, give verdicts on and close its round, so the merge rule can pass`, () => {
      const prompt = handoffPrompt(42, shape);
      const order = ["open_review", "post_finding", "answer_finding", "resolve_finding", "get_review", "close_review"];
      const at = order.map((tool) => prompt.indexOf(`\`${tool}`));
      expect(at.every((i) => i > -1)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    });
  }

  // The outcome record (ADR 0031): the steps count what they find, and step 6 records the counts before the close.
  for (const { shape } of SHAPES) {
    it(`ask the ${shape.proof} ${shape.review} shape for the counts of its outcome, and record them in step 6 before close_review`, () => {
      const prompt = handoffPrompt(42, shape);
      // The text of step n, up to the next step heading.
      const step = (n: number) => prompt.slice(prompt.indexOf(`## ${n}. `), n < 6 ? prompt.indexOf(`## ${n + 1}. `) : undefined);
      const full = shape.review === "full";
      expect(step(1).includes("`sliceBlocking`") && step(1).includes("`sliceNonBlocking`")).toBe(full);
      // Each step that re-grills a fix adds its new blockers to the sum: step 3, step 4 and the proof of step 5.
      for (const n of [3, 4, 5]) expect(step(n)).toContain("`regrillBlocking`");
      expect(step(5)).toContain("`proofDefects`");
      expect(step(5).includes("`shotOnlyDefects`")).toBe(shape.proof === "shots");
      const close = step(6);
      const record = close.indexOf("Call `record_handoff_outcome`");
      expect(record).toBeGreaterThan(-1);
      expect(record).toBeLessThan(close.indexOf("Call `close_review` last"));
      expect(close).toContain("Only you, the main agent,");
      // A close that fails sends the agent back to fix: it records the new counts before the next close.
      const flat = close.replace(/\s+/g, " ");
      const again = flat.indexOf("call `record_handoff_outcome` again with the new counts before the next `close_review`");
      expect(again).toBeGreaterThan(flat.indexOf("Call `close_review` last"));
    });
  }

  it("give the full shape the steps of /handoff-pr at the seed commit, with the same headings in the same order", () => {
    expect(steps(SKILL)).toHaveLength(7);
    expect(steps(handoffPrompt(42, { proof: "shots", review: "full" }))).toEqual(steps(SKILL));
  });

  it("give the full review the slice agents of step 1 of /handoff-pr at the seed commit", () => {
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

  it("tell a handoff run to fetch origin first, as step 0 of /handoff-pr does, not the fetch rule of a merge run", () => {
    // A handoff run has a GitHub token, and the runner fetches only before the run, not before each turn.
    const mergeBase = BLOCKS.mergeBase.replace(/\n\s*/g, " ");
    expect(mergeBase).toContain("Run `git fetch origin` first");
    expect(mergeBase).toContain("another fetch does no harm");
    expect(mergeBase).not.toContain("no GitHub token");
    expect(mergeBase).not.toContain("before each of your turns");
    expect(mergePrompt(42, "main")).toContain("no GitHub token");
  });

  it("give the seats of a light review to different agents", () => {
    // The seats: one reviewer agent posts, the main agent answers, and a new reviewer agent gives the verdicts.
    expect(BLOCKS.lightReview).toContain("One reviewer agent runs `/grill-pr-review`");
    expect(BLOCKS.lightReview).toContain("You, the main agent, hold the seat of the author.");
    expect(BLOCKS.lightReview).toContain("A new reviewer agent, not the agent of step 1,");
  });

  it("give both seats of a skim review to the main agent, with no subagent", () => {
    const skim = BLOCKS.skimReview.replace(/\n\s*/g, " ");
    expect(skim).toContain("You, the main agent, hold both seats in this review");
    expect(skim).toContain("Start no subagent in this run.");
    // The shared blocks give work to an agent: the main agent does it.
    expect(skim).toContain('Where a later step gives work to "an agent" or to "a new agent"');
    expect(skim).toContain("the re-grill and the verdicts of step 4, and the proof of step 5");
    expect(skim).not.toMatch(/reviewer agent|fixer agent/);
  });

  it("let a skim review apply the review lens itself, and re-grill with the revert check of each pinning test", () => {
    const prompt = handoffPrompt(42, { proof: "output", review: "skim" });
    expect(prompt).not.toMatch(/`\/grill-pr[ `]|`\/grill-pr-review[ `]/);
    expect(prompt).not.toContain("answer-pr/SKILL.md` §4");
    const skim = BLOCKS.skimReview.replace(/\n\s*/g, " ");
    expect(skim).toContain("Apply `docs/agents/review-lens.md` §3 to the diff.");
    expect(skim).toContain("`docs/agents/review-lens.md` §3, to `git diff <recorded sha>..HEAD`");
    expect(skim).toContain("run the test, which must fail; then restore the fix");
    expect(prompt).toMatch(/^Get PR #42 ready for review: proof output, review skim\./);
  });

  it("tell step 6 that a skim review records null slice counts", () => {
    expect(BLOCKS.close.replace(/\n\s*/g, " ")).toContain(
      "A light or a skim review has no slice grill: `sliceBlocking` and `sliceNonBlocking` are null.",
    );
  });

  it("let a light review re-grill with the review lens, not with /grill-pr or /answer-pr", () => {
    for (const review of [BLOCKS.lightReview, handoffPrompt(42, { proof: "output", review: "light" })]) {
      expect(review).not.toContain("`/answer-pr` §4");
      expect(review).not.toContain("answer-pr/SKILL.md` §4");
      expect(review).not.toMatch(/`\/grill-pr[ `]/);
    }
    const lightReview = BLOCKS.lightReview.replace(/\n\s*/g, " ");
    expect(lightReview).toContain("`docs/agents/review-lens.md` §3, over `git diff <recorded sha>..HEAD`");
    expect(lightReview).toContain("the test run, which must fail; then the fix is restored");
    expect(lightReview).toContain("reports each new item that it finds");
  });

  // The session of a shaped run lists only handoffSkills(shape): a block names another skill by the path of its file.
  for (const { shape } of SHAPES) {
    it(`let the ${shape.proof} ${shape.review} shape call only the skills of its session, and cite another skill by a file that the seed commit has`, () => {
      const prompt = handoffPrompt(42, shape);
      const called = [...prompt.matchAll(/`\/([a-z][a-z-]*)[ `]/g)].map((m) => m[1]!);
      expect(called.length).toBeGreaterThan(0);
      for (const skill of called) expect(handoffSkills(shape)).toContain(skill);
      for (const [, skill] of prompt.matchAll(/docs\/skills\/([a-z-]+)\/SKILL\.md/g)) {
        expect(atSeedExists(`docs/skills/${skill}/SKILL.md`), skill).toBe(true);
      }
    });
  }

  it("record each File item of step 4 once, with record_extraction, and answer a finding with its extractionId", () => {
    const outstanding = BLOCKS.outstanding.replace(/\n\s*/g, " ");
    expect(outstanding).toContain("Call `record_extraction` for each item that the user did not file in Linear, once it is settled as File.");
    expect(outstanding).toContain("Linear is read-only in this run.");
    expect(outstanding).toContain("File with an extraction: `file`, with the ID that `record_extraction` returns as `extractionId`.");
    expect(outstanding).not.toMatch(/File[^.]*: a Linear issue/);
    const close = BLOCKS.close.replace(/\n\s*/g, " ");
    expect(close).toContain("Step 4 recorded each File item with `record_extraction`. Do not record it again.");
    expect(close.match(/record_extraction/g)).toHaveLength(1);
  });

  it("let output proof take no screenshots, and let shots proof pick the kind as /proof-pr does", () => {
    expect(BLOCKS.outputProof).toContain("`/proof-pr {{pr}} output`");
    expect(BLOCKS.outputProof).toContain("It takes no screenshots and no video");
    expect(BLOCKS.shotsProof).toContain("`/proof-pr {{pr}}`");
  });

  it("write the GitHub actions of the steps with the runner tools", () => {
    const prompt = handoffPrompt(42, { proof: "shots", review: "full" });
    expect(prompt).not.toMatch(/gh api -X PATCH|gh pr ready|git push/);
    expect(prompt).toContain("`update_pr({ ready: true })`");
    expect(prompt).toContain("`push_branch()`");
  });
  it("give each step that the review round table of runner-tools at the seed commit names to the blocks of its review", () => {
    const rows = RUNNER_TOOLS.split("\n").filter((line) => /^\| [^|]+ \| \d\. [^|]+ \| \d\. [^|]+ \|$/.test(line));
    expect(rows.map((row) => row.split("|")[1]!.trim())).toEqual([
      "Open the round",
      "Post each finding",
      "Answer a fix",
      "Give the verdicts",
      "Answer, re-grill and give the verdicts of the outstanding items",
      "Read the round before the close",
      "Close the round",
    ]);
    const heading = (cell: string) => `## ${cell.trim().split(",")[0]}`;
    const full = steps(handoffPrompt(42, { proof: "shots", review: "full" }));
    const light = steps(handoffPrompt(42, { proof: "shots", review: "light" }));
    for (const row of rows) {
      const [, , fullCell, lightCell] = row.split("|") as [string, string, string, string];
      expect(full).toContain(heading(fullCell));
      expect(steps(SKILL)).toContain(heading(fullCell));
      expect(light).toContain(heading(lightCell));
    }
  });
});
