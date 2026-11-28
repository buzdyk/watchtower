import { readdirSync, readFileSync } from "node:fs";
import { checkHandoffFiles, HANDOFF_DIR, type HandoffConfig, type HandoffShape } from "@watchtower/contract";

// The instruction blocks of a handoff run (ADR 0031). The blocks and the shape table are files of the bundle of the
// team (ADR 0034): handoff/<name>.md and handoff/shapes.json. The first message of the run is the header, the range
// block of a shape with a range, then the steps of the table, with the review and the proof blocks of its shape.
// {{pr}} in a block is the number of the PR, {{rounds}} the round cap of the shape, {{roundCap}} the round-cap block,
// {{proof}} and {{review}} the values of the shape. The range block has {{from}} and {{commits}}.
//
// The files of this directory are the default handoff files: a version of the bundle with no handoff files, a
// version from before WT-949, gets them (handoff/configs.ts). bundle:handoff writes them into the bundle of WT.

export type Shape = Pick<HandoffShape, "proof" | "review" | "range">;
// A shape with its round cap: the blocks need the cap. A stored shape from before WT-921 has no cap: the claim gives it
// the maxHandoffRounds of the current settings.
export type CappedShape = Shape & { maxRounds: number };

// The default handoff files, at their paths in a bundle.
export function defaultHandoffFiles(): { path: string; content: string; executable: false }[] {
  const dir = new URL("./", import.meta.url);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md") || name === "shapes.json")
    .sort()
    .map((name) => ({ path: `${HANDOFF_DIR}${name}`, content: readFileSync(new URL(name, dir), "utf8"), executable: false as const }));
}

// The config of the default handoff files. It throws when they do not pass the checks: the tests of the runner run them.
function defaultConfig(): HandoffConfig {
  const checked = checkHandoffFiles(defaultHandoffFiles(), null);
  if (!checked || "errors" in checked) throw new Error(`the default handoff files: ${checked ? checked.errors.join("; ") : "none"}`);
  return checked.config;
}
export const DEFAULT_HANDOFF: HandoffConfig = defaultConfig();

// A block with {{roundCap}} in place.
const withCap = (config: HandoffConfig, block: string) => block.replaceAll("{{roundCap}}", config.blocks[config.table.roundCap]!);

// The default blocks by role, for the tests.
const block = (name: string) => withCap(DEFAULT_HANDOFF, DEFAULT_HANDOFF.blocks[name]!);
export const BLOCKS = {
  range: block("range"),
  mergeBase: block("merge-base"),
  fullReview: block("full-review"),
  lightReview: block("light-review"),
  skimReview: block("skim-review"),
  roundCap: block("round-cap"),
  outstanding: block("outstanding"),
  shotsProof: block("shots-proof"),
  outputProof: block("output-proof"),
  rangeOutputProof: block("range-output-proof"),
  close: block("close"),
};

// A block with the PR number and the round cap in place.
export const fillBlock = (block: string, pr: number, rounds: number): string =>
  block.replaceAll("{{rounds}}", String(rounds)).replaceAll("{{pr}}", String(pr));

// The review and the proof entries of the shape. A value that the table does not have gets the entry of the safe value
// (ADR 0031).
const reviewOf = (config: HandoffConfig, shape: Shape) => config.table.reviews[shape.review] ?? config.table.reviews.full;
const proofOf = (config: HandoffConfig, shape: Shape) => config.table.proofs[shape.proof] ?? config.table.proofs.shots;

// The blocks of a shape after the header, in order, with the placeholders in place. A shape with a range starts with
// the range block, and gets the range block of its proof.
export function handoffBlocks(pr: number, shape: CappedShape, config: HandoffConfig = DEFAULT_HANDOFF): string[] {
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
export function handoffMessage(pr: number, shape: CappedShape, config: HandoffConfig = DEFAULT_HANDOFF): string {
  return [fill(config, config.blocks[config.table.header]!, pr, shape), ...handoffBlocks(pr, shape, config)].join("\n\n").trimEnd();
}

// The skills that the blocks of a shape call, from the table. The instructions come from the first message, so the
// session does not list handoff-pr.
export function handoffSkills(shape: Shape, config: HandoffConfig = DEFAULT_HANDOFF): string[] {
  return reviewOf(config, shape).skills;
}
