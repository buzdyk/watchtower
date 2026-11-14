import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { globRegex, type HandoffShape, REVIEW_PATHS_MAX, type TeamSettings } from "@watchtower/contract";
import type { BranchFile, HandoffAnswer, JevPort } from "./jev.ts";
import { message } from "./errors.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The branch of a worktree against at (for example origin/main), as the paths that differ between at and HEAD.
// files go to Jev: the changes since the fork point of HEAD from at, or since the merge base when the reflog has
// none, plus the changes since the merge base on the paths that at did not change. paths go to rule 4: the changes
// since the merge base. --no-renames gives a rename as a delete and an add, and -z keeps a non-ASCII path as it is.
export type BranchRead = { files: BranchFile[]; paths: string[] };
export async function branchLineCounts(worktree: string, at: string, exec: ExecFn = execFileAsync): Promise<BranchRead> {
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout;
  const numstat = async (from: string) => parseNumstat(await git(["diff", "-z", "--numstat", "--no-renames", from, "HEAD"]));
  // git exits with 1 when the reflog of at has no fork point.
  const [forkPoint, mergeBase] = await Promise.all([
    git(["merge-base", "--fork-point", at, "HEAD"]).then((out) => out.trim(), () => ""),
    git(["merge-base", "HEAD", at]).then((out) => out.trim()),
  ]);
  const [fromFork, fromBase, differ, baseOut] = await Promise.all([
    numstat(forkPoint || mergeBase),
    numstat(mergeBase),
    numstat(at),
    git(["diff", "-z", "--name-only", "--no-renames", mergeBase, at]),
  ]);
  const differs = new Set(differ.map((f) => f.path));
  const inFork = new Set(fromFork.map((f) => f.path));
  const baseChanged = new Set(baseOut.split("\0").filter((path) => path !== ""));
  // A path that at did not change since the merge base: its change since the merge base is what the branch brings.
  const dropped = fromBase.filter((f) => !inFork.has(f.path) && !baseChanged.has(f.path));
  return {
    files: [...fromFork, ...dropped].filter((f) => differs.has(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    paths: fromBase.map((f) => f.path).filter((path) => differs.has(path)),
  };
}

// With --no-renames, each record of `git diff -z --numstat` is "added\tremoved\tpath" and ends with a NUL.
function parseNumstat(out: string): BranchFile[] {
  return out
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const [added = "-", removed = "-", ...path] = record.split("\t");
      // A binary file has - for each count.
      const count = (n: string) => (n === "-" ? null : Number(n));
      return { path: path.join("\t"), added: count(added), removed: count(removed) };
    });
}

// The thresholds of rule 3 and the limit of the size rule: the outputProofThreshold, the lightReviewThreshold and the
// skimMaxLines of the settings of the team.
export type ShapeThresholds = { output: number; light: number; skimMaxLines: number };

const SAFE = {
  proof: "shots",
  review: "full",
  model: null,
  pOutput: null,
  pLight: null,
  outputThreshold: null,
  lightThreshold: null,
  skimMaxLines: null,
  reviewPaths: null,
} as const;

// The size rule of ADR 0031: each file of the branch has line counts (no binary file), and the added and removed
// lines are at most maxLines.
export function smallBranch(files: BranchFile[], maxLines: number): boolean {
  let lines = 0;
  for (const { added, removed } of files) {
    if (added === null || removed === null) return false;
    lines += added + removed;
  }
  return lines <= maxLines;
}

