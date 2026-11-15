import { type PutRunStack, PutStacks, type Run, type RunStack } from "@watchtower/contract";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, type ExecResult, runnerPidOf } from "../src/ops.ts";
import { createRunner } from "../src/runner.ts";
import {
  createStackReport,
  GONE,
  NO_PROJECT,
  PS_TIMEOUT_MS,
  type StackReportClient,
  stackReportFromEnv,
  type StackReportPort,
} from "../src/stack-report.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, run, TEST_LEASE, memoryBundleFs, fakeProcesses } from "./fakes.ts";

const temps: string[] = [];
// The Makefile of a repo in stack mode.
const STACK_MAKEFILE = "worktree:\nup:\ndown:\n";
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "stack-report-"));
  temps.push(dir);
  return dir;
}

// A repo with the project main, and a worktree for each name with the project wt-<name>. makefile: the Makefile of
// the repo, by default the targets of a repo in stack mode. Null: no Makefile.
async function repoWith(names: string[], makefile: string | null = STACK_MAKEFILE) {
  const repo = await temp();
  if (makefile !== null) await writeFile(join(repo, "Makefile"), makefile);
  await writeFile(join(repo, ".env"), "COMPOSE_PROJECT_NAME=main\n");
  for (const name of names) {
    await mkdir(join(repo, ".worktrees", name), { recursive: true });
    await writeFile(join(repo, ".worktrees", name, ".env"), `COMPOSE_PROJECT_NAME=other\nCOMPOSE_PROJECT_NAME=wt-${name}\n`);
  }
  return repo;
}

const psLine = (project: string) => `docker compose -p ${project} ps --all --format json`;
const LS_LINE = "docker compose ls -a --format json";
// The command lines of exec that are not docker compose ls.
const psLines = (exec: { mock: { calls: Parameters<Exec>[] } }) =>
  exec.mock.calls.map(([file, args]) => [file, ...args].join(" ")).filter((l) => l !== LS_LINE);
// The output of docker compose ls for the projects, each with the compose file in its directory.
const lsOutput = (projects: Record<string, string>) =>
  JSON.stringify(Object.entries(projects).map(([Name, dir]) => ({ Name, Status: "running(1)", ConfigFiles: join(dir, "compose.yaml") })));

// A stand-in for docker compose ps. results gives the result of a command line. By default a project has no container.
function fakeExec(results: Record<string, ExecResult> = {}) {
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; whole?: boolean }[] = [];
  const exec = vi.fn<Exec>(async (file, args, { cwd, env, timeout, signal, whole }) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd, env, timeout, signal, whole });
    return results[line] ?? { exitCode: 0, output: "" };
  });
  return { exec, calls };
}

function fakeReportClient(runs: Run[]) {
  const puts: { runId: string; report: PutRunStack }[] = [];
  const snapshots: PutStacks[] = [];
  const client = {
    runs: {
      listReadable: vi.fn<StackReportClient["runs"]["listReadable"]>(async () => ({ runs, unreadable: [] })),
      putStack: vi.fn<StackReportClient["runs"]["putStack"]>(async (runId, report) => {
        puts.push({ runId, report });
      }),
    },
    stacks: {
      // The body goes through the schema of the contract, as the api parses it: a drift of the schema fails the test.
      put: vi.fn<StackReportClient["stacks"]["put"]>(async (input) => {
        snapshots.push(PutStacks.parse(input));
      }),
    },
  };
  return { client, puts, snapshots };
}

function reportWith(
  repo: string,
  runs: Run[],
  exec: Exec,
  { keep = [repo], env = {}, checkout }: { keep?: string[]; env?: NodeJS.ProcessEnv; checkout?: string } = {},
) {
  const { client, puts, snapshots } = fakeReportClient(runs);
  const log = vi.fn<(m: string) => void>();
  const port = createStackReport({ repo, keep, client, exec, env: { PATH: "/bin", ...env }, log, ...(checkout && { checkout }) });
  const pass = (signal = new AbortController().signal, leaseGone?: () => boolean) => port.report(signal, leaseGone);
  return { port, pass, puts, snapshots, client, log };
}

const wt = (repo: string, name: string) => join(repo, ".worktrees", name);

function stack(services: RunStack["services"], project = "wt-a"): RunStack {
  return { project, services, worktreeRunnerPid: null, error: services === null ? "x" : null, reportedAt: "2026-11-01T00:00:00.000Z" };
}

