import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PutRunStack, PutStacks, Run } from "@watchtower/contract";
import { readMakeTargets, stackMode } from "./makefile.ts";
import { commandEnv, type Exec, parseComposePs, runnerPidOf, spawnExec } from "./ops.ts";
import { masked } from "./run-env.ts";
import { COMPOSE_LS_TIMEOUT_MS, composeProject, envProject, parseComposeLs, realDir } from "./stacks.ts";
import { worktreeOf } from "./worktree.ts";

// The report of the stacks (WT-158, ADR 0010): the runner reads the compose stack of each worktree in .worktrees/ of
// the target repo, and sends it to the newest run of that worktree. So a stack that stays up after its run ends still
// shows. Each pass also sends one snapshot of all the worktree stacks of the host to PUT /stacks (ADR 0032), also of a
// stack with no run. The report only reads Docker: the sweep of ADR 0022 is the only part that stops a stack or removes
// a worktree. A repo with no stack (docs/target-repo.md) gets the snapshot, and no report to a run.
export type StackReportPort = {
  // One pass over the worktrees. An abort of the signal kills the docker command that runs, and sends no more PUT.
  // While leaseGone gives true (no held renew of the lease), the pass sends no PUT: another runner can hold the lease.
  report: (signal: AbortSignal, leaseGone?: () => boolean) => Promise<void>;
};

// The calls of the api that the report needs. runs.listReadable gives the runs newest first.
export type StackReportClient = {
  runs: {
    listReadable: () => Promise<{ runs: Run[]; unreadable: { runId: string | null }[] }>;
    putStack: (runId: string, report: PutRunStack) => Promise<unknown>;
  };
  stacks: { put: (input: PutStacks) => Promise<unknown> };
};

// The most time that docker compose ps gets.
export const PS_TIMEOUT_MS = 30_000;
// The most characters of the error of a report, as the contract allows.
const ERROR_MAX = 500;
export const NO_PROJECT = "the worktree has no compose project";
export const GONE = "the worktree is gone";

// The report of the runner of the cli. When the repo is the checkout of the cli, the .worktrees/ of that checkout holds
// the worktrees of a person: the runner sends no report to a run. It sends only the snapshot, and no stack has a run.
// WATCHTOWER_STACK_CLEANUP and a runner that runs from a worktree do not change the report: it only reads, and it writes
// only to the api of its runner.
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
}): StackReportPort {
  const perRun = realDir(repo) !== realDir(checkout);
  if (!perRun) {
    log(`stacks report: the repo ${repo} is the checkout of the runner: the runner reports no stack to a run, only the snapshot. Set WATCHTOWER_REPO to the target repo.`);
  }
  return createStackReport({ repo, checkout, keep: [repo, checkout], perRun, client, env, log, ...(exec && { exec }) });
}

