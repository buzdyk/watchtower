import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The paths that the commits of the worktree change since its merge base with base (for example
// origin/main), as `git diff --name-only` gives them. Empty when the worktree is null, does not exist,
// or has no commit that changes a file since the merge base. When git fails, it logs the failure and
// throws: the caller asks again later, and Jev does not get an empty list in place of the files.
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
  return async (worktree: string | null): Promise<string[]> => {
    if (!worktree || !exists(worktree)) return [];
    const git = async (args: string[]) => (await exec("git", args, { cwd: worktree, env: process.env, timeout: 10_000 })).stdout.trim();
    try {
      const mergeBase = await git(["merge-base", "HEAD", base]);
      const out = await git(["diff", "--name-only", mergeBase, "HEAD"]);
      return out ? out.split("\n") : [];
    } catch (err) {
      log(`branch files ${worktree}: ${(err as { stderr?: string }).stderr?.trim() || String(err)}`);
      throw err;
    }
  };
}
