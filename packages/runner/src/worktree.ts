import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { TargetRepo, UnmatchedPaths } from "@watchtower/contract";
import { type MakeTargets, partialError, readMakeTargets, stackMode, TARGET_REPO_DOC, TargetRepoError } from "./makefile.ts";
import { queued, type SetupStep } from "./abort.ts";
import { spawnStreams } from "./ops.ts";
import { masked, withoutSecrets } from "./run-env.ts";
import { checkoutRepo, tokenPayload, tokenRepoPath } from "./token.ts";

export type ExecFn = (
  file: string,
  args: string[],
  // timeout: the milliseconds after which the command stops and the call throws. signal: an abort stops the command,
  // and the call throws after the command exits.
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

// The most time that make worktree gets. A make worktree here took 15 s to 63 s, with its pnpm install. The limit is
// the limit of make install of a pull (INSTALL_TIMEOUT_MS): a hung make worktree must not block the queue.
export const WORKTREE_TIMEOUT_MS = 10 * 60_000;
// The most time from the SIGTERM to the SIGKILL of make worktree, on a stop of the run and at WORKTREE_TIMEOUT_MS. On
// SIGTERM, scripts/worktree undoes its work: it removes the worktree that it added and the branch that it made. The
// grace of the other commands (KILL_GRACE_MS, 2 s) can cut that undo.
export const WORKTREE_KILL_GRACE_MS = 30_000;

export type WorktreePort = {
  // The main checkout. Scoping runs run here.
  root: string;
  // Returns the absolute path of the worktree for the issue. Runs make worktree on each call, also
  // when the worktree exists: make creates a missing worktree and checks the bins of an existing one.
  // When a worktree under .worktrees/ of another name has the branch checked out, returns that
  // worktree. When the primary checkout or a worktree outside .worktrees/ has it, throws. base: the ref that a
  // new branch starts from, by default origin/<base> of the runner. An existing branch keeps its base.
  // fetched: the caller fetched origin, so make gets WORKTREE_SKIP_FETCH=1 and does not fetch. runId: the run of the
  // worktree, for the worktree failure of targetRepo: a failure of a call with no runId is not recorded. signal: the stop of the
  // run. An abort skips a make that waits, and kills a make that runs: the call rejects after make exits. onStep: called
  // after the wait in the queue, when the read of the Makefile starts and when make starts.
  ensureWorktree: (input: {
    key: string;
    branch: string;
    base?: string;
    fetched?: boolean;
    runId?: string;
    signal?: AbortSignal;
    onStep?: (step: SetupStep) => void;
  }) => Promise<string>;
  // Runs fn in the next slot of the serial queue of make worktree, and gives its result. The sweep of the stacks
  // reads the runs again and runs make down and the removal of a worktree in one slot (ADR 0022).
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
  // True when the directory at path exists. It waits for the end of each make worktree of the worktree at path, also
  // while it waits in the queue: git makes the directory before the make copies the env and installs. It does not
  // wait for a make worktree of another worktree. A path in .worktrees/ of the repo, also through a symlink of the repo
  // or of .worktrees, is the worktree of its name. A resume waits for the slot of the sweep before it calls present.
  present: (path: string) => Promise<boolean>;
  // The make targets of the Makefile of the repo, read again on each call (docs/target-repo.md). It throws a
  // TargetRepoError when the Makefile does not read.
  targets: () => Promise<MakeTargets>;
  // The state of the target repo for the runner report: the mode of the Makefile, read again on each call, the last
  // make worktree of this process that exited non-zero on a ready worktree of BRANCH (docs/target-repo.md), and the
  // hold and full review paths that match no file of the repo (unmatched-paths.ts).
  targetRepo: () => Promise<TargetRepo>;
};

// The most characters of an error in TargetRepo.
export const TARGET_REPO_ERROR_CHARS = 2000;

const clip = (text: string): string =>
  text.length > TARGET_REPO_ERROR_CHARS ? `${text.slice(0, TARGET_REPO_ERROR_CHARS - 1)}…` : text;

const execFileAsync: ExecFn = promisify(execFile);

// make worktree through spawnStreams. Its timeout and an abort of its signal kill the command and each child process of
// it: SIGTERM, then SIGKILL after WORKTREE_KILL_GRACE_MS. make stays in the session of the runner, so the SIGKILL of
// that session at a stop of the runner reaches it. A result that is not 0 throws, with stdout and stderr, as execFile
// does. The error of a timeout has timedOut: true. An abort throws the reason of the signal, after make exits. A make
// that does not start has no pid: its error has the errno of the spawn as a string code, as execFile gives it.
const spawnMake: ExecFn = async (file, args, options) => {
  const result = await spawnStreams(file, args, { ...options, whole: true, killGrace: WORKTREE_KILL_GRACE_MS, inSession: true });
  if (options.signal?.aborted) throw options.signal.reason;
  if (result.exitCode === 0) return { stdout: result.stdout, stderr: result.stderr };
  const { stdout, stderr, exitCode, timedOut, pid } = result;
  const code = pid === undefined ? { code: / (E[A-Z]+)\s*$/.exec(stderr)?.[1] ?? "ESPAWN" } : {};
  throw Object.assign(new Error(`Command failed: ${[file, ...args].join(" ")} exited with ${exitCode}`), { stdout, stderr, timedOut, exitCode, ...code });
};

// scripts/worktree ends with WORKTREE=<path>: the worktree to use.
function reportedPath(stdout: string): string | undefined {
  const lines = stdout.match(/^WORKTREE=.+$/gm);
  return lines?.at(-1)?.slice("WORKTREE=".length).trim();
}

// The name of the directory in .worktrees/ of the worktree of an issue: WT-5 gives wt-5.
export function worktreeName(key: string): string {
  return key.toLowerCase();
}

// The main checkout, also when the runner runs from a worktree.
export async function repoRoot(
  exec: ExecFn = execFileAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (env.WATCHTOWER_REPO) return env.WATCHTOWER_REPO;
  // With a team token, the clone of the repo of WATCHTOWER_CHECKOUT in WATCHTOWER_HOME. Throws when WATCHTOWER_HOME is
  // not absolute, and when the repo of the checkout does not read.
  if (tokenPayload(env)) return tokenRepoPath(env, await checkoutRepo(env, exec));
  const { stdout } = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: process.cwd(),
    env,
  });
  return dirname(stdout.trim());
}