export function createStackReport({
  repo,
  checkout,
  keep,
  perRun = true,
  client,
  exec = spawnExec,
  env = process.env,
  log = console.error,
}: {
  // The main checkout of the target repo. The report reads the worktrees of <repo>/.worktrees/.
  repo: string;
  // The checkout of the cli. A stack in its .worktrees/ is in the snapshot with no run: it is a worktree of a person.
  checkout?: string;
  // The checkouts whose project the report never reports: the main checkout and the checkout of the stack that the
  // runner uses.
  keep: string[];
  // False when the repo is the checkout of the cli: the report then sends only the snapshot, with no run.
  perRun?: boolean;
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

  type Read = Pick<PutRunStack, "services" | "error">;
  // The reads of docker compose ps of the pass, by project. The report to a run and the snapshot share them, so a pass
  // runs ps once for each project.
  let reads = new Map<string, Promise<Read>>();
  function read(project: string, signal: AbortSignal): Promise<Read> {
    let reading = reads.get(project);
    if (!reading) {
      reading = readPs(project, signal);
      reads.set(project, reading);
    }
    return reading;
  }

  // The services of the project, or the error of docker compose ps.
  async function readPs(project: string, signal: AbortSignal): Promise<Read> {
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
      return { services: null, error: errorOf(`docker compose ps gave no JSON that parses (${err instanceof Error ? err.message : String(err)})`) };
    }
  }

  async function put(run: Run, key: string, report: PutRunStack, signal: AbortSignal): Promise<void> {
    if (signal.aborted || leaseGone()) return;
    try {
      await client.runs.putStack(run.id, report);
      logged.delete(`put:${key}`);
    } catch (err) {
      if (!signal.aborted) once(`put:${key}`, `PUT /runs/${run.id}/stack failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // The projects of docker compose ls -a, or the masked error of ls. A project with no absolute path of a compose file,
  // for example a project from stdin, is not in the list: its directory is not known.
  async function listProjects(signal: AbortSignal): Promise<{ projects: { name: string; dir: string }[] } | { error: string }> {
    const ls = await exec("docker", ["compose", "ls", "-a", "--format", "json"], {
      cwd: "/",
      env: psEnv,
      timeout: COMPOSE_LS_TIMEOUT_MS,
      signal,
      whole: true,
    });
    const output = ls.output.trim();
    if (ls.exitCode === 124) return { error: errorOf(`docker compose ls timed out after ${COMPOSE_LS_TIMEOUT_MS / 1000} s`) };
    if (ls.exitCode !== 0) return { error: errorOf(`docker compose ls exited with ${ls.exitCode}: ${output || "no output"}`) };
    // The output holds stderr too: parseComposeLs reads only its JSON lines, so a warning of Docker is not parsed.
    try {
      return { projects: parseComposeLs(output, { absolute: true }) };
    } catch (err) {
      return { error: errorOf(`docker compose ls gave no JSON that parses (${err instanceof Error ? err.message : String(err)})`) };
    }
  }

  // The leaseGone of the pass that runs.
  let leaseGone: () => boolean = () => false;

  async function report(signal: AbortSignal, gone: () => boolean = () => false): Promise<void> {
    leaseGone = gone;
    reads = new Map();
    // The newest run of each worktree name of <repo>/.worktrees/, and the worktree names of <repo>/.worktrees/. With no
    // report to a run, no stack has a run.
    let newest = new Map<string, Run>();
    let dirs = new Set<string>();
    if (perRun) {
      const runs = await readRuns(signal);
      if (!runs) return;
      newest = runs;
      const names = await readWorktrees(signal);
      if (!names) return;
      dirs = names;
    }
    const kept = new Set(await Promise.all(keep.map(composeProject)));
    if (signal.aborted) return;
    const listed = await listProjects(signal);
    if (signal.aborted) return;
    // Only a repo in stack mode gets a report to a run (docs/target-repo.md). When the Makefile does not read, the pass
    // sends no report to a run. The snapshot does not change.
    let stackRepo = false;
    try {
      stackRepo = stackMode(await readMakeTargets(repo)).mode === "stack";
      logged.delete("makefile");
    } catch (err) {
      if (!signal.aborted) once("makefile", `${err instanceof Error ? err.message : String(err)}: the pass sends no report to a run`);
    }
    if (signal.aborted) return;
    if (perRun && stackRepo) await reportRuns(newest, dirs, kept, signal);
    if (signal.aborted) return;
    await sendSnapshot(listed, newest, dirs, kept, signal);
  }

  // The newest run of each worktree name, or undefined when the runs do not load or a run does not parse: then the pass
  // sends no PUT.
  async function readRuns(signal: AbortSignal): Promise<Map<string, Run> | undefined> {
    let listed: Awaited<ReturnType<StackReportClient["runs"]["listReadable"]>>;
    try {
      listed = await client.runs.listReadable();
      logged.delete("list");
    } catch (err) {
      if (!signal.aborted) once("list", `the runs do not load: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    if (signal.aborted) return undefined;
    const { runs, unreadable } = listed;
    // An unreadable run can be the newest run of a worktree: an older run would get its report. The pass sends no PUT.
    if (unreadable.length > 0) {
      const ids = unreadable.map((u) => u.runId ?? "without an ID").join(", ");
      once("unreadable", `the runs ${ids} do not parse: the runner reports no stack`);
      return undefined;
    }
    logged.delete("unreadable");
    // repo can be a symlink, and the worktree of a run holds the real path: a run matches by the name of its worktree.
    // worktreeOf reads the file system, so it runs once for each path.
    const names = new Map<string, string | undefined>();
    const newest = new Map<string, Run>();
    for (const r of runs) {
      if (r.worktree === null) continue;
      if (!names.has(r.worktree)) names.set(r.worktree, worktreeOf(repo, r.worktree));
      const name = names.get(r.worktree);
      if (name !== undefined && !newest.has(name)) newest.set(name, r);
    }
    return newest;
  }

  // The worktree names of <repo>/.worktrees/, read once in a pass: the report to a run and the snapshot use the same
  // names. No .worktrees/ is no worktree. Another error of the read gives undefined: a worktree that the read does not
  // see would get the report "the worktree is gone", and its stack would have no run in the snapshot. Then the pass
  // sends no PUT.
  async function readWorktrees(signal: AbortSignal): Promise<Set<string> | undefined> {
    let entries: Dirent[] = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!signal.aborted) once("readdir", `${root} does not read: ${err instanceof Error ? err.message : String(err)}: the runner reports no stack`);
        return undefined;
      }
    }
    logged.delete("readdir");
    // A name that starts with a dot is not a worktree of make worktree, for example the trash of the sweep.
    return new Set(entries.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name));
  }

  // The report to the newest run of each worktree. dirs holds the worktree names of <repo>/.worktrees/.
  async function reportRuns(newest: Map<string, Run>, dirs: Set<string>, kept: Set<string>, signal: AbortSignal): Promise<void> {
    for (const [name, run] of newest) {
      if (signal.aborted) return;
      if (dirs.has(name)) await reportWorktree(name, run, kept, signal);
      else if (!name.startsWith(".") && run.stack?.services?.some((s) => s.state === "running")) {
        // The directory is gone, and the last report has a running service: the report says so, once.
        await put(run, name, { project: run.stack.project, services: null, error: GONE, worktreeRunnerPid: null }, signal);
      }
    }
  }

  // The worktree of a project: the name of its worktree in <repo>/.worktrees/ (in: "repo") or in .worktrees/ of the
  // checkout of the cli (in: "checkout"). The working directory can be a subdirectory of the worktree, for example
  // docker/. docker compose gives the path of the up, through a symlink or not: worktreeOf compares real paths. A name
  // that starts with a dot is not a worktree, for example the trash of the sweep. Else undefined.
  function worktreeOfProject(dir: string): { in: "repo" | "checkout"; name: string } | undefined {
    for (let at = dir; at !== dirname(at); at = dirname(at)) {
      const inRepo = worktreeOf(repo, at);
      const name = inRepo ?? (checkout === undefined ? undefined : worktreeOf(checkout, at));
      if (name !== undefined) return name.startsWith(".") ? undefined : { in: inRepo !== undefined ? "repo" : "checkout", name };
    }
    return undefined;
  }

  // One snapshot of all the worktree stacks of the host to PUT /stacks (ADR 0032).
  async function sendSnapshot(
    listed: Awaited<ReturnType<typeof listProjects>>,
    newest: Map<string, Run>,
    dirs: Set<string>,
    kept: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    let snapshot: PutStacks;
    if ("error" in listed) snapshot = { stacks: null, error: listed.error };
    else {
      const stacks: NonNullable<PutStacks["stacks"]> = [];
      for (const { name: project, dir } of listed.projects) {
        if (signal.aborted) return;
        const of = worktreeOfProject(dir);
        if (!of || kept.has(project)) continue;
        // A worktree that is gone has no run, as in the report to a run: both use the same read of .worktrees/.
        const run = of.in === "repo" && dirs.has(of.name) ? newest.get(of.name) : undefined;
        const stack = await read(project, signal);
        if (signal.aborted) return;
        stacks.push({ project, worktree: dir, runId: run?.id ?? null, ...stack });
      }
      snapshot = { stacks, error: null };
    }
    if (signal.aborted || leaseGone()) return;
    try {
      await client.stacks.put(snapshot);
      logged.delete("put:stacks");
    } catch (err) {
      if (!signal.aborted) once("put:stacks", `PUT /stacks failed: ${err instanceof Error ? err.message : String(err)}`);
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
