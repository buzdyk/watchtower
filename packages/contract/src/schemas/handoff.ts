import { z } from "zod";
import { Sha } from "./activity.ts";

// --- Handoff shapes ----------------------------------------------------------

// The fixed ops actions (ADR 0017, ADR 0023). Each has one fixed command.
export const OpsAction = z.enum(["runner", "pull", "up", "release"]);
// The actions that an ops run can name as its follow-up. A pull names up or runner. A release runs its follow-up
// in its own run and names none (ADR 0023).
export const OpsFollowUp = OpsAction.extract(["runner", "up"]);

// The proof of a handoff run (ADR 0031). shots: the proof of /proof-pr. output: commands and their output only.
export const HandoffProof = z.enum(["shots", "output"]);
// The review of a handoff run (ADR 0031). skim: the main agent holds both seats and starts no subagent. light: one
// reviewer subagent, the fixes of the main agent and the verdicts of a new reviewer subagent. full: steps 1 to 3 of
// /handoff-pr.
export const HandoffReview = z.enum(["skim", "light", "full"]);
// Why an axis of the shape took its value: Jev was sure, Jev was not sure, no Jev answer, a full review path (rule 4,
// only for the review), the fullHandoff flag of the watch, a small branch (the size rule, only for the review), or a
// range after a merge run (the merge rule, only for the review, only with a range: skim). hold-path: a merge hold path,
// the rule 4 of before WT-845. Only a stored shape has it.
export const ShapeReason = z.enum(["jev", "jev-unsure", "no-jev", "review-path", "hold-path", "user", "size", "merge"]);
// The most paths that a shape records in reviewPaths.
export const REVIEW_PATHS_MAX = 20;
// The reasons that end the pick (ADR 0031, rules 1 and 2): both axes have the same one, and no Jev answer. A no-jev
// proof with the review reason merge or review-path does not end the pick: a read range of merges of the base.
const pickEnds: ReadonlySet<string> = new Set(["user", "no-jev"]);
// The threshold that the read gives each axis of a stored shape with a Jev answer and no threshold keys: the fixed
// threshold of the pick before WT-814.
const OLD_SHAPE_THRESHOLD = 0.8;
// The limit of the size rule that the read gives a stored shape with a Jev answer and no skimMaxLines key: the fixed
// limit of the pick before WT-834.
const OLD_SHAPE_SKIM_MAX_LINES = 50;
// The most commits and the most files that the range of a shape records.
export const REVIEW_RANGE_COMMITS_MAX = 50;
export const REVIEW_RANGE_FILES_MAX = 100;
// The changes after the newest closed review round (ADR 0031). from: the coversSha of the round. to: the head at the
// pick. commits: the commits from from to to with changes of their own (ownCommits of MergeInput), the newest first.
// A clean merge of the base has no changes of its own, so it is not in commits. files: the paths that the own changes
// of the commits change, sorted, at most REVIEW_RANGE_FILES_MAX. Null when the pick did not read them: a failed read,
// or no Jev token and a range with a commit that is not a merge of the base.
export const ReviewRange = z
  .object({
    from: Sha,
    to: Sha,
    commits: z.array(Sha).min(1).max(REVIEW_RANGE_COMMITS_MAX),
    files: z.array(z.string().min(1)).max(REVIEW_RANGE_FILES_MAX).nullable(),
  })
  .refine((range) => range.from !== range.to, { message: "a range has commits after from", path: ["to"] });