// The repo where the release of a project fetches: the repo of the runner of the env (repoRoot), read at each call.
export function releaseRepo(env: NodeJS.ProcessEnv = process.env): () => Promise<string> {
  return () => repoRoot(execFileAsync, env);
}

// The real path of a directory, or its resolved path when it does not exist.
function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

// True when the directory at path is in .worktrees/ of the repo at root. The check compares real paths: root can be a
// symlink, .worktrees can be a symlink, and git gives the path in the target. When .worktrees is not there, the check
// compares the parent of .worktrees too.
export function inWorktrees(root: string, path: string): boolean {
  const parent = dirname(resolve(path));
  return (
    realDir(parent) === realDir(join(root, ".worktrees")) ||
    (basename(parent) === ".worktrees" && realDir(dirname(parent)) === realDir(root))
  );
}

// The name of the worktree at path when it is in .worktrees/ of the repo at root, also through a symlink of the repo or
// of .worktrees. Else undefined. repo can be a symlink, and git and docker compose give the real path, so a match of a
// worktree compares the names of this helper, not the paths.
export function worktreeOf(root: string, path: string): string | undefined {
  const full = resolve(path);
  return inWorktrees(root, full) ? basename(full) : undefined;
}

// True when make did not start: spawnMake gives the errno of the spawn as a string code. A make that starts and exits
// 127 has a number.
function notStarted(err: unknown): boolean {
  return typeof (err as { code?: unknown }).code === "string";
}

// The exit code of a failed command: exitCode of spawnMake, or code of execFile.
function exitCodeOf(err: unknown): number | string {
  const { exitCode, code } = err as { exitCode?: number | null; code?: number | string };
  return exitCode ?? code ?? "non-zero";
}

