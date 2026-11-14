import { readFileSync } from "node:fs";
import { DEFAULT_TEAM_SETTINGS, globRegex, HandoffProof, HandoffReview } from "@watchtower/contract";
import { z } from "zod";

// The review values that Jev answers and that the eval labels: skim comes from the size rule, not from Jev. A skim
// label is WT-815.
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

// The PR touches a full review path of the default settings: rule 4 gives it full review, whatever Jev answers.
const HOLD = DEFAULT_TEAM_SETTINGS.fullReviewPaths.map(globRegex);
export const heldCase = (c: Pick<Case, "files">) => c.files.some((f) => HOLD.some((glob) => glob.test(f.path)));

// The answer of Jev for a case. pOutput and pLight are null when the call failed.
export type Result = Pick<Case, "id" | "label"> & { held: boolean; pOutput: number | null; pLight: number | null };

export const THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9];

// For each threshold of each axis, over the cases with an answer: cheap, the count of cases that get the cheap
// value (output, light), right, the count of them with the cheap value as the label, and misses, the cases that get
// the cheap value with the safe value as the label (output on a shots case, light on a full case). held: the light
// misses on a case that touches a full review path. Rule 4 gives them full review, so they are not in misses.
export function report(results: Result[], thresholds = THRESHOLDS) {
  const scored = results.filter((r): r is Result & { pOutput: number; pLight: number } => r.pOutput !== null && r.pLight !== null);
  const proof = thresholds.map((threshold) => {
    const cheap = scored.filter((r) => r.pOutput >= threshold);
    const misses = cheap.filter((r) => r.label.proof === "shots").map((r) => r.id);
    return { threshold, cheap: cheap.length, right: cheap.length - misses.length, misses };
  });
  const review = thresholds.map((threshold) => {
    const cheap = scored.filter((r) => r.pLight >= threshold);
    const wrong = cheap.filter((r) => r.label.review === "full");
    const misses = wrong.filter((r) => !r.held).map((r) => r.id);
    const held = wrong.filter((r) => r.held).map((r) => r.id);
    return { threshold, cheap: cheap.length, right: cheap.length - wrong.length, misses, held };
  });
  return {
    cases: results.length,
    failed: results.length - scored.length,
    output: scored.filter((r) => r.label.proof === "output").length,
    light: scored.filter((r) => r.label.review === "light").length,
    proof,
    review,
  };
}

const ids = (list: string[]) => list.join(", ") || "none";

// The report as two Markdown tables, for the PR.
export function reportTable(r: ReturnType<typeof report>): string {
  return [
    `${r.cases} cases, ${r.failed} failed calls. Labels: ${r.output} output, ${r.light} light.`,
    "",
    "| proof threshold | output | right | misses (output on a shots case) |",
    "| -- | -- | -- | -- |",
    ...r.proof.map((x) => `| ${x.threshold} | ${x.cheap} | ${x.right} | ${ids(x.misses)} |`),
    "",
    "| review threshold | light | right | misses (light on a full case) | held by rule 4 |",
    "| -- | -- | -- | -- | -- |",
    ...r.review.map((x) => `| ${x.threshold} | ${x.cheap} | ${x.right} | ${ids(x.misses)} | ${ids(x.held)} |`),
  ].join("\n");
}
