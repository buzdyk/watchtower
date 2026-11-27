import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { globRegex, type HandoffShape, REVIEW_PATHS_MAX, REVIEW_RANGE_FILES_MAX, type ReviewRange, type TeamSettings } from "@watchtower/contract";
import { type BranchFile, type HandoffAnswer, type HandoffFile, type JevPort, lineTotals } from "./jev.ts";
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

// The own changes of the commits of a range (ReviewRange), as the paths that they change, sorted. The changes of a
// commit with one parent are its diff against the parent. The changes of a merge are its diff against the merge of
// its parents that git makes again (--remerge-diff): the resolution of the conflicts and the edits of the merge. A
// path in more than one commit adds its counts, and a binary change makes its counts null.
export async function rangeLineCounts(worktree: string, commits: string[], exec: ExecFn = execFileAsync): Promise<BranchRead> {
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout;
  const byPath = new Map<string, BranchFile>();
  for (const commit of commits) {
    const out = await git(["show", "-z", "--numstat", "--no-renames", "--remerge-diff", "--format=", commit]);
    for (const file of parseNumstat(out)) {
      const seen = byPath.get(file.path);
      const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
      byPath.set(file.path, seen ? { path: file.path, added: add(seen.added, file.added), removed: add(seen.removed, file.removed) } : file);
    }
  }
  const files = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, paths: files.map((f) => f.path) };
}

// True when each commit of the range is a merge of the base: two parents, and the second parent is an ancestor of base
// (for example origin/main). Then the range holds only the conflict fixes of merge runs (the merge rule of ADR 0031).
// A commit with one parent, for example of an answer run or a push of the user, gives false. Throws when git cannot
// read a commit.
export async function rangeMergesOnly(worktree: string, commits: string[], base: string, exec: ExecFn = execFileAsync): Promise<boolean> {
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout;
  if (commits.length === 0) return false;
  const out = await git(["rev-list", "--no-walk=unsorted", "--parents", ...commits]);
  const rows = out.split("\n").map((line) => line.trim().split(/\s+/)).filter((row) => row[0] !== "");
  if (rows.length !== commits.length) return false;
  for (const [, ...parents] of rows) {
    if (parents.length !== 2) return false;
    // git exits with 1 when the second parent is not an ancestor of base.
    if (!(await git(["merge-base", "--is-ancestor", parents[1]!, base]).then(() => true, () => false))) return false;
  }
  return true;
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
  codeLines: null,
  testLines: null,
} as const;

// Each file of the branch, and whether its path matches one of the test globs (testPaths of the settings).
export function markTests(files: BranchFile[], globs: string[]): HandoffFile[] {
  const regexes = globs.map(globRegex);
  return files.map((f) => ({ ...f, test: regexes.some((glob) => glob.test(f.path)) }));
}

// The added and removed lines of the code files and of the test files, as the shape records them.
export type BranchLines = { code: number; test: number };
export function branchLines(files: HandoffFile[]): BranchLines {
  const { code, test } = lineTotals(files);
  return { code: code.added + code.removed, test: test.added + test.removed };
}

// The size rule of ADR 0031: each code file of the branch has line counts (no binary file), and the added and removed
// lines of the code files are at most maxLines. A test file does not count.
export function smallBranch(files: HandoffFile[], maxLines: number): boolean {
  let lines = 0;
  for (const { added, removed, test } of files) {
    if (test) continue;
    if (added === null || removed === null) return false;
    lines += added + removed;
  }
  return lines <= maxLines;
}