// The shape of the rules of ADR 0031 in their order. answer: the answer of Jev, or null when there is no token or
// the call failed. small: the branch passes the size rule. reviewPaths: the paths of the branch that match a full
// review path, sorted (reviewPathMatches). The size rule applies after rule 3, and only with output proof. Rule 4
// applies last: with no answer, the pick ends at rule 2 and small and reviewPaths do not change the shape.
// thresholds: only with an answer, and the shape records them, the limit and the review paths.
export function pickShape({
  fullHandoff,
  answer,
  small = false,
  reviewPaths = [],
  thresholds,
}: {
  fullHandoff: boolean;
  answer: HandoffAnswer | null;
  small?: boolean;
  reviewPaths?: string[];
  thresholds?: ShapeThresholds;
}): HandoffShape {
  if (fullHandoff) return { ...SAFE, proofReason: "user", reviewReason: "user" };
  if (!answer || !thresholds) return { ...SAFE, proofReason: "no-jev", reviewReason: "no-jev" };
  const { model, pOutput, pLight } = answer;
  const output = pOutput >= thresholds.output;
  const review =
    reviewPaths.length > 0
      ? ({ review: "full", reviewReason: "review-path" } as const)
      : output && small
        ? ({ review: "skim", reviewReason: "size" } as const)
        : pLight >= thresholds.light
          ? ({ review: "light", reviewReason: "jev" } as const)
          : ({ review: "full", reviewReason: "jev-unsure" } as const);
  return {
    ...(output ? { proof: "output", proofReason: "jev" } : { proof: "shots", proofReason: "jev-unsure" }),
    ...review,
    model,
    pOutput,
    pLight,
    outputThreshold: thresholds.output,
    lightThreshold: thresholds.light,
    skimMaxLines: thresholds.skimMaxLines,
    reviewPaths: reviewPaths.slice(0, REVIEW_PATHS_MAX),
  };
}

// The paths that match one of the globs, sorted, with no repeats (rule 4).
export function reviewPathMatches(paths: string[], globs: string[]): string[] {
  const regexes = globs.map(globRegex);
  return [...new Set(paths)].filter((path) => regexes.some((glob) => glob.test(path))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export type HandoffShapeInput = {
  fullHandoff: boolean;
  // The worktree of the run, and the ref of the base of its PR, for example origin/main.
  worktree: string;
  base: string;
  title: string;
  description: string;
};

// The pick of the shape at the start of a handoff run (ADR 0031). jev: undefined when the runner has no
// JEV_API_TOKEN, and then the runner reads no branch files. A failed read of the branch files or a failed
// Jev call logs one line, and the run gets the safe shape: the runner cannot ask Jev without the files,
// and does not know the full review paths without them.
export function createHandoffShape({
  jev,
  reviewPaths,
  thresholds,
  lineCounts = branchLineCounts,
  log,
}: {
  jev: JevPort | undefined;
  // full_review_paths of the settings of the team: each pick reads them.
  reviewPaths: () => string[];
  // outputProofThreshold, lightReviewThreshold and skimMaxLines of the settings of the team: each pick reads them.
  thresholds: () => ShapeThresholds;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  log: (message: string) => void;
}) {
  return async (runId: string, { fullHandoff, worktree, base, title, description }: HandoffShapeInput, signal?: AbortSignal): Promise<HandoffShape> => {
    // The user override: no git read and no Jev call.
    if (fullHandoff) return pickShape({ fullHandoff, answer: null });
    // No token: the pick ends at rule 2, so the runner reads no branch files.
    if (!jev) return pickShape({ fullHandoff, answer: null });
    let files: BranchFile[];
    let paths: string[];
    try {
      ({ files, paths } = await lineCounts(worktree, base));
    } catch (err) {
      log(`run ${runId}: the branch files against ${base}: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null });
    }
    let answer: HandoffAnswer;
    try {
      answer = await jev.handoff({ title, description, files }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`run ${runId}: jev handoff: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null });
    }
    // Rule 4 reads each path of the branch, also the paths that do not go to Jev.
    const matched = reviewPathMatches([...files.map((f) => f.path), ...paths], reviewPaths());
    const at = thresholds();
    return pickShape({ fullHandoff, answer, small: smallBranch(files, at.skimMaxLines), reviewPaths: matched, thresholds: at });
  };
}

// The pick of the shape with the settings of the team: rule 4 reads fullReviewPaths, and rule 3 and the size rule
// read outputProofThreshold, lightReviewThreshold and skimMaxLines. Each pick reads the current settings.
export function teamHandoffShape({
  jev,
  settings,
  lineCounts,
  log,
}: {
  jev: JevPort | undefined;
  settings: () => TeamSettings;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  log: (message: string) => void;
}) {
  return createHandoffShape({
    jev,
    reviewPaths: () => settings().fullReviewPaths,
    thresholds: () => {
      const { outputProofThreshold, lightReviewThreshold, skimMaxLines } = settings();
      return { output: outputProofThreshold, light: lightReviewThreshold, skimMaxLines };
    },
    lineCounts,
    log,
  });
}
