import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PutRunStack, Run } from "@watchtower/contract";
import { commandEnv, type Exec, parseComposePs, runnerPidOf, spawnExec } from "./ops.ts";
import { masked } from "./run-env.ts";
import { composeProject, envProject, realDir } from "./stacks.ts";
import { worktreeOf } from "./worktree.ts";

// The report of the stacks (WT-158, ADR 0010): the runner reads the compose stack of each worktree in .worktrees/ of
// the target repo, and sends it to the newest run of that worktree. So a stack that stays up after its run ends still
// shows. The report only reads Docker: the sweep of ADR 0022 is the only part that stops a stack or removes a worktree.
export type StackReportPort = {
  // One pass over the worktrees. An abort of the signal kills the docker compose ps that runs, and sends no more PUT.
  report: (signal: AbortSignal) => Promise<void>;
};

// The calls of the api that the report needs. runs.listReadable gives the runs newest first.
export type StackReportClient = {
  runs: {
    listReadable: () => Promise<{ runs: Run[]; unreadable: { runId: string | null }[] }>;
    putStack: (runId: string, report: PutRunStack) => Promise<unknown>;
  };
};

// The most time that docker compose ps gets.
export const PS_TIMEOUT_MS = 30_000;
// The most characters of the error of a report, as the contract allows.
const ERROR_MAX = 500;
export const NO_PROJECT = "the worktree has no compose project";
export const GONE = "the worktree is gone";

// The report of the runner of the cli, or undefined when the repo is the checkout of the cli: the .worktrees/ of that
// checkout holds the worktrees of a person, so the runner does not report them. WATCHTOWER_STACK_CLEANUP and a runner
// that runs from a worktree do not change the report: it only reads, and it writes only to the api of its runner.
export function stackReportFromEnv({
  repo,
  checkout,
  client,
  env = process.env,
  exec,
  log = console.error,
}: {
  repo: string;
  // The checkout of the cli. The report never reports its stack, whose api the runner uses.
  checkout: string;
  client: StackReportClient;
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  log?: (message: string) => void;
}): StackReportPort | undefined {
  if (realDir(repo) === realDir(checkout)) {
    log(`stacks report: the repo ${repo} is the checkout of the runner: the runner reports no stack. Set WATCHTOWER_REPO to the target repo.`);
    return undefined;
  }
  return createStackReport({ repo, keep: [repo, checkout], client, env, log, ...(exec && { exec }) });
}