// The shape of the rules of ADR 0031 in their order. answer: the Jev answer, null with no token or a failed call.
// small: the size rule passes. reviewPaths: the matched full review paths (rule 4). range: the range after a closed round.
// mergeOnly: each commit of the range is a merge of the base, so the merge rule (skim) replaces rule 3 and the size
// rule. With no answer, only a merge-only range that the pick read gets rule 4 or the merge rule: else the safe shape.
// maxRounds: the maxHandoffRounds of the settings, and each shape records it.
export function pickShape({
  fullHandoff,
  answer,
  small = false,
  reviewPaths = [],
  thresholds,
  lines = { code: 0, test: 0 },
  range,
  mergeOnly = false,
  maxRounds,
}: {
  fullHandoff: boolean;
  answer: HandoffAnswer | null;
  maxRounds: number;
  small?: boolean;
  reviewPaths?: string[];
  thresholds?: ShapeThresholds;
  lines?: BranchLines;
  range?: ReviewRange;
  mergeOnly?: boolean;
}): HandoffShape {
  if (fullHandoff) return { ...SAFE, proofReason: "user", reviewReason: "user", maxRounds };
  const ranged = range ? { range } : {};
  const paths = reviewPaths.slice(0, REVIEW_PATHS_MAX);
  const mergeRule = range !== undefined && mergeOnly;
  const fixed =
    reviewPaths.length > 0
      ? ({ review: "full", reviewReason: "review-path" } as const)
      : mergeRule
        ? ({ review: "skim", reviewReason: "merge" } as const)
        : null;
  if (!answer || !thresholds) {
    if (!fixed || !mergeRule || !range?.files) return { ...SAFE, proofReason: "no-jev", reviewReason: "no-jev", maxRounds, ...ranged };
    return { ...SAFE, proofReason: "no-jev", ...fixed, reviewPaths: paths, codeLines: lines.code, testLines: lines.test, maxRounds, range };
  }
  const { model, pOutput, pLight } = answer;
  const output = pOutput >= thresholds.output;
  const review =
    fixed ??
    (output && small
      ? ({ review: "skim", reviewReason: "size" } as const)
      : pLight >= thresholds.light
        ? ({ review: "light", reviewReason: "jev" } as const)
        : ({ review: "full", reviewReason: "jev-unsure" } as const));
  return {
    ...(output ? { proof: "output", proofReason: "jev" } : { proof: "shots", proofReason: "jev-unsure" }),
    ...review,
    model,
    pOutput,
    pLight,
    outputThreshold: thresholds.output,
    lightThreshold: thresholds.light,
    skimMaxLines: thresholds.skimMaxLines,
    reviewPaths: paths,
    maxRounds,
    codeLines: lines.code,
    testLines: lines.test,
    ...ranged,
  };
}

