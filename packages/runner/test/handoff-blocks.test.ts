import { describe, expect, it } from "vitest";
import { type CappedShape, fillBlock, handoffBlocks, handoffMessage, handoffSkills } from "../src/handoff/blocks.ts";
import { handoffPrompt } from "../src/prompts.ts";
import { FIXTURE_BLOCKS, FIXTURE_TABLE } from "../../contract/src/handoff-fixture.ts";
import { HANDOFF_CONFIG } from "./fakes.ts";

// The first message of a handoff run from the handoff files of a version (ADR 0031, ADR 0034), with the handoff files
// of the test fixture. The text of the blocks is of the bundle: the tests check how the runner puts them together.

// A block of the fixture with the round cap, the PR and the cap of rounds in place.
const block = (name: string, rounds = 2) => fillBlock(FIXTURE_BLOCKS[name]!.replaceAll("{{roundCap}}", FIXTURE_BLOCKS["round-cap"]!), 42, rounds);
const RANGE = { from: "a".repeat(40), to: "b".repeat(40), commits: ["c".repeat(40), "d".repeat(40)], files: ["x.ts"] };
const RANGE_BLOCK = `Range from \`${"a".repeat(40)}\`:\n- \`${"c".repeat(40)}\`\n- \`${"d".repeat(40)}\``;

// Each shape of the table, with and without a range, for the round caps 2 and 0. "range" is the range block, with the
// list of the commits of RANGE.
const SHAPES: { shape: CappedShape; blocks: string[]; skills: string[] }[] = [
  { shape: { proof: "shots", review: "full", maxRounds: 2 }, blocks: ["merge-base", "full-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "output", review: "full", maxRounds: 2 }, blocks: ["merge-base", "full-review", "outstanding", "output-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "shots", review: "light", maxRounds: 2 }, blocks: ["merge-base", "light-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "output", review: "light", maxRounds: 2 }, blocks: ["merge-base", "light-review", "outstanding", "output-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "shots", review: "skim", maxRounds: 2 }, blocks: ["merge-base", "skim-review", "outstanding", "shots-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "output", review: "skim", maxRounds: 2 }, blocks: ["merge-base", "skim-review", "outstanding", "output-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "shots", review: "full", maxRounds: 0 }, blocks: ["merge-base", "full-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "output", review: "full", maxRounds: 0 }, blocks: ["merge-base", "full-review", "outstanding", "output-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "shots", review: "light", maxRounds: 0 }, blocks: ["merge-base", "light-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "output", review: "light", maxRounds: 0 }, blocks: ["merge-base", "light-review", "outstanding", "output-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "shots", review: "skim", maxRounds: 0 }, blocks: ["merge-base", "skim-review", "outstanding", "shots-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "output", review: "skim", maxRounds: 0 }, blocks: ["merge-base", "skim-review", "outstanding", "output-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "shots", review: "full", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "full-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "output", review: "full", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "full-review", "outstanding", "range-output-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "shots", review: "light", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "light-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "output", review: "light", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "light-review", "outstanding", "range-output-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "shots", review: "skim", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "skim-review", "outstanding", "shots-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "output", review: "skim", range: RANGE, maxRounds: 2 }, blocks: ["range", "merge-base", "skim-review", "outstanding", "range-output-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "shots", review: "full", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "full-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "output", review: "full", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "full-review", "outstanding", "range-output-proof", "close"], skills: ["grill-pr", "proof-pr"] },
  { shape: { proof: "shots", review: "light", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "light-review", "outstanding", "shots-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "output", review: "light", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "light-review", "outstanding", "range-output-proof", "close"], skills: ["grill-pr-review", "proof-pr"] },
  { shape: { proof: "shots", review: "skim", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "skim-review", "outstanding", "shots-proof", "close"], skills: ["proof-pr"] },
  { shape: { proof: "output", review: "skim", range: RANGE, maxRounds: 0 }, blocks: ["range", "merge-base", "skim-review", "outstanding", "range-output-proof", "close"], skills: ["proof-pr"] },
];

describe("the blocks of a handoff run (ADR 0031)", () => {
  for (const { shape, blocks, skills } of SHAPES) {
    it(`give the ${shape.proof} ${shape.review} shape ${shape.range ? "with" : "without"} a range and cap ${shape.maxRounds} the steps of the table in order, and the skills of its review`, () => {
      expect(handoffBlocks(42, shape, HANDOFF_CONFIG)).toEqual(blocks.map((name) => (name === "range" ? RANGE_BLOCK : block(name, shape.maxRounds))));
      expect(handoffSkills(shape, HANDOFF_CONFIG)).toEqual(skills);
    });
  }

  it("start the first message with the header, with the values of the shape in place", () => {
    const shape: CappedShape = { proof: "output", review: "light", maxRounds: 3 };
    const message = handoffMessage(42, shape, HANDOFF_CONFIG);
    expect(message).toBe(["Handoff of PR #42. Proof: output. Review: light. Cap: 3.", ...handoffBlocks(42, shape, HANDOFF_CONFIG)].join("\n\n"));
    expect(handoffPrompt(42, shape, HANDOFF_CONFIG)).toBe(message);
    expect(message).not.toContain("{{");
  });

  it("give the round-cap block in place of {{roundCap}}, with the cap of the shape", () => {
    for (const maxRounds of [0, 1, 5]) {
      expect(handoffBlocks(42, { proof: "shots", review: "full", maxRounds }, HANDOFF_CONFIG)[1]).toBe(`## B. Full\n\nCall \`/grill-pr\` on PR #42. Fix for ${maxRounds} rounds at most.`);
    }
  });

  it("give each value that the table does not have the entry of the safe value", () => {
    const unknown = { proof: "screenshots", review: "none", maxRounds: 2 } as never;
    expect(handoffBlocks(42, unknown, HANDOFF_CONFIG)).toEqual(handoffBlocks(42, { proof: "shots", review: "full", maxRounds: 2 }, HANDOFF_CONFIG));
    expect(handoffSkills(unknown, HANDOFF_CONFIG)).toEqual(["grill-pr", "proof-pr"]);
  });

  it("give a shape with a range the range block first, the range block of its proof, and the list of its commits", () => {
    const output = handoffBlocks(42, { proof: "output", review: "skim", range: RANGE, maxRounds: 2 }, HANDOFF_CONFIG);
    expect(output[0]).toBe(RANGE_BLOCK);
    expect(output.slice(1)).toEqual(["merge-base", "skim-review", "outstanding", "range-output-proof", "close"].map((name) => block(name)));
    const shots = handoffBlocks(42, { proof: "shots", review: "full", range: RANGE, maxRounds: 2 }, HANDOFF_CONFIG);
    expect(shots.slice(1)).toEqual(["merge-base", "full-review", "outstanding", "shots-proof", "close"].map((name) => block(name)));
  });

  it("take the steps, the header and the skills from the config, so another table gives other blocks", () => {
    const table = { ...FIXTURE_TABLE, header: "close", steps: ["review", "proof"], reviews: { ...FIXTURE_TABLE.reviews, full: { block: "outstanding", skills: ["proof-pr"] } } };
    const config = { table, blocks: FIXTURE_BLOCKS };
    const shape: CappedShape = { proof: "shots", review: "full", maxRounds: 2 };
    expect(handoffMessage(42, shape, config)).toBe([block("close"), block("outstanding"), block("shots-proof")].join("\n\n"));
    expect(handoffSkills(shape, config)).toEqual(["proof-pr"]);
  });
});