export type ReviewRange = z.infer<typeof ReviewRange>;
// The shape of a handoff run (ADR 0031). The safe side is shots and full. The refine accepts only a shape that the
// rules of the pick can give. It does not check the probabilities against the thresholds: HandoffShape does.
const ShapeFields = z
  .object({
    proof: HandoffProof,
    proofReason: ShapeReason,
    review: HandoffReview,
    reviewReason: ShapeReason,
    // The Jev model that answered, for example "jev-latest@1.14.0". Null when no Jev answer.
    model: z.string().min(1).nullable(),
    // The probability that output proof is enough. Null when no Jev answer.
    pOutput: z.number().min(0).max(1).nullable(),
    // The probability that light review is enough. Null when no Jev answer.
    pLight: z.number().min(0).max(1).nullable(),
    // The outputProofThreshold and the lightReviewThreshold of the settings of the team at the pick (ADR 0036).
    // Null when no Jev answer.
    outputThreshold: z.number().min(0).max(1).nullable(),
    lightThreshold: z.number().min(0).max(1).nullable(),
    // The skimMaxLines of the settings of the team at the pick: the limit of the size rule. Null when no Jev answer.
    skimMaxLines: z.number().int().min(0).nullable(),
    // The paths of the branch that matched the fullReviewPaths of the settings of the team at the pick (rule 4),
    // sorted, at most REVIEW_PATHS_MAX. [] when none matched. Null when no Jev answer, apart from a read range of merges
    // of the base.
    reviewPaths: z.array(z.string().min(1)).max(REVIEW_PATHS_MAX).nullable(),
    // The maxHandoffRounds of the settings of the team at the pick: the most review rounds after the first review. The
    // first message of the run gives it. Null only in a stored shape from before WT-921.
    maxRounds: z.number().int().min(0).nullable(),
    // The added and removed lines of the files that the pick read: of the files that match no testPaths glob of the
    // settings of the team at the pick, and of the files that match one. A binary file has no lines. Null when no
    // Jev answer, apart from a read range of merges of the base.
    codeLines: z.number().int().min(0).nullable(),
    testLines: z.number().int().min(0).nullable(),
    // The range of a handoff run after a closed review round (ADR 0031): the review and the pick read only the commits
    // of the range. No key: the review and the pick read the branch against its base.
    range: ReviewRange.optional(),
    // The HEAD at the pick of a skim of the size rule with no range: a claim compares it with HEAD (ADR 0031). No key
    // in the other shapes, and when the runner could not read HEAD.
    head: Sha.optional(),
  })
  .superRefine((shape, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const axes = [
      { key: "proof", value: shape.proof, reason: shape.proofReason, safe: "shots", cheap: "output" },
      { key: "review", value: shape.review, reason: shape.reviewReason, safe: "full", cheap: "light" },
    ] as const;
    const jevKeys = ["model", "pOutput", "pLight", "outputThreshold", "lightThreshold", "skimMaxLines"] as const;
    // The reasons of the review axis only.
    for (const reason of ["hold-path", "review-path", "size", "merge"] as const) {
      if (shape.proofReason === reason) fail("proofReason", `${reason} applies only to the review`);
    }
    if (shape.reviewReason === "hold-path" && shape.review !== "full") fail("review", "hold-path gives the full review");
    if (shape.reviewReason === "review-path" && shape.review !== "full") fail("review", "review-path gives the full review");
    // The size rule and the merge rule: only they give skim. The size rule only with output proof, the merge rule only
    // with a range, and with either proof.
    if (shape.reviewReason === "size" && shape.review !== "skim") fail("review", "size gives the skim review");
    if (shape.reviewReason === "merge" && shape.review !== "skim") fail("review", "merge gives the skim review");
    if (shape.reviewReason === "merge" && shape.range === undefined) fail("range", "merge applies only to a shape with a range");
    if (shape.review === "skim" && shape.reviewReason !== "size" && shape.reviewReason !== "merge") {
      fail("reviewReason", "only size and merge give the skim review");
    }
    if (shape.reviewReason === "size" && shape.proof !== "output") fail("proof", "the skim review of the size rule has output proof");
    if (shape.proofReason === "no-jev" && (shape.reviewReason === "merge" || shape.reviewReason === "review-path")) {
      // A range of merges of the base that the pick read, and no Jev answer: rule 2 gives the proof, rule 4 or the merge
      // rule the review. The shape has the review paths and the line counts of the read of the range, and no Jev keys.
      if (shape.proof !== "shots") fail("proof", "no-jev gives the safe value");
      for (const key of jevKeys) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no Jev model, no probabilities, no thresholds and no size limit");
      }
      for (const key of ["reviewPaths", "codeLines", "testLines"] as const) {
        if (shape[key] === null) fail(key, "a shape with a read of the range has the review paths and the line counts");
      }
      if (!shape.range?.files) fail("range", "no-jev with merge or review-path needs a range that the pick read");
      return;
    }
    if (pickEnds.has(shape.proofReason) || pickEnds.has(shape.reviewReason)) {
      // Rules 1 and 2: the pick ends with the safe value of each axis, the same reason on both, and no Jev answer.
      if (shape.proofReason !== shape.reviewReason) fail("reviewReason", "user and no-jev apply to both axes");
      for (const axis of axes) if (axis.value !== axis.safe) fail(axis.key, "user and no-jev give the safe value");
      for (const key of jevKeys) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no Jev model, no probabilities, no thresholds and no size limit");
      }
      if (shape.reviewPaths !== null) fail("reviewPaths", "a shape with no Jev answer has no review paths");
      for (const key of ["codeLines", "testLines"] as const) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no line counts");
      }
      // The fullHandoff flag of the watch reviews the whole branch.
      if (shape.proofReason === "user" && shape.range !== undefined) fail("range", "the user override reviews the whole branch");
      return;
    }
    // Rules 3 and 4: Jev answered.
    for (const key of jevKeys) {
      if (shape[key] === null) fail(key, "a shape with a Jev answer has the Jev model, the probabilities, the thresholds and the size limit");
    }
    for (const axis of axes) {
      if (axis.reason === "jev" && axis.value !== axis.cheap) fail(axis.key, "jev gives the cheap value");
      if (axis.reason === "jev-unsure" && axis.value !== axis.safe) fail(axis.key, "jev-unsure gives the safe value");
    }
  });
