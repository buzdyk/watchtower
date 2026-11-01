import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Run, Watch } from "@watchtower/contract";
import { commandEnv, type Exec, spawnExec, tail } from "./ops.ts";
import type { Removal } from "./worktree.ts";
import { checkWorktree, emptyTrash, type Kept, pruneWorktrees, removalLine, removeWorktree, TRASH } from "./worktree-removal.ts";

// The sweep of the stacks of the runner (WT-634): it stops the stack of each worktree of a done watch, and each
// orphan stack, a compose project whose worktree directory is gone. After a make down that exits 0, it removes the
// worktree when it holds no work that is not pushed (WT-635).
export type StackSweepPort = {
  // One sweep. A sweep that runs when the call comes returns that sweep.
  sweep: () => Promise<void>;
  // Kills the command that runs. A sweep after stop() does nothing.
  stop: () => void;
};

// The reads of the api that the sweep needs.
export type StackClient = {
  runs: { list: () => Promise<Run[]> };
  watches: { list: () => Promise<Watch[]> };
};

export const STACK_CLEANUP_ENV = "WATCHTOWER_STACK_CLEANUP";
// The most time that make down in a worktree gets. It also stops the runner of the worktree.
export const DOWN_TIMEOUT_MS = 2 * 60_000;
// The most time that docker compose ls gets.
export const COMPOSE_LS_TIMEOUT_MS = 30_000;
// The lines of output that a log line of a failed command keeps: the end of the output.
const OUTPUT_TAIL = 500;

// The statuses of a run that hold the stack of its worktree.
const ACTIVE = new Set<Run["status"]>(["queued", "running"]);

// The newest run of the worktree dir, when the sweep can stop and remove the worktree: the watch of that run is done,
// and no run that can use dir is queued or running. A run can use dir when dir is its worktree, when it is in the
// same watch, or when it has the issue of dir: a claimed run has no worktree until its agent starts.
export function dueRun(dir: string, runs: Run[], watches: Watch[]): Run | undefined {
  const doneAt = new Map(watches.map((w) => [w.id, w.doneAt]));
  const name = basename(dir);
  const of = (r: Run) => r.worktree !== null && resolve(r.worktree) === dir;
  const newest = runs.find(of);
  if (!newest || !doneAt.get(newest.watchId)) return undefined;
  const uses = (r: Run) => of(r) || r.watchId === newest.watchId || r.issue?.toLowerCase() === name;
  return runs.some((r) => ACTIVE.has(r.status) && uses(r)) ? undefined : newest;
}

// False when WATCHTOWER_STACK_CLEANUP is 0: then the runner does not sweep.
export function stackCleanupOn(env: NodeJS.ProcessEnv): boolean {
  return env[STACK_CLEANUP_ENV]?.trim() !== "0";
}

