import type { PutRunStack, Run, RunStack } from "@watchtower/contract";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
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
import { fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, run, TEST_LEASE } from "./fakes.ts";

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "stack-report-"));
  temps.push(dir);
  return dir;
}

// A repo with the project main, and a worktree for each name with the project wt-<name>.
async function repoWith(names: string[]) {
  const repo = await temp();
  await writeFile(join(repo, ".env"), "COMPOSE_PROJECT_NAME=main\n");
  for (const name of names) {
    await mkdir(join(repo, ".worktrees", name), { recursive: true });
    await writeFile(join(repo, ".worktrees", name, ".env"), `COMPOSE_PROJECT_NAME=other\nCOMPOSE_PROJECT_NAME=wt-${name}\n`);
  }
  return repo;
}

const psLine = (project: string) => `docker compose -p ${project} ps --all --format json`;

// A stand-in for docker compose ps. results gives the result of a command line. By default a project has no container.
function fakeExec(results: Record<string, ExecResult> = {}) {
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal }[] = [];
  const exec = vi.fn<Exec>(async (file, args, { cwd, env, timeout, signal }) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd, env, timeout, signal });
    return results[line] ?? { exitCode: 0, output: "" };
  });
  return { exec, calls };
}

function reportWith(repo: string, runs: Run[], exec: Exec, { keep = [repo], env = {} }: { keep?: string[]; env?: NodeJS.ProcessEnv } = {}) {
  const puts: { runId: string; report: PutRunStack }[] = [];
  const client = {
    runs: {
      listReadable: vi.fn<StackReportClient["runs"]["listReadable"]>(async () => ({ runs, unreadable: [] })),
      putStack: vi.fn<StackReportClient["runs"]["putStack"]>(async (runId, report) => {
        puts.push({ runId, report });
      }),
    },
  };
  const log = vi.fn<(m: string) => void>();
  const port = createStackReport({ repo, keep, client, exec, env: { PATH: "/bin", ...env }, log });
  const pass = (signal = new AbortController().signal) => port.report(signal);
  return { port, pass, puts, client, log };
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
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ line: psLine("wt-a"), cwd: "/", timeout: PS_TIMEOUT_MS, signal });
    expect(calls[0]!.env).not.toHaveProperty("COMPOSE_FILE");
    expect(calls[0]!.env).not.toHaveProperty("COMPOSE_PROJECT_NAME");
    expect(calls[0]!.env).not.toHaveProperty("WATCHTOWER_RUN");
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

  it("reports services: null and an error when ps gives no JSON", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: '{"Service": "cut' } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts[0]!.report).toMatchObject({ project: "wt-a", services: null, error: expect.stringMatching(/^docker compose ps gave no JSON/) });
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
    expect(exec).not.toHaveBeenCalled();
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
    expect(exec).not.toHaveBeenCalled();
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
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("reports to a done run of a done watch whose stack is up", async () => {
    const repo = await repoWith(["a"]);
    const { exec } = fakeExec({ [psLine("wt-a")]: { exitCode: 0, output: '[{"Service":"web","State":"running","Health":""}]' } });
    const { pass, puts } = reportWith(repo, [run({ id: "r1", status: "done", worktree: wt(repo, "a") })], exec);
    await pass();
    expect(puts).toEqual([{ runId: "r1", report: { project: "wt-a", services: [{ name: "web", state: "running", health: null }], error: null, worktreeRunnerPid: null } }]);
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
    expect(exec).not.toHaveBeenCalled();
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
    expect(exec).not.toHaveBeenCalled();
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
    expect(exec).not.toHaveBeenCalled();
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

describe("the report of the runner of the cli", () => {
  it("makes no report and logs once when the repo is the checkout of the cli", async () => {
    const repo = await repoWith(["a"]);
    const log = vi.fn();
    const client = { runs: { listReadable: vi.fn(), putStack: vi.fn() } };
    expect(stackReportFromEnv({ repo, checkout: repo, client, log })).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("is the checkout of the runner");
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
    const client = { runs: { listReadable: async () => ({ runs: [run({ id: "r1", worktree: wt(repo, "a") })], unreadable: [] }), putStack } };
    const { exec } = fakeExec();
    const port = stackReportFromEnv({ repo, checkout, client, env: { WATCHTOWER_STACK_CLEANUP: "0" }, exec, log: () => {} });
    expect(port).toBeDefined();
    await port!.report(new AbortController().signal);
    expect(putStack).toHaveBeenCalledWith("r1", { project: "wt-a", services: [], error: null, worktreeRunnerPid: null });
    expect(exec.mock.calls.map(([file, args]) => [file, ...args].join(" "))).toEqual([psLine("wt-a")]);
  });
});

describe("the report in the runner", () => {
  function runnerWith(stacksReport: StackReportPort | undefined, clock: { t: number }) {
    return createRunner({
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
    const exec = vi.fn<Exec>(
      (_file, _args, { signal }) =>
        new Promise((resolve) =>
          signal!.addEventListener("abort", () => {
            aborted = true;
            resolve({ exitCode: 127, output: "The operation was aborted\n" });
          }),
        ),
    );
    const { port, client } = reportWith(repo, [run({ id: "r1", worktree: wt(repo, "a") })], exec);
    const runner = runnerWith(port, { t: 1_000_000 });
    const signal = new AbortController();
    const serving = runner.serve(signal.signal);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    signal.abort();
    await serving;
    await runner.stop();
    expect(aborted).toBe(true);
    expect(client.runs.putStack).not.toHaveBeenCalled();
  });
});