describe("the report of the stacks", () => {
  it("reports each service with its state and its health, read with docker compose ps", async () => {
    const repo = await repoWith(["a"]);
    const rows = [
      { Service: "watchtower-api", State: "running", Health: "healthy" },
      { Service: "watchtower-db", State: "exited", Health: "" },
    ];
    const { exec, calls } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: rows.map((r) => JSON.stringify(r)).join("\n") } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec, {
      env: { COMPOSE_FILE: "compose.yaml", COMPOSE_PROJECT_NAME: "runner", WATCHTOWER_RUN: "1" },
    });
    const signal = new AbortController().signal;
    await pass(signal);
    expect(puts).toEqual([
      {
        runId: "r1",
        report: {
          project: "wt-a",
          services: [
            { name: "watchtower-api", state: "running", health: "healthy" },
            { name: "watchtower-db", state: "exited", health: null },
          ],
          error: null,
          worktreeRunnerPid: null,
        },
      },
    ]);
    expect(calls.map((c) => c.line)).toEqual([LS_LINE, psLine("wt-a")]);
    for (const call of calls) {
      expect(call).toMatchObject({ cwd: "/", timeout: 30_000, signal, whole: true });
      expect(call.env).not.toHaveProperty("COMPOSE_FILE");
      expect(call.env).not.toHaveProperty("COMPOSE_PROJECT_NAME");
      expect(call.env).not.toHaveProperty("WATCHTOWER_RUN");
    }
    expect(PS_TIMEOUT_MS).toBe(30_000);
  });

  it("reports services: [] for a project with no container", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: "\n" } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts.map((p) => p.report)).toEqual([{ project: "wt-a", services: [], error: null, worktreeRunnerPid: null }]);
  });

  it("reports no row of ps that has no service name", async () => {
    const repo = await repoWith(["a"]);
    const output = ['{"State":"running"}', '{"Service":"web","State":"running","Health":""}'].join("\n");
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts.map((p) => p.report.services)).toEqual([[{ name: "web", state: "running", health: null }]]);
  });

  it("reports services: null and the masked first line of the error when ps exits with an error", async () => {
    const repo = await repoWith(["a"]);
    const secret = "ghp_secret";
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 1, output: `error with ${secret}\nsecond line\n` } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec, { env: { GH_TOKEN: secret } });
    await pass();
    expect(puts[0]!.report).toMatchObject({ services: null, error: "docker compose ps exited with 1: error with [redacted]" });
  });

  it("cuts the error of a report to 500 characters", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 1, output: `error ${"x".repeat(600)}\n` } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report.error).toMatch(/^docker compose ps exited with 1: error x+$/);
    expect(puts[0]!.report.error).toHaveLength(500);
  });

  it("reports services: null and an error when ps gives JSON that does not parse", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: '{"Service": "cut' } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report).toMatchObject({ project: "wt-a", services: null, error: expect.stringMatching(/^docker compose ps gave no JSON that parses/) });
    expect(puts[0]!.report.error).not.toContain("\n");
  });

  it("reads the services of ps when a warning of Docker is in the output", async () => {
    const repo = await repoWith(["a"]);
    const output = `WARNING: Error parsing config file (/root/.docker/config.json)\n{"Service":"web","State":"running","Health":""}\n`;
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report).toMatchObject({ services: [{ name: "web", state: "running", health: null }], error: null });
  });

  it("keeps the warning of Docker in the error when ps exits with an error", async () => {
    const repo = await repoWith(["a"]);
    const output = "WARN[0000] Error parsing config file\nno such project\n";
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 1, output } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report).toMatchObject({ services: null, error: "docker compose ps exited with 1: WARN[0000] Error parsing config file" });
  });

  it("reports services: null and an error when ps times out", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 124, output: "partial\ndocker compose ps timed out after 30 s\n" } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report).toEqual({ project: "wt-a", services: null, error: "docker compose ps timed out after 30 s", worktreeRunnerPid: null });
  });

  it("reports the directory name and no project, with no Docker command, for a worktree with no .env or no project in it", async () => {
    const repo = await repoWith([]);
    await mkdir(wt(repo, "a"), { recursive: true });
    await mkdir(wt(repo, "b"), { recursive: true });
    await writeFile(join(wt(repo, "b"), ".env"), "OTHER=1\n");
    const runs = [run({ id: "r1", worktree: wt(repo, "a") }), run({ id: "r2", worktree: wt(repo, "b") })];
    const { exec } = fakeExec();
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(psLines(exec)).toEqual([]);
    expect(puts).toEqual([
      { runId: "r1", report: { project: "a", services: null, error: NO_PROJECT, worktreeRunnerPid: null } },
      { runId: "r2", report: { project: "b", services: null, error: NO_PROJECT, worktreeRunnerPid: null } },
    ]);
  });

  it("reports no worktree that no readable run has, and skips the names that start with a dot", async () => {
    const repo = await repoWith(["a", ".trash"]);
    const { exec } = fakeExec();
    const running = stack([{ name: "web", state: "running", health: null }], "wt-trash");
    const runs = [run({ id: "r1", worktree: "/elsewhere/a" }), run({ id: "r2", worktree: wt(repo, ".trash"), stack: running })];
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(psLines(exec)).toEqual([]);
    expect(puts).toEqual([]);
  });

  it("reports only to the newest run of a worktree", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec();
    // A queued run has no worktree yet: it is not the newest run of a worktree.
    const runs = [run({ id: "queued", worktree: null }), run({ id: "new", worktree: wt(repo, "a") }), run({ id: "old", worktree: wt(repo, "a") })];
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(puts.map((p) => p.runId)).toEqual(["new"]);
    expect(psLines(exec)).toEqual([psLine("wt-a")]);
  });

  it("reports to a done run of a done watch whose stack is up", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: '[{"Service":"web","State":"running","Health":""}]' } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", status: "done", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-a", services: [{ name: "web", state: "running", health: null }], error: null, worktreeRunnerPid: null } }]);
  });

  it("reads the project of the .env as env_of of the Makefile does: export and quotes", async () => {
    const repo = await repoWith(["a", "b"]);
    await writeFile(join(wt(repo, "a"), ".env"), "COMPOSE_PROJECT_NAME=other\nexport COMPOSE_PROJECT_NAME=watchtower-wt-5\n");
    await writeFile(join(wt(repo, "b"), ".env"), 'COMPOSE_PROJECT_NAME="x"\n');
    const { exec } = fakeExec();
    const runs = [run({ id: "r1", worktree: wt(repo, "a") }), run({ id: "r2", worktree: wt(repo, "b") })];
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(psLines(exec).sort()).toEqual([psLine("watchtower-wt-5"), psLine("x")]);
    expect(puts.map((p) => p.report.project).sort()).toEqual(["watchtower-wt-5", "x"]);
  });

  it("reports no worktree with the project of the repo or of the checkout of the cli, and logs it once", async () => {
    const repo = await repoWith(["a", "b"]);
    const checkout = await temp();
    await writeFile(join(checkout, ".env"), "COMPOSE_PROJECT_NAME=runner\n");
    await writeFile(join(wt(repo, "a"), ".env"), "COMPOSE_PROJECT_NAME=main\n");
    await writeFile(join(wt(repo, "b"), ".env"), "COMPOSE_PROJECT_NAME=runner\n");
    const { exec } = fakeExec();
    const runs = [run({ id: "r1", worktree: wt(repo, "a") }), run({ id: "r2", worktree: wt(repo, "b") })];
    const { pass, puts, log } = reportWith(repo, runs, exec, { keep: [repo, checkout] });
    await pass();
    await pass();
    expect(psLines(exec)).toEqual([]);
    expect(puts).toEqual([]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.map(([l]) => l)).toEqual([expect.stringContaining("project main"), expect.stringContaining("project runner")]);
  });

  it("gives no pid when the process of .data/runner.pid started after the mtime of the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-runner-pid-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, ".data", "runner.pid");
    await mkdir(join(dir, ".data"));
    await writeFile(file, `${process.pid}\n`);
    expect(await runnerPidOf(dir)).toBe(process.pid);
    await utimes(file, 0, 0);
    expect(await runnerPidOf(dir)).toBeNull();
  });

  it("gives the pid of a live .data/runner.pid of the worktree, else null", async () => {
    const repo = await repoWith(["a", "b"]);
    await mkdir(join(wt(repo, "a"), ".data"));
    await writeFile(join(wt(repo, "a"), ".data", "runner.pid"), `${process.pid}\n`);
    await mkdir(join(wt(repo, "b"), ".data"));
    await writeFile(join(wt(repo, "b"), ".data", "runner.pid"), "2147483646\n");
    const { exec } = fakeExec();
    const runs = [run({ id: "r1", worktree: wt(repo, "a") }), run({ id: "r2", worktree: wt(repo, "b") })];
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(puts.map((p) => [p.runId, p.report.worktreeRunnerPid])).toEqual([
      ["r1", process.pid],
      ["r2", null],
    ]);
  });

  it("reports a gone worktree whose last report has a running service, with no Docker command", async () => {
    const repo = await repoWith([]);
    const running = stack([{ name: "web", state: "running", health: null }], "wt-gone");
    const { exec } = fakeExec();
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "gone"), stack: running })], exec);
    await pass();
    expect(psLines(exec)).toEqual([]);
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-gone", services: null, error: GONE, worktreeRunnerPid: null } }]);
  });

  it("reports no gone worktree whose run has no report, a report with services: null, or no running service", async () => {
    const repo = await repoWith([]);
    const runs = [
      run({ id: "r1", worktree: wt(repo, "a"), stack: null }),
      run({ id: "r2", worktree: wt(repo, "b"), stack: stack(null) }),
      run({ id: "r3", worktree: wt(repo, "c"), stack: stack([{ name: "web", state: "exited", health: null }]) }),
      run({ id: "r4", worktree: wt(repo, "d"), stack: null }),
      // An older run of d had a running stack: only the newest run counts.
      run({ id: "r5", worktree: wt(repo, "d"), stack: stack([{ name: "web", state: "running", health: null }]) }),
    ];
    const { exec } = fakeExec();
    const { pass, puts } = reportWith(repo, runs, exec);
    await pass();
    expect(psLines(exec)).toEqual([]);
    expect(puts).toEqual([]);
  });

  it("logs a failed PUT once, tries again in the next pass, and logs it again after a PUT that succeeds", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec();
    const { pass, client, log } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    client.runs.putStack.mockRejectedValue(new Error("503"));
    await pass();
    await pass();
    expect(client.runs.putStack).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("PUT /runs/r1/stack failed: 503");
    client.runs.putStack.mockResolvedValueOnce(undefined);
    await pass();
    await pass();
    expect(client.runs.putStack).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]![0]).toContain("PUT /runs/r1/stack failed: 503");
  });

  it("logs a failed listReadable once, and tries again in the next pass", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec();
    const { pass, client, log, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    client.runs.listReadable.mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"));
    await pass();
    await pass();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("the runs do not load: down");
    expect(exec).not.toHaveBeenCalled();
    await pass();
    expect(client.runs.listReadable).toHaveBeenCalledTimes(3);
    expect(puts).toHaveLength(1);
    client.runs.listReadable.mockRejectedValueOnce(new Error("down"));
    await pass();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("sends no PUT and logs once while a run does not parse: it can be the newest run of a worktree", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: '[{"Service":"web","State":"running","Health":""}]' } });
    const { pass, client, log, puts } = reportWith(repo, [], exec);
    const runs = [run({ id: "r1", worktree: wt(repo, "a") })];
    client.runs.listReadable.mockResolvedValue({ runs, unreadable: [{ runId: "r2" }] });
    await pass();
    await pass();
    expect(exec).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("the runs r2 do not parse");
    client.runs.listReadable.mockResolvedValueOnce({ runs, unreadable: [] });
    await pass();
    expect(puts.map((p) => p.runId)).toEqual(["r1"]);
    await pass();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("sends no PUT and logs once when .worktrees/ does not read for another cause than a missing directory", async () => {
    const repo = await repoWith([]);
    // A file, not a directory: readdir fails with ENOTDIR, also for root.
    await writeFile(join(repo, ".worktrees"), "");
    const running = stack([{ name: "web", state: "running", health: null }]);
    const { exec } = fakeExec();
    const { pass, puts, log } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a"), stack: running })], exec);
    await pass();
    await pass();
    expect(puts).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("ENOTDIR");
    await rm(join(repo, ".worktrees"));
    await pass();
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-a", services: null, error: GONE, worktreeRunnerPid: null } }]);
    await writeFile(join(repo, ".worktrees"), "");
    await pass();
    expect(log).toHaveBeenCalledTimes(2);
  });
});