export function createWorktrees({
  repo,
  base,
  exec = spawnMake,
  git = execFileAsync,
  now = Date.now,
  exists = existsSync,
  log = console.error,
  targets = () => readMakeTargets(repo),
  env = process.env,
  timeout = WORKTREE_TIMEOUT_MS,
  unmatchedPaths = async () => null,
}: {
  repo: string;
  base: string;
  exec?: ExecFn;
  // git worktree list --porcelain before make worktree: the check of a ready worktree of BRANCH.
  git?: ExecFn;
  now?: () => number;
  // The most time that make worktree gets: WORKTREE_TIMEOUT_MS.
  timeout?: number;
  exists?: (path: string) => boolean;
  targets?: () => Promise<MakeTargets>;
  // The runner log. It gets each WARN line of a make worktree that succeeds, masked.
  log?: (message: string) => void;
  // The env of the runner. make worktree gets it without the secrets (docs/target-repo.md). The mask of the output of
  // make uses the secrets.
  env?: NodeJS.ProcessEnv;
  // The check of the hold and full review paths of the current settings against the files of the repo, for targetRepo.
  // Without it, unmatchedPaths is null.
  unmatchedPaths?: () => Promise<UnmatchedPaths | null>;
}): WorktreePort {
  // scripts/worktree fetches and adds worktrees in one repo, and picks host ports that the other
  // worktrees do not use. Two makes at the same time can collide, so they run in sequence.
  let queue: Promise<unknown> = Promise.resolve();
  // The slot of fn and the result for the caller: an abort of the signal before the start skips fn (queued).
  function slot<T>(fn: () => Promise<T>, signal?: AbortSignal): { run: Promise<T>; result: Promise<T> } {
    const next = queued(queue, fn, signal);
    queue = next.run.catch(() => {});
    return next;
  }
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    return slot(fn).result;
  }
  // The makes that wait in the queue or run, by the name of the worktree. The queue runs them in sequence, so the last
  // one of a worktree ends after the others of that worktree.
  const pending = new Map<string, Promise<unknown>>();
  // The key of the worktree at path: its name when it is in .worktrees/ of the repo, else its resolved path.
  const keyOf = (path: string): string => worktreeOf(repo, path) ?? resolve(path);
  const byPath = <T>(path: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const key = keyOf(path);
    const { run, result } = slot(fn, signal);
    const end = run.catch(() => {});
    pending.set(key, end);
    void end.then(() => {
      if (pending.get(key) === end) pending.delete(key);
    });
    return result;
  };

  // The last make worktree that exited non-zero on a ready worktree of its BRANCH. A later make worktree on a ready
  // worktree that exits 0 clears it. A new runner process starts with none.
  let worktreeFailure: TargetRepo["worktreeFailure"] = null;

  // The ready worktree of branch: git worktree list --porcelain lists it in .worktrees/ of the repo on
  // refs/heads/<branch>, and it has its .git. Null when git lists none, and when git fails.
  async function readyWorktree(branch: string, signal?: AbortSignal): Promise<string | null> {
    let stdout: string;
    try {
      ({ stdout } = await git("git", ["worktree", "list", "--porcelain"], { cwd: repo, env: withoutSecrets(env), ...(signal ? { signal } : {}) }));
    } catch {
      return null;
    }
    const dir = realDir(join(repo, ".worktrees"));
    for (const entry of stdout.split(/\n\s*\n/)) {
      const lines = entry.split("\n").map((line) => line.trim());
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (!path || !lines.includes(`branch refs/heads/${branch}`)) continue;
      const rel = relative(dir, realDir(path));
      if (rel && !rel.startsWith("..") && !isAbsolute(rel) && exists(join(path, ".git"))) return path;
    }
    return null;
  }

  const limit = timeout % 60_000 === 0 ? `${timeout / 60_000} min` : `${timeout / 1000} s`;
  const timeoutError = (name: string) =>
    `make worktree NAME=${name} did not end in ${limit} (WORKTREE_TIMEOUT_MS): the runner killed it, and the run fails.`;

  // The exec kills make at the timeout, and ends after WORKTREE_KILL_GRACE_MS at most. An exec that does not end then
  // fails with timedOut, so the queue of make worktree goes on.
  function guarded<T>(make: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const end = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { timedOut: true })), timeout + WORKTREE_KILL_GRACE_MS + 1_000);
    });
    return Promise.race([make, end]).finally(() => clearTimeout(timer));
  }

  async function runMake(
    name: string,
    path: string,
    branch: string,
    from: string,
    fetched: boolean,
    runId?: string,
    signal?: AbortSignal,
    onStep?: (step: SetupStep) => void,
  ): Promise<string> {
    // A repo with a partial set of targets fails the run before make worktree (docs/target-repo.md).
    onStep?.({ name: "the read of the Makefile", signal: null });
    const read = await targets();
    const mode = stackMode(read);
    if (mode.mode === "partial") throw new TargetRepoError(partialError(repo, read, mode.missing));
    signal?.throwIfAborted();
    // A make worktree on a ready worktree of BRANCH exits 0 (docs/target-repo.md). A failure there breaks the contract.
    const ready = await readyWorktree(branch, signal);
    signal?.throwIfAborted();
    let stdout: string;
    let stderr: string;
    try {
      // WORKTREE_SKIP_FETCH comes only from fetched, not from the env of the runner.
      const { WORKTREE_SKIP_FETCH: _, ...makeEnv } = withoutSecrets(env);
      onStep?.({ name: "make worktree", signal: "SIGTERM" });
      const make = exec("make", ["worktree"], {
        cwd: repo,
        env: { ...makeEnv, NAME: name, BRANCH: branch, BASE: from, ...(fetched ? { WORKTREE_SKIP_FETCH: "1" } : {}) },
        timeout,
        ...(signal ? { signal } : {}),
      });
      ({ stdout, stderr } = await guarded(make));
    } catch (err) {
      // A stop of the run: the reason of the signal, not an error of make.
      if (signal?.aborted) throw signal.reason;
      if ((err as { timedOut?: boolean }).timedOut) throw new Error(timeoutError(name));
      const stderr = (err as { stderr?: string }).stderr?.trim();
      // A make that does not start is a fault of the runner host, not of the target repo: the error of make.
      if (ready && !notStarted(err)) {
        const error = masked(stderr || String(err), env);
        if (runId) worktreeFailure = { at: new Date(now()).toISOString(), runId, name, branch, path: ready, error: clip(error) };
        throw new Error(
          masked(
            `make worktree NAME=${name} exited ${exitCodeOf(err)} on the ready worktree ${ready} of ${branch}. ` +
              `A target repo exits 0 there: see ${TARGET_REPO_DOC} of Watch Tower. ${error}`,
            env,
          ),
        );
      }
      throw new Error(masked(`make worktree NAME=${name} failed: ${stderr || String(err)}`, env));
    }
    if (ready) worktreeFailure = null;
    // A WARN line, e.g. a branch that has diverged from origin, is not an error: the run starts.
    for (const line of stderr.split("\n")) {
      if (line.startsWith("WARN:")) log(masked(`make worktree NAME=${name}: ${line.trim()}`, env));
    }
    const used = reportedPath(stdout) ?? path;
    if (!exists(used)) throw new Error(masked(`make worktree NAME=${name} did not create ${used}.`, env));
    return used;
  }

  return {
    root: repo,
    ensureWorktree({ key, branch, base: from = base, fetched = false, runId, signal, onStep }) {
      const name = worktreeName(key);
      const path = join(repo, ".worktrees", name);
      // present(path) waits for the make: git makes the directory before the make copies the env and installs.
      return byPath(path, () => runMake(name, path, branch, from, fetched, runId, signal, onStep), signal);
    },
    serial,
    // A resume or a send does not wait for a make worktree of another worktree, for example for its pnpm install.
    present: async (path) => {
      await pending.get(keyOf(path));
      return exists(path);
    },
    targets,
    async targetRepo() {
      let state: Pick<TargetRepo, "mode" | "missing" | "error">;
      try {
        const mode = stackMode(await targets());
        state = { mode: mode.mode, missing: mode.mode === "partial" ? mode.missing : [], error: null };
      } catch (err) {
        state = { mode: "unreadable", missing: [], error: clip(masked(err instanceof Error ? err.message : String(err), env)) };
      }
      return { ...state, worktreeFailure, unmatchedPaths: await unmatchedPaths() };
    },
  };
}
