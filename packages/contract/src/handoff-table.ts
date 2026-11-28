import { z } from "zod";
import { bundleSkills, HandoffProof, HandoffReview, HandoffShape, REVIEW_PATHS_MAX, type ReviewRange, ShapeReason } from "./schemas.ts";

// The handoff files of a bundle (ADR 0031, ADR 0034): the blocks of the first message of a handoff run, and the shape
// table that picks the blocks and the skills of each shape. The api checks them at the write of a version, and the
// runner at the load. The file is not in schemas.ts: the table is not a shape of the api, so it is not in the contract
// version.

// The directory of the handoff files in a bundle. A block is handoff/<name>.md, the table is handoff/shapes.json.
export const HANDOFF_DIR = "handoff/";
export const HANDOFF_TABLE = `${HANDOFF_DIR}shapes.json`;

// The facts that a rule of the table can read. The runner reads the facts, and the team settings give the numbers
// (ADR 0036). fullHandoff: the user override of the watch. noJev: no Jev answer, or no thresholds. reviewPath: a path of
// the branch matched fullReviewPaths. output: pOutput is at or above outputProofThreshold. light: pLight is at or above
// lightReviewThreshold. small: the size rule passes (skimMaxLines). range: the run reads a range after a closed round.
// rangeRead: the pick read the files of the range. merge: each commit of the range is a merge of the base.
export const HANDOFF_PREDICATES = ["fullHandoff", "noJev", "reviewPath", "output", "light", "small", "range", "rangeRead", "merge"] as const;
export const HandoffPredicate = z.enum(HANDOFF_PREDICATES);
export type HandoffPredicate = z.infer<typeof HandoffPredicate>;

// The predicates that a reason needs: a rule that gives the reason when one of them does not hold stores a false
// reason. The other reasons need no predicate.
export const REASON_PREDICATES: Partial<Record<ShapeReason, readonly HandoffPredicate[]>> = {
  user: ["fullHandoff"],
  "no-jev": ["noJev"],
  "review-path": ["reviewPath"],
  merge: ["merge"],
  size: ["output", "small"],
};

// The placeholders of a block. The runner fills them: pr is the number of the PR, rounds the round cap of the shape,
// roundCap the round-cap block, proof and review the values of the shape. from and commits are only in the range block:
// the start of the range and the list of its commits.
export const HANDOFF_PLACEHOLDERS = ["pr", "rounds", "roundCap", "proof", "review"] as const;
export const HANDOFF_RANGE_PLACEHOLDERS = ["from", "commits"] as const;

// The name of a block: the file handoff/<name>.md.
const BlockName = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lower-case words with - between them, for example full-review");

// A rule: when each predicate of when holds, the axis gets the value, with the reason. A rule with an empty when
// always holds. The first rule that holds wins, and the last rule of each list has an empty when: the default.
const rule = <T extends z.ZodType>(value: T) => z.object({ when: z.array(HandoffPredicate), value, reason: ShapeReason }).strict();

// The shape table. The names of the shapes are the values of HandoffReview and HandoffProof: the stored shape of a
// run, the Jev hint and scripts/handoff-stats read them.
//   header: the block that starts the first message.
//   range: the block after the header of a shape with a range.
//   roundCap: the block that {{roundCap}} gives.
//   steps: the blocks of the steps, in order. "review" and "proof" are the blocks of the review and the proof of the
//     shape.
//   reviews: the block of each review and the skills that its blocks call.
//   proofs: the block of each proof, and its block for a shape with a range.
//   rules: the rules of each axis, in order.
// A shape that a rule gives needs its entry: z.record of an enum needs each key.
export const HandoffTable = z
  .object({
    header: BlockName,
    range: BlockName,
    roundCap: BlockName,
    steps: z.array(BlockName).min(1),
    reviews: z.record(HandoffReview, z.object({ block: BlockName, skills: z.array(z.string().min(1)) }).strict()),
    proofs: z.record(HandoffProof, z.object({ block: BlockName, rangeBlock: BlockName }).strict()),
    rules: z.object({ review: z.array(rule(HandoffReview)).min(1), proof: z.array(rule(HandoffProof)).min(1) }).strict(),
  })
  .strict();
