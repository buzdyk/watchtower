import type { HandoffConfig, HandoffShape } from "@watchtower/contract";

// The first message of a handoff run from the handoff files of a bundle version (ADR 0031, ADR 0034). The runner has no
// handoff files of its own (handoff/configs.ts). The first message is the header, the range block of a shape with a
// range, then the steps of the table.

export type Shape = Pick<HandoffShape, "proof" | "review" | "range">;
// A shape with its round cap: the blocks need the cap. A stored shape from before WT-921 has no cap: the claim gives it
// the maxHandoffRounds of the current settings.
export type CappedShape = Shape & { maxRounds: number };

// A block with {{roundCap}} in place.
const withCap = (config: HandoffConfig, block: string) => block.replaceAll("{{roundCap}}", config.blocks[config.table.roundCap]!);

// A block with the PR number and the round cap in place.
export const fillBlock = (block: string, pr: number, rounds: number): string =>
  block.replaceAll("{{rounds}}", String(rounds)).replaceAll("{{pr}}", String(pr));

// The review and the proof entries of the shape. A value that the table does not have gets the entry of the safe value
// (ADR 0031).
const reviewOf = (config: HandoffConfig, shape: Shape) => config.table.reviews[shape.review] ?? config.table.reviews.full;
const proofOf = (config: HandoffConfig, shape: Shape) => config.table.proofs[shape.proof] ?? config.table.proofs.shots;

// The blocks of a shape after the header, in order, with the placeholders in place. A shape with a range starts with
// the range block, and gets the range block of its proof.
export function handoffBlocks(pr: number, shape: CappedShape, config: HandoffConfig): string[] {
  const { table, blocks } = config;
  const range = shape.range
    ? [blocks[table.range]!.replaceAll("{{from}}", `\`${shape.range.from}\``).replaceAll("{{commits}}", shape.range.commits.map((sha) => `- \`${sha}\``).join("\n"))]
    : [];
  const proof = proofOf(config, shape);
  const steps = table.steps.map((step) =>
    step === "review" ? reviewOf(config, shape).block : step === "proof" ? (shape.range ? proof.rangeBlock : proof.block) : step,
  );
  return [...range, ...steps.map((name) => blocks[name]!)].map((text) => fill(config, text, pr, shape));
}

// The placeholders of a block in place.
function fill(config: HandoffConfig, text: string, pr: number, shape: CappedShape): string {
  return fillBlock(withCap(config, text), pr, shape.maxRounds).replaceAll("{{proof}}", shape.proof).replaceAll("{{review}}", shape.review);
}

// The first message of a handoff run: the header, then the blocks of the shape (ADR 0031).
export function handoffMessage(pr: number, shape: CappedShape, config: HandoffConfig): string {
  return [fill(config, config.blocks[config.table.header]!, pr, shape), ...handoffBlocks(pr, shape, config)].join("\n\n").trimEnd();
}

// The skills that the blocks of a shape call, from the table. The instructions come from the first message, so the
// session does not list handoff-pr.
export function handoffSkills(shape: Shape, config: HandoffConfig): string[] {
  return reviewOf(config, shape).skills;
}
