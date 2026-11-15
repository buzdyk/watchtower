import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  globRegex,
  type HandoffShape,
  MERGE_SCOPE_COMMITS_MAX,
  type MergeScope,
  REVIEW_PATHS_MAX,
  type Review,
  type Run,
  type TeamSettings,
} from "@watchtower/contract";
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

// The delta of a merge scope: the line counts of the commits, summed for each path, sorted by path. A merge commit
// counts from the tree of the clean merge of its two parents, as `git show --remerge-diff` shows it: the conflict
// markers of the automatic merge, then the resolution. Each other commit counts from its parent. A binary file has null
// counts. base: the ref of the base of the PR, for example origin/main. A merge whose second parent is not on base
// throws: its delta would not have the changes of the merged branch. A merge of more than two parents, or a failed git
// read, also throws.
export async function deltaLineCounts(worktree: string, commits: string[], base: string, exec: ExecFn = execFileAsync): Promise<BranchFile[]> {
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout;
  const sums = new Map<string, BranchFile>();
  for (const sha of commits) {
    const [, ...parents] = (await git(["rev-list", "--parents", "-n", "1", sha])).trim().split(/\s+/);
    if (parents.length > 2) throw new Error(`${sha} is a merge of ${parents.length} parents`);
    if (parents.length === 2 && !(await onBase(parents[1]!))) throw new Error(`${sha} merges ${parents[1]}, which is not on ${base}`);
    const from = parents.length === 2 ? await cleanMerge(parents[0]!, parents[1]!) : (parents[0] ?? EMPTY_TREE);
    for (const file of parseNumstat(await git(["diff", "-z", "--numstat", "--no-renames", from, sha]))) {
      const sum = sums.get(file.path);
      const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
      sums.set(file.path, sum ? { path: file.path, added: add(sum.added, file.added), removed: add(sum.removed, file.removed) } : file);
    }
  }
  return [...sums.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // True when the commit is an ancestor of base. Exit code 1 of git: no. Another failure throws.
  async function onBase(commit: string): Promise<boolean> {
    try {
      await git(["merge-base", "--is-ancestor", commit, base]);
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return false;
      throw err;
    }
  }

  // The tree of the merge of the two parents, also with conflicts: the first line of the output. git exits with 1 on a
  // conflict, and the tree then holds the conflict markers.
  async function cleanMerge(first: string, second: string): Promise<string> {
    let out: string;
    try {
      out = await git(["merge-tree", "--write-tree", first, second]);
    } catch (err) {
      const { code, stdout } = err as { code?: unknown; stdout?: string };
      if (code !== 1 || !stdout) throw err;
      out = stdout;
    }
    const tree = out.split("\n")[0]!.trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`git merge-tree gave no tree for ${first} and ${second}`);
    return tree;
  }
}

