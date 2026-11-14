import { readFileSync } from "node:fs";
import { DEFAULT_TEAM_SETTINGS, globRegex, HandoffProof, HandoffReview } from "@watchtower/contract";
import { z } from "zod";

// The review values that Jev answers and that the eval labels. A skim label is out of the eval: the size rule picks
// skim, not Jev.
export const LabelReview = HandoffReview.exclude(["skim"]);
export type LabelReview = z.infer<typeof LabelReview>;

// A merged PR of the handoff eval (README.md): the state that a run sends to Jev, and the shape that the PR needed.
export const Case = z.object({
  id: z.string(),
  pr: z.number(),
  merge: z.string().regex(/^[0-9a-f]{40}$/),
  issue: z.string(),
  label: z.object({ proof: HandoffProof, review: LabelReview }),
  why: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  files: z.array(z.object({ path: z.string(), added: z.number().nullable(), removed: z.number().nullable() })).min(1),
});
export type Case = z.infer<typeof Case>;

export const readCases = (path: string): Case[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line, i) => {
      const parsed = Case.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${path}:${i + 1}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    });

// The PR touches a merge hold path of the default config: rule 4 gives it full review, whatever Jev answers.
const HOLD = DEFAULT_TEAM_SETTINGS.mergeHoldPaths.map(globRegex);
export const heldCase = (c: Pick<Case, "files">) => c.files.some((f) => HOLD.some((glob) => glob.test(f.path)));

// The answer of Jev for a case: the model that answered, pOutput and pLight. All three are null when the call failed.
export const Result = z.object({
  id: z.string(),
  label: Case.shape.label,
  held: z.boolean(),
  model: z.string().nullable(),
  pOutput: z.number().nullable(),
  pLight: z.number().nullable(),
});
export type Result = z.infer<typeof Result>;

// The lines of out/results.jsonl. A line of an older shape stops the report: run the eval again.
export const parseResults = (text: string, path: string): Result[] =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map((line, i) => {
      const parsed = Result.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${path}:${i + 1}: ${z.prettifyError(parsed.error)}\nRun the eval again.`);
      return parsed.data;
    });

export const THRESHOLDS = [0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];

// For each threshold of each axis, over the cases with an answer: cheap, the count of cases that get the cheap
// value (output, light), right, the count of them with the cheap value as the label, misses, the cases that get
// the cheap value with the safe value as the label (output on a shots case, light on a full case), and waste, the
// cases with the cheap value as the label that get the safe value. held: the light misses on a case that touches a
// merge hold path. Rule 4 gives them full review, so they are not in misses.
// pick: the lowest threshold of each axis with no miss, null when each threshold has a miss. For the review pick a
// held case counts as a miss: the hold-path rule can change (WT-845), and the value must not depend on it.
export function report(results: Result[], thresholds = THRESHOLDS) {
  const scored = results.filter(
    (r): r is Result & { pOutput: number; pLight: number } => r.model !== null && r.pOutput !== null && r.pLight !== null,
  );
  const proof = thresholds.map((threshold) => {
    const cheap = scored.filter((r) => r.pOutput >= threshold);
    const misses = cheap.filter((r) => r.label.proof === "shots").map((r) => r.id);
    const waste = scored.filter((r) => r.pOutput < threshold && r.label.proof === "output").map((r) => r.id);
    return { threshold, cheap: cheap.length, right: cheap.length - misses.length, misses, waste };
  });
  const review = thresholds.map((threshold) => {
    const cheap = scored.filter((r) => r.pLight >= threshold);
    const wrong = cheap.filter((r) => r.label.review === "full");
    const misses = wrong.filter((r) => !r.held).map((r) => r.id);
    const held = wrong.filter((r) => r.held).map((r) => r.id);
    const waste = scored.filter((r) => r.pLight < threshold && r.label.review === "light").map((r) => r.id);
    return { threshold, cheap: cheap.length, right: cheap.length - wrong.length, misses, held, waste };
  });
  return {
    cases: results.length,
    failed: results.length - scored.length,
    output: scored.filter((r) => r.label.proof === "output").length,
    light: scored.filter((r) => r.label.review === "light").length,
    models: [...new Set(scored.map((r) => r.model))],
    proof,
    review,
    pick:
      scored.length === 0
        ? { proof: null, review: null }
        : {
            proof: proof.find((x) => x.misses.length === 0)?.threshold ?? null,
            review: review.find((x) => x.misses.length === 0 && x.held.length === 0)?.threshold ?? null,
          },
  };
}

const ids = (list: string[]) => list.join(", ") || "none";

const pick = (x: number | null) => (x === null ? "none, each threshold has a miss" : String(x));

// The report as two Markdown tables and the picks, for the PR and the document of the issue.
export function reportTable(r: ReturnType<typeof report>): string {
  return [
    `${r.cases} cases, ${r.failed} failed calls. Labels: ${r.output} output, ${r.light} light. Jev: ${r.models.join(", ") || "none"}.`,
    "",
    "| proof threshold | output | right | misses (output on a shots case) | waste (shots on an output case) |",
    "| -- | -- | -- | -- | -- |",
    ...r.proof.map((x) => `| ${x.threshold} | ${x.cheap} | ${x.right} | ${ids(x.misses)} | ${ids(x.waste)} |`),
    "",
    "| review threshold | light | right | misses (light on a full case) | held by rule 4 | waste (full on a light case) |",
    "| -- | -- | -- | -- | -- | -- |",
    ...r.review.map((x) => `| ${x.threshold} | ${x.cheap} | ${x.right} | ${ids(x.misses)} | ${ids(x.held)} | ${ids(x.waste)} |`),
    "",
    r.cases === r.failed
      ? "Pick: none, no case has an answer."
      : `Pick: outputProofThreshold ${pick(r.pick.proof)}. lightReviewThreshold ${pick(r.pick.review)} (a held case counts as a miss).`,
  ].join("\n");
}