export type HandoffTable = z.infer<typeof HandoffTable>;

// The handoff files of a version that passed the checks: the table, and the text of each block by its name.
export type HandoffConfig = { table: HandoffTable; blocks: Record<string, string> };

// The facts of a pick. answer: the Jev answer, null with no token or a failed call. thresholds: of the team settings.
// small: the size rule passes. reviewPaths: the matched full review paths. range: the range after a closed round.
// mergeOnly: each commit of the range is a merge of the base. maxRounds: the round cap of the team settings.
export type PickFacts = {
  fullHandoff: boolean;
  answer: { model: string; pOutput: number; pLight: number } | null;
  maxRounds: number;
  small?: boolean;
  reviewPaths?: string[];
  thresholds?: { output: number; light: number; skimMaxLines: number };
  lines?: { code: number; test: number };
  range?: ReviewRange;
  mergeOnly?: boolean;
};

// The value of each predicate for the facts.
export function predicates({ fullHandoff, answer, thresholds, small = false, reviewPaths = [], range, mergeOnly = false }: PickFacts): Record<HandoffPredicate, boolean> {
  const jev = answer && thresholds ? { answer, thresholds } : null;
  return {
    fullHandoff,
    noJev: jev === null,
    reviewPath: reviewPaths.length > 0,
    output: jev !== null && jev.answer.pOutput >= jev.thresholds.output,
    light: jev !== null && jev.answer.pLight >= jev.thresholds.light,
    small,
    range: range !== undefined,
    rangeRead: range !== undefined && range.files !== null && range.files !== undefined,
    merge: range !== undefined && mergeOnly,
  };
}

// The index of the first rule of the list whose predicates all hold. The checks make the last rule the default.
function firstRuleAt(rules: { when: HandoffPredicate[] }[], facts: Record<HandoffPredicate, boolean>): number {
  const at = rules.findIndex((r) => r.when.every((p) => facts[p]));
  return at >= 0 ? at : rules.length - 1;
}
const firstRule = <R extends { when: HandoffPredicate[] }>(rules: R[], facts: Record<HandoffPredicate, boolean>): R => rules[firstRuleAt(rules, facts)]!;

// The shape of the facts by the rules of the table (ADR 0031). The rules give the value and the reason of each axis.
// The facts that the shape records stay in code: the Jev keys with a Jev answer, the paths and the line counts unless
// the review reason ends the pick (user, no-jev), and the range unless the user override.
export function pickHandoffShape(table: HandoffTable, facts: PickFacts): HandoffShape {
  const at = predicates(facts);
  const review = firstRule(table.rules.review, at);
  const proof = firstRule(table.rules.proof, at);
  const { answer, thresholds, lines = { code: 0, test: 0 }, reviewPaths = [], range, maxRounds } = facts;
  const ends = review.reason === "user" || review.reason === "no-jev";
  const jev = !ends && answer && thresholds ? { answer, thresholds } : null;
  return {
    proof: proof.value,
    proofReason: proof.reason,
    review: review.value,
    reviewReason: review.reason,
    model: jev?.answer.model ?? null,
    pOutput: jev?.answer.pOutput ?? null,
    pLight: jev?.answer.pLight ?? null,
    outputThreshold: jev?.thresholds.output ?? null,
    lightThreshold: jev?.thresholds.light ?? null,
    skimMaxLines: jev?.thresholds.skimMaxLines ?? null,
    reviewPaths: ends ? null : reviewPaths.slice(0, REVIEW_PATHS_MAX),
    maxRounds,
    codeLines: ends ? null : lines.code,
    testLines: ends ? null : lines.test,
    ...(range && !facts.fullHandoff ? { range } : {}),
  };
}

