import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { commandEnv, EXEC_OUTPUT_MAX, type Exec, tail } from "./ops.ts";

// The removal of the worktree of a done watch (ADR 0022). Call it only after make down exited 0 in the worktree.

// kept: the worktree stays. changes and unpushed are the two checks: the worktree holds work that is not pushed.
// cut: the output of git status was too long, and exec kept only its end. Its first line was a part of a line: the line
// counts as a file, but its path is not in files.
// failed: a git command failed, and the next sweep tries again. command: the command and its directory.
// outside: the path is not in <repo>/.worktrees/.
// not-a-worktree: git in the path finds the worktree of another directory (top). An earlier removal
// that stopped can leave the directory with no .git file. Then git in it finds the main checkout.
export type RemovalResult =
  | { status: "removed" }
  | { status: "kept"; reason: "changes"; files: string[]; cut: boolean }
  | { status: "kept"; reason: "unpushed"; commits: number }
  | { status: "kept"; reason: "failed"; command: string; output: string }
  | { status: "kept"; reason: "outside" }
  | { status: "kept"; reason: "not-a-worktree"; top: string };

// The most time that a check of the removal, or git worktree prune, runs.
export const CHECK_TIMEOUT_MS = 120_000;
// The most time that git worktree remove runs. It deletes node_modules and .data/.
export const REMOVE_TIMEOUT_MS = 10 * 60_000;

// signal: an abort kills the check that runs, as the commands of the sweep. It does not kill git worktree remove: a
// kill in the middle of the delete can leave a directory with no .git file, or with no tracked files.
type Options = { exec: Exec; repo: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal };

// Removes the worktree at dir with git worktree remove, when it holds no change and no commit that is on no branch of
// origin. The local branch stays: a reopened watch makes the worktree again with make worktree.
export async function removeWorktree(
  dir: string,
  { exec, repo, env = process.env, timeout = CHECK_TIMEOUT_MS, signal }: Options,
): Promise<RemovalResult> {
  const path = resolve(repo, dir);
  const rel = relative(resolve(repo, ".worktrees"), path);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep) || resolve(repo, ".worktrees", rel) !== path) {
    return { status: "kept", reason: "outside" };
  }
  const options = { env: commandEnv(env), timeout, signal };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { ...options, cwd });
  const check = (...args: string[]) => `git ${args.join(" ")} in ${path}`;

  // The checks are true only in the worktree itself. A directory with no .git file is not a worktree.
  const top = await git(path, "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0) return failed(check("rev-parse", "--show-toplevel"), top.output);
  const found = top.output.trim();
  const [at, real] = await Promise.all([realpath(found).catch(() => found), realpath(path).catch(() => path)]);
  if (at !== real) return { status: "kept", reason: "not-a-worktree", top: found };

  // A change to a tracked file, or an untracked file that is not ignored. The ignored files (.env, .data/,
  // node_modules) are not in the output: they go with the worktree. The two options override the config of the repo:
  // with status.showUntrackedFiles=no, git status does not show the untracked files that git worktree remove deletes.
  const statusArgs = ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"];
  const status = await git(path, ...statusArgs);
  if (status.exitCode !== 0) return failed(check(...statusArgs), status.output);
  // exec keeps only the end of a long output. Then the first line can be a part of a path: it does not go in files.
  const cut = status.output.length >= EXEC_OUTPUT_MAX;
  const lines = status.output.split("\n").filter((l) => l.trim() !== "");
  const files = (cut ? lines.slice(1) : lines).map((l) => l.slice(3));
  if (files.length > 0 || cut) return { status: "kept", reason: "changes", files, cut };

  // The commits of HEAD that are on no branch of origin, as the last fetch saw origin. origin/<branch> and origin/main
  // are branches of origin. A ref that the fetch did not see yet keeps the worktree, and the next sweep tries again.
  const countArgs = ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"];
  const count = await git(path, ...countArgs);
  if (count.exitCode !== 0 || !/^\d+$/.test(count.output.trim())) return failed(check(...countArgs), count.output);
  const commits = Number(count.output.trim());
  if (commits > 0) return { status: "kept", reason: "unpushed", commits };

  // No --force: git removes the ignored files, and refuses a worktree that got a change after the two checks.
  const removed = await exec("git", ["worktree", "remove", path], { env: options.env, cwd: repo, timeout: REMOVE_TIMEOUT_MS });
  if (removed.exitCode !== 0) return failed(`git worktree remove ${path}`, removed.output);
  return { status: "removed" };
}

// git worktree prune, so that git forgets the removed directories.
export function pruneWorktrees({ exec, repo, env = process.env, timeout = CHECK_TIMEOUT_MS, signal }: Options) {
  return exec("git", ["worktree", "prune"], { cwd: repo, env: commandEnv(env), timeout, signal });
}

function failed(command: string, output: string): RemovalResult {
  return { status: "kept", reason: "failed", command, output: tail(output.trim(), 500) || "no output" };
}

export function removalLine(dir: string, result: RemovalResult): string {
  if (result.status === "removed") return `git worktree remove ${dir}: done`;
  switch (result.reason) {
    case "changes": {
      const count = result.cut ? `at least ${result.files.length + 1}` : `${result.files.length}`;
      const more = result.cut || result.files.length > 5 ? ", ..." : "";
      return `${dir} stays: it has ${count} changed or untracked files (${result.files.slice(0, 5).join(", ")}${more})`;
    }
    case "unpushed":
      return `${dir} stays: ${result.commits} commits of its HEAD are on no branch of origin`;
    case "failed":
      return `${result.command} failed: ${result.output}. The next sweep tries again`;
    case "outside":
      return `${dir} stays: it is not in .worktrees/ of the repo`;
    case "not-a-worktree":
      return `${dir} stays: it is not a git worktree, git in it finds ${result.top || "no worktree"}. Remove it by hand`;
  }
}