export function createStackReport({
  repo,
  keep,
  client,
  exec = spawnExec,
  env = process.env,
  log = console.error,
}: {
  // The main checkout of the target repo. The report reads the worktrees of <repo>/.worktrees/.
  repo: string;
  // The checkouts whose project the report never reports: the main checkout and the checkout of the stack that the
  // runner uses.
  keep: string[];
  client: StackReportClient;
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}): StackReportPort {
  const root = resolve(repo, ".worktrees");
  // The env of ps has no compose file and no project of the shell: -p names the project.
  const psEnv = commandEnv(env);
  delete psEnv.COMPOSE_FILE;
  delete psEnv.COMPOSE_PROJECT_NAME;
  // Each line logs once, by its key. A new line of the same key logs again.
  const logged = new Map<string, string>();

  function once(key: string, line: string): void {
    if (logged.get(key) === line) return;
    logged.set(key, line);
    log(`stacks report: ${line}`);
  }

  // The error of a report: masked, its first line, at most ERROR_MAX characters.
  const errorOf = (text: string) => masked(text, env).split("\n")[0]!.slice(0, ERROR_MAX);

  // The services of the project, or the error of docker compose ps.
  async function read(project: string, signal: AbortSignal): Promise<Pick<PutRunStack, "services" | "error">> {
    const ps = await exec("docker", ["compose", "-p", project, "ps", "--all", "--format", "json"], {
      cwd: "/",
      env: psEnv,
      timeout: PS_TIMEOUT_MS,
      signal,
      whole: true,
    });
    const output = ps.output.trim();
    if (ps.exitCode === 124) return { services: null, error: errorOf(`docker compose ps timed out after ${PS_TIMEOUT_MS / 1000} s`) };
    if (ps.exitCode !== 0) return { services: null, error: errorOf(`docker compose ps exited with ${ps.exitCode}: ${output || "no output"}`) };
    try {
      // A row with no service name is not a service of the contract.
      return { services: parseComposePs(output).filter((s) => s.name !== ""), error: null };
    } catch (err) {
      return { services: null, error: errorOf(`docker compose ps gave no JSON (${err instanceof Error ? err.message : String(err)})`) };
    }
  }

  async function put(run: Run, key: string, report: PutRunStack, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    try {
      await client.runs.putStack(run.id, report);
      logged.delete(`put:${key}`);
    } catch (err) {
      if (!signal.aborted) once(`put:${key}`, `PUT /runs/${run.id}/stack failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function report(signal: AbortSignal): Promise<void> {
    let listed: Awaited<ReturnType<StackReportClient["runs"]["listReadable"]>>;
    try {
      listed = await client.runs.listReadable();
      logged.delete("list");
    } catch (err) {
      if (!signal.aborted) once("list", `the runs do not load: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (signal.aborted) return;
    const { runs, unreadable } = listed;
    // An unreadable run can be the newest run of a worktree: an older run would get its report. The pass sends no PUT.
    if (unreadable.length > 0) {
      const ids = unreadable.map((u) => u.runId ?? "without an ID").join(", ");
      once("unreadable", `the runs ${ids} do not parse: the runner reports no stack`);
      return;
    }
    logged.delete("unreadable");
    const kept = new Set(await Promise.all(keep.map(composeProject)));
    // No .worktrees/ is no worktree. Another error of the read is not: a worktree that the read does not see would get
    // the report "the worktree is gone". The pass sends no PUT.
    let entries: Dirent[] = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!signal.aborted) once("readdir", `${root} does not read: ${err instanceof Error ? err.message : String(err)}: the runner reports no stack`);
        return;
      }
    }
    logged.delete("readdir");
    // A name that starts with a dot is not a worktree of make worktree, for example the trash of the sweep.
    const dirs = new Set(entries.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name));
    // The newest run of each worktree name. repo can be a symlink, and the worktree of a run holds the real path: a run
    // matches by the name of its worktree. worktreeOf reads the file system, so it runs once for each path.
    const names = new Map<string, string | undefined>();
    const newest = new Map<string, Run>();
    for (const r of runs) {
      if (r.worktree === null) continue;
      if (!names.has(r.worktree)) names.set(r.worktree, worktreeOf(repo, r.worktree));
      const name = names.get(r.worktree);
      if (name !== undefined && !newest.has(name)) newest.set(name, r);
    }
    for (const [name, run] of newest) {
      if (signal.aborted) return;
      if (dirs.has(name)) await reportWorktree(name, run, kept, signal);
      else if (!name.startsWith(".") && run.stack?.services?.some((s) => s.state === "running")) {
        // The directory is gone, and the last report has a running service: the report says so, once.
        await put(run, name, { project: run.stack.project, services: null, error: GONE, worktreeRunnerPid: null }, signal);
      }
    }
  }

  async function reportWorktree(name: string, run: Run, kept: Set<string>, signal: AbortSignal): Promise<void> {
    const dir = join(root, name);
    const project = await envProject(dir);
    const worktreeRunnerPid = await runnerPidOf(dir);
    if (project === null) {
      await put(run, name, { project: name, services: null, error: NO_PROJECT, worktreeRunnerPid }, signal);
      return;
    }
    if (kept.has(project)) {
      once(`kept:${name}`, `${dir} has the project ${project} of the main checkout or of the stack of the runner: the runner does not report it`);
      return;
    }
    const stack = await read(project, signal);
    if (signal.aborted) return;
    await put(run, name, { project, ...stack, worktreeRunnerPid }, signal);
  }

  return { report };
}
