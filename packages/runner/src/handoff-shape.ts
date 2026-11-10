import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { globRegex, type HandoffShape } from "@watchtower/contract";
import type { BranchFile, HandoffAnswer, JevPort } from "./jev.ts";
import { message } from "./errors.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The threshold of each axis (ADR 0031): at or above it, the axis takes the cheap value. The eval cases and the
// handoff stats tune them.
export const OUTPUT_THRESHOLD = 0.8;
export const LIGHT_THRESHOLD = 0.8;

// The files that the commits of the worktree change since the fork point of HEAD from at (for example
// origin/main), with the counts of `git diff --numstat`. The fork point comes from the reflog of at, so it is
// the old head of a base that was amended or rebased. Without a fork point, it uses the merge base. Only the paths
// that also differ between at and HEAD stay. A rename counts as a delete and an add. -z keeps a non-ASCII path
// as it is, so a hold path matches it.
export async function branchLineCounts(worktree: string, at: string, exec: ExecFn = execFileAsync): Promise<BranchFile[]> {
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout;
  const numstat = async (from: string) => parseNumstat(await git(["diff", "-z", "--numstat", "--no-renames", from, "HEAD"]));
  // git exits with 1 when the reflog of at has no fork point.
  const forkPoint = (await git(["merge-base", "--fork-point", at, "HEAD"]).catch(() => "")).trim();
  const from = forkPoint || (await git(["merge-base", "HEAD", at])).trim();
  const [files, differ] = await Promise.all([numstat(from), numstat(at)]);
  const paths = new Set(differ.map((f) => f.path));
  return files.filter((f) => paths.has(f.path));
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

// The shape of the rules of ADR 0031 in their order. answer: the answer of Jev, or null when there is no token or
// the call failed. held: the PR touches a merge hold path. Rule 4 applies only after rule 3: with no answer, the
// pick ends at rule 2 and held does not change the shape.
export function pickShape({ fullHandoff, answer, held }: { fullHandoff: boolean; answer: HandoffAnswer | null; held: boolean }): HandoffShape {
  if (fullHandoff) return { proof: "shots", proofReason: "user", review: "full", reviewReason: "user", model: null, pOutput: null, pLight: null };
  if (!answer) return { proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", model: null, pOutput: null, pLight: null };
  const review = held ? ({ review: "full", reviewReason: "hold-path" } as const) : null;
  const { model, pOutput, pLight } = answer;
  return {
    ...(pOutput >= OUTPUT_THRESHOLD ? { proof: "output", proofReason: "jev" } : { proof: "shots", proofReason: "jev-unsure" }),
    ...(review ?? (pLight >= LIGHT_THRESHOLD ? { review: "light", reviewReason: "jev" } : { review: "full", reviewReason: "jev-unsure" })),
    model,
    pOutput,
    pLight,
  };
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
// and does not know the hold paths without them.
export function createHandoffShape({
  jev,
  holdPaths,
  lineCounts = branchLineCounts,
  log,
}: {
  jev: JevPort | undefined;
  holdPaths: string[];
  lineCounts?: (worktree: string, at: string) => Promise<BranchFile[]>;
  log: (message: string) => void;
}) {
  const globs = holdPaths.map(globRegex);
  return async (runId: string, { fullHandoff, worktree, base, title, description }: HandoffShapeInput, signal?: AbortSignal): Promise<HandoffShape> => {
    // The user override: no git read and no Jev call.
    if (fullHandoff) return pickShape({ fullHandoff, answer: null, held: false });
    // No token: the pick ends at rule 2, so the runner reads no branch files.
    if (!jev) return pickShape({ fullHandoff, answer: null, held: false });
    let files: BranchFile[];
    try {
      files = await lineCounts(worktree, base);
    } catch (err) {
      log(`run ${runId}: the branch files against ${base}: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null, held: false });
    }
    let answer: HandoffAnswer;
    try {
      answer = await jev.handoff({ title, description, files }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`run ${runId}: jev handoff: ${message(err)}. The handoff gets the safe shape.`);
      return pickShape({ fullHandoff, answer: null, held: false });
    }
    // Rule 4 reads each path of the branch, also the paths that do not go to Jev.
    const held = files.some((f) => globs.some((glob) => glob.test(f.path)));
    return pickShape({ fullHandoff, answer, held });
  };
}
