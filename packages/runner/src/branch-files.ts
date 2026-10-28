import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// A git failure on the branch files. createBranchFiles logged it, so the caller does not log it again.
export class BranchFilesError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BranchFilesError";
  }
}

// The paths that the commits of the worktree change since its merge base with base (for example
// origin/main), as `git diff --name-only` gives them. Empty when the worktree is null, does not exist,
// or has no commit that changes a file since the merge base. When git fails, it throws a BranchFilesError:
// the caller asks again later, and Jev does not get an empty list in place of the files. It logs the first
// failure of a worktree, and no other failure until git works again for that worktree or a call finds
// the worktree missing.
export function createBranchFiles({
  base,
  exec = execFileAsync,
  exists = existsSync,
  log = console.error,
}: {
  base: string;
  exec?: ExecFn;
  exists?: (path: string) => boolean;
  log?: (message: string) => void;
}) {
  // The worktrees where the last git call failed. It keeps the log to one line for each worktree.
  const failing = new Set<string>();
  // at: the base of this call, by default base.
  return async (worktree: string | null, at: string = base): Promise<string[]> => {
    if (!worktree) return [];
    if (!exists(worktree)) {
      // A new worktree at the same path logs its first git failure again.
      failing.delete(worktree);
      return [];
    }
    const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout.trim();
    try {
      const mergeBase = await git(["merge-base", "HEAD", at]);
      const out = await git(["diff", "--name-only", mergeBase, "HEAD"]);
      failing.delete(worktree);
      return out ? out.split("\n") : [];
    } catch (err) {
      const message = `branch files ${worktree}: ${(err as { stderr?: string }).stderr?.trim() || String(err)}`;
      if (!failing.has(worktree)) log(message);
      failing.add(worktree);
      throw new BranchFilesError(message, { cause: err });
    }
  };
}