// The project name of a checkout: the last COMPOSE_PROJECT_NAME of its .env, as in the Makefile, else the name that
// compose gives the directory.
export async function composeProject(dir: string): Promise<string> {
  const text = await readFile(join(dir, ".env"), "utf8").catch(() => "");
  const values = text.split("\n").flatMap((l) => (l.startsWith("COMPOSE_PROJECT_NAME=") ? [l.slice("COMPOSE_PROJECT_NAME=".length).trim()] : []));
  return values.at(-1) || basename(dir).toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

export function createStackSweep({
  repo,
  keep,
  client,
  exec = spawnExec,
  env = process.env,
  log = console.error,
  removal = (_path, fn) => fn(),
}: {
  // The main checkout of the target repo. The sweep acts only on the stacks of <repo>/.worktrees/.
  repo: string;
  // The checkouts whose project the sweep never stops: the main checkout and the checkout of the stack that the
  // runner uses.
  keep: string[];
  client: StackClient;
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  // The queue of make worktree. The check of the runs and the removal run in it, so that a make worktree for a new run
  // in the worktree does not run during the removal. present of the worktrees waits for it.
  removal?: Removal;
}): StackSweepPort {
  const root = resolve(repo, ".worktrees");
  const options = { env: commandEnv(env) };
  // The env of an orphan down has no compose file and no project of the shell: -p names the project.
  const orphanEnv = { ...options.env };
  delete orphanEnv.COMPOSE_FILE;
  delete orphanEnv.COMPOSE_PROJECT_NAME;
  const stopped = new AbortController();
  // Each line logs once, by its key. A new line of the same key logs again.
  const logged = new Map<string, string>();
  // The worktrees whose make down exited 0 and that the sweep removed, with the newest run then. A new run makes the
  // worktree due again.
  const down = new Map<string, string>();
  // The worktrees that stay after a make down for the newest run then: for work that is not pushed, a lock, or a
  // directory that is not a worktree. Only a person changes that. The next sweeps run only the checks there, and make
  // down and the removal when the checks pass. So a stack that a person starts there runs on. A failed make down or a
  // failed check is not in it: the next sweep tries all again. outside does not come here, because each directory of
  // the sweep is in .worktrees/, but it holds too: only a person changes it.
  const held = new Map<string, string>();
  const holds = (kept: Kept) => kept.reason !== "failed";
  let sweeping: Promise<void> | undefined;

  function once(key: string, line: string): void {
    if (logged.get(key) === line) return;
    logged.set(key, line);
    log(`stacks: ${line}`);
  }

  async function run(file: string, args: string[], cwd: string, timeout: number, runEnv = options.env) {
    return exec(file, args, { cwd, env: runEnv, timeout, signal: stopped.signal });
  }

  async function sweepOnce(): Promise<void> {
    const kept = new Set(await Promise.all(keep.map(composeProject)));
    await stopDone(kept);
    if (!stopped.signal.aborted) await stopOrphans(kept);
    logged.delete("sweep");
  }

  // Deletes the trash of the removals. A stop kills the delete, and the next sweep deletes the rest.
  async function clearTrash(): Promise<void> {
    const result = await emptyTrash({ exec, repo, env, signal: stopped.signal });
    if (!result || stopped.signal.aborted) return;
    if (result.exitCode === 0) logged.delete("trash");
    else once("trash", `rm -rf of the trash exited with ${result.exitCode}: ${tail(result.output.trim(), OUTPUT_TAIL) || "no output"}`);
  }

  async function stopDone(kept: Set<string>): Promise<void> {
    // A trash at the start is from a sweep that stopped, maybe before its prune.
    const left = existsSync(join(repo, TRASH));
    if (left) await clearTrash();
    if (stopped.signal.aborted) return;
    const removed = await removeDone(kept);
    if (stopped.signal.aborted || (removed === 0 && !left)) return;
    // Once after the removals of the sweep, so that git forgets the removed directories.
    const prune = await pruneWorktrees({ exec, repo, env, signal: stopped.signal });
    if (stopped.signal.aborted) return;
    if (prune.exitCode === 0) logged.delete("prune");
    else once("prune", `git worktree prune exited with ${prune.exitCode}: ${tail(prune.output.trim(), OUTPUT_TAIL) || "no output"}`);
    if (removed > 0) await clearTrash();
  }

  // Stops and removes the worktrees of the done watches. Returns the count of removed worktrees.
  async function removeDone(kept: Set<string>): Promise<number> {
    const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
    // A name that starts with a dot is not a worktree of make worktree, for example the trash.
    const worktrees = dirs.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => join(root, d.name));
    let removed = 0;
    if (worktrees.length === 0) return removed;
    const makefile = await readFile(join(repo, "Makefile"), "utf8").catch(() => "");
    if (!/^down\s*:/m.test(makefile)) {
      once(`no-down:${repo}`, `${repo} has no down target in its Makefile: the sweep stops no stack of its worktrees`);
      return removed;
    }
    // Newest first.
    const read = () => Promise.all([client.runs.list(), client.watches.list()]);
    // The runs and the watches change while the sweep works: a watch that the user reopens gets a new run in its
    // worktree. So the sweep reads them again before make down and before the removal, and skips a worktree whose newest
    // run is not newest now.
    const due = async (dir: string, id: string) => dueRun(dir, ...(await read()))?.id === id;
    const [runs, watches] = await read();
    for (const dir of worktrees) {
      if (stopped.signal.aborted) return removed;
      const newest = dueRun(dir, runs, watches);
      if (!newest) {
        down.delete(dir);
        held.delete(dir);
        continue;
      }
      if (down.get(dir) === newest.id) continue;
      const project = await composeProject(dir);
      if (kept.has(project)) {
        once(`kept:${dir}`, `${dir} has the project ${project} of the main checkout or of the stack of the runner: the sweep does not stop it`);
        continue;
      }
      if (held.get(dir) === newest.id) {
        const kept = await checkWorktree(dir, { exec, repo, env, signal: stopped.signal });
        if (stopped.signal.aborted) return removed;
        if (kept) {
          if (!holds(kept)) held.delete(dir);
          once(`remove:${dir}`, removalLine(dir, kept));
          continue;
        }
      }
      if (!(await due(dir, newest.id))) {
        down.delete(dir);
        held.delete(dir);
        continue;
      }
      const result = await run("make", ["down"], dir, DOWN_TIMEOUT_MS);
      if (stopped.signal.aborted) return removed;
      if (result.exitCode === 0) {
        // A worktree that stays can get make down again in a later sweep: the line logs once.
        once(`down:${dir}`, `make down in ${dir} (project ${project}): done`);
        const outcome = await removal(dir, async () =>
          (await due(dir, newest.id)) ? removeWorktree(dir, { exec, repo, env, signal: stopped.signal }) : undefined,
        );
        if (outcome?.status === "removed") removed += 1;
        if (stopped.signal.aborted) return removed;
        held.delete(dir);
        if (!outcome) {
          down.delete(dir);
        } else if (outcome.status === "removed") {
          down.set(dir, newest.id);
          logged.delete(`down:${dir}`);
          logged.delete(`remove:${dir}`);
          log(`stacks: ${removalLine(dir, outcome)}`);
        } else {
          down.delete(dir);
          if (holds(outcome)) held.set(dir, newest.id);
          once(`remove:${dir}`, removalLine(dir, outcome));
        }
      } else {
        held.delete(dir);
        once(`down:${dir}`, `make down in ${dir} (project ${project}) exited with ${result.exitCode}: ${tail(result.output.trim(), OUTPUT_TAIL) || "no output"}`);
      }
    }
    return removed;
  }

  async function stopOrphans(kept: Set<string>): Promise<void> {
    const ls = await run("docker", ["compose", "ls", "-a", "--format", "json"], repo, COMPOSE_LS_TIMEOUT_MS);
    if (stopped.signal.aborted) return;
    if (ls.exitCode !== 0) {
      once("ls", `docker compose ls exited with ${ls.exitCode}: ${tail(ls.output.trim(), OUTPUT_TAIL) || "no output"}`);
      return;
    }
    logged.delete("ls");
    for (const { name, dir } of parseComposeLs(ls.output)) {
      if (stopped.signal.aborted) return;
      if (!dir.startsWith(`${root}/`) || existsSync(dir) || kept.has(name)) continue;
      // The cwd has no compose file above it, so compose acts on the containers of the project by its labels.
      const result = await run("docker", ["compose", "-p", name, "down", "-v"], "/", DOWN_TIMEOUT_MS, orphanEnv);
      if (stopped.signal.aborted) return;
      if (result.exitCode === 0) {
        logged.delete(`orphan:${name}`);
        log(`stacks: docker compose -p ${name} down -v: done, ${dir} is gone`);
      } else {
        once(`orphan:${name}`, `docker compose -p ${name} down -v exited with ${result.exitCode}: ${tail(result.output.trim(), OUTPUT_TAIL) || "no output"}`);
      }
    }
  }

  return {
    sweep: () => {
      if (stopped.signal.aborted) return Promise.resolve();
      sweeping ??= sweepOnce()
        .catch((err: unknown) => once("sweep", `the sweep failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (sweeping = undefined));
      return sweeping;
    },
    stop: () => stopped.abort(),
  };
}

// The projects of docker compose ls --format json, with the working directory of each: the directory of its first
// compose file. A project with no compose file is not in the list.
export function parseComposeLs(output: string): { name: string; dir: string }[] {
  const text = output.trim();
  if (text === "") return [];
  const rows = JSON.parse(text) as { Name?: unknown; ConfigFiles?: unknown }[];
  return rows.flatMap((row) => {
    const file = String(row.ConfigFiles ?? "").split(",")[0]?.trim();
    const name = String(row.Name ?? "");
    return file && name ? [{ name, dir: resolve(dirname(file)) }] : [];
  });
}
