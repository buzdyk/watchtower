import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { SEED_COMMIT } from "../../api/src/bundle-seed.ts";
import { BLOCKS, type CappedShape, fillBlock, handoffBlocks, handoffSkills } from "../src/handoff/blocks.ts";
import { handoffPrompt, mergePrompt } from "../src/prompts.ts";

// The instruction files are in the store (ADR 0034). The test reads them at the pinned commit of the seed: the
// last commit of main with the files in git.
const atSeed = (path: string) => execFileSync("git", ["show", `${SEED_COMMIT}:${path}`], { cwd: import.meta.dirname }).toString();
const atSeedExists = (path: string) => spawnSync("git", ["cat-file", "-e", `${SEED_COMMIT}:${path}`], { cwd: import.meta.dirname }).status === 0;
const SKILL = atSeed("docs/skills/handoff-pr/SKILL.md");
const RUNNER_TOOLS = atSeed("docs/agents/runner-tools.md");
// The step headings of a markdown text, for example "## 0. Merge the base".
const steps = (text: string) => text.match(/^## \d+\. .+$/gm) ?? [];

const SHAPES: { shape: CappedShape; blocks: string[]; skills: string[] }[] = [
  {
    shape: { proof: "shots", review: "full", maxRounds: 2 },
    blocks: [BLOCKS.mergeBase, BLOCKS.fullReview, BLOCKS.outstanding, BLOCKS.shotsProof, BLOCKS.close],
    skills: ["grill-pr", "proof-pr"],
  },
  {
    shape: { proof: "output", review: "full", maxRounds: 2 },
    blocks: [BLOCKS.mergeBase, BLOCKS.fullReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["grill-pr", "proof-pr"],
  },
  {
    shape: { proof: "shots", review: "light", maxRounds: 2 },
    blocks: [BLOCKS.mergeBase, BLOCKS.lightReview, BLOCKS.outstanding, BLOCKS.shotsProof, BLOCKS.close],
    skills: ["grill-pr-review", "proof-pr"],
  },
  {
    shape: { proof: "output", review: "light", maxRounds: 2 },
    blocks: [BLOCKS.mergeBase, BLOCKS.lightReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["grill-pr-review", "proof-pr"],
  },
  {
    shape: { proof: "output", review: "skim", maxRounds: 2 },
    blocks: [BLOCKS.mergeBase, BLOCKS.skimReview, BLOCKS.outstanding, BLOCKS.outputProof, BLOCKS.close],
    skills: ["proof-pr"],
  },
];

describe("the blocks of a handoff run (ADR 0031)", () => {
  for (const { shape, blocks, skills } of SHAPES) {
    it(`give the ${shape.proof} ${shape.review} shape its blocks in order, and the skills that they call`, () => {
      const expected = blocks.map((b) => fillBlock(b, 42, 2));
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

  it("give each value but the cheap value of an axis the block of its safe value", () => {
    const unknown = { proof: "screenshots", review: "none", maxRounds: 2 } as never;
    expect(handoffBlocks(42, unknown)).toEqual(handoffBlocks(42, { proof: "shots", review: "full", maxRounds: 2 }));
    expect(handoffSkills(unknown)).toEqual(["grill-pr", "proof-pr"]);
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
      const again = flat.indexOf("call `record_handoff_outcome` again with the new counts and `rounds` before the next `close_review`");
      expect(again).toBeGreaterThan(flat.indexOf("Call `close_review` last"));
    });
  }

  // WT-921: the round cap of the shape. A round fixes the open blockers and re-grills the fixes. With a cap of 2, the
  // blocker of the first review and the blockers of the re-grills of rounds 1 and 2 make three blockers, and the third
  // goes to the user as a question.
  for (const { shape } of SHAPES) {
    it(`give the ${shape.proof} ${shape.review} shape the round cap of the shape in step 3, and send a blocker after the cap to the user`, () => {
      const prompt = handoffPrompt(42, { ...shape, maxRounds: 2 });
      const flat = prompt.replace(/\s+/g, " ");
      const step = (n: number) => flat.slice(flat.indexOf(`## ${n}. `), n < 6 ? flat.indexOf(`## ${n + 1}. `) : undefined);
      expect(flat).not.toContain("{{");
      expect(flat).not.toContain("until a run finds no blocker");
      expect(flat).toMatch(/^Get PR #42 ready for review: proof \w+, review \w+, at most 2 review rounds after the first review\./);
      const three = step(3);
      expect(three).toContain("This run does at most 2 review rounds after the first review.");
      expect(three).toContain("A round fixes the blocking findings that are open, then re-grills the fixes and gives the verdicts.");
      expect(three).toContain("step 6 records the count as `rounds`");
      expect(three).toContain("When step 2 fixes a blocking finding, its fixes and their re-grill in step 3 are round 1. A fix of non-blocking findings alone is no round.");
      // At the cap: no more fixes, and each open blocker is a question with the three options.
      expect(three).toContain("When the run has done 2 rounds, fix no more.");
      const atCap = three.slice(three.indexOf("When the run has done 2 rounds, fix no more."));
      expect(atCap).toContain("Each blocking finding that is still open goes to step 4 as its own question with `ask_question`, also when it has a recommendation.");
      expect(atCap).toContain("The options are: fix it in this PR (one more round), file it, or accept it.");
      expect(atCap).toContain("The context gives the mechanism of the finding and what each round before did about it.");
      expect(atCap).toContain("Fix it again only when the user picks fix.");
      // The fixes of all the blockers that the user sent back at the cap are one round, not one round for each (WT-921 N4).
      expect(atCap).toContain(
        "The fixes of the blockers that the user sent back are one more round, and a blocker that their re-grill finds goes to the user in the same way.",
      );
      // Step 4 and the close of step 6 keep the cap: a fix of a blocker there is a round.
      expect(step(4)).toContain("The fixes of the blocking findings here are one more round, and the round cap of step 3 applies to them.");
      expect(step(6)).toContain("The fixes of the blocking findings are one more round: when the run has done 2 rounds");
      expect(step(6)).toContain("when the run has done 2 rounds, ask the user first, as the round cap of step 3 says.");
      expect(step(6)).toContain("`rounds` is the number of review rounds after the first review");
      expect(flat).toContain("Step 3 also gives the rounds that the run did, against the cap of 2.");
    });
  }

  // A cap of 0: step 2 fixes no blocker, and each blocker of the first review goes to the user.
  for (const { shape } of SHAPES) {
    it(`tell step 2 of the ${shape.proof} ${shape.review} shape with a cap of 0 to fix no blocking finding and send each to step 4`, () => {
      const flat = handoffPrompt(42, { ...shape, maxRounds: 0 }).replace(/\s+/g, " ");
      const two = flat.slice(flat.indexOf("## 2. "), flat.indexOf("## 3. "));
      expect(two).toContain(
        "When the round cap of step 3 is 0, step 2 fixes no blocking finding: each goes to step 4 as its own question with `ask_question`, as the round cap of step 3 says.",
      );
      const three = flat.slice(flat.indexOf("## 3. "), flat.indexOf("## 4. "));
      expect(three).toContain("This run does at most 0 review rounds after the first review.");
    });
  }

  it("give the cap of the shape to each block", () => {
    for (const maxRounds of [0, 1, 5]) {
      const prompt = handoffPrompt(42, { proof: "shots", review: "full", maxRounds }).replace(/\s+/g, " ");
      expect(prompt).toContain(`This run does at most ${maxRounds} review rounds after the first review.`);
      expect(prompt).toContain(`When the run has done ${maxRounds} rounds, fix no more.`);
      expect(prompt).toContain(`against the cap of ${maxRounds}.`);
    }
    for (const block of [BLOCKS.fullReview, BLOCKS.lightReview, BLOCKS.skimReview]) expect(block).toContain(BLOCKS.roundCap);
  });

  it("give the full shape the steps of /handoff-pr at the seed commit, with step 2 in place of the reviewer's seat", () => {
    expect(steps(SKILL)).toHaveLength(7);
    const full = steps(handoffPrompt(42, { proof: "shots", review: "full", maxRounds: 2 }));
    expect(full).toEqual(steps(SKILL).map((step) => (step.startsWith("## 2. ") ? "## 2. Open the round and fix" : step)));
  });

  it("give the full review no reviewer agent: the main agent opens the round with the findings of step 1", () => {
    expect(BLOCKS.fullReview).toContain("This review has no reviewer's seat");
    expect(BLOCKS.fullReview).not.toMatch(/`\/grill-pr-review[ `]/);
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
      "tests of each package that has a conflicted file or a file of the fix, plus the type check of the repo.",
      "Do not run the full suite, for example `make test` or the root `pnpm test`: it is the CI job of the PR.",
      "Start each test once in the foreground and wait for its exit.",
    ]) {
      expect(merge).toContain(action);
      expect(BLOCKS.mergeBase.replace(/\n\s*/g, " ")).toContain(action);
    }
  });

  it("the merge step of a handoff run has the test rows of mergePrompt (WT-1011)", () => {
    const merge = mergePrompt(42, "main");
    expect(BLOCKS.mergeBase).toContain("| Clean, with no conflicts | None. The merge check of the runner and CI cover it. |");
    expect(merge).toContain("After a clean merge with no conflicts, run no tests: the merge check of the runner and CI cover it.");
    expect(BLOCKS.mergeBase).toContain("| A conflict in a shell script or the `Makefile` | Also the shell test of that script. |");
    expect(merge).toContain("When a conflict is in a shell script or the `Makefile`, also run the shell test of that script.");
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
    expect(BLOCKS.lightReview).toContain("The reviewer agent of step 1 gives the verdicts");
    expect(BLOCKS.lightReview).toContain("`SendMessage`");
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
    const prompt = handoffPrompt(42, { proof: "output", review: "skim", maxRounds: 2 });
    expect(prompt).not.toMatch(/`\/grill-pr[ `]|`\/grill-pr-review[ `]/);
    expect(prompt).not.toContain("answer-pr/SKILL.md` §4");
    const skim = BLOCKS.skimReview.replace(/\n\s*/g, " ");
    expect(skim).toContain("Apply `docs/agents/review-lens.md` §3 to the diff.");
    expect(skim).toContain("`docs/agents/review-lens.md` §3, to `git diff <recorded sha>..HEAD`");
    expect(skim).toContain("run the test, which must fail; then restore the fix");
    expect(prompt).toMatch(/^Get PR #42 ready for review: proof output, review skim, /);
  });

  it("tell step 6 that a skim review records null slice counts", () => {
    expect(BLOCKS.close.replace(/\n\s*/g, " ")).toContain(
      "A light or a skim review has no slice grill: `sliceBlocking` and `sliceNonBlocking` are null.",
    );
  });

  it("let a light review re-grill with the review lens, not with /grill-pr or /answer-pr", () => {
    for (const review of [BLOCKS.lightReview, handoffPrompt(42, { proof: "output", review: "light", maxRounds: 2 })]) {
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

  // WT-1046: each B and N item of every pass goes into the round with post_finding before its fix or settlement.
  for (const { shape } of SHAPES) {
    it(`let the ${shape.proof} ${shape.review} shape post each B and N item of every pass before its fix, and keep P and E items out`, () => {
      const prompt = handoffPrompt(42, shape).replace(/\s+/g, " ");
      const step = (n: number) => prompt.slice(prompt.indexOf(`## ${n}. `), prompt.indexOf(`## ${n + 1}. `));
      const opens = shape.review === "full" ? `${step(1)} ${step(2)}` : step(1);
      // Step 1: the B and N items, and a stale record as an N or a B finding, not a P item.
      expect(opens).toContain("Only B and N findings go to `post_finding`, which rejects other labels.");
      expect(opens).toContain(
        'A stale or wrong record or doc (lens §3.10, §3.14 "Stale") is an N finding, or a B finding when it contradicts an accepted record. It is not a prose item.',
      );
      // Step 3: the re-grill posts its B and N items on the same round, before the fix, and fixes the items in the diff.
      const three = step(3);
      const poster = { full: "You, the main agent, post", light: "The agent posts", skim: "Post" }[shape.review];
      const post = three.indexOf(`${poster} each B and N item`);
      expect(post).toBeGreaterThan(-1);
      expect(three).toContain("with `post_finding` on the same round, with the next free label (B3, N2), before its fix or settlement");
      const fix = three.indexOf("each B item in the diff");
      expect(fix).toBeGreaterThan(post);
      // An N item of the re-grill gets the fix bar of step 2: the other N items go to step 4.
      expect(three.slice(fix)).toMatch(
        /^each B item in the diff and each N item in the diff that meets the fix bar of step 4, and answers? it as in step 2\./,
      );
      expect(three).toContain("Step 4 settles the other N items, the items outside the diff, and the prose items (P) and extractions (E)");
      // Step 4: the B and N items of its re-grill go into the report, with an answer, so the round still closes.
      const four = step(4);
      expect(four).toContain("Post each B and N item that this re-grill finds, in the diff or outside it, with `post_finding` on the same round");
      expect(four).toContain('answer it with `answer_finding` `answer` and "left for the report", so the round still closes');
      expect(four).toContain("Prose items (P) and extractions (E) of this re-grill stay out of the round: a prose item is an edit, and an extraction gets `record_extraction`.");
      expect(four).not.toContain("A non-blocking item that the re-grill finds");
      // P and E items of step 1 stay out of the store: an edit and an extraction.
      expect(opens).toContain("a prose item as an edit, an extraction with `record_extraction`.");
    });
  }

  it("let output proof take no screenshots, and let shots proof pick the kind as /proof-pr does", () => {
    expect(BLOCKS.outputProof).toContain("`/proof-pr {{pr}} output`");
    expect(BLOCKS.outputProof).toContain("It takes no screenshots and no video");
    expect(BLOCKS.shotsProof).toContain("`/proof-pr {{pr}}`");
  });

  it("give a shape with a range the range block first, the range output proof for output, and the shots proof for shots", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] };
    const output = handoffBlocks(42, { proof: "output", review: "skim", range, maxRounds: 2 });
    expect(output[0]).toContain("This handoff run comes after a closed review round.");
    expect(output[0]).toContain(`The newest review round of the PR covers \`${range.from}\`.`);
    expect(output[0]).toContain(`- \`${range.commits[0]}\``);
    expect(output.slice(1)).toEqual(
      [BLOCKS.mergeBase, BLOCKS.skimReview, BLOCKS.outstanding, BLOCKS.rangeOutputProof, BLOCKS.close].map((b) => fillBlock(b, 42, 2)),
    );
    const shots = handoffBlocks(42, { proof: "shots", review: "full", range, maxRounds: 2 });
    expect(shots.slice(1)).toEqual([BLOCKS.mergeBase, BLOCKS.fullReview, BLOCKS.outstanding, BLOCKS.shotsProof, BLOCKS.close].map((b) => fillBlock(b, 42, 2)));
    // With no range, the output proof writes the proof document, as before.
    expect(handoffBlocks(42, { proof: "output", review: "skim", maxRounds: 2 })).toContain(fillBlock(BLOCKS.outputProof, 42, 2));
    const prompt = handoffPrompt(42, { proof: "output", review: "skim", range, maxRounds: 2 });
    expect(steps(prompt).map((s) => s.slice(3, 5))).toEqual(["0.", "1.", "2.", "3.", "4.", "5.", "6."]);
    expect(handoffSkills({ proof: "output", review: "skim", range })).toEqual(["proof-pr"]);
  });

  it("let the range output proof append only its section to the proof document, keep the sha of the shots, and take no shots (WT-1022)", () => {
    const flat = BLOCKS.rangeOutputProof.replace(/\n\s*/g, " ");
    expect(BLOCKS.rangeOutputProof).toMatch(/^## 5\. Proof\n/);
    expect(flat).toContain("The proof of the round before the range stays.");
    expect(flat).toContain("This run proves only the changes of the range, with commands and their output: no screenshots, no video and no browser.");
    expect(flat).toContain("Run at least the tests of the changes of the range at the head.");
    // The runner appends the section: the agent sends only the section, and does not read or write the whole content.
    expect(flat).toContain("Call `save_issue_document` with the `id`, `append: true` and only the new section as `content`.");
    expect(flat).toContain("Do not read or write the whole content of the document");
    expect(flat).not.toMatch(/Write the content with `save_issue_document`|Keep the shots and the other sections/);
    expect(flat).toContain("the heading `## Output after <short sha>`");
    // The shots keep their sha: the section and the Walkthrough name both shas.
    expect(flat).toContain("the line `The shots above show <sha of the shots>.`, with the sha of `## Walkthrough`");
    expect(flat).toContain("In `## Walkthrough` of the PR body, keep the sha of the shots. Add the line `Output after <short sha>: <link to the proof document>` with `update_pr`.");
    expect(flat).not.toContain("set the head sha to the sha of this proof");
    // A re-record appends a section that names the section it replaces.
    expect(flat).toContain("A re-record, also a second pass of this step in the same run, appends a new section.");
    expect(flat).toContain("Its first line after the heading is `This section replaces ## Output after <old short sha>.`");
    expect(flat).toContain("The old section stays as a record, and it does not prove the head.");
    // The defects of the proof count as in the output proof with no range.
    expect(flat).toContain("step 6 records them as `proofDefects`");
    expect(BLOCKS.rangeOutputProof).not.toContain("shotOnlyDefects");
  });

  it("write the GitHub actions of the steps with the runner tools", () => {
    const prompt = handoffPrompt(42, { proof: "shots", review: "full", maxRounds: 2 });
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
    const full = steps(handoffPrompt(42, { proof: "shots", review: "full", maxRounds: 2 }));
    const light = steps(handoffPrompt(42, { proof: "shots", review: "light", maxRounds: 2 }));
    for (const row of rows) {
      const [, , fullCell, lightCell] = row.split("|") as [string, string, string, string];
      // The full review has no reviewer's seat: its step 2 opens the round and posts the findings of step 1.
      const fullHeading = heading(fullCell) === "## 2. Reviewer's seat" ? "## 2. Open the round and fix" : heading(fullCell);
      expect(full).toContain(fullHeading);
      expect(steps(SKILL)).toContain(heading(fullCell));
      expect(light).toContain(heading(lightCell));
    }
  });

  // WT-1043: close_review fails on a conflict with the base, and step 6 says how to go on.
  for (const { shape } of SHAPES) {
    it(`tell the ${shape.proof} ${shape.review} shape to merge the base again when the close fails on a conflict`, () => {
      const prompt = handoffPrompt(42, shape);
      const close = prompt.slice(prompt.indexOf("## 6. ")).replace(/\s+/g, " ");
      expect(close).toContain(
        "**Conflict with the base.** The close also fails when a merge of `origin/<base>` into the head has conflicts: a PR merged into the base during this run. The error names the base and its sha. Merge `origin/<base>` again as in step 0, resolve the conflicts, `push_branch()`, re-grill the merge commits, then call `close_review` at the new head. The fixes of the merge are one more round, as other fixes are, and the round cap of step 3 applies to them.",
      );
    });
  }
});