// The contract of a target repo (docs/target-repo.md): only a repo in stack mode gets a report to a run. The snapshot
// does not change.
describe("the report and the targets of the repo", () => {
  it.each([
    ["worktree only", "worktree:\n"],
    ["only up", "worktree:\nup:\n"],
    ["no worktree", "up:\ndown:\n"],
    ["no Makefile", null],
  ])("sends no report to a run, and the same snapshot with the run of the stack, for a repo with %s", async (_name, makefile) => {
    const repo = await repoWith(["a"], makefile);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) } });
    const { pass, puts, snapshots, client } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts).toEqual([]);
    expect(client.runs.putStack).not.toHaveBeenCalled();
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-a", worktree: wt(repo, "a"), runId: "r1", services: [], error: null }], error: null }]);
  });

  it("sends no report to a run when the Makefile does not read, logs it, and sends the snapshot", async () => {
    const repo = await repoWith(["a"], null);
    await mkdir(join(repo, "Makefile"));
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) } });
    const { pass, puts, snapshots, log } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts).toEqual([]);
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-a", worktree: wt(repo, "a"), runId: "r1", services: [], error: null }], error: null }]);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^stacks report: The Makefile of ${repo} does not read: EISDIR`)));
  });

  it("reports to the run for a repo in stack mode", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec();
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-a", services: [], error: null, worktreeRunnerPid: null } }]);
  });
});