// The shape that the runner writes. Rule 3 also: jev needs a probability at or above the threshold of its axis, and
// jev-unsure a probability below it. Rule 4: with a Jev answer, reviewPaths is a sorted list with no repeats, and
// review-path is the review reason exactly when the list is not empty, also with a read of a range and no Jev answer.
// With a Jev answer, codeLines and testLines are not null. hold-path is only for a stored shape.
export const HandoffShape = ShapeFields.superRefine((shape, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (shape.maxRounds === null) fail("maxRounds", "the runner records the round cap of the settings in the shape");
  if (shape.head !== undefined && (shape.reviewReason !== "size" || shape.range !== undefined)) {
    fail("head", "only a skim of the size rule with no range has the head of the pick");
  }
  for (const key of ["proofReason", "reviewReason"] as const) {
    if (shape[key] === "hold-path") fail(key, "hold-path is only for a stored shape: rule 4 gives review-path");
  }
  if (shape.model !== null || shape.reviewPaths !== null) {
    const paths = shape.reviewPaths;
    if (paths === null) fail("reviewPaths", "a shape with a Jev answer has the review paths");
    else {
      if (paths.some((path, i) => i > 0 && paths[i - 1]! >= path)) fail("reviewPaths", "the review paths are sorted, with no repeats");
      if ((shape.reviewReason === "review-path") !== (paths.length > 0)) {
        fail("reviewReason", "review-path is the review reason exactly when a path matched");
      }
    }
    for (const key of ["codeLines", "testLines"] as const) {
      if (shape[key] === null) fail(key, "a shape with a Jev answer has the line counts");
    }
  }
  const axes = [
    { key: "proof", reason: shape.proofReason, p: shape.pOutput, threshold: shape.outputThreshold },
    { key: "review", reason: shape.reviewReason, p: shape.pLight, threshold: shape.lightThreshold },
  ] as const;
  for (const { key, reason, p, threshold } of axes) {
    if (p === null || threshold === null) continue;
    if (reason === "jev" && p < threshold) ctx.addIssue({ code: "custom", path: [key], message: "jev needs a probability at or above the threshold" });
    if (reason === "jev-unsure" && p >= threshold) ctx.addIssue({ code: "custom", path: [key], message: "jev-unsure needs a probability below the threshold" });
  }
});
// The shape of a stored run. A shape from before the thresholds or the size limit has no key for them: the read gives
// OLD_SHAPE_THRESHOLD and OLD_SHAPE_SKIM_MAX_LINES with a Jev answer, and null with none. A shape from before WT-845
// has no reviewPaths key, a shape from before WT-916 has no codeLines and no testLines key, and a shape from before
// WT-921 has no maxRounds key: the read gives null. The read does not check rules 3 and 4, so that a stored shape does
// not make its run unreadable. A write uses HandoffShape.
export const StoredHandoffShape = z.preprocess((value) => {
  if (typeof value !== "object" || value === null) return value;
  const shape = value as Record<string, unknown>;
  const noJev = pickEnds.has(String(shape.proofReason)) || pickEnds.has(String(shape.reviewReason));
  const old = noJev ? null : OLD_SHAPE_THRESHOLD;
  return { outputThreshold: old, lightThreshold: old, skimMaxLines: noJev ? null : OLD_SHAPE_SKIM_MAX_LINES, reviewPaths: null, codeLines: null, testLines: null, maxRounds: null, ...shape };
}, ShapeFields);

