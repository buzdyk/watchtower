import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  // fetched: the caller fetched origin, so make gets WORKTREE_SKIP_FETCH=1 and does not fetch.
  ensureWorktree: (input: { key: string; branch: string; base?: string; fetched?: boolean }) => Promise<string>;
  // True when the directory at path exists. It waits for the end of each removal and each make worktree of the
  // worktree at path, also while they wait in the queue. It does not wait for a make worktree of another path.
  present: (path: string) => Promise<boolean>;
};

// Runs fn, the removal of the worktree at path, in the queue of make worktree: no make worktree runs while fn runs.
// present(path) waits for the end of fn, also while fn waits in the queue.
export type Removal = <T>(path: string, fn: () => Promise<T>) => Promise<T>;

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
}): WorktreePort & { removal: Removal } {
  // scripts/worktree fetches and adds worktrees in one repo, and picks host ports that the other
  // worktrees do not use. Two makes at the same time can collide, so they run in sequence.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
  // The removals and the makes that wait in the queue or run, by the path of the worktree. The queue runs them in
  // sequence, so the last one of a path ends after the others of that path.
  const pending = new Map<string, Promise<unknown>>();
  const byPath = <T>(path: string, fn: () => Promise<T>): Promise<T> => {
    const key = resolve(path);
    const next = exclusive(fn);
    const end = next.catch(() => {});
    pending.set(key, end);
    void end.then(() => {
      if (pending.get(key) === end) pending.delete(key);
    });
    return next;
  };

  async function runMake(name: string, path: string, branch: string, from: string, fetched: boolean): Promise<string> {
    let stdout: string;
    let stderr: string;
    try {
      // WORKTREE_SKIP_FETCH comes only from fetched, not from the env of the runner.
      const { WORKTREE_SKIP_FETCH: _, ...env } = process.env;
      ({ stdout, stderr } = await exec("make", ["worktree"], {
        cwd: repo,
        env: { ...env, NAME: name, BRANCH: branch, BASE: from, ...(fetched ? { WORKTREE_SKIP_FETCH: "1" } : {}) },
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
    ensureWorktree({ key, branch, base: from = base, fetched = false }) {
      const name = key.toLowerCase();
      const path = join(repo, ".worktrees", name);
      // present(path) waits for the make: git makes the directory before the make copies the env and installs.
      return byPath(path, () => runMake(name, path, branch, from, fetched));
    },
    // A resume or a send does not wait for a make worktree of another path, for example for its pnpm install.
    present: async (path) => {
      await pending.get(resolve(path));
      return exists(path);
    },
    // The sweep removes a worktree in the queue, so that a make worktree for a new run waits for the removal and then
    // makes the worktree again.
    removal: byPath,
  };
}
