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
  // Returns the absolute path of the worktree for the issue. Runs make worktree on each call, also
  // when the worktree exists: make creates a missing worktree and checks the bins of an existing one.
  // When a worktree under .worktrees/ of another name has the branch checked out, returns that
  // worktree. When the primary checkout or a worktree outside .worktrees/ has it, throws. base: the ref that a
  // new branch starts from, by default origin/<base> of the runner. An existing branch keeps its base.
  ensureWorktree: (input: { key: string; branch: string; base?: string }) => Promise<string>;
  // The branch on origin that the branch started from, without origin/, from the record of scripts/worktree.
  // Null when the branch has no record, or started from a ref that is not on origin.
  baseOf: (branch: string) => Promise<string | null>;
};

const execFileAsync: ExecFn = promisify(execFile);

// scripts/worktree ends with WORKTREE=<path>: the worktree to use.
function reportedPath(stdout: string): string | undefined {
  const lines = stdout.match(/^WORKTREE=.+$/gm);
  return lines?.at(-1)?.slice("WORKTREE=".length).trim();
}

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
  log = console.error,
}: {
  repo: string;
  base: string;
  exec?: ExecFn;
  exists?: (path: string) => boolean;
  // The runner log. It gets each WARN line of a make worktree that succeeds.
  log?: (message: string) => void;
}): WorktreePort {
  // scripts/worktree fetches and adds worktrees in one repo, and picks host ports that the other
  // worktrees do not use. Two makes at the same time can collide, so they run in sequence.
  let queue: Promise<unknown> = Promise.resolve();

  async function runMake(name: string, path: string, branch: string, from: string): Promise<string> {
    let stdout: string;
    let stderr: string;
    try {
      ({ stdout, stderr } = await exec("make", ["worktree"], {
        cwd: repo,
        env: { ...process.env, NAME: name, BRANCH: branch, BASE: from },
      }));
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      throw new Error(`make worktree NAME=${name} failed: ${stderr || String(err)}`);
    }
    // A WARN line, e.g. a branch that has diverged from origin, is not an error: the run starts.
    for (const line of stderr.split("\n")) {
      if (line.startsWith("WARN:")) log(`make worktree NAME=${name}: ${line.trim()}`);
    }
    const used = reportedPath(stdout) ?? path;
    if (!exists(used)) throw new Error(`make worktree NAME=${name} did not create ${used}.`);
    return used;
  }

  return {
    root: repo,
    ensureWorktree({ key, branch, base: from = base }) {
      const name = key.toLowerCase();
      const path = join(repo, ".worktrees", name);
      const next = queue.then(() => runMake(name, path, branch, from));
      queue = next.catch(() => {});
      return next;
    },
    async baseOf(branch) {
      let stdout: string;
      try {
        ({ stdout } = await exec("git", ["config", "--get", `branch.${branch}.watchtowerBase`], { cwd: repo, env: process.env }));
      } catch (err) {
        // Exit code 1: the key is not set.
        if ((err as { code?: unknown }).code === 1) return null;
        throw err;
      }
      const ref = stdout.trim();
      return ref.startsWith("origin/") ? ref.slice("origin/".length) : null;
    },
  };
}