// What the review and the proof of a handoff run found (ADR 0031), for the calibration of the thresholds. The round of
// the run holds the findings of the reviewer's seat; this record holds only the counts that the round does not have.
// The refine checks only the counts. The PATCH checks the nulls against the shape of the run.
const OutcomeFields = z.object({
  // A full review: the blockers of step 1 after the merge of the reports. Null in a light or a skim review.
  sliceBlocking: z.number().int().min(0).nullable(),
  // A full review: the other findings of step 1 after the merge of the reports. Null in a light or a skim review.
  sliceNonBlocking: z.number().int().min(0).nullable(),
  // The new blockers that the re-grills of steps 3 to 6 found in the fixes, the sum of each pass.
  regrillBlocking: z.number().int().min(0),
  // The defects that the proof of step 5 showed.
  proofDefects: z.number().int().min(0),
  // Of proofDefects, the ones that only a screenshot or a video showed. Null when the proof took no shot.
  shotOnlyDefects: z.number().int().min(0).nullable(),
  // The review rounds that the run did after its first review: each fix of open blockers and re-grill of the fixes.
  // The maxRounds of the shape caps it, plus the rounds that the user added at the cap.
  rounds: z.number().int().min(0),
});
const shotsInProof = <T extends { shotOnlyDefects: number | null; proofDefects: number }>(o: T) =>
  o.shotOnlyDefects === null || o.shotOnlyDefects <= o.proofDefects;
const SHOTS_IN_PROOF = { message: "shotOnlyDefects is a part of proofDefects", path: ["shotOnlyDefects"] };
export const HandoffOutcome = OutcomeFields.refine(shotsInProof, SHOTS_IN_PROOF);
// The outcome of a stored run. An outcome from before WT-921 has no rounds key: the read gives null. A write uses
// HandoffOutcome.
export const StoredHandoffOutcome = z.preprocess(
  (value) => (typeof value === "object" && value !== null ? { rounds: null, ...value } : value),
  OutcomeFields.extend({ rounds: OutcomeFields.shape.rounds.nullable() }).refine(shotsInProof, SHOTS_IN_PROOF),
);

export type HandoffProof = z.infer<typeof HandoffProof>;
export type HandoffReview = z.infer<typeof HandoffReview>;
export type ShapeReason = z.infer<typeof ShapeReason>;
export type HandoffShape = z.infer<typeof HandoffShape>;
export type HandoffOutcome = z.infer<typeof HandoffOutcome>;
export type OpsAction = z.infer<typeof OpsAction>;
export type OpsFollowUp = z.infer<typeof OpsFollowUp>;
