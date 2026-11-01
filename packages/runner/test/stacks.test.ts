import type { Run, Watch } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec, ExecResult } from "../src/ops.ts";
import { createRunner } from "../src/runner.ts";
import {
  COMPOSE_LS_TIMEOUT_MS,
  createStackSweep,
  DOWN_TIMEOUT_MS,
  parseComposeLs,
  stackCleanupOn,
  type StackSweepPort,
} from "../src/stacks.ts";
import type { Removal } from "../src/worktree.ts";
import { TRASH } from "../src/worktree-removal.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, run, TEST_LEASE, watchWithRuns } from "./fakes.ts";

const OK: ExecResult = { exitCode: 0, output: "" };
const UNPUSHED = "git rev-list --count HEAD --not --remotes=origin";
const TOP = "git rev-parse --show-toplevel --absolute-git-dir";
const STATUS = "git status --porcelain --untracked-files=all --ignore-submodules=none";

// A repo with a Makefile and a worktree for each name, each with its own compose project.
async function repoWith(names: string[], { down = true, mainProject = "main" } = {}) {
  const repo = await mkdtemp(join(tmpdir(), "stacks-"));
  await writeFile(join(repo, "Makefile"), `up:\n\techo up\n${down ? "down:\n\techo down\n" : ""}`);
  await writeFile(join(repo, ".env"), `COMPOSE_PROJECT_NAME=${mainProject}\n`);
  for (const name of names) {
    await mkdir(join(repo, ".worktrees", name), { recursive: true });
    await writeFile(join(repo, ".worktrees", name, ".env"), `COMPOSE_PROJECT_NAME=wt-${name}\n`);
  }
  return repo;
}

// A stand-in for the commands. It records each command with its cwd, env and timeout. results gives the result of a
// command line, ls the projects of docker compose ls. By default each worktree is clean and has no commit that is not
// pushed, so the sweep removes it after make down. on runs before the result of each command.
function fakeExec(results: Record<string, ExecResult> = {}, ls: unknown[] = [], on: (line: string, cwd: string) => void = () => {}) {
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv; timeout?: number }[] = [];
  const exec = vi.fn<Exec>(async (file, args, { cwd, env, timeout }) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd, env, timeout });
    on(line, cwd);
    if (line === "docker compose ls -a --format json") return results[line] ?? { exitCode: 0, output: JSON.stringify(ls) };
    if (line === UNPUSHED) return results[line] ?? { exitCode: 0, output: "0\n" };
    if (line === TOP) return results[line] ?? { exitCode: 0, output: `${cwd}\n${cwd}/.git\n` };
    // The delete of the trash deletes it, as rm -rf does.
    if (file === "rm" && !results[line]) rmSync(args.at(-1)!, { recursive: true, force: true });
    return results[line] ?? OK;
  });
  return { exec, calls, lines: () => calls.map((c) => `${c.line} @ ${c.cwd}`) };
}

function watch(id: string, doneAt: string | null): Watch {
  const { runs: _, suggestions: __, messageWaits: ___, answerWaits: ____, latestRunUnstarted: _____, draftWaitRunId: ______, issueStatus: _______, ...w } =
    watchWithRuns({ id, doneAt });
  return w;
}

function sweepWith(repo: string, runs: Run[], watches: Watch[], exec: Exec, keep: string[] = [repo], exclusive?: Removal) {
  const client = { runs: { list: vi.fn(async () => [...runs]) }, watches: { list: vi.fn(async () => [...watches]) } };
  const log = vi.fn<(m: string) => void>();
  const sweep = createStackSweep({ repo, keep, client, exec, env: { PATH: "/bin", WATCHTOWER_RUN: "1" }, log, ...(exclusive && { exclusive }) });
  return { sweep, log, client };
}

const DONE = "2026-11-01T00:00:00.000Z";