// The tree of no file: the parent of a root commit.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// The head that the closed round of the last done handoff run covers, when only merge runs ended done after that run
// and at least one did. Else null: the run reviews the whole branch. runs: the runs of the watch in the order
// of their creation. rounds: the review rounds of the PR, the newest first. prOpenedAt: the time that the watch got its
// PR. A handoff run counts when its last update is not before it, as for the queue of a handoff run.
export function mergeScopeSince(runs: Run[], rounds: Review[], prOpenedAt: string | null): string | null {
  const opened = prOpenedAt === null ? -Infinity : Date.parse(prOpenedAt);
  const last = runs.findLastIndex((r) => r.kind === "handoff" && r.status === "done" && Date.parse(r.updatedAt) >= opened);
  if (last < 0) return null;
  const covers = rounds.find((round) => round.reviewerRunId === runs[last]!.id)?.coversSha ?? null;
  if (covers === null) return null;
  const after = runs.slice(last + 1).filter((r) => r.status === "done");
  if (after.length === 0 || after.some((r) => r.kind !== "merge")) return null;
  return covers;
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
  mergeScope: null,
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
// thresholds: only with an answer, and the shape records them, the limit and the review paths. mergeScope: the scope
// merge, with the commits whose files went to the rules. A scope with no commit gives output and skim with
// the reason merge, with no Jev answer. The user override has no scope.
export function pickShape({
  fullHandoff,
  answer,
  small = false,
  reviewPaths = [],
  thresholds,
  mergeScope = null,
}: {
  fullHandoff: boolean;
  answer: HandoffAnswer | null;
  small?: boolean;
  reviewPaths?: string[];
  thresholds?: ShapeThresholds;
  mergeScope?: MergeScope | null;
}): HandoffShape {
  if (fullHandoff) return { ...SAFE, proofReason: "user", reviewReason: "user" };
  if (mergeScope?.commits.length === 0) {
    return { ...SAFE, proof: "output", proofReason: "merge", review: "skim", reviewReason: "merge", mergeScope };
  }
  if (!answer || !thresholds) return { ...SAFE, proofReason: "no-jev", reviewReason: "no-jev", mergeScope };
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
    mergeScope,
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
  // The head that the closed round of the last done handoff run covers, when only merge runs ended done after it
  // (mergeScopeSince). Null: the scope is the whole branch.
  since: string | null;
  // The base branch of the PR, for example main: the own commits read the merges of origin/<prBase>.
  prBase: string;
};

// The own commits after from, up to HEAD of the worktree, the newest first (GitHubPort.ownCommits). base: the base
// branch, for example main. null when git cannot read them.
export type OwnCommits = (input: { worktree: string; from: string; base: string }) => Promise<string[] | null>;

// True when a merge of origin/<base> into HEAD of the worktree has conflicts (GitHubPort.headConflicts). base: the base
// branch, for example main.
export type HeadConflicts = (input: { worktree: string; base: string }) => Promise<boolean>;

// The ports of the scope merge. ownCommits needs headConflicts: a scope without the conflict check could hide the
// resolution of a conflict of HEAD with origin/<base>. Without ownCommits, no run gets a scope. Without headConflicts
// at run time, the pick fails closed: no scope.
export type ScopePorts = { ownCommits: OwnCommits; headConflicts: HeadConflicts } | { ownCommits?: undefined; headConflicts?: HeadConflicts };

// The pick of the shape at the start of a handoff run (ADR 0031). jev: undefined when the runner has no
// JEV_API_TOKEN, and then the runner reads no branch files. A failed read of the branch files or a failed
// Jev call logs one line, and the run gets the safe shape: the runner cannot ask Jev without the files,
// and does not know the full review paths without them.
export function createHandoffShape({
  jev,
  reviewPaths,
  thresholds,
  lineCounts = branchLineCounts,
  ownCommits,
  deltaCounts = deltaLineCounts,
  headConflicts,
  log,
}: {
  jev: JevPort | undefined;
  // full_review_paths of the settings of the team: each pick reads them.
  reviewPaths: () => string[];
  // outputProofThreshold, lightReviewThreshold and skimMaxLines of the settings of the team: each pick reads them.
  thresholds: () => ShapeThresholds;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  deltaCounts?: (worktree: string, commits: string[], base: string) => Promise<BranchFile[]>;
  log: (message: string) => void;
} & ScopePorts) {
  // The scope merge of the run, with the files of its delta, or null for the whole branch. A failed read of the
  // own commits or of the delta, or more own commits than a scope records, logs one line and gives null. Each scope
  // gets null and one log line when origin/<prBase> has a change that conflicts with HEAD, or when the check fails:
  // step 0 of the run resolves that conflict, and the delta of the own commits does not show the resolution.
  async function readScope(runId: string, { worktree, base, prBase, since }: HandoffShapeInput): Promise<{ scope: MergeScope; files: BranchFile[] } | null> {
    if (since === null || !ownCommits || !headConflicts) return null;
    const whole = "The handoff reviews the whole branch.";
    let own: string[] | null;
    try {
      own = await ownCommits({ worktree, from: since, base: prBase });
    } catch (err) {
      log(`run ${runId}: the own commits since ${since}: ${message(err)}. ${whole}`);
      return null;
    }
    if (own === null) {
      log(`run ${runId}: ${since} is not on the first-parent chain of HEAD, or the worktree does not have it or origin/${prBase}. ${whole}`);
      return null;
    }
    if (own.length > MERGE_SCOPE_COMMITS_MAX) {
      log(`run ${runId}: ${own.length} own commits since ${since}, more than ${MERGE_SCOPE_COMMITS_MAX}. ${whole}`);
      return null;
    }
    let conflicts: boolean;
    try {
      conflicts = await headConflicts({ worktree, base: prBase });
    } catch (err) {
      log(`run ${runId}: the conflict check of HEAD against origin/${prBase}: ${message(err)}. ${whole}`);
      return null;
    }
    if (conflicts) {
      const count = own.length === 0 ? "no own commit" : own.length === 1 ? "1 own commit" : `${own.length} own commits`;
      log(`run ${runId}: ${count} since ${since}, but origin/${prBase} conflicts with HEAD. ${whole}`);
      return null;
    }
    const commits = own.toReversed();
    if (commits.length === 0) return { scope: { since, commits }, files: [] };
    try {
      return { scope: { since, commits }, files: await deltaCounts(worktree, commits, base) };
    } catch (err) {
      log(`run ${runId}: the delta since ${since}: ${message(err)}. ${whole}`);
      return null;
    }
  }

  return async (runId: string, input: HandoffShapeInput, signal?: AbortSignal): Promise<HandoffShape> => {
    const { fullHandoff, worktree, base, title, description } = input;
    // The user override: no git read and no Jev call.
    if (fullHandoff) return pickShape({ fullHandoff, answer: null });
    // After rule 1, the scope comes before the other rules of ADR 0031. An empty delta with no conflict of HEAD against
    // origin/<prBase> gets no Jev call.
    const read = await readScope(runId, input);
    const mergeScope = read?.scope ?? null;
    if (mergeScope?.commits.length === 0) return pickShape({ fullHandoff, answer: null, mergeScope });
    // No token: the pick ends at rule 2, so the runner reads no branch files.
    if (!jev) return pickShape({ fullHandoff, answer: null, mergeScope });
    // With a scope, the rules read the files of the delta, and rule 4 their paths.
    let files: BranchFile[];
    let paths: string[];
    if (read) ({ files, paths } = { files: read.files, paths: [] });
    else {
      try {
        ({ files, paths } = await lineCounts(worktree, base));
      } catch (err) {
        log(`run ${runId}: the branch files against ${base}: ${message(err)}. The handoff gets the safe shape.`);
        return pickShape({ fullHandoff, answer: null });
      }
    }
    let answer: HandoffAnswer;
    try {
      answer = await jev.handoff({ title, description, files }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`run ${runId}: jev handoff: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null, mergeScope });
    }
    // Rule 4 reads each path of the branch, also the paths that do not go to Jev.
    const matched = reviewPathMatches([...files.map((f) => f.path), ...paths], reviewPaths());
    const at = thresholds();
    return pickShape({ fullHandoff, answer, small: smallBranch(files, at.skimMaxLines), reviewPaths: matched, thresholds: at, mergeScope });
  };
}

// The pick of the shape with the settings of the team: rule 4 reads fullReviewPaths, and rule 3 and the size rule
// read outputProofThreshold, lightReviewThreshold and skimMaxLines. Each pick reads the current settings.
export function teamHandoffShape({
  jev,
  settings,
  lineCounts,
  deltaCounts,
  log,
  ...scope
}: {
  jev: JevPort | undefined;
  settings: () => TeamSettings;
  lineCounts?: (worktree: string, at: string) => Promise<BranchRead>;
  deltaCounts?: (worktree: string, commits: string[], base: string) => Promise<BranchFile[]>;
  log: (message: string) => void;
} & ScopePorts) {
  return createHandoffShape({
    jev,
    reviewPaths: () => settings().fullReviewPaths,
    thresholds: () => {
      const { outputProofThreshold, lightReviewThreshold, skimMaxLines } = settings();
      return { output: outputProofThreshold, light: lightReviewThreshold, skimMaxLines };
    },
    lineCounts,
    deltaCounts,
    log,
    ...scope,
  });
}