// The paths that match one of the globs, sorted, with no repeats (rule 4).
export function reviewPathMatches(paths: string[], globs: string[]): string[] {
  const regexes = globs.map(globRegex);
  return [...new Set(paths)].filter((path) => regexes.some((glob) => glob.test(path))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// The range before the pick: the pick adds the files that it reads.
export type RangeInput = Omit<ReviewRange, "files">;

export type HandoffShapeInput = {
  fullHandoff: boolean;
  // The worktree of the run, and the ref of the base of its PR, for example origin/main.
  worktree: string;
  base: string;
  title: string;
  description: string;
  // The range of a handoff run after a closed review round. With a range, the pick reads only the own changes of its commits, and
  // the shape records the files that it read.
  range?: RangeInput;
};

// The pick of the shape at the start of a handoff run (ADR 0031). With no token and no range, the runner reads no
// branch files. With a range, it reads the parents of the commits: only a range of merges of the base gets the merge
// rule, and then it reads the range files also with no token. A failed read or a failed Jev call logs one line. A
// failed read of the files gives the safe shape, and a failed read of the parents takes the merge rule away. A shape
// with a range keeps the range, also the safe shape.
export function createHandoffShape({
  jev,
  reviewPaths,
  testPaths,
  thresholds,
  maxRounds,
  lineCounts = branchLineCounts,
  rangeCounts = rangeLineCounts,
  mergesOnly = rangeMergesOnly,
  log,
}: {
  jev: JevPort | undefined;
  // full_review_paths of the settings of the team: each pick reads them.
  reviewPaths: () => string[];
  // test_paths of the settings of the team: each pick reads them.
  testPaths: () => string[];
  // outputProofThreshold, lightReviewThreshold and skimMaxLines of the settings of the team: each pick reads them.
  thresholds: () => ShapeThresholds;
  // maxHandoffRounds of the settings of the team: each pick reads it, also for the safe shape.
  maxRounds: () => number;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  rangeCounts?: (worktree: string, commits: string[]) => Promise<BranchRead>;
  mergesOnly?: (worktree: string, commits: string[], base: string) => Promise<boolean>;
  log: (message: string) => void;
}) {
  return async (runId: string, { fullHandoff, worktree, base, title, description, range }: HandoffShapeInput, signal?: AbortSignal): Promise<HandoffShape> => {
    // The user override: no git read and no Jev call.
    if (fullHandoff) return pickShape({ fullHandoff, answer: null, maxRounds: maxRounds() });
    // No token and no range: the pick ends at rule 2, so the runner reads no branch files.
    if (!jev && !range) return pickShape({ fullHandoff, answer: null, maxRounds: maxRounds() });
    // The pick reads the settings once, before the first await: a version of the settings that comes during the git
    // read or the Jev call does not mix with the version of the start of the pick.
    const globs = { test: testPaths(), review: reviewPaths() };
    const at = thresholds();
    const cap = maxRounds();
    const span = range && `${range.from.slice(0, 7)}..${range.to.slice(0, 7)}`;
    // The merge rule applies only when each commit of the range is a merge of the base. A failed read: it does not apply.
    const merges = range
      ? await mergesOnly(worktree, range.commits, base).catch((err: unknown) => {
          log(`run ${runId}: the parents of ${span}: ${message(err)}. The merge rule does not apply.`);
          return false;
        })
      : false;
    // No token and a range that is not only merges of the base: the pick ends at rule 2, with no read of the files.
    if (!jev && !merges) return pickShape({ fullHandoff, answer: null, maxRounds: cap, range: range && { ...range, files: null } });
    let read: BranchRead;
    try {
      read = await (range ? rangeCounts(worktree, range.commits) : lineCounts(worktree, base));
    } catch (err) {
      const what = range ? `the files of ${span}` : `the branch files against ${base}`;
      log(`run ${runId}: ${what}: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null, maxRounds: cap, range: range && { ...range, files: null } });
    }
    const files = markTests(read.files, globs.test);
    const { paths } = read;
    const ranged = range && { ...range, files: files.map((f) => f.path).slice(0, REVIEW_RANGE_FILES_MAX) };
    // Rule 4 reads each path of the branch, also the paths that do not go to Jev.
    const matched = reviewPathMatches([...files.map((f) => f.path), ...paths], globs.review);
    // With no answer, a range of merges of the base takes rule 4 or the merge rule. Each other pick gets the safe shape.
    const noAnswer = () =>
      pickShape({ fullHandoff, answer: null, reviewPaths: matched, lines: branchLines(files), range: ranged, mergeOnly: merges, maxRounds: cap });
    if (!jev) return noAnswer();
    let answer: HandoffAnswer;
    try {
      answer = await jev.handoff({ title, description, files, ...(range ? { range: merges ? "merge" : "round" } : {}) }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`run ${runId}: jev handoff: ${message(err)}. The handoff gets the ${merges ? "shots proof" : "safe shape"}.`);
      return noAnswer();
    }
    return pickShape({
      fullHandoff,
      answer,
      small: smallBranch(files, at.skimMaxLines),
      reviewPaths: matched,
      thresholds: at,
      lines: branchLines(files),
      range: ranged,
      mergeOnly: merges,
      maxRounds: cap,
    });
  };
}

// The pick of the shape with the settings of the team: rule 4 reads fullReviewPaths, rule 3 and the size rule read
// outputProofThreshold, lightReviewThreshold and skimMaxLines, the size rule and Jev read testPaths, and the shape
// records maxHandoffRounds. Each pick reads the current settings once: settings gives one version, and the four reads
// come with no await between them.
export function teamHandoffShape({
  jev,
  settings,
  lineCounts,
  rangeCounts,
  log,
}: {
  jev: JevPort | undefined;
  settings: () => TeamSettings;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  rangeCounts?: (worktree: string, commits: string[]) => Promise<BranchRead>;
  log: (message: string) => void;
}) {
  return createHandoffShape({
    jev,
    reviewPaths: () => settings().fullReviewPaths,
    testPaths: () => settings().testPaths,
    thresholds: () => {
      const { outputProofThreshold, lightReviewThreshold, skimMaxLines } = settings();
      return { output: outputProofThreshold, light: lightReviewThreshold, skimMaxLines };
    },
    maxRounds: () => settings().maxHandoffRounds,
    lineCounts,
    rangeCounts,
    log,
  });
}