describe("createStackSweep", () => {
  it("runs make down in a worktree whose newest run is in a done watch, with no WATCHTOWER_RUN and a timeout", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, calls } = fakeExec();
    const runs = [run({ id: "r2", watchId: "w2", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status: "failed", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", null), watch("w2", DONE)], exec);
    await sweep.sweep();
    const down = calls.find((c) => c.line === "make down")!;
    expect(down).toMatchObject({ cwd: dir, timeout: DOWN_TIMEOUT_MS });
    expect(down.env.WATCHTOWER_RUN).toBeUndefined();
    expect(calls.find((c) => c.line.startsWith("docker compose ls"))?.timeout).toBe(COMPOSE_LS_TIMEOUT_MS);
    expect(log.mock.calls).toEqual([[`stacks: make down in ${dir} (project wt-wt-1): done`], [`stacks: remove ${dir}: done`]]);
  });

  it("does nothing when the watch of the newest run is open", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, lines } = fakeExec();
    const runs = [run({ id: "r2", watchId: "w2", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE), watch("w2", null)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["queued", "running"] as const)("does nothing when a run of the worktree is %s", async (status) => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, lines } = fakeExec();
    const runs = [run({ id: "r2", watchId: "w1", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status, worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`]);
  });

  // The user reopens the watch of wt-2 while the sweep runs make down in wt-1, or in wt-2: the watch is open again, and
  // has a new run.
  it.each([
    ["wt-1", "queued", "the new run is queued"],
    ["wt-1", "running", "the new run is claimed and has no worktree yet"],
    ["wt-2", "queued", "the user reopens it during its own make down"],
  ] as const)("does not stop or remove a worktree whose watch the user reopens during the sweep: %s, %s (%s)", async (during, status, _) => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const [a, b] = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n)) as [string, string];
    const runs = [
      run({ id: "rb", watchId: "w2", issue: "WT-2", status: "done", worktree: b }),
      run({ id: "ra", watchId: "w1", issue: "WT-1", status: "done", worktree: a }),
    ];
    const watches = [watch("w1", DONE), watch("w2", DONE)];
    const { exec, lines } = fakeExec({}, [], (line, cwd) => {
      if (line !== "make down" || cwd !== join(repo, ".worktrees", during) || watches[1]!.doneAt === null) return;
      watches[1] = watch("w2", null);
      runs.unshift(run({ id: "rb2", watchId: "w2", issue: "WT-2", status, worktree: status === "queued" ? b : null }));
    });
    const { sweep } = sweepWith(repo, runs, watches, exec);
    await sweep.sweep();
    expect(existsSync(a)).toBe(false);
    expect(lines().filter((l) => l.endsWith(`@ ${b}`) && l !== `make down @ ${b}`)).toEqual([]);
    expect(existsSync(b)).toBe(true);
    if (during === "wt-1") expect(lines()).not.toContain(`make down @ ${b}`);
  });

  it("does not stop a worktree when a claimed run on its issue has no worktree yet, in a watch that is not done", async () => {
    const repo = await repoWith(["wt-2"]);
    const dir = join(repo, ".worktrees", "wt-2");
    const runs = [
      run({ id: "r3", watchId: "w3", issue: "WT-2", status: "running", worktree: null }),
      run({ id: "r1", watchId: "w1", issue: "WT-2", status: "done", worktree: dir }),
    ];
    const { exec, lines } = fakeExec();
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE), watch("w3", null)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`]);
  });

  it("checks the runs again and removes the worktree in the queue of make worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    let inside = false;
    const exclusive: Removal = async (_path, fn) => {
      inside = true;
      try {
        return await fn();
      } finally {
        inside = false;
      }
    };
    const insideAt: Record<string, boolean> = {};
    const { exec } = fakeExec({}, [], (line) => (insideAt[line] = inside));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, client } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], exclusive);
    const reads: boolean[] = [];
    client.runs.list.mockImplementation(async () => (reads.push(inside), [...runs]));
    await sweep.sweep();
    expect(insideAt).toMatchObject({ "make down": false, [TOP]: true, [STATUS]: true, [UNPUSHED]: true });
    expect(existsSync(dir)).toBe(false);
    expect(reads).toEqual([false, false, true]);
  });

  it("does nothing for a directory that no run has as its worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const { exec, lines } = fakeExec();
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: join(repo, ".worktrees", "wt-2") })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`]);
  });

  it("does nothing, and logs it once, when the repo has no down target", async () => {
    const repo = await repoWith(["wt-1", "wt-2"], { down: false });
    const runs = ["wt-1", "wt-2"].map((n) => run({ id: n, watchId: "w1", status: "done", worktree: join(repo, ".worktrees", n) }));
    const { exec, lines } = fakeExec();
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(lines()).not.toContain(expect.stringContaining("make down"));
    expect(log.mock.calls).toEqual([[`stacks: ${repo} has no down target in its Makefile: the sweep stops no stack of its worktrees`]]);
  });

  it("does nothing, and logs it once, for the project of the main checkout or of the stack of the runner", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const runner = await repoWith([], { mainProject: "wt-wt-2" });
    await writeFile(join(repo, ".worktrees", "wt-1", ".env"), "COMPOSE_PROJECT_NAME=main\n");
    const runs = ["wt-1", "wt-2"].map((n) => run({ id: n, watchId: "w1", status: "done", worktree: join(repo, ".worktrees", n) }));
    const { exec, lines } = fakeExec();
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo, runner]);
    await sweep.sweep();
    await sweep.sweep();
    expect(lines()).not.toContain(expect.stringContaining("make down"));
    expect(log.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining(`${join(repo, ".worktrees", "wt-1")} has the project main`),
      expect.stringContaining(`${join(repo, ".worktrees", "wt-2")} has the project wt-wt-2`),
    ]);
  });

  it("runs make down on a stack that is already down, once until a new run of the worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, calls } = fakeExec({ "make down": { exitCode: 0, output: "" } });
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(1);
    // The new run makes the worktree again.
    runs.unshift(run({ id: "r2", watchId: "w1", status: "done", worktree: dir }));
    await mkdir(dir);
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(4);
  });

  it("logs a failed make down once with the tail of the output, and tries again on the next sweep", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { "make down": { exitCode: 124, output: `${"x".repeat(2000)}make down timed out after 120 s\n` } };
    const { exec, calls } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]![0];
    expect(line).toContain(`make down in ${dir} (project wt-wt-1) exited with 124: …`);
    expect(line).toContain("make down timed out after 120 s");
    expect(line.length).toBeLessThan(800);
    delete results["make down"];
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(3);
    expect(log.mock.calls.slice(-2)).toEqual([[`stacks: make down in ${dir} (project wt-wt-1): done`], [`stacks: remove ${dir}: done`]]);
  });

  it("removes each worktree after a make down that exits 0, then runs git worktree prune once", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const dirs = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n));
    const { exec, calls, lines } = fakeExec();
    const runs = dirs.map((dir, i) => run({ id: `r${i}`, watchId: "w1", status: "done", worktree: dir }));
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([
      ...dirs.flatMap((dir) => [
        `make down @ ${dir}`,
        `${TOP} @ ${dir}`,
        `${STATUS} @ ${dir}`,
        `${UNPUSHED} @ ${dir}`,
      ]),
      `git worktree prune @ ${repo}`,
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
      `docker compose ls -a --format json @ ${repo}`,
    ]);
    for (const c of calls.filter((c) => c.line.startsWith("git"))) {
      expect(c.env.WATCHTOWER_RUN).toBeUndefined();
      expect(c.timeout).toBeGreaterThan(0);
    }
  });

  it("keeps the worktree when make down fails in this sweep, and tries again on the next sweep", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { "make down": { exitCode: 2, output: "boom\n" } };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("git"))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    delete results["make down"];
    await sweep.sweep();
    expect(existsSync(dir)).toBe(false);
  });

  it.each([
    ["a change to a tracked file", { [STATUS]: { exitCode: 0, output: " M README.md\n" } }, "it has 1 changed or untracked files (README.md)"],
    ["an untracked file that is not ignored", { [STATUS]: { exitCode: 0, output: "?? notes.md\n" } }, "it has 1 changed or untracked files (notes.md)"],
    ["commits on no branch of origin", { [UNPUSHED]: { exitCode: 0, output: "3\n" } }, "3 commits of its HEAD are on no branch of origin"],
  ])("keeps a worktree with %s, logs the reason once, and runs only the checks on the next sweep", async (_, results, reason) => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    // One make down: a stack that a person starts in the worktree runs on.
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(1);
    expect(lines().filter((l) => l.startsWith(STATUS))).toHaveLength(2);
    expect(lines().filter((l) => l.startsWith("git worktree") || l.startsWith("rm"))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(log.mock.calls).toEqual([[`stacks: make down in ${dir} (project wt-wt-1): done`], [`stacks: ${dir} stays: ${reason}`]]);
    // The work is pushed: the sweep runs make down, and the removal checks again and removes the worktree.
    for (const line of Object.keys(results)) delete results[line as keyof typeof results];
    await sweep.sweep();
    expect(lines().slice(-10)).toEqual([
      `${TOP} @ ${dir}`,
      `${STATUS} @ ${dir}`,
      `${UNPUSHED} @ ${dir}`,
      `make down @ ${dir}`,
      `${TOP} @ ${dir}`,
      `${STATUS} @ ${dir}`,
      `${UNPUSHED} @ ${dir}`,
      `git worktree prune @ ${repo}`,
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
      `docker compose ls -a --format json @ ${repo}`,
    ]);
    expect(existsSync(dir)).toBe(false);
    expect(log.mock.calls.at(-1)).toEqual([`stacks: remove ${dir}: done`]);
  });

  it.each([
    ["locked", "it is a locked git worktree. Unlock it with git worktree unlock"],
    ["not-a-worktree", "it is not a git worktree, git in it finds /repo. Remove it by hand"],
  ])("a %s worktree gets one make down, and only the checks on the next sweep", async (reason, line) => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = {};
    if (reason === "locked") await mkdir(join(dir, ".git", "locked"), { recursive: true });
    else results[TOP] = { exitCode: 0, output: "/repo\n/repo/.git\n" };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(1);
    expect(lines().filter((l) => l.startsWith(TOP))).toHaveLength(2);
    expect(existsSync(dir)).toBe(true);
    expect(log.mock.calls).toEqual([[`stacks: make down in ${dir} (project wt-wt-1): done`], [`stacks: ${dir} stays: ${line}`]]);
  });

  it("runs make down and the checks again on the next sweep after a check fails", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { [STATUS]: { exitCode: 0, output: "?? notes.md\n" } };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    results[STATUS] = { exitCode: 128, output: "fatal: bad config\n" };
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(1);
    results[STATUS] = { exitCode: 0, output: "?? notes.md\n" };
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(2);
  });

  it("logs a failed rename to the trash once, keeps the worktree, and tries again on the next sweep", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    // A file in the place of the trash directory: the mkdir of the trash fails, and the worktree stays. The sweep reads
    // the file as the trash of a sweep that stopped, and its rm -rf here leaves the file.
    await writeFile(join(repo, TRASH), "");
    const rmLine = `rm -rf -- ${join(repo, TRASH)}`;
    const results: Record<string, ExecResult> = { [rmLine]: OK };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(existsSync(join(dir, ".env"))).toBe(true);
    const failed = log.mock.calls.filter(([m]) => m.startsWith(`stacks: rename ${dir} to `));
    expect(failed).toHaveLength(1);
    expect(failed[0]![0]).toMatch(/failed: .*EEXIST.*\. The next sweep tries again$/);
    expect(lines().filter((l) => l.startsWith(UNPUSHED))).toHaveLength(2);
    await rm(join(repo, TRASH));
    delete results[rmLine];
    await sweep.sweep();
    expect(existsSync(dir)).toBe(false);
    expect(log.mock.calls.at(-1)).toEqual([`stacks: remove ${dir}: done`]);
  });

  it("deletes the trash of a sweep that stopped, and prunes, at the start of the next sweep", async () => {
    const repo = await repoWith([]);
    // A sweep moved wt-1 to the trash and stopped before its prune and the delete of the trash.
    await mkdir(join(repo, TRASH, "wt-1-1", "node_modules"), { recursive: true });
    const { exec, lines } = fakeExec();
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    expect(lines()).toEqual([
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
      `git worktree prune @ ${repo}`,
      `docker compose ls -a --format json @ ${repo}`,
    ]);
    expect(existsSync(join(repo, TRASH))).toBe(false);
    expect(log).not.toHaveBeenCalled();
    await sweep.sweep();
    expect(lines().slice(3)).toEqual([`docker compose ls -a --format json @ ${repo}`]);
  });

  it("does not treat the trash in .worktrees/ as a worktree, also when a run has it as its worktree", async () => {
    const repo = await repoWith([]);
    const trash = join(repo, TRASH);
    await mkdir(join(trash, "wt-1-1"), { recursive: true });
    await writeFile(join(trash, ".env"), "COMPOSE_PROJECT_NAME=trash\n");
    const rmLine = `rm -rf -- ${trash}`;
    const { exec, lines } = fakeExec({ [rmLine]: OK });
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: trash })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`${rmLine} @ ${repo}`, `git worktree prune @ ${repo}`, `docker compose ls -a --format json @ ${repo}`]);
    expect(existsSync(join(trash, "wt-1-1"))).toBe(true);
  });

  it("logs a failed delete of the trash once, the next sweep deletes the trash, and a new failure logs again", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const rmLine = `rm -rf -- ${join(repo, TRASH)}`;
    const results: Record<string, ExecResult> = { [rmLine]: { exitCode: 1, output: "rm: cannot remove: Directory not empty\n" } };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    const FAILED = "stacks: rm -rf of the trash exited with 1: rm: cannot remove: Directory not empty";
    expect(log.mock.calls.filter(([m]) => m === FAILED)).toHaveLength(1);
    expect(lines().filter((l) => l.startsWith("rm"))).toHaveLength(2);
    delete results[rmLine];
    await sweep.sweep();
    expect(existsSync(join(repo, TRASH))).toBe(false);
    // The user reopens the watch, and a new run makes the worktree again. Its removal fills the trash again.
    runs.unshift(run({ id: "r2", watchId: "w1", status: "done", worktree: dir }));
    await mkdir(dir);
    results[rmLine] = { exitCode: 1, output: "rm: cannot remove: Directory not empty\n" };
    await sweep.sweep();
    expect(log.mock.calls.filter(([m]) => m === FAILED)).toHaveLength(2);
  });

  it("logs a failed git worktree prune once, and again after a git worktree prune that succeeds", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { "git worktree prune": { exitCode: 1, output: "error: cannot lock\n" } };
    const { exec, lines } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    const PRUNE_FAILED = "stacks: git worktree prune exited with 1: error: cannot lock";
    // Each new run of the worktree makes it due again: the sweep removes it, and prunes.
    const sweepAfterRun = async (id: string) => {
      runs.unshift(run({ id, watchId: "w1", status: "done", worktree: dir }));
      await mkdir(dir);
      await sweep.sweep();
    };
    await sweep.sweep();
    await sweepAfterRun("r2");
    expect(lines().filter((l) => l.startsWith("git worktree prune"))).toHaveLength(2);
    expect(log.mock.calls.filter(([m]) => m === PRUNE_FAILED)).toHaveLength(1);
    delete results["git worktree prune"];
    await sweepAfterRun("r3");
    results["git worktree prune"] = { exitCode: 1, output: "error: cannot lock\n" };
    await sweepAfterRun("r4");
    expect(lines().filter((l) => l.startsWith("git worktree prune"))).toHaveLength(4);
    expect(log.mock.calls.filter(([m]) => m === PRUNE_FAILED)).toHaveLength(2);
  });

  it("logs the reason that a worktree stays again after a removal of the worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const changed = { exitCode: 0, output: "?? notes.md\n" };
    const results: Record<string, ExecResult> = { [STATUS]: changed };
    const { exec } = fakeExec(results);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    const STAYS = `stacks: ${dir} stays: it has 1 changed or untracked files (notes.md)`;
    await sweep.sweep();
    delete results[STATUS];
    await sweep.sweep();
    expect(log.mock.calls.at(-1)).toEqual([`stacks: remove ${dir}: done`]);
    // The user reopens the watch, a new run makes the worktree again, and leaves a file in it.
    runs.unshift(run({ id: "r2", watchId: "w1", status: "done", worktree: dir }));
    await mkdir(dir);
    results[STATUS] = changed;
    await sweep.sweep();
    expect(log.mock.calls.filter(([m]) => m === STAYS)).toHaveLength(2);
  });

  it("runs docker compose down -v for a project whose working directory in .worktrees/ is gone", async () => {
    const repo = await repoWith(["wt-1"]);
    const ls = [
      { Name: "gone", Status: "exited(4)", ConfigFiles: `${join(repo, ".worktrees", "gone", "compose.yaml")}` },
      { Name: "wt-wt-1", Status: "running(4)", ConfigFiles: `${join(repo, ".worktrees", "wt-1", "compose.yaml")}` },
    ];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    const down = calls.filter((c) => c.line.includes(" down"));
    expect(down.map((c) => c.line)).toEqual(["docker compose -p gone down -v"]);
    expect(down[0]).toMatchObject({ cwd: "/", timeout: DOWN_TIMEOUT_MS });
    expect(down[0]!.env.WATCHTOWER_RUN).toBeUndefined();
    expect(log.mock.calls).toEqual([[`stacks: docker compose -p gone down -v: done, ${join(repo, ".worktrees", "gone")} is gone`]]);
  });

  it("does nothing for a project whose working directory is outside .worktrees/, or that the sweep keeps", async () => {
    const repo = await repoWith([]);
    const ls = [
      { Name: "elsewhere", Status: "running(4)", ConfigFiles: "/nowhere/at/all/compose.yaml" },
      { Name: "near", Status: "running(4)", ConfigFiles: `${repo}/.worktrees-old/x/compose.yaml` },
      { Name: "main", Status: "running(4)", ConfigFiles: `${join(repo, ".worktrees", "copy", "compose.yaml")}` },
    ];
    const { exec, lines } = fakeExec({}, ls);
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`]);
    expect(log).not.toHaveBeenCalled();
  });

  it("logs a failed orphan down once, and tries again on the next sweep", async () => {
    const repo = await repoWith([]);
    const ls = [{ Name: "gone", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "gone", "compose.yaml") }];
    const { exec, calls } = fakeExec({ "docker compose -p gone down -v": { exitCode: 1, output: "daemon error\n" } }, ls);
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v"))).toHaveLength(2);
    expect(log.mock.calls).toEqual([["stacks: docker compose -p gone down -v exited with 1: daemon error"]]);
  });

  it("runs no command after stop()", async () => {
    const repo = await repoWith(["wt-1"]);
    const { exec } = fakeExec();
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: join(repo, ".worktrees", "wt-1") })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    sweep.stop();
    await sweep.sweep();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("stackCleanupOn", () => {
  it("is off only for WATCHTOWER_STACK_CLEANUP=0", () => {
    expect(stackCleanupOn({})).toBe(true);
    expect(stackCleanupOn({ WATCHTOWER_STACK_CLEANUP: "1" })).toBe(true);
    expect(stackCleanupOn({ WATCHTOWER_STACK_CLEANUP: "0" })).toBe(false);
    expect(stackCleanupOn({ WATCHTOWER_STACK_CLEANUP: " 0 " })).toBe(false);
  });
});