describe("the snapshot of the worktree stacks", () => {
  const web = '[{"Service":"web","State":"running","Health":""}]';
  const webService = [{ name: "web", state: "running", health: null }];

  it("holds each project in a worktree of the repo, also in a subdirectory, with the newest run, and runs ps once for each project", async () => {
    const repo = await repoWith(["a", "b", "c"]);
    const output = lsOutput({ "wt-a": wt(repo, "a"), "wt-b": join(wt(repo, "b"), "docker"), "wt-c": wt(repo, "c") });
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output }, [psLine("wt-a")]: { exitCode: 0, output: web } });
    const runs = [run({ id: "new", worktree: wt(repo, "a") }), run({ id: "old", worktree: wt(repo, "a") }), run({ id: "rb", worktree: wt(repo, "b") })];
    const { pass, puts, snapshots } = reportWith(repo, runs, exec);
    await pass();
    expect(puts.map((p) => p.runId)).toEqual(["new", "rb"]);
    expect(snapshots).toEqual([
      {
        stacks: [
          { project: "wt-a", worktree: wt(repo, "a"), runId: "new", services: webService, error: null },
          { project: "wt-b", worktree: join(wt(repo, "b"), "docker"), runId: "rb", services: [], error: null },
          { project: "wt-c", worktree: wt(repo, "c"), runId: null, services: [], error: null },
        ],
        error: null,
      },
    ]);
    expect(psLines(exec)).toEqual([psLine("wt-a"), psLine("wt-b"), psLine("wt-c")]);
  });

  it("holds a project in .worktrees/ of the checkout of the cli with no run", async () => {
    const repo = await repoWith(["mine"]);
    const checkout = await repoWith(["mine"]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-mine": wt(checkout, "mine") }) } });
    // A run in the worktree of the repo with the same name is not the run of the stack of the checkout.
    const { pass, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "mine") })], exec, { checkout });
    await pass();
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-mine", worktree: wt(checkout, "mine"), runId: null, services: [], error: null }], error: null }]);
  });

  it("holds no project of the repo, of the stack of the runner, of a name with a dot, or of another directory", async () => {
    const repo = await repoWith(["a", ".trash"]);
    const checkout = await temp();
    await writeFile(join(checkout, ".env"), "COMPOSE_PROJECT_NAME=runner\n");
    await writeFile(join(wt(repo, "a"), ".env"), "COMPOSE_PROJECT_NAME=runner\n");
    const output = lsOutput({
      main: repo,
      runner: wt(repo, "a"),
      "wt-trash": wt(repo, ".trash"),
      other: "/elsewhere/a",
      "wt-up": join(repo, ".worktrees"),
      "wt-cli": checkout,
    });
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output } });
    const { pass, snapshots } = reportWith(repo, [], exec, { keep: [repo, checkout], checkout });
    await pass();
    expect(snapshots).toEqual([{ stacks: [], error: null }]);
    expect(psLines(exec)).toEqual([]);
  });

  it("holds a listed project whose worktree directory is gone, with its services and no run", async () => {
    const repo = await repoWith([]);
    const running = stack(webService, "wt-gone");
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-gone": wt(repo, "gone") }) }, [psLine("wt-gone")]: { exitCode: 0, output: web } });
    const { pass, puts, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "gone"), stack: running })], exec);
    await pass();
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-gone", services: null, error: GONE, worktreeRunnerPid: null } }]);
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-gone", worktree: wt(repo, "gone"), runId: null, services: webService, error: null }], error: null }]);
  });

  it("holds no project from stdin, also when the runner runs in a worktree", async () => {
    const repo = await repoWith(["a"]);
    const output = JSON.stringify([{ Name: "stdinproj", Status: "running(1)", ConfigFiles: "-" }]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output } });
    const { pass, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    const cwd = process.cwd();
    process.chdir(wt(repo, "a"));
    try {
      await pass();
    } finally {
      process.chdir(cwd);
    }
    expect(snapshots).toEqual([{ stacks: [], error: null }]);
    expect(psLines(exec)).not.toContain(psLine("stdinproj"));
  });

  it("gives services: null and the masked error when ps fails or times out", async () => {
    const repo = await repoWith(["a", "b"]);
    const secret = "ghp_secret";
    const { exec } = fakeExec({
      [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a"), "wt-b": wt(repo, "b") }) },
      [psLine("wt-a")]: { exitCode: 1, output: `error with ${secret}\nsecond line\n` },
      [psLine("wt-b")]: { exitCode: 124, output: "partial\n" },
    });
    const { pass, snapshots } = reportWith(repo, [], exec, { env: { GH_TOKEN: secret } });
    await pass();
    expect(snapshots[0]!.stacks).toEqual([
      { project: "wt-a", worktree: wt(repo, "a"), runId: null, services: null, error: "docker compose ps exited with 1: error with [redacted]" },
      { project: "wt-b", worktree: wt(repo, "b"), runId: null, services: null, error: "docker compose ps timed out after 30 s" },
    ]);
  });

  it.each([
    ["exits with an error", { exitCode: 1, output: "cannot connect ghp_secret\nmore\n" }, "docker compose ls exited with 1: cannot connect [redacted]"],
    ["times out", { exitCode: 124, output: "" }, "docker compose ls timed out after 30 s"],
    ["gives JSON that does not parse", { exitCode: 0, output: '[{"Name": "cut\n' }, expect.stringMatching(/^docker compose ls gave no JSON that parses/)],
    ["gives only a warning of Docker", { exitCode: 0, output: "WARNING: Error parsing config file\n" }, "docker compose ls gave no JSON that parses (no JSON line)"],
  ])("sends { stacks: null, error } when docker compose ls %s, and the report to a run goes on", async (_case, result, error) => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [LS_LINE]: result, [psLine("wt-a")]: { exitCode: 0, output: web } });
    const { pass, puts, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec, { env: { GH_TOKEN: "ghp_secret" } });
    await pass();
    expect(snapshots).toEqual([{ stacks: null, error }]);
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-a", services: webService, error: null, worktreeRunnerPid: null } }]);
  });

  it("sends no snapshot and runs no Docker command while a run does not parse or the runs do not load", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) } });
    const { pass, client, snapshots } = reportWith(repo, [], exec);
    client.runs.listReadable.mockResolvedValueOnce({ runs: [], unreadable: [{ runId: "r2" }] }).mockRejectedValueOnce(new Error("down"));
    await pass();
    await pass();
    expect(exec).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
    await pass();
    expect(snapshots).toHaveLength(1);
  });

  it("sends no snapshot and runs no Docker command when .worktrees/ does not read for another cause than a missing directory", async () => {
    const repo = await repoWith([]);
    await writeFile(join(repo, ".worktrees"), "");
    const { exec } = fakeExec();
    const { pass, puts, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a"), stack: stack(webService) })], exec);
    await pass();
    expect(exec).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
    expect(snapshots).toEqual([]);
  });

  // Root reads a directory with mode 000, so this test needs another user.
  it.skipIf(process.getuid?.() === 0)("sends no snapshot when .worktrees/ has no permission to read, so a live run does not show with no run", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) }, [psLine("wt-a")]: { exitCode: 0, output: web } });
    const { pass, puts, snapshots, log } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await chmod(join(repo, ".worktrees"), 0o000);
    try {
      await pass();
    } finally {
      await chmod(join(repo, ".worktrees"), 0o755);
    }
    expect(puts).toEqual([]);
    expect(snapshots).toEqual([]);
    expect(log.mock.calls[0]![0]).toContain("EACCES");
    await pass();
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-a", worktree: wt(repo, "a"), runId: "r1", services: webService, error: null }], error: null }]);
  });

  it("logs a failed PUT /stacks once, sends it again in the next pass, and logs it again after a PUT that succeeds", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec();
    const { pass, client, log } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    client.stacks.put.mockRejectedValue(new Error("503"));
    await pass();
    await pass();
    expect(client.stacks.put).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toBe("stacks report: PUT /stacks failed: 503");
    client.stacks.put.mockResolvedValueOnce(undefined);
    await pass();
    await pass();
    expect(client.stacks.put).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["before it", (json: string) => `WARNING: Error parsing config file (x)\n${json}\n`],
    ["after it", (json: string) => `${json}\nWARN[0000] Error parsing config file\n`],
    ["before it and after it", (json: string) => `WARNING: Error parsing config file (x)\n  ${json}\nWARN[0000] Error parsing config file\n`],
  ])("reads the JSON of docker compose ls as with no warning, with a warning of Docker %s", async (_case, outputOf) => {
    const repo = await repoWith(["a"]);
    const json = lsOutput({ "wt-a": wt(repo, "a") });
    const snapshot = async (output: string) => {
      const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output } });
      const { pass, snapshots } = reportWith(repo, [], exec);
      await pass();
      return snapshots;
    };
    const plain = await snapshot(json);
    expect(plain).toEqual([{ stacks: [{ project: "wt-a", worktree: wt(repo, "a"), runId: null, services: [], error: null }], error: null }]);
    expect(await snapshot(outputOf(json))).toEqual(plain);
  });

  it("keeps the warning of Docker in the error when docker compose ls exits with an error", async () => {
    const repo = await repoWith(["a"]);
    const output = "WARNING: Error parsing config file (x)\ncannot connect\n";
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 1, output } });
    const { pass, snapshots } = reportWith(repo, [], exec);
    await pass();
    expect(snapshots).toEqual([{ stacks: null, error: "docker compose ls exited with 1: WARNING: Error parsing config file (x)" }]);
  });

  it("reads ps again in each pass: the report and the snapshot get the new state", async () => {
    const repo = await repoWith(["a"]);
    const ps = { exitCode: 0, output: '[{"Service":"web","State":"running","Health":""}]' };
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) }, [psLine("wt-a")]: ps });
    const { pass, puts, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    ps.output = '[{"Service":"web","State":"exited","Health":""}]';
    await pass();
    expect(puts.map((p) => [p.runId, p.report.services?.[0]?.state])).toEqual([
      ["r1", "running"],
      ["r1", "exited"],
    ]);
    expect(snapshots.map((s) => [s.stacks?.[0]?.runId, s.stacks?.[0]?.services?.[0]?.state])).toEqual([
      ["r1", "running"],
      ["r1", "exited"],
    ]);
    expect(psLines(exec)).toEqual([psLine("wt-a"), psLine("wt-a")]);
  });

  it("runs no more command and sends no PUT after an abort during docker compose ls", async () => {
    const repo = await repoWith(["a"]);
    const control = new AbortController();
    const exec = vi.fn<Exec>(async () => {
      control.abort();
      return { exitCode: 127, output: "The operation was aborted\n" };
    });
    const { pass, client } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass(control.signal);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(client.runs.putStack).not.toHaveBeenCalled();
    expect(client.stacks.put).not.toHaveBeenCalled();
  });

  it("runs no more command and sends no PUT /stacks after an abort during a ps of the snapshot", async () => {
    const repo = await repoWith(["a", "b"]);
    const control = new AbortController();
    const exec = vi.fn<Exec>(async (_file, args) => {
      if (args[1] === "ls") return { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a"), "wt-b": wt(repo, "b") }) };
      control.abort();
      return { exitCode: 127, output: "The operation was aborted\n" };
    });
    const { pass, client } = reportWith(repo, [], exec);
    await pass(control.signal);
    expect(psLines(exec)).toEqual([psLine("wt-a")]);
    expect(client.stacks.put).not.toHaveBeenCalled();
  });

  it("sends no PUT of a pass that settles in a lapse of the lease, and reports in the next pass after it", async () => {
    const repo = await repoWith(["a"]);
    let gone = false;
    const ps = { exitCode: 0, output: '[{"Service":"web","State":"running","Health":""}]' };
    const exec = vi.fn<Exec>(async (_file, args) => {
      if (args[1] === "ls") return { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) };
      // The lease lapses during the read of docker compose ps.
      gone = true;
      return ps;
    });
    const { pass, client, puts, snapshots } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass(undefined, () => gone);
    expect(client.runs.putStack).not.toHaveBeenCalled();
    expect(client.stacks.put).not.toHaveBeenCalled();
    exec.mockImplementation(async (_file, args) => (args[1] === "ls" ? { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) } : ps));
    gone = false;
    await pass(undefined, () => gone);
    expect(puts.map((p) => p.runId)).toEqual(["r1"]);
    expect(snapshots).toHaveLength(1);
  });
});