// Each set of facts that a pick of the runner can have: the user override reads nothing, a Jev answer comes with the
// read of the files, and with no answer the pick reads the files of a range only for the merge rule. The check of a
// table picks a shape for each one.
function pickCases(): PickFacts[] {
  const range = (files: string[] | null): ReviewRange => ({ from: "a".repeat(40), to: "b".repeat(40), commits: ["c".repeat(40)], files });
  const thresholds = { output: 0.5, light: 0.5, skimMaxLines: 50 };
  const cases: PickFacts[] = [{ fullHandoff: true, answer: null, maxRounds: 2 }];
  for (const p of [null, [0.9, 0.9], [0.9, 0.1], [0.1, 0.9], [0.1, 0.1]] as const) {
    const answer = p && { model: "jev", pOutput: p[0], pLight: p[1] };
    for (const ranged of p ? [undefined, range(["a.ts"])] : [undefined, range(null), range(["a.ts"])]) {
      for (const mergeOnly of ranged ? [false, true] : [false]) {
        for (const reviewPath of ranged?.files === null ? [false] : [false, true]) {
          for (const small of p ? [false, true] : [false]) {
            cases.push({
              fullHandoff: false,
              answer,
              maxRounds: 2,
              small,
              reviewPaths: reviewPath ? ["a.ts"] : [],
              ...(p ? { thresholds } : {}),
              lines: { code: 1, test: 0 },
              ...(ranged ? { range: ranged } : {}),
              mergeOnly,
            });
          }
        }
      }
    }
  }
  return cases;
}

const placeholdersOf = (text: string) => [...text.matchAll(/\{\{([^{}]*)\}\}/g)].map((m) => m[1]!);
// The skills that a block calls: each `/<name>` in backticks, also with arguments after the name.
export const skillCallsOf = (text: string) => [...new Set([...text.matchAll(/`\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=[`\s])/g)].map((m) => m[1]!))];

// The names of the blocks of the first message of a shape: the header, the range block of a shape with a range, the
// steps of the table with the blocks of the review and the proof of the shape, and the round-cap block.
function blocksOfShape(table: HandoffTable, shape: Pick<HandoffShape, "review" | "proof" | "range">): string[] {
  const proof = table.proofs[shape.proof];
  const steps = table.steps.map((s) => (s === "review" ? table.reviews[shape.review].block : s === "proof" ? (shape.range ? proof.rangeBlock : proof.block) : s));
  return [table.header, ...(shape.range ? [table.range] : []), ...steps, table.roundCap];
}

