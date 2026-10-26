import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export type ExecFn = (
  file: string,
  args: string[],
  // timeout: the milliseconds after which the command stops and the call throws.
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export type WorktreePort = {
  // The main checkout. Scoping runs run here.
  root: string;
  // Returns the absolute path of the worktree for the issue. Creates it when it is missing.
  ensureWorktree: (input: { key: string; branch: string }) => Promise<string>;
};

const execFileAsync: ExecFn = promisify(execFile);

// The main checkout, also when the runner runs from a worktree.
export async function repoRoot(
  exec: ExecFn = execFileAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (env.WATCHTOWER_REPO) return env.WATCHTOWER_REPO;
  const { stdout } = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: process.cwd(),
    env,
  });
  return dirname(stdout.trim());
}

export function createWorktrees({
  repo,
  base,
  exec = execFileAsync,
  exists = existsSync,
}: {
  repo: string;
  base: string;
  exec?: ExecFn;
  exists?: (path: string) => boolean;
}): WorktreePort {
  // scripts/worktree fetches and adds worktrees in one repo, and picks host ports that the other
  // worktrees do not use. Two creations at the same time can collide, so they run in sequence.
  let queue: Promise<unknown> = Promise.resolve();

  async function create(name: string, path: string, branch: string): Promise<string> {
    if (exists(path)) return path;
    try {
      await exec("make", ["worktree"], {
        cwd: repo,
        env: { ...process.env, NAME: name, BRANCH: branch, BASE: base },
      });
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      throw new Error(`make worktree NAME=${name} failed: ${stderr || String(err)}`);
    }
    if (!exists(path)) throw new Error(`make worktree NAME=${name} did not create ${path}.`);
    return path;
  }

  return {
    root: repo,
    ensureWorktree({ key, branch }) {
      const name = key.toLowerCase();
      const path = join(repo, ".worktrees", name);
      const next = queue.then(() => create(name, path, branch));
      queue = next.catch(() => {});
      return next;
    },
  };
}