describe("parseComposeLs", () => {
  it("gives the directory of the first compose file of each project", () => {
    const out = JSON.stringify([
      { Name: "a", ConfigFiles: "/r/.worktrees/a/compose.yaml,/r/.worktrees/a/compose.override.yaml" },
      { Name: "b", ConfigFiles: "" },
    ]);
    expect(parseComposeLs(out)).toEqual([{ name: "a", dir: "/r/.worktrees/a" }]);
    expect(parseComposeLs("")).toEqual([]);
  });
});

describe("the sweep in the runner", () => {
  function runnerWith(stacks: StackSweepPort | undefined, clock: { t: number }) {
    return createRunner({
      client: fakeClient().client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      ...(stacks && { stacks }),
      stackSweepMs: 5 * 60_000,
      pollMs: 1_000,
      now: () => clock.t,
      log: () => {},
      lease: TEST_LEASE,
    });
  }

  it("sweeps at the start, then at most once in stackSweepMs", async () => {
    const sweep = vi.fn(async () => {});
    const clock = { t: 1_000_000 };
    const runner = runnerWith({ sweep, stop: vi.fn() }, clock);
    const tick = async () => {
      const signal = new AbortController();
      const serving = runner.serve(signal.signal);
      await vi.waitFor(() => expect(sweep.mock.calls.length).toBeGreaterThan(0));
      signal.abort();
      await serving;
    };
    await tick();
    expect(sweep).toHaveBeenCalledTimes(1);
    clock.t += 4 * 60_000;
    const signal = new AbortController();
    const serving = runner.serve(signal.signal);
    await new Promise((r) => setTimeout(r, 50));
    signal.abort();
    await serving;
    expect(sweep).toHaveBeenCalledTimes(1);
    clock.t += 60_000;
    sweep.mockClear();
    await tick();
    expect(sweep).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("stops the sweep at stop()", async () => {
    const stop = vi.fn();
    const runner = runnerWith({ sweep: async () => {}, stop }, { t: 0 });
    await runner.stop();
    expect(stop).toHaveBeenCalled();
  });
});