describe("the report of the runner of the cli", () => {
  it("sends only the snapshot, with no run, and logs once when the repo is the checkout of the cli", async () => {
    const repo = await repoWith(["a"]);
    const log = vi.fn();
    const { client, puts, snapshots } = fakeReportClient([run({ id: "r1", worktree: wt(repo, "a") })]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ main: repo, "wt-a": wt(repo, "a") }) } });
    const port = stackReportFromEnv({ repo, checkout: repo, client, exec, log });
    await port.report(new AbortController().signal);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("is the checkout of the runner");
    expect(client.runs.listReadable).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-a", worktree: wt(repo, "a"), runId: null, services: [], error: null }], error: null }]);
  });

  it("puts a stack in .worktrees/ of the checkout of the cli in the snapshot, with no run", async () => {
    const repo = await repoWith(["mine"]);
    const checkout = await repoWith(["mine"]);
    const { client, snapshots } = fakeReportClient([run({ id: "r1", worktree: wt(repo, "mine") })]);
    const { exec } = fakeExec({ [LS_LINE]: { exitCode: 0, output: lsOutput({ "wt-mine": wt(checkout, "mine") }) } });
    const port = stackReportFromEnv({ repo, checkout, client, exec, log: () => {} });
    await port.report(new AbortController().signal);
    expect(snapshots).toEqual([{ stacks: [{ project: "wt-mine", worktree: wt(checkout, "mine"), runId: null, services: [], error: null }], error: null }]);
  });

  it("reports with WATCHTOWER_STACK_CLEANUP=0, and from a runner that runs from a worktree", async () => {
    const repo = await repoWith(["a"]);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
    const primary = await temp();
    git(primary, "init", "-q");
    git(primary, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
    const checkout = join(await temp(), "wt");
    git(primary, "worktree", "add", "-q", checkout);
    const putStack = vi.fn(async () => {});
    const client = {
      runs: { listReadable: async () => ({ runs: [run({ id: "r1", worktree: wt(repo, "a") })], unreadable: [] }), putStack },
      stacks: { put: vi.fn(async () => {}) },
    };
    const { exec } = fakeExec();
    const port = stackReportFromEnv({ repo, checkout, client, env: { WATCHTOWER_STACK_CLEANUP: "0" }, exec, log: () => {} });
    await port.report(new AbortController().signal);
    expect(putStack).toHaveBeenCalledWith("r1", { project: "wt-a", services: [], error: null, worktreeRunnerPid: null });
    expect(exec.mock.calls.map(([file, args]) => [file, ...args].join(" "))).toEqual([LS_LINE, psLine("wt-a")]);
  });
});