// The handoff config of the files of a version, the errors that refuse it, or null with no handoff files.
// skills: the skills of the version. null skips the skill check: the default files of the runner have no skills.
export function checkHandoffFiles(
  files: { path: string; content: string }[],
  skills: string[] | null = bundleSkills(files.map((f) => f.path)),
): { config: HandoffConfig } | { errors: string[] } | null {
  const handoff = files.filter((f) => f.path.startsWith(HANDOFF_DIR));
  if (handoff.length === 0) return null;
  const tableFile = handoff.find((f) => f.path === HANDOFF_TABLE);
  if (!tableFile) return { errors: [`${HANDOFF_TABLE} is missing`] };
  let json: unknown;
  try {
    json = JSON.parse(tableFile.content);
  } catch (err) {
    return { errors: [`${HANDOFF_TABLE} is not JSON: ${(err as Error).message}`] };
  }
  const parsed = HandoffTable.safeParse(json);
  if (!parsed.success) {
    return { errors: parsed.error.issues.map((i) => `${HANDOFF_TABLE}: ${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const table = parsed.data;
  const errors: string[] = [];
  const blocks: Record<string, string> = {};
  for (const f of handoff) {
    const match = /^handoff\/([^/]+)\.md$/.exec(f.path);
    if (match) blocks[match[1]!] = f.content.trim();
  }
  // The blocks that the table names, with the slots "review" and "proof" of steps as the blocks of each shape.
  const steps = table.steps.filter((s) => s !== "review" && s !== "proof");
  for (const slot of ["review", "proof"] as const) {
    if (!table.steps.includes(slot)) errors.push(`${HANDOFF_TABLE}: steps has no "${slot}"`);
  }
  const named = new Set([
    table.header,
    table.range,
    table.roundCap,
    ...steps,
    ...Object.values(table.reviews).map((r) => r.block),
    ...Object.values(table.proofs).flatMap((p) => [p.block, p.rangeBlock]),
  ]);
  for (const name of named) if (blocks[name] === undefined) errors.push(`the block ${HANDOFF_DIR}${name}.md is missing`);
  for (const [name, text] of Object.entries(blocks)) {
    const known: readonly string[] = name === table.range ? [...HANDOFF_PLACEHOLDERS, ...HANDOFF_RANGE_PLACEHOLDERS] : HANDOFF_PLACEHOLDERS;
    for (const p of placeholdersOf(text)) {
      if (!known.includes(p) || (name === table.roundCap && p === "roundCap")) errors.push(`the block ${HANDOFF_DIR}${name}.md has the unknown placeholder {{${p}}}`);
    }
  }
  for (const axis of ["review", "proof"] as const) {
    const rules = table.rules[axis];
    if (rules[rules.length - 1]!.when.length > 0) errors.push(`${HANDOFF_TABLE}: the last ${axis} rule has a condition: the last rule is the default`);
  }
  for (const [review, { skills: needs }] of Object.entries(table.reviews)) {
    for (const skill of needs) if (skills && !skills.includes(skill)) errors.push(`${HANDOFF_TABLE}: the ${review} review loads the skill ${skill}, which the bundle does not have`);
  }
  if (errors.length > 0) return { errors };
  // For each case of a pick: the stored shape of a run is a HandoffShape, so a rule whose value and reason the contract
  // refuses breaks each run that it picks; the rule of each axis gives its reason only when the predicates of the reason
  // hold (REASON_PREDICATES); and the review of the shape loads each skill that a block of its first message calls,
  // else the skill gate of the turn denies the call.
  const refused = new Set<string>();
  const falseReason = new Set<string>();
  for (const facts of pickCases()) {
    const shape = pickHandoffShape(table, facts);
    const holds = predicates(facts);
    const at = Object.entries(holds).filter(([, v]) => v).map(([k]) => k).join(", ") || "no predicate";
    const result = HandoffShape.safeParse(shape);
    if (!result.success) {
      refused.add(`${HANDOFF_TABLE}: with ${at}, the rules give ${shape.proof} (${shape.proofReason}) and ${shape.review} (${shape.reviewReason}), which a shape cannot have: ${result.error.issues[0]!.message}`);
    }
    for (const axis of ["review", "proof"] as const) {
      const index = firstRuleAt(table.rules[axis], holds);
      const { reason } = table.rules[axis][index]!;
      const missing = (REASON_PREDICATES[reason] ?? []).filter((p) => !holds[p]);
      if (missing.length > 0 && !falseReason.has(`${axis}.${index}`)) {
        falseReason.add(`${axis}.${index}`);
        refused.add(`${HANDOFF_TABLE}: rules.${axis}.${index} gives the reason ${reason} also when ${missing.join(" and ")} does not hold: ${reason} needs ${REASON_PREDICATES[reason]!.join(" and ")}`);
      }
    }
    const loads = table.reviews[shape.review].skills;
    for (const name of blocksOfShape(table, shape)) {
      for (const skill of skillCallsOf(blocks[name]!)) {
        if (!loads.includes(skill)) refused.add(`the block ${HANDOFF_DIR}${name}.md calls /${skill}, which the ${shape.review} review does not load`);
      }
    }
  }
  if (refused.size > 0) return { errors: [...refused] };
  return { config: { table, blocks } };
}
