import { relative, resolve, sep } from "node:path";
import { commandEnv, type Exec, tail } from "./ops.ts";

// The removal of the worktree of a done watch (ADR of WT-633). The sweep calls removeWorktree for a worktree only
// after make down exited 0 there in the same sweep, and pruneWorktrees once after the removals of the sweep.

// kept: the worktree stays. changes and unpushed are the two checks: the worktree holds work that is not pushed.
// failed: a git command failed, and the next sweep tries again. outside: the path is not in <repo>/.worktrees/.
export type RemovalResult =
  | { status: "removed" }
  | { status: "kept"; reason: "changes"; files: string[] }
  | { status: "kept"; reason: "unpushed"; commits: number }
  | { status: "kept"; reason: "failed"; output: string }
  | { status: "kept"; reason: "outside" };

// The most time that a git command of the removal runs. The removal deletes node_modules and .data/.
export const REMOVAL_TIMEOUT_MS = 120_000;

type Options = { exec: Exec; repo: string; env?: NodeJS.ProcessEnv; timeout?: number };

// Removes the worktree at dir with git worktree remove, when it holds no change and no commit that is on no branch of
// origin. The local branch stays: a reopened watch makes the worktree again with make worktree.
export async function removeWorktree(dir: string, { exec, repo, env = process.env, timeout = REMOVAL_TIMEOUT_MS }: Options): Promise<RemovalResult> {
  const path = resolve(repo, dir);
  const rel = relative(resolve(repo, ".worktrees"), path);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep) || resolve(repo, ".worktrees", rel) !== path) {
    return { status: "kept", reason: "outside" };
  }
  const options = { env: commandEnv(env), timeout };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { ...options, cwd });

  // A change to a tracked file, or an untracked file that is not ignored. The ignored files (.env, .data/,
  // node_modules) are not in the output: they go with the worktree.
  const status = await git(path, "status", "--porcelain");
  if (status.exitCode !== 0) return failed(status.output);
  const files = status.output.split("\n").filter((l) => l.trim() !== "").map((l) => l.slice(3));
  if (files.length > 0) return { status: "kept", reason: "changes", files };

  // The commits of HEAD that are on no branch of origin, as the last fetch saw origin. origin/<branch> and origin/main
  // are branches of origin. A ref that the fetch did not see yet keeps the worktree, and the next sweep tries again.
  const count = await git(path, "rev-list", "--count", "HEAD", "--not", "--remotes=origin");
  if (count.exitCode !== 0) return failed(count.output);
  const commits = Number(count.output.trim());
  if (!Number.isInteger(commits)) return failed(count.output);
  if (commits > 0) return { status: "kept", reason: "unpushed", commits };

  // No --force: git removes the ignored files, and refuses a worktree that got a change after the two checks.
  const removed = await git(repo, "worktree", "remove", path);
  if (removed.exitCode !== 0) return failed(removed.output);
  return { status: "removed" };
}

// git worktree prune, so that git forgets the removed directories. Returns the result of git.
export function pruneWorktrees({ exec, repo, env = process.env, timeout = REMOVAL_TIMEOUT_MS }: Options) {
  return exec("git", ["worktree", "prune"], { cwd: repo, env: commandEnv(env), timeout });
}

function failed(output: string): RemovalResult {
  return { status: "kept", reason: "failed", output: tail(output.trim(), 500) || "no output" };
}

// The log line of a result.
export function removalLine(dir: string, result: RemovalResult): string {
  if (result.status === "removed") return `worktree ${dir}: removed.`;
  switch (result.reason) {
    case "changes":
      return `worktree ${dir}: kept, it has ${result.files.length} changed or untracked files (${result.files.slice(0, 5).join(", ")}${result.files.length > 5 ? ", ..." : ""}).`;
    case "unpushed":
      return `worktree ${dir}: kept, ${result.commits} commits of its branch are on no branch of origin.`;
    case "failed":
      return `worktree ${dir}: not removed, git failed: ${result.output}. The next sweep tries again.`;
    case "outside":
      return `worktree ${dir}: kept, it is not in .worktrees/ of the repo.`;
  }
}

// The log of the removals of a runner: a line logs once for each worktree, until the line of that worktree changes.
export function createRemovalLog(log: (message: string) => void) {
  const last = new Map<string, string>();
  return (dir: string, result: RemovalResult) => {
    const line = removalLine(dir, result);
    if (last.get(dir) === line) return;
    log(line);
    if (result.status === "removed") last.delete(dir);
    else last.set(dir, line);
  };
}
