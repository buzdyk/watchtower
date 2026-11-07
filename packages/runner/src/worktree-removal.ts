import { existsSync } from "node:fs";
import { mkdir, realpath, rename } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { commandEnv, EXEC_OUTPUT_MAX, type Exec, tail } from "./ops.ts";

// The removal of the worktree of a done watch (ADR 0022). Call it only after make down exited 0 in the worktree.

// kept: the worktree stays. changes, unpushed: it holds work that is not pushed. cut: exec cut the output of git
// status, and the first line, a part of a path, is not in files. failed: a step failed, and the next sweep tries
// again. outside: the path is not in <repo>/.worktrees/. not-a-worktree: git in the path finds another worktree
// (top), for example the main checkout when the .git file is gone. locked: git worktree prune keeps a locked worktree.
export type RemovalResult =
  | { status: "removed" }
  | { status: "kept"; reason: "changes"; files: string[]; cut: boolean }
  | { status: "kept"; reason: "unpushed"; commits: number }
  | { status: "kept"; reason: "failed"; command: string; output: string }
  | { status: "kept"; reason: "outside" }
  | { status: "kept"; reason: "not-a-worktree"; top: string }
  | { status: "kept"; reason: "locked" };

// The most time that a check of the removal, or git worktree prune, runs.
export const CHECK_TIMEOUT_MS = 120_000;
// The most time that the delete of the trash runs. A stop of the sweep kills it, and the next sweep deletes the rest.
export const TRASH_TIMEOUT_MS = 10 * 60_000;
// The directory of the removed worktrees until the sweep deletes them, relative to the repo. It is in .worktrees/, so
// it is on the disk of the worktrees also when .worktrees is a symlink to another disk. The sweep skips the
// directories of .worktrees/ whose name starts with a dot, so it does not read the trash as a worktree.
export const TRASH = join(".worktrees", ".trash");

// signal: an abort kills the command that runs, as the commands of the sweep.
type Options = { exec: Exec; repo: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal };

export type Kept = Extract<RemovalResult, { status: "kept" }>;

// Removes the worktree at dir when it holds no work that is not pushed (ADR 0022): no change to a tracked file, no
// untracked file that git does not ignore, and no commit on no branch of origin. A rename moves
// the worktree to the trash in one step, so a stop leaves the worktree whole or gone. Then call pruneWorktrees, so
// that git forgets the worktree, and emptyTrash. The local branch stays: a reopened watch makes the worktree again
// with make worktree.
export async function removeWorktree(dir: string, options: Options): Promise<RemovalResult> {
  const kept = await checkWorktree(dir, options);
  if (kept) return kept;
  const path = resolve(options.repo, dir);
  // The trash is in .worktrees/, on the disk of the worktree, so the rename is one step. The ignored files go with the
  // worktree.
  const trash = resolve(options.repo, TRASH);
  const to = join(trash, `${basename(path)}-${Date.now()}`);
  try {
    await mkdir(trash, { recursive: true });
    await rename(path, to);
  } catch (err) {
    // The line has no time, so that it logs once.
    return failed(`rename ${path} to ${trash}`, (err instanceof Error ? err.message : String(err)).replaceAll(to, trash));
  }
  return { status: "removed" };
}

// The checks of removeWorktree. They change nothing. Null when the removal can go.
export async function checkWorktree(
  dir: string,
  { exec, repo, env = process.env, timeout = CHECK_TIMEOUT_MS, signal }: Options,
): Promise<Kept | null> {
  const path = resolve(repo, dir);
  const rel = relative(resolve(repo, ".worktrees"), path);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep) || resolve(repo, ".worktrees", rel) !== path) {
    return { status: "kept", reason: "outside" };
  }
  const options = { env: commandEnv(env), timeout, signal };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { ...options, cwd });
  const check = (...args: string[]) => `git ${args.join(" ")} in ${path}`;

  // The checks are true only in the worktree itself. A directory with no .git file is not a worktree.
  const topArgs = ["rev-parse", "--show-toplevel", "--absolute-git-dir"];
  const top = await git(path, ...topArgs);
  const [found = "", gitDir = ""] = top.output.trim().split("\n");
  if (top.exitCode !== 0 || gitDir === "") return failed(check(...topArgs), top.output);
  const [at, real] = await Promise.all([realpath(found).catch(() => found), realpath(path).catch(() => path)]);
  if (at !== real) return { status: "kept", reason: "not-a-worktree", top: found };
  if (existsSync(join(gitDir, "locked"))) return { status: "kept", reason: "locked" };

  // A change to a tracked file, or an untracked file that is not ignored. The ignored files (.env, .data/,
  // node_modules) are not in the output: they go with the worktree. The two options override the config of the repo:
  // with status.showUntrackedFiles=no, git status does not show the untracked files that the removal deletes.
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
  return null;
}

// git worktree prune, so that git forgets the removed directories.
export function pruneWorktrees({ exec, repo, env = process.env, timeout = CHECK_TIMEOUT_MS, signal }: Options) {
  return exec("git", ["worktree", "prune"], { cwd: repo, env: commandEnv(env), timeout, signal });
}

// Deletes the trash of the removals. Undefined when there is no trash.
export async function emptyTrash({ exec, repo, env = process.env, timeout = TRASH_TIMEOUT_MS, signal }: Options) {
  const trash = resolve(repo, TRASH);
  if (!existsSync(trash)) return undefined;
  return exec("rm", ["-rf", "--", trash], { cwd: repo, env: commandEnv(env), timeout, signal });
}

function failed(command: string, output: string): Kept {
  return { status: "kept", reason: "failed", command, output: tail(output.trim(), 500) || "no output" };
}

export function removalLine(dir: string, result: RemovalResult): string {
  if (result.status === "removed") return `remove ${dir}: done`;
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
    case "locked":
      return `${dir} stays: it is a locked git worktree. Unlock it with git worktree unlock`;
  }
}