describe("the report in the runner", () => {
  function runnerWith(stacksReport: StackReportPort | undefined, clock: { t: number }) {
    return createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      client: fakeClient().client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      ...(stacksReport && { stacksReport }),
      pollMs: 1_000,
      now: () => clock.t,
      log: () => {},
      lease: TEST_LEASE,
    });
  }

  it("reports on the first tick, then at most once in 30 seconds", async () => {
    const report = vi.fn(async () => {});
    const clock = { t: 1_000_000 };
    const runner = runnerWith({ report }, clock);
    const serveFor = async (ms: number) => {
      const signal = new AbortController();
      const serving = runner.serve(signal.signal);
      await new Promise((r) => setTimeout(r, ms));
      signal.abort();
      await serving;
    };
    await serveFor(50);
    expect(report).toHaveBeenCalledTimes(1);
    clock.t += 20_000;
    await serveFor(50);
    expect(report).toHaveBeenCalledTimes(1);
    clock.t += 10_000;
    await serveFor(50);
    expect(report).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  it("kills the ps and sends no PUT when the runner stops during a pass", async () => {
    const repo = await repoWith(["a"]);
    let aborted = false;
    const exec = vi.fn<Exec>(async (_file, args, { signal }) => {
      if (args[1] === "ls") return { exitCode: 0, output: lsOutput({ "wt-a": wt(repo, "a") }) };
      return new Promise((resolve) =>
        signal!.addEventListener("abort", () => {
          aborted = true;
          resolve({ exitCode: 127, output: "The operation was aborted\n" });
        }),
      );
    });
    const { port, client } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    const runner = runnerWith(port, { t: 1_000_000 });
    const signal = new AbortController();
    const serving = runner.serve(signal.signal);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
    signal.abort();
    await serving;
    await runner.stop();
    expect(aborted).toBe(true);
    expect(exec.mock.calls.map(([file, args]) => [file, ...args].join(" "))).toEqual([LS_LINE, psLine("wt-a")]);
    expect(client.runs.putStack).not.toHaveBeenCalled();
    expect(client.stacks.put).not.toHaveBeenCalled();
  });
});
