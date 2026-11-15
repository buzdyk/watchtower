import type { Run, Watch } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Exec, EXEC_OUTPUT_MAX, type ExecResult } from "../src/ops.ts";
import { createRunner } from "../src/runner.ts";
import {
  COMPOSE_LS_TIMEOUT_MS,
  createStackSweep,
  DOWN_TIMEOUT_MS,
  parseComposeLs,
  STACK_CLEANUP_ENV,
  stackCleanupOn,
  stackSweepFromEnv,
  isWorktreeCheckout,
  type Serial,
  type StackClient,
  type StackSweepPort,
} from "../src/stacks.ts";
import { createWorktrees, type ExecFn, worktreeName } from "../src/worktree.ts";
import { CHECK_TIMEOUT_MS, TRASH, TRASH_TIMEOUT_MS } from "../src/worktree-removal.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, init, issue, result, run, TEST_LEASE, watchWithRuns, memoryBundleFs, fakeProcesses } from "./fakes.ts";

// realpathSync as it is, with a count of its calls: a test of the cost of a sweep reads the count.
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) };
});

const OK: ExecResult = { exitCode: 0, output: "" };
const UNPUSHED = "git rev-list --count HEAD --not --remotes=origin";
const TOP = "git rev-parse --show-toplevel --absolute-git-dir";
const STATUS = "git status --porcelain --untracked-files=all --ignore-submodules=none";

// The temp dirs of the test. Each test removes its dirs at its end.
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "stacks-"));
  temps.push(dir);
  return dir;
}

// A repo with a Makefile and a worktree for each name, each with its own compose project. By default the Makefile has
// worktree, up and down, or worktree and up with down: false.
// makefile: the Makefile of the repo in place of the default, or null for no Makefile.
async function repoWith(names: string[], { down = true, mainProject = "main", makefile }: { down?: boolean; mainProject?: string; makefile?: string | null } = {}) {
  const repo = await temp();
  const text = makefile === undefined ? `worktree:\n\techo worktree\nup:\n\techo up\n${down ? "down:\n\techo down\n" : ""}` : makefile;
  if (text !== null) await writeFile(join(repo, "Makefile"), text);
  await writeFile(join(repo, ".env"), `COMPOSE_PROJECT_NAME=${mainProject}\n`);
  for (const name of names) {
    await mkdir(join(repo, ".worktrees", name), { recursive: true });
    await writeFile(join(repo, ".worktrees", name, ".env"), `COMPOSE_PROJECT_NAME=wt-${name}\n`);
  }
  return repo;
}

// The ls of a stack of each worktree of the names: the sweep then does not skip their make down.
function lsOf(repo: string, names: string[]) {
  return names.map((n) => ({ Name: `wt-${n}`, Status: "running(4)", ConfigFiles: join(repo, ".worktrees", n, "compose.yaml") }));
}

// A stand-in for the commands. It records each command with its cwd, env, timeout and whole. results gives the
// result of a command line, ls the projects of docker compose ls. By default each worktree is clean and has no commit
// that is not pushed, so the sweep removes it. on runs before the result of each command.
function fakeExec(results: Record<string, ExecResult> = {}, ls: unknown[] = [], on: (line: string, cwd: string) => void = () => {}) {
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv; timeout?: number; whole?: boolean }[] = [];
  const exec = vi.fn<Exec>(async (file, args, { cwd, env, timeout, whole }) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd, env, timeout, whole });
    on(line, cwd);
    if (line === "docker compose ls -a --format json") return results[line] ?? { exitCode: 0, output: JSON.stringify(ls) };
    if (line === UNPUSHED) return results[line] ?? { exitCode: 0, output: "0\n" };
    if (line === TOP) return results[line] ?? { exitCode: 0, output: `${cwd}\n${cwd}/.git\n` };
    // The delete of the trash deletes it, as rm -rf does.
    if (file === "rm" && !results[line]) rmSync(args.at(-1)!, { recursive: true, force: true });
    return results[line] ?? OK;
  });
  return {
    exec,
    calls,
    lines: () => calls.map((c) => `${c.line} @ ${c.cwd}`),
    downs: () => calls.filter((c) => c.line === "make down").map((c) => c.cwd),
  };
}

function watch(id: string, doneAt: string | null): Watch {
  const { runs: _, suggestions: __, messageWaits: ___, answerWaits: ____, latestRunUnstarted: _____, draftWaitRunId: ______, issueStatus: _______, ...w } =
    watchWithRuns({ id, doneAt });
  return w;
}

function sweepWith(
  repo: string,
  runs: Run[],
  watches: Watch[],
  exec: Exec,
  keep: string[] = [repo],
  { env = {}, serial = (fn) => fn() }: { env?: NodeJS.ProcessEnv; serial?: Serial } = {},
) {
  const client = {
    runs: {
      listReadable: vi.fn<StackClient["runs"]["listReadable"]>(async () => ({ runs, unreadable: [] })),
      update: vi.fn<StackClient["runs"]["update"]>(async (id) => run({ id, cwd: null })),
    },
    watches: { list: vi.fn(async () => watches) },
  };
  const log = vi.fn<(m: string) => void>();
  const sweep = createStackSweep({ repo, keep, client, serial, exec, env: { PATH: "/bin", ...env }, log });
  return { sweep, log, client };
}

// The worktrees of the runner, with its real queue. Each make worktree waits for the release of its gate, and gives
// the directory of dirOf. It records the start and the end of each make worktree in events.
function queuedWorktrees(repo: string, events: string[], dirOf: (name: string) => string = (n) => join(repo, ".worktrees", n)) {
  const gates: (() => void)[] = [];
  const make = vi.fn<ExecFn>(async (_file, _args, { env }) => {
    events.push(`make worktree ${env.NAME} start`);
    await new Promise<void>((r) => gates.push(r));
    await mkdir(dirOf(env.NAME!), { recursive: true });
    // make worktree copies the .env, as repoWith writes it: the stack of the worktree has its project again.
    const dotEnv = join(dirOf(env.NAME!), ".env");
    if (!existsSync(dotEnv)) await writeFile(dotEnv, `COMPOSE_PROJECT_NAME=wt-${basename(dirOf(env.NAME!))}\n`);
    events.push(`make worktree ${env.NAME} end`);
    return { stdout: `WORKTREE=${dirOf(env.NAME!)}\n`, stderr: "" };
  });
  const worktrees = createWorktrees({ repo, base: "origin/main", exec: make, log: () => {} });
  return { worktrees, make, release: () => gates.shift()!() };
}

// A fake exec whose make down, and down -v, wait for the release of a gate. It records their start and end in events.
function gatedExec(ls: unknown[], events: string[]) {
  const fake = fakeExec({}, ls);
  const plain = fake.exec.getMockImplementation()!;
  const gates: (() => void)[] = [];
  fake.exec.mockImplementation(async (file, args, options) => {
    const res = await plain(file, args, options);
    if (!args.includes("down")) return res;
    const line = [file, ...args].join(" ");
    events.push(`${line} start`);
    await new Promise<void>((r) => gates.push(r));
    events.push(`${line} end`);
    return res;
  });
  return { ...fake, release: () => gates.shift()!(), waiting: () => gates.length };
}

const DONE = "2026-11-01T00:00:00.000Z";

describe("createStackSweep", () => {
  it("runs make down in a due worktree with WATCHTOWER_RUN=1, so that it stops no runner", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, calls } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r2", watchId: "w2", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status: "failed", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", null), watch("w2", DONE)], exec);
    await sweep.sweep();
    const down = calls.find((c) => c.line === "make down")!;
    expect(down).toMatchObject({ cwd: dir, timeout: DOWN_TIMEOUT_MS });
    expect(down.env.WATCHTOWER_RUN).toBe("1");
    expect(calls.find((c) => c.line.startsWith("docker compose ls"))).toMatchObject({ timeout: COMPOSE_LS_TIMEOUT_MS, whole: true });
    expect(log.mock.calls).toEqual([[`stacks: make down in ${dir} (project wt-wt-1): done`], [`stacks: remove ${dir}: done`]]);
  });

  it("does nothing when the watch of the newest run is open", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r2", watchId: "w2", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE), watch("w2", null)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["queued", "running"] as const)("does nothing when a run of the worktree is %s", async (status) => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r2", watchId: "w1", status: "done", worktree: dir }), run({ id: "r1", watchId: "w1", status, worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([]);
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
    const { exec, lines } = fakeExec({}, lsOf(repo, ["wt-1", "wt-2"]), (line, cwd) => {
      if (line !== "make down" || cwd !== join(repo, ".worktrees", during) || watches[1]!.doneAt === null) return;
      watches[1] = watch("w2", null);
      runs.unshift(run({ id: "rb2", watchId: "w2", issue: "WT-2", status, worktree: status === "queued" ? b : null }));
    });
    const { sweep } = sweepWith(repo, runs, watches, exec);
    await sweep.sweep();
    // A claimed run with no worktree counts as a run of each worktree: make worktree can give it any directory.
    expect(existsSync(a)).toBe(during === "wt-1" && status === "running");
    expect(lines().filter((l) => l.endsWith(`@ ${b}`) && l !== `make down @ ${b}`)).toEqual([]);
    expect(existsSync(b)).toBe(true);
    if (during === "wt-1") expect(lines()).not.toContain(`make down @ ${b}`);
  });

  it("keeps the worktree of a run that the runner claims between the first read and the removal, during make down", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const runs = [run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", worktree: dir })];
    const watches = [watch("w1", DONE)];
    // The runner claims a run of WT-1 while make down runs. Its start sets the worktree later.
    const { exec, lines } = fakeExec({}, lsOf(repo, ["wt-1"]), (line) => {
      if (line === "make down") runs.unshift(run({ id: "r2", watchId: "w2", issue: "WT-1", kind: "dev", status: "running", worktree: null }));
    });
    const { sweep, client } = sweepWith(repo, runs, [...watches, watch("w2", null)], exec);
    await sweep.sweep();
    // The first read, the read before make down, the read before the removal, and the read of the clear of cwd.
    expect(client.runs.listReadable).toHaveBeenCalledTimes(4);
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(1);
    expect(lines().filter((l) => l.startsWith("git") || l.startsWith("rm"))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it("checks the push again in the slot of the removal: a commit made during make down keeps the worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { [STATUS]: { exitCode: 0, output: "?? notes.md\n" } };
    let inside = false;
    const serial: Serial = async (fn) => {
      inside = true;
      try {
        return await fn();
      } finally {
        inside = false;
      }
    };
    const unpushedInSlot: boolean[] = [];
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]), (line) => {
      if (line === UNPUSHED) unpushedInSlot.push(inside);
      // A person commits the file during make down, and does not push.
      if (line === "make down" && !results[STATUS]) results[UNPUSHED] = { exitCode: 0, output: "1\n" };
    });
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial });
    // The first sweep keeps the worktree for the untracked file. The next sweep checks outside the slot: the checks pass.
    await sweep.sweep();
    delete results[STATUS];
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make down"))).toHaveLength(2);
    expect(existsSync(dir)).toBe(true);
    expect(lines().filter((l) => l.startsWith("git worktree prune"))).toEqual([]);
    // The check outside the slot, then the check in the slot of make down and the removal.
    expect(unpushedInSlot).toEqual([false, true]);
    expect(log.mock.calls.at(-1)).toEqual([`stacks: ${dir} stays: 1 commits of its HEAD are on no branch of origin`]);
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

  it("reads the runs again before make down and before the removal, and runs them in one slot of the queue", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    let inside = false;
    const serial: Serial = async (fn) => {
      inside = true;
      try {
        return await fn();
      } finally {
        inside = false;
      }
    };
    const insideAt: Record<string, boolean> = {};
    const { exec } = fakeExec({}, lsOf(repo, ["wt-1"]), (line) => (insideAt[line] = inside));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, client } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial });
    const reads: string[] = [];
    client.runs.listReadable.mockImplementation(async () => {
      reads.push(`${inside ? "slot" : "out"} after ${Object.keys(insideAt).length} commands`);
      return { runs, unreadable: [] };
    });
    await sweep.sweep();
    expect(insideAt).toMatchObject({ "make down": true, [TOP]: true, [STATUS]: true, [UNPUSHED]: true });
    expect(existsSync(dir)).toBe(false);
    // The first read, the read before make down, and the read after make down, just before the checks of the removal.
    // Then the read of the clear of cwd, after the removal and the prune: no run has a cwd, so it takes no slot.
    expect(reads).toEqual(["out after 1 commands", "slot after 1 commands", "slot after 2 commands", "out after 7 commands"]);
  });

  it("does nothing for a directory that no run has as its worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: join(repo, ".worktrees", "wt-2") })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([]);
  });

  it("skips the stack when the repo has no down target, logs it once, and removes the worktree when the checks pass", async () => {
    const repo = await repoWith(["wt-1", "wt-2"], { down: false });
    const dirs = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n));
    const runs = dirs.map((dir, i) => run({ id: `r${i}`, watchId: "w1", status: "done", worktree: dir }));
    const results: Record<string, ExecResult> = { [STATUS]: { exitCode: 0, output: "?? notes.md\n" } };
    // The stacks run: only the missing down target skips them.
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1", "wt-2"]));
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    const NO_DOWN = `stacks: ${repo} is not in stack mode (worktree, up and down in its Makefile): the sweep runs no make down in its worktrees, and removes a worktree when the checks pass`;
    // A worktree with an untracked file stays.
    await sweep.sweep();
    expect(dirs.map((d) => existsSync(d))).toEqual([true, true]);
    delete results[STATUS];
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make"))).toEqual([]);
    expect(dirs.map((d) => existsSync(d))).toEqual([false, false]);
    expect(log.mock.calls.filter(([m]) => m === NO_DOWN)).toHaveLength(1);
    for (const d of dirs) expect(log).toHaveBeenCalledWith(`stacks: remove ${d}: done`);
  });

  // The contract of a target repo (docs/target-repo.md): only a repo in stack mode gets make down.
  it.each([
    ["worktree only", "worktree:\n"],
    ["only down", "worktree:\ndown:\n"],
    ["no worktree", "up:\ndown:\n"],
    ["no Makefile", null],
  ])("runs no make down for a repo with %s, and removes the worktree when the checks pass", async (_name, makefile) => {
    const repo = await repoWith(["wt-1"], { makefile });
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, lines } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const { sweep, log } = sweepWith(repo, [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })], [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make"))).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(log).toHaveBeenCalledWith(`stacks: remove ${dir}: done`);
  });

  // A Makefile that does not read gives no mode: the sweep cannot know if the repo has make down.
  it("runs no make down and no removal in a pass when the Makefile does not read, and logs it once", async () => {
    const repo = await repoWith(["wt-1"], { makefile: null });
    await mkdir(join(repo, "Makefile"));
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, lines } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const { sweep, log } = sweepWith(repo, [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })], [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(lines().filter((l) => l.startsWith("make"))).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    const READ = `stacks: The Makefile of ${repo} does not read: EISDIR`;
    expect(log.mock.calls.filter(([m]) => m.startsWith(READ))).toHaveLength(1);
    expect(log).not.toHaveBeenCalledWith(`stacks: remove ${dir}: done`);
  });

  it("does nothing, and logs it once, for the project of the main checkout or of the stack of the runner", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const runner = await repoWith([], { mainProject: "wt-wt-2" });
    await writeFile(join(repo, ".worktrees", "wt-1", ".env"), "COMPOSE_PROJECT_NAME=main\n");
    const runs = ["wt-1", "wt-2"].map((n) => run({ id: n, watchId: "w1", status: "done", worktree: join(repo, ".worktrees", n) }));
    const ls = [
      { Name: "main", Status: "running(4)", ConfigFiles: join(repo, ".worktrees", "wt-1", "compose.yaml") },
      { Name: "wt-wt-2", Status: "running(4)", ConfigFiles: join(repo, ".worktrees", "wt-2", "compose.yaml") },
    ];
    const { exec, downs } = fakeExec({}, ls);
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo, runner]);
    await sweep.sweep();
    await sweep.sweep();
    expect(downs()).toEqual([]);
    expect(log.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining(`${join(repo, ".worktrees", "wt-1")} has the project main`),
      expect.stringContaining(`${join(repo, ".worktrees", "wt-2")} has the project wt-wt-2`),
    ]);
  });

  it("keeps the project of a .env with export or a quoted value, as env_of of the Makefile reads it", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const runner = await repoWith([]);
    await writeFile(join(repo, ".env"), "export COMPOSE_PROJECT_NAME=watchtower-wt-5\n");
    await writeFile(join(runner, ".env"), 'COMPOSE_PROJECT_NAME="x"\n');
    await writeFile(join(repo, ".worktrees", "wt-1", ".env"), "COMPOSE_PROJECT_NAME=watchtower-wt-5\n");
    await writeFile(join(repo, ".worktrees", "wt-2", ".env"), "COMPOSE_PROJECT_NAME=x\n");
    const runs = ["wt-1", "wt-2"].map((n) => run({ id: n, watchId: "w1", status: "done", worktree: join(repo, ".worktrees", n) }));
    const ls = [
      { Name: "watchtower-wt-5", Status: "running(4)", ConfigFiles: join(repo, ".worktrees", "wt-1", "compose.yaml") },
      { Name: "x", Status: "running(4)", ConfigFiles: join(repo, ".worktrees", "wt-2", "compose.yaml") },
    ];
    const { exec, downs } = fakeExec({}, ls);
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo, runner]);
    await sweep.sweep();
    expect(downs()).toEqual([]);
    expect(log.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining(`${join(repo, ".worktrees", "wt-1")} has the project watchtower-wt-5`),
      expect.stringContaining(`${join(repo, ".worktrees", "wt-2")} has the project x`),
    ]);
  });

  it("runs make down on a stack that is already down, once until a new run of the worktree", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const ls = lsOf(repo, ["wt-1"]);
    const { exec, calls } = fakeExec({ "make down": { exitCode: 0, output: "" } }, ls);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    // make down removed the containers of the project.
    ls.length = 0;
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(1);
    // The new run makes the worktree again, with the project of its .env, and starts its stack.
    runs.unshift(run({ id: "r2", watchId: "w1", status: "done", worktree: dir }));
    await mkdir(dir);
    await writeFile(join(dir, ".env"), "COMPOSE_PROJECT_NAME=wt-wt-1\n");
    ls.push(...lsOf(repo, ["wt-1"]));
    await sweep.sweep();
    expect(calls.filter((c) => c.line === "make down")).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(4);
  });

  it("logs a failed make down once with the tail of the output, and tries again on the next sweep", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const results: Record<string, ExecResult> = { "make down": { exitCode: 124, output: `${"x".repeat(2000)}\nmake down timed out after 120 s\n` } };
    const { exec, calls } = fakeExec(results, lsOf(repo, ["wt-1"]));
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

  // make down needs no token of the runner (docs/target-repo.md). The .env of a worktree can hold a token of the runner,
  // and make down can print it.
  it("runs each command of the sweep with no token of the runner, and masks the tail of a failed make down that prints its env", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const tokens = { GH_TOKEN: "gh-secret-1", LINEAR_TOKEN: "lin-secret-2", WATCHTOWER_TOKEN: "wt-secret-3", JEV_API_TOKEN: "jev-secret-4" };
    const printed = Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join("\n");
    const results: Record<string, ExecResult> = { "make down": { exitCode: 2, output: `${printed}\nmake: *** [down] Error 2\n` } };
    const { exec, calls } = fakeExec(results, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { env: tokens });
    await sweep.sweep();
    const down = calls.find((c) => c.line === "make down")!;
    for (const call of calls) for (const key of Object.keys(tokens)) expect(call.env[key], `${call.line} ${key}`).toBeUndefined();
    expect(down.env.PATH).toBe("/bin");
    const line = log.mock.calls.map(([m]) => m).find((m) => m.includes("make down in"))!;
    expect(line).toContain("exited with 2");
    expect(line).toContain("GH_TOKEN=[redacted]");
    for (const value of Object.values(tokens)) expect(line).not.toContain(value);
  });

  it("runs the checks, the removal, git worktree prune and rm of the trash with no token of the runner after a make down that exits 0", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const tokens = { GH_TOKEN: "gh-secret-1", LINEAR_TOKEN: "lin-secret-2", WATCHTOWER_TOKEN: "wt-secret-3", JEV_API_TOKEN: "jev-secret-4" };
    const { exec, calls } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { env: tokens });
    await sweep.sweep();
    expect(existsSync(dir)).toBe(false);
    expect(calls.map((c) => c.line)).toEqual(expect.arrayContaining([TOP, STATUS, UNPUSHED, "git worktree prune", `rm -rf -- ${join(repo, TRASH)}`]));
    for (const call of calls) for (const key of Object.keys(tokens)) expect(call.env[key], `${call.line} ${key}`).toBeUndefined();
  });

  // The mask runs before the cut of the tail: a cut after the mask can split a token, and its part then goes to the log.
  it.each([
    // The token is at characters 50 to 90 of 568, and the cut of the tail falls at 69.
    ["the cut of the tail", (token: string) => `${"x".repeat(40)} GH_TOKEN=${token}\n${"y ".repeat(239)}\n`],
    // spawnExec kept the end of the token and blank lines, EXEC_OUTPUT_MAX characters.
    ["the cut of spawnExec", (token: string) => `${token.slice(10)}${"\n".repeat(EXEC_OUTPUT_MAX - token.length + 10)}`],
  ])("logs no part of a token that %s splits in the output of a failed make down", async (_, output) => {
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec } = fakeExec({ "make down": { exitCode: 2, output: output(token) } }, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { env: { GH_TOKEN: token } });
    await sweep.sweep();
    const line = log.mock.calls.map(([m]) => m).find((m) => m.includes("make down in"))!;
    expect(line).toContain("exited with 2: …");
    for (let i = 0; i + 8 <= token.length; i++) expect(line, token.slice(i, i + 8)).not.toContain(token.slice(i, i + 8));
  });

  it("removes each worktree after a make down that exits 0, then runs git worktree prune once", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const dirs = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n));
    const { exec, calls, lines } = fakeExec({}, lsOf(repo, ["wt-1", "wt-2"]));
    const runs = dirs.map((dir, i) => run({ id: `r${i}`, watchId: "w1", status: "done", worktree: dir }));
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(lines()).toEqual([
      `docker compose ls -a --format json @ ${repo}`,
      ...dirs.flatMap((dir) => [
        `make down @ ${dir}`,
        `${TOP} @ ${dir}`,
        `${STATUS} @ ${dir}`,
        `${UNPUSHED} @ ${dir}`,
      ]),
      `git worktree prune @ ${repo}`,
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
      `docker compose ls -a --format json @ ${repo}`,
      `${TOP} @ ${dir}`,
      `${STATUS} @ ${dir}`,
      `${UNPUSHED} @ ${dir}`,
      `make down @ ${dir}`,
      `${TOP} @ ${dir}`,
      `${STATUS} @ ${dir}`,
      `${UNPUSHED} @ ${dir}`,
      `git worktree prune @ ${repo}`,
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
      `docker compose ls -a --format json @ ${repo}`,
      `rm -rf -- ${join(repo, TRASH)} @ ${repo}`,
      `git worktree prune @ ${repo}`,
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
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${repo}`, `${rmLine} @ ${repo}`, `git worktree prune @ ${repo}`]);
    expect(existsSync(join(trash, "wt-1-1"))).toBe(true);
  });

  it("logs a failed delete of the trash once, the next sweep deletes the trash, and a new failure logs again", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const rmLine = `rm -rf -- ${join(repo, TRASH)}`;
    const results: Record<string, ExecResult> = { [rmLine]: { exitCode: 1, output: "rm: cannot remove: Directory not empty\n" } };
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
    const { exec, lines } = fakeExec(results, lsOf(repo, ["wt-1"]));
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
    const { exec } = fakeExec(results, lsOf(repo, ["wt-1"]));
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

  it("reads the runs again before make down, and runs none when a run of the worktree is queued then", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, client } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    // A new watch of the same issue claims a run in the worktree after the first read.
    client.runs.listReadable
      .mockResolvedValueOnce({ runs, unreadable: [] })
      .mockResolvedValueOnce({ runs: [run({ id: "r2", watchId: "w2", status: "running", worktree: dir }), ...runs], unreadable: [] });
    await sweep.sweep();
    // The first read, the read before make down, and the read of the clear of cwd.
    expect(client.runs.listReadable).toHaveBeenCalledTimes(3);
    expect(downs()).toEqual([]);
  });

  it("keeps the stack of a run claimed between the first read and make down, through the queue of make worktree", async () => {
    // make worktree gives WT-5 the directory feature-x: its branch is checked out there.
    const repo = await repoWith(["feature-x"]);
    const dir = join(repo, ".worktrees", "feature-x");
    const events: string[] = [];
    const { worktrees, release } = queuedWorktrees(repo, events, () => dir);
    const { exec, downs } = fakeExec({}, lsOf(repo, ["feature-x"]));
    const done = [run({ id: "r1", watchId: "w1", issue: "WT-5", status: "done", worktree: dir })];
    const { sweep, client } = sweepWith(repo, done, [watch("w1", DONE), watch("w2", null)], exec, [repo], { serial: worktrees.serial });
    // The api has the claimed run R2 with no worktree: its start sets the worktree later.
    const claimed = [run({ id: "r2", watchId: "w2", issue: "WT-5", kind: "dev", status: "running", worktree: null }), ...done];
    const reads: number[] = [];
    client.runs.listReadable.mockImplementation(async () => {
      reads.push(events.length);
      return { runs: reads.length === 1 ? done : claimed, unreadable: [] };
    });
    // A make worktree holds the queue. The second read of the sweep waits for its end.
    const making = worktrees.ensureWorktree({ key: "WT-5", branch: "b" });
    await vi.waitFor(() => expect(events).toEqual(["make worktree wt-5 start"]));
    const sweeping = sweep.sweep();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(reads).toHaveLength(1);
    release();
    await making;
    await sweeping;
    // The first read, the read in the slot, and the read of the clear of cwd.
    expect(reads).toEqual([1, 2, 2]);
    expect(downs()).toEqual([]);
  });

  it("never runs make worktree and make down of the sweep at the same time", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const events: string[] = [];
    const { worktrees, release: releaseMake } = queuedWorktrees(repo, events);
    const { exec, release: releaseDown } = gatedExec(lsOf(repo, ["wt-1"]), events);
    const runs = [run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial: worktrees.serial });
    // The sweep first: the make worktree of a new run waits for the end of make down.
    const sweeping = sweep.sweep();
    await vi.waitFor(() => expect(events).toEqual(["make down start"]));
    const making = worktrees.ensureWorktree({ key: "WT-1", branch: "b" });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["make down start"]);
    releaseDown();
    await sweeping;
    await vi.waitFor(() => expect(events).toHaveLength(3));
    releaseMake();
    await making;
    // make worktree first: the next make down waits for its end.
    const making2 = worktrees.ensureWorktree({ key: "WT-1", branch: "b" });
    await vi.waitFor(() => expect(events).toHaveLength(5));
    // A new runner: its sweep has run no make down yet.
    const sweeping2 = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial: worktrees.serial }).sweep.sweep();
    await new Promise((r) => setTimeout(r, 20));
    expect(events.at(-1)).toBe("make worktree wt-1 start");
    releaseMake();
    await making2;
    await vi.waitFor(() => expect(events.at(-1)).toBe("make down start"));
    releaseDown();
    await sweeping2;
    expect(events).toEqual([
      "make down start",
      "make down end",
      "make worktree wt-1 start",
      "make worktree wt-1 end",
      "make worktree wt-1 start",
      "make worktree wt-1 end",
      "make down start",
      "make down end",
    ]);
  });

  it("gives the slot that runs from its start to its end, and no slot that waits in the queue", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const events: string[] = [];
    const { worktrees, release: releaseMake } = queuedWorktrees(repo, events);
    const { exec, release: releaseDown } = gatedExec(lsOf(repo, ["wt-1", "wt-2"]), events);
    const runs = ["wt-1", "wt-2"].map((n) => run({ id: n, watchId: "w1", status: "done", worktree: join(repo, ".worktrees", n) }));
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial: worktrees.serial });
    expect(sweep.slot()).toBeUndefined();
    // A make worktree holds the queue: the slot of the sweep waits, and is not the slot that runs.
    const making = worktrees.ensureWorktree({ key: "WT-3", branch: "b" });
    await vi.waitFor(() => expect(events).toEqual(["make worktree wt-3 start"]));
    const sweeping = sweep.sweep();
    await new Promise((r) => setTimeout(r, 20));
    expect(sweep.slot()).toBeUndefined();
    releaseMake();
    await making;
    // Two slots in a row: each is the slot that runs in its turn.
    await vi.waitFor(() => expect(events.at(-1)).toBe("make down start"));
    const first = sweep.slot();
    expect(first).toBeDefined();
    releaseDown();
    await vi.waitFor(() => expect(events.filter((e) => e === "make down start")).toHaveLength(2));
    const second = sweep.slot();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    await expect(first).resolves.toBeUndefined();
    expect(sweep.slot()).toBe(second);
    releaseDown();
    await sweeping;
    await expect(second).resolves.toBeUndefined();
    expect(sweep.slot()).toBeUndefined();
  });

  it("ends the slot, with no error, when the read in the slot fails", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    let fail!: (err: Error) => void;
    const { sweep, client, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    client.runs.listReadable
      .mockResolvedValueOnce({ runs, unreadable: [] })
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const sweeping = sweep.sweep();
    await vi.waitFor(() => expect(client.runs.listReadable).toHaveBeenCalledTimes(2));
    const slot = sweep.slot();
    expect(slot).toBeDefined();
    fail(new Error("api down"));
    await expect(slot).resolves.toBeUndefined();
    await sweeping;
    expect(sweep.slot()).toBeUndefined();
    expect(downs()).toEqual([]);
    expect(log).toHaveBeenCalledWith("stacks: the sweep failed: api down");
  });

  it("checks again in the slot of the queue that the directory of an orphan is gone before its down -v", async () => {
    const repo = await repoWith([]);
    const events: string[] = [];
    const { worktrees, release } = queuedWorktrees(repo, events);
    const ls = [{ Name: "gone", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "wt-7", "compose.yaml") }];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep } = sweepWith(repo, [], [], exec, [repo], { serial: worktrees.serial });
    // A make worktree in the queue makes the directory again after the first check of the sweep.
    const making = worktrees.ensureWorktree({ key: "WT-7", branch: "b" });
    await vi.waitFor(() => expect(events).toEqual(["make worktree wt-7 start"]));
    const sweeping = sweep.sweep();
    await vi.waitFor(() => expect(calls.some((c) => c.line.startsWith("docker compose ls"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    release();
    await making;
    await sweeping;
    expect(calls.filter((c) => c.line.endsWith("down -v"))).toEqual([]);
    // With the directory gone again, the next sweep runs the down -v.
    await rm(join(repo, ".worktrees", "wt-7"), { recursive: true });
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual(["docker compose -p gone down -v"]);
  });

  it("counts a queued run with no worktree yet as a run of the worktree of its issue", async () => {
    const name = worktreeName("WT-5");
    const repo = await repoWith([name]);
    const dir = join(repo, ".worktrees", name);
    const { exec, downs } = fakeExec({}, lsOf(repo, [name]));
    const runs = [run({ id: "r2", watchId: "w2", issue: "WT-5", status: "queued", worktree: null }), run({ id: "r1", watchId: "w1", issue: "WT-5", status: "done", worktree: dir })];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE), watch("w2", null)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([]);
    // A done run with no worktree, as a scoping run, does not hold the worktree.
    runs[0] = run({ id: "r2", watchId: "w1", issue: "WT-5", status: "done", worktree: null });
    await sweep.sweep();
    expect(downs()).toEqual([dir]);
  });

  it("counts a running run of an issue with no worktree yet as a run of each worktree, unless its kind has no worktree", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const dirs = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n));
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1", "wt-2"]));
    const done = dirs.map((d, i) => run({ id: `r${i}`, watchId: "w1", status: "done", worktree: d }));
    const runs = [run({ id: "r9", watchId: "w9", issue: "WT-9", kind: "handoff", status: "running", worktree: null }), ...done];
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE), watch("w9", null)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([]);
    // A scoping run runs in the main checkout.
    runs[0] = run({ id: "r9", watchId: "w9", issue: "WT-9", kind: "scoping", status: "running", worktree: null });
    await sweep.sweep();
    expect(downs()).toEqual(dirs);
  });

  it("runs make down with no project and no compose file of the env of the runner", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    await writeFile(join(dir, ".env"), "API_PORT=4001\n");
    // With no project in its .env, compose names the project of the worktree by its directory.
    const { exec, calls } = fakeExec({}, [{ Name: "wt-1", Status: "running(4)", ConfigFiles: join(dir, "compose.yaml") }]);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const env = { COMPOSE_PROJECT_NAME: "main", COMPOSE_FILE: "/elsewhere/compose.yaml", WATCHTOWER_RUN: "1" };
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { env });
    await sweep.sweep();
    const down = calls.find((c) => c.line === "make down")!;
    expect(down.env.COMPOSE_PROJECT_NAME).toBeUndefined();
    expect(down.env.COMPOSE_FILE).toBeUndefined();
    expect(down.env.PATH).toBe("/bin");
  });

  it("skips make down in a worktree with no project in docker compose ls, also when the runner of the worktree runs", async () => {
    const repo = await repoWith(["wt-1", "wt-2"]);
    const dirs = ["wt-1", "wt-2"].map((n) => join(repo, ".worktrees", n));
    // The pid of a live process: this test.
    await mkdir(join(dirs[1]!, ".data"));
    await writeFile(join(dirs[1]!, ".data", "runner.pid"), `${process.pid}\n`);
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = dirs.map((d, i) => run({ id: `r${i}`, watchId: "w1", status: "done", worktree: d }));
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([dirs[0]]);
  });

  it("runs make down in each due worktree, logs once and stops no orphan, when docker compose ls fails", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs, calls } = fakeExec({ "docker compose ls -a --format json": { exitCode: 1, output: "no daemon\n" } });
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    await sweep.sweep();
    expect(downs()).toEqual([dir]);
    expect(calls.filter((c) => c.line.endsWith("down -v"))).toEqual([]);
    expect(log.mock.calls.filter(([m]) => m.includes("docker compose ls"))).toEqual([
      ["stacks: docker compose ls exited with 1: no daemon. The sweep runs make down in each worktree of a done watch, and stops no orphan stack"],
    ]);
  });

  it("keeps the warning of Docker in the log when docker compose ls exits with an error", async () => {
    const repo = await repoWith([]);
    const { exec } = fakeExec({ "docker compose ls -a --format json": { exitCode: 1, output: "WARN[0000] Error parsing config file\nno daemon\n" } });
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    expect(log.mock.calls).toEqual([[expect.stringContaining("stacks: docker compose ls exited with 1: WARN[0000] Error parsing config file\nno daemon.")]]);
  });

  it("stops an orphan stack when a warning of Docker is in the output of docker compose ls", async () => {
    const repo = await repoWith([]);
    const dir = join(repo, ".worktrees", "gone");
    const output = `WARNING: Error parsing config file\n${JSON.stringify([{ Name: "gone", ConfigFiles: join(dir, "compose.yaml") }])}\n`;
    const { exec, calls } = fakeExec({ "docker compose ls -a --format json": { exitCode: 0, output } });
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual(["docker compose -p gone down -v"]);
    expect(log.mock.calls.filter(([m]) => m.includes("docker compose ls"))).toEqual([]);
  });

  it("logs a docker compose ls that gives JSON that does not parse as a failed ls", async () => {
    const repo = await repoWith([]);
    const { exec } = fakeExec({ "docker compose ls -a --format json": { exitCode: 0, output: "[{\"Name\": \"cut" } });
    const { sweep, log } = sweepWith(repo, [], [], exec);
    await expect(sweep.sweep()).resolves.toBeUndefined();
    expect(log.mock.calls).toEqual([[expect.stringContaining("stacks: docker compose ls gave no JSON that parses")]]);
  });

  it("runs make down in a due worktree when docker compose ls gives only a warning of Docker", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({ "docker compose ls -a --format json": { exitCode: 0, output: "WARNING: Error parsing config file\n" } });
    const runs = [run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([dir]);
    expect(log.mock.calls).toContainEqual([expect.stringContaining("stacks: docker compose ls gave no JSON that parses (no JSON line)")]);
  });

  it("stops no stack of a done watch, and logs it once, when a run does not parse, and still stops the orphans", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const ls = [...lsOf(repo, ["wt-1"]), { Name: "gone", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "gone", "compose.yaml") }];
    const { exec, downs, calls } = fakeExec({}, ls);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log, client } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    client.runs.listReadable.mockResolvedValue({ runs, unreadable: [{ runId: "r9" }] });
    await expect(sweep.sweep()).resolves.toBeUndefined();
    await sweep.sweep();
    expect(downs()).toEqual([]);
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual(["docker compose -p gone down -v", "docker compose -p gone down -v"]);
    expect(log.mock.calls.filter(([m]) => m.includes("do not parse"))).toEqual([["stacks: the runs r9 do not parse: the sweep stops no stack of a done watch"]]);
  });

  it("kills the command at stop(), and the slot and the sweep then resolve", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const plain = exec.getMockImplementation()!;
    let signal: AbortSignal | undefined;
    exec.mockImplementation(async (file, args, options) => {
      if (args[0] !== "down") return plain(file, args, options);
      await plain(file, args, options);
      signal = options.signal;
      // It settles as spawnExec does when its signal aborts.
      return new Promise<ExecResult>((r) => options.signal!.addEventListener("abort", () => r({ exitCode: 127, output: "aborted" })));
    });
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const { sweep, log } = sweepWith(repo, runs, [watch("w1", DONE)], exec);
    const sweeping = sweep.sweep();
    await vi.waitFor(() => expect(downs()).toEqual([dir]));
    expect(signal?.aborted).toBe(false);
    const slot = sweep.slot();
    expect(slot).toBeDefined();
    sweep.stop();
    expect(signal?.aborted).toBe(true);
    await expect(slot).resolves.toBeUndefined();
    await expect(sweeping).resolves.toBeUndefined();
    expect(sweep.slot()).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it("runs the orphan down with no project and no compose file of the env of the runner", async () => {
    const repo = await repoWith([]);
    const ls = [{ Name: "gone", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "gone", "compose.yaml") }];
    const { exec, calls } = fakeExec({}, ls);
    const env = { COMPOSE_PROJECT_NAME: "main", COMPOSE_FILE: "/elsewhere/compose.yaml" };
    const { sweep } = sweepWith(repo, [], [], exec, [repo], { env });
    await sweep.sweep();
    const down = calls.find((c) => c.line.endsWith("down -v"))!;
    expect(down.env.COMPOSE_PROJECT_NAME).toBeUndefined();
    expect(down.env.COMPOSE_FILE).toBeUndefined();
  });

  it("runs each command in commandEnv with a timeout, and gives WATCHTOWER_RUN=1 only to make down", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const ls = [...lsOf(repo, ["wt-1"]), { Name: "gone", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "gone", "compose.yaml") }];
    const { exec, calls } = fakeExec({}, ls);
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    // The env of the runner when a run of the runner starts it: commandEnv removes WATCHTOWER_RUN.
    const { sweep } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { env: { WATCHTOWER_RUN: "run-1" } });
    await sweep.sweep();
    expect(calls.map((c) => [c.line, c.env.WATCHTOWER_RUN, c.timeout])).toEqual([
      ["docker compose ls -a --format json", undefined, COMPOSE_LS_TIMEOUT_MS],
      ["make down", "1", DOWN_TIMEOUT_MS],
      [TOP, undefined, CHECK_TIMEOUT_MS],
      [STATUS, undefined, CHECK_TIMEOUT_MS],
      [UNPUSHED, undefined, CHECK_TIMEOUT_MS],
      ["git worktree prune", undefined, CHECK_TIMEOUT_MS],
      [`rm -rf -- ${join(repo, TRASH)}`, undefined, TRASH_TIMEOUT_MS],
      ["docker compose -p gone down -v", undefined, DOWN_TIMEOUT_MS],
    ]);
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

// The clear of the cwd of the ended runs whose worktree is gone (WT-700): the run card then shows no command whose cd
// fails.
describe("the clear of cwd in the sweep", () => {
  // A run of an issue with no worktree: the sweep has no worktree to remove, and only the clear of cwd applies.
  const ofCwd = (id: string, cwd: string | null, status: Run["status"] = "done") => run({ id, watchId: "w1", issue: null, status, worktree: null, cwd });
  const cleared = (client: { runs: { update: { mock: { calls: unknown[][] } } } }) => client.runs.update.mock.calls;

  it.each(["done", "failed"] as const)("sets cwd null on a %s run whose worktree in .worktrees/ is gone", async (status) => {
    const repo = await repoWith([]);
    const { exec } = fakeExec();
    const { sweep, client, log } = sweepWith(repo, [ofCwd("r1", join(repo, ".worktrees", "wt-1"), status)], [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(cleared(client)).toEqual([["r1", { cwd: null }]]);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps the cwd of an ended run whose worktree is there", async () => {
    const repo = await repoWith(["wt-1"]);
    const { exec } = fakeExec();
    // The watch is open: the sweep keeps the worktree.
    const { sweep, client } = sweepWith(repo, [ofCwd("r1", join(repo, ".worktrees", "wt-1"))], [watch("w1", null)], exec);
    await sweep.sweep();
    expect(cleared(client)).toEqual([]);
  });

  it.each(["queued", "running", "waiting", "interrupted"] as const)("keeps the cwd of a %s run whose worktree is gone: the run can resume", async (status) => {
    const repo = await repoWith([]);
    const { exec } = fakeExec();
    const { sweep, client } = sweepWith(repo, [ofCwd("r1", join(repo, ".worktrees", "wt-1"), status)], [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(cleared(client)).toEqual([]);
  });

  it("keeps a cwd outside .worktrees/ of the repo: the main checkout, a worktree of another repo, the trash", async () => {
    const repo = await repoWith([]);
    const other = await temp();
    const cwds = [repo, join(repo, "gone"), join(other, ".worktrees", "wt-1"), join(repo, ".worktrees", ".trash")];
    const { exec } = fakeExec();
    const { sweep, client } = sweepWith(repo, cwds.map((cwd, i) => ofCwd(`r${i}`, cwd)), [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(cleared(client)).toEqual([]);
  });

  it("writes nothing for a run whose cwd is null, and takes no slot of the queue", async () => {
    const repo = await repoWith([]);
    const { exec } = fakeExec();
    let slots = 0;
    const serial: Serial = (fn) => {
      slots += 1;
      return fn();
    };
    const { sweep, client } = sweepWith(repo, [ofCwd("r1", null)], [watch("w1", DONE)], exec, [repo], { serial });
    await sweep.sweep();
    expect(cleared(client)).toEqual([]);
    expect(slots).toBe(0);
  });

  it("clears the cwd of the runs of a worktree that the sweep removes in the same pass, in a slot of the queue, after the prune", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    let inside = false;
    const serial: Serial = async (fn) => {
      inside = true;
      try {
        return await fn();
      } finally {
        inside = false;
      }
    };
    const { exec, calls } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", worktree: dir, cwd: dir })];
    const { sweep, client } = sweepWith(repo, runs, [watch("w1", DONE)], exec, [repo], { serial });
    const at: { inside: boolean; commands: string[] }[] = [];
    client.runs.update.mockImplementation(async (id) => {
      at.push({ inside, commands: calls.map((c) => c.line) });
      return run({ id, cwd: null });
    });
    await sweep.sweep();
    expect(existsSync(dir)).toBe(false);
    expect(cleared(client)).toEqual([["r1", { cwd: null }]]);
    expect(at[0]!.inside).toBe(true);
    expect(at[0]!.commands).toContain("git worktree prune");
  });

  it("reads the runs again in the slot, and clears no run that resumed after the first read", async () => {
    const repo = await repoWith([]);
    const cwd = join(repo, ".worktrees", "wt-1");
    const { exec } = fakeExec();
    const { sweep, client } = sweepWith(repo, [], [watch("w1", DONE)], exec);
    client.runs.listReadable
      .mockResolvedValueOnce({ runs: [ofCwd("r1", cwd)], unreadable: [] })
      .mockResolvedValueOnce({ runs: [ofCwd("r1", cwd, "running")], unreadable: [] });
    await sweep.sweep();
    expect(client.runs.listReadable).toHaveBeenCalledTimes(2);
    expect(cleared(client)).toEqual([]);
  });

  it("clears the ended runs that parse when a run does not parse", async () => {
    const repo = await repoWith([]);
    const { exec } = fakeExec();
    const { sweep, client } = sweepWith(repo, [], [watch("w1", DONE)], exec);
    client.runs.listReadable.mockResolvedValue({ runs: [ofCwd("r1", join(repo, ".worktrees", "wt-1"))], unreadable: [{ runId: "r9" }] });
    await sweep.sweep();
    expect(cleared(client)).toEqual([["r1", { cwd: null }]]);
  });

  // A slow api holds the slot of the queue for at most one failed write.
  it("stops the pass at the first failed write, logs once, goes on with the sweep, and writes all on the next sweep", async () => {
    const repo = await repoWith([]);
    const gone = join(repo, ".worktrees", "wt-1");
    // An orphan stack: the sweep stops it after the clear of cwd.
    const ls = [{ Name: "orphan", Status: "exited(1)", ConfigFiles: join(repo, ".worktrees", "wt-9", "compose.yaml") }];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep, client, log } = sweepWith(repo, [ofCwd("r1", gone), ofCwd("r2", gone), ofCwd("r3", gone)], [watch("w1", DONE)], exec);
    client.runs.update.mockRejectedValueOnce(new Error("HTTP 503"));
    await sweep.sweep();
    expect(cleared(client)).toEqual([["r1", { cwd: null }]]);
    const clears = () => log.mock.calls.filter(([m]) => m.includes("clear of the cwd"));
    expect(clears()).toEqual([[`stacks: the clear of the cwd ${gone} of the run r1 failed: HTTP 503`]]);
    expect(calls.filter((c) => c.line === "docker compose -p orphan down -v")).toHaveLength(1);
    await sweep.sweep();
    expect(cleared(client).slice(1)).toEqual([
      ["r1", { cwd: null }],
      ["r2", { cwd: null }],
      ["r3", { cwd: null }],
    ]);
    expect(calls.filter((c) => c.line === "docker compose -p orphan down -v")).toHaveLength(2);
    expect(clears()).toHaveLength(1);
  });

  it("logs a failed write once over the sweeps", async () => {
    const repo = await repoWith([]);
    const gone = join(repo, ".worktrees", "wt-1");
    const { exec } = fakeExec();
    const { sweep, client, log } = sweepWith(repo, [ofCwd("r1", gone), ofCwd("r2", gone)], [watch("w1", DONE)], exec);
    client.runs.update.mockRejectedValue(new Error("HTTP 503"));
    await sweep.sweep();
    await sweep.sweep();
    expect(cleared(client)).toEqual([
      ["r1", { cwd: null }],
      ["r1", { cwd: null }],
    ]);
    expect(log.mock.calls).toEqual([[`stacks: the clear of the cwd ${gone} of the run r1 failed: HTTP 503`]]);
  });

  // The failed writes have one log key, so the last failed line is the only one that the sweep keeps. A key for each
  // run would keep the line of r1, and would not log the second fail of r1.
  it("logs a failed write again after a failed write of another run", async () => {
    const repo = await repoWith([]);
    const gone = join(repo, ".worktrees", "wt-1");
    const { exec } = fakeExec();
    const { sweep, client, log } = sweepWith(repo, [], [watch("w1", DONE)], exec);
    client.runs.update.mockImplementation(async (id) => {
      throw new Error(id === "r0" ? "HTTP 500" : "HTTP 503");
    });
    const listed = (ids: string[]) => client.runs.listReadable.mockResolvedValue({ runs: ids.map((id) => ofCwd(id, gone)), unreadable: [] });
    listed(["r1"]);
    await sweep.sweep();
    // A newer run comes first in the list.
    listed(["r0", "r1"]);
    await sweep.sweep();
    listed(["r1"]);
    await sweep.sweep();
    expect(log.mock.calls.filter(([m]) => m.includes("clear of the cwd"))).toEqual([
      [`stacks: the clear of the cwd ${gone} of the run r1 failed: HTTP 503`],
      [`stacks: the clear of the cwd ${gone} of the run r0 failed: HTTP 500`],
      [`stacks: the clear of the cwd ${gone} of the run r1 failed: HTTP 503`],
    ]);
  });

  it("logs a failed read of the runs once, and writes nothing", async () => {
    const repo = await repoWith([]);
    const { exec } = fakeExec();
    const { sweep, client, log } = sweepWith(repo, [], [watch("w1", DONE)], exec);
    client.runs.listReadable.mockRejectedValue(new Error("HTTP 503"));
    await sweep.sweep();
    await sweep.sweep();
    expect(cleared(client)).toEqual([]);
    expect(log.mock.calls).toEqual([["stacks: the read of the runs for the clear of cwd failed: HTTP 503"]]);
  });
});

// WATCHTOWER_REPO is a symlink: git and docker compose give the real path of a worktree, the sweep reads .worktrees/
// through the link (WT-657).
describe("createStackSweep with the repo through a symlink", () => {
  async function linked(names: string[]) {
    const real = await repoWith(names);
    const link = join(await temp(), "repo");
    await symlink(real, link);
    return { real, link };
  }

  // A run with no issue: only the match by path applies.
  const doneRun = (worktree: string) => run({ id: "r1", watchId: "w1", issue: null, status: "done", worktree });

  it("counts a run whose worktree is the real path as a run of the worktree under the link", async () => {
    const { real, link } = await linked(["wt-5"]);
    const { exec, downs } = fakeExec({}, lsOf(link, ["wt-5"]));
    const { sweep } = sweepWith(link, [doneRun(join(real, ".worktrees", "wt-5"))], [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([join(link, ".worktrees", "wt-5")]);
  });

  it("counts a run whose worktree is the path under the link as a run of the worktree", async () => {
    const { link } = await linked(["wt-5"]);
    const { exec, downs } = fakeExec({}, lsOf(link, ["wt-5"]));
    const { sweep } = sweepWith(link, [doneRun(join(link, ".worktrees", "wt-5"))], [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(downs()).toEqual([join(link, ".worktrees", "wt-5")]);
  });

  it("clears the cwd of an ended run whose gone worktree has the real path or the path under the link", async () => {
    const { real, link } = await linked([]);
    const runs = [join(real, ".worktrees", "wt-5"), join(link, ".worktrees", "wt-6")].map((cwd, i) =>
      run({ id: `r${i}`, watchId: "w1", issue: null, status: "done", worktree: null, cwd }),
    );
    const { exec } = fakeExec();
    const { sweep, client } = sweepWith(link, runs, [watch("w1", DONE)], exec);
    await sweep.sweep();
    expect(client.runs.update.mock.calls).toEqual([
      ["r0", { cwd: null }],
      ["r1", { cwd: null }],
    ]);
  });

  it("does not count a run whose worktree is outside .worktrees/ or has another name", async () => {
    const { real, link } = await linked(["wt-5"]);
    const outside = join(await temp(), "wt-5");
    await mkdir(outside);
    for (const worktree of [outside, join(real, "wt-5"), join(real, ".worktrees", "wt-6"), join(real, ".worktrees", ".trash", "wt-5")]) {
      const { exec, downs } = fakeExec({}, lsOf(link, ["wt-5"]));
      const { sweep } = sweepWith(link, [doneRun(worktree)], [watch("w1", DONE)], exec);
      await sweep.sweep();
      expect(downs(), worktree).toEqual([]);
    }
  });

  it("stops an orphan project whose gone dir is the real path or the path under the link", async () => {
    const { real, link } = await linked([]);
    const ls = [
      { Name: "real", Status: "exited(4)", ConfigFiles: join(real, ".worktrees", "wt-5", "compose.yaml") },
      { Name: "linked", Status: "exited(4)", ConfigFiles: join(link, ".worktrees", "wt-6", "compose.yaml") },
    ];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep } = sweepWith(link, [], [], exec);
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual([
      "docker compose -p real down -v",
      "docker compose -p linked down -v",
    ]);
  });

  // The compose file of a repo can be in a subdir of the worktree, for example docker/compose.yaml.
  it("stops an orphan project whose gone dir is a subdir of a worktree, but not of the trash", async () => {
    const { real, link } = await linked([]);
    const plain = await repoWith([]);
    const ls = [
      { Name: "real", Status: "exited(4)", ConfigFiles: join(real, ".worktrees", "wt-5", "docker", "compose.yaml") },
      { Name: "linked", Status: "exited(4)", ConfigFiles: join(link, ".worktrees", "wt-6", "docker", "compose.yaml") },
      { Name: "deep", Status: "exited(4)", ConfigFiles: join(real, ".worktrees", "wt-7", "a", "b", "compose.yaml") },
      { Name: "trash", Status: "exited(4)", ConfigFiles: join(real, ".worktrees", ".trash", "wt-5", "docker", "compose.yaml") },
      { Name: "trash-link", Status: "exited(4)", ConfigFiles: join(link, ".worktrees", ".trash", "wt-5", "docker", "compose.yaml") },
      { Name: "other", Status: "exited(4)", ConfigFiles: join(plain, ".worktrees", "wt-5", "docker", "compose.yaml") },
    ];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep } = sweepWith(link, [], [], exec);
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual([
      "docker compose -p real down -v",
      "docker compose -p linked down -v",
      "docker compose -p deep down -v",
    ]);
  });

  it("stops an orphan project whose gone dir is a subdir of a worktree when the repo is not a symlink", async () => {
    const repo = await repoWith([]);
    const ls = [
      { Name: "nested", Status: "exited(4)", ConfigFiles: join(repo, ".worktrees", "wt-5", "docker", "compose.yaml") },
      { Name: "trash", Status: "exited(4)", ConfigFiles: join(repo, ".worktrees", ".trash", "wt-5", "docker", "compose.yaml") },
    ];
    const { exec, calls } = fakeExec({}, ls);
    const { sweep } = sweepWith(repo, [], [], exec);
    await sweep.sweep();
    expect(calls.filter((c) => c.line.endsWith("down -v")).map((c) => c.line)).toEqual(["docker compose -p nested down -v"]);
  });

  it("does not stop a project whose gone dir is outside .worktrees/ or in the trash", async () => {
    const { real, link } = await linked([]);
    const ls = [
      { Name: "outside", Status: "exited(4)", ConfigFiles: join(real, "gone", "compose.yaml") },
      { Name: "trash", Status: "exited(4)", ConfigFiles: join(real, ".worktrees", ".trash", "wt-5", "compose.yaml") },
      { Name: "trash-link", Status: "exited(4)", ConfigFiles: join(link, ".worktrees", ".trash", "wt-5", "compose.yaml") },
    ];
    const { exec, lines } = fakeExec({}, ls);
    const { sweep } = sweepWith(link, [], [], exec);
    await sweep.sweep();
    expect(lines()).toEqual([`docker compose ls -a --format json @ ${link}`]);
  });

  // worktreeOf reads the file system. With many runs, a call for each run and each worktree blocks the event loop.
  it("reads the real path of each worktree path of the runs once for each read, not once for each worktree", async () => {
    const calls = async (worktrees: number) => {
      const { real, link } = await linked(Array.from({ length: worktrees }, (_, i) => `wt-${i}`));
      // The watch is not done: dueRun reads each run for each worktree, and no worktree is due.
      const runs = Array.from({ length: 100 }, (_, i) =>
        run({ id: `r${i}`, watchId: "w1", issue: null, status: "done", worktree: join(real, ".worktrees", `run-${i}`) }),
      );
      const { exec } = fakeExec();
      const { sweep } = sweepWith(link, runs, [watch("w1", null)], exec);
      vi.mocked(realpathSync).mockClear();
      await sweep.sweep();
      return vi.mocked(realpathSync).mock.calls.length;
    };
    const one = await calls(1);
    expect(one).toBeGreaterThan(0);
    expect(await calls(20)).toBe(one);
  });
});

describe("stackSweepFromEnv", () => {
  const client = { runs: { listReadable: async () => ({ runs: [], unreadable: [] }), update: async () => run() }, watches: { list: async () => [] } };
  const serial: Serial = (fn) => fn();

  it("gives no sweep for WATCHTOWER_STACK_CLEANUP=0, and no sweep for a cli that runs from a worktree", async () => {
    const repo = await repoWith([]);
    const primary = await temp();
    await mkdir(join(primary, ".git"));
    const worktree = await temp();
    await writeFile(join(worktree, ".git"), `gitdir: ${primary}/.git/worktrees/wt-9\n`);
    const log = vi.fn<(m: string) => void>();
    expect(stackSweepFromEnv({ repo, checkout: primary, client, serial, env: { WATCHTOWER_STACK_CLEANUP: "0" }, log })).toBeUndefined();
    expect(stackSweepFromEnv({ repo, checkout: worktree, client, serial, env: {}, log })).toBeUndefined();
    expect(log.mock.calls).toEqual([[`stacks: the runner runs from the worktree ${worktree}: it does not sweep. Only the primary runner sweeps.`]]);
    const sweep = stackSweepFromEnv({ repo, checkout: primary, client, serial, env: {}, log });
    expect(sweep).toMatchObject({ sweep: expect.any(Function), stop: expect.any(Function) });
    sweep!.stop();
  });

  it("gives no sweep for a cli in a git worktree whose git dir is not the common git dir", async () => {
    const repo = await repoWith([]);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
    const primary = await temp();
    git(primary, "init", "-q");
    git(primary, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
    const worktree = join(await temp(), "wt");
    git(primary, "worktree", "add", "-q", worktree);
    // The .git file points to the git dir of the worktree through a symlink with no worktrees/ in its path.
    const link = join(await temp(), "admin");
    await symlink(join(primary, ".git", "worktrees", "wt"), link);
    await writeFile(join(worktree, ".git"), `gitdir: ${link}\n`);
    const log = vi.fn<(m: string) => void>();
    expect(stackSweepFromEnv({ repo, checkout: worktree, client, serial, env: {}, log })).toBeUndefined();
    expect(log.mock.calls).toEqual([[`stacks: the runner runs from the worktree ${worktree}: it does not sweep. Only the primary runner sweeps.`]]);
    const sweep = stackSweepFromEnv({ repo, checkout: primary, client, serial, env: {}, log });
    expect(sweep).toBeDefined();
    sweep!.stop();
  });

  it("gives no sweep when the repo is the checkout of the cli", async () => {
    const repo = await repoWith(["feat"]);
    await mkdir(join(repo, ".git"));
    const link = join(await temp(), "link");
    await symlink(repo, link);
    const log = vi.fn<(m: string) => void>();
    expect(stackSweepFromEnv({ repo, checkout: repo, client, serial, env: {}, log })).toBeUndefined();
    // The same checkout through a symlink, and with a slash at the end.
    expect(stackSweepFromEnv({ repo: `${repo}/`, checkout: link, client, serial, env: {}, log })).toBeUndefined();
    expect(log.mock.calls).toEqual([
      [`stacks: the repo ${repo} is the checkout of the runner: the runner does not sweep. Set WATCHTOWER_REPO to the target repo.`],
      [`stacks: the repo ${repo}/ is the checkout of the runner: the runner does not sweep. Set WATCHTOWER_REPO to the target repo.`],
    ]);
  });

  it("keeps the project of the main checkout and of the checkout of the cli", async () => {
    const repo = await repoWith(["wt-1"]);
    const checkout = await repoWith([], { mainProject: "wt-wt-1" });
    const dir = join(repo, ".worktrees", "wt-1");
    const { exec, downs } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", status: "done", worktree: dir })];
    const own = { runs: { listReadable: async () => ({ runs, unreadable: [] }), update: async () => run() }, watches: { list: async () => [watch("w1", DONE)] } };
    const log = vi.fn<(m: string) => void>();
    await stackSweepFromEnv({ repo, checkout, client: own, serial, env: {}, exec, log })!.sweep();
    expect(downs()).toEqual([]);
    expect(log.mock.calls).toEqual([[expect.stringContaining(`${dir} has the project wt-wt-1`)]]);
  });
});

describe("isWorktreeCheckout", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

  it("finds a worktree whose .git file does not point into a worktrees/ dir, by its git dir that is not the common git dir", async () => {
    const primary = await temp();
    git(primary, "init", "-q");
    git(primary, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
    const worktree = join(await temp(), "wt");
    git(primary, "worktree", "add", "-q", worktree);
    expect(isWorktreeCheckout(primary)).toBe(false);
    expect(isWorktreeCheckout(worktree)).toBe(true);
    // The .git file points to the git dir of the worktree through a symlink with no worktrees/ in its path.
    const link = join(await temp(), "admin");
    await symlink(join(primary, ".git", "worktrees", "wt"), link);
    await writeFile(join(worktree, ".git"), `gitdir: ${link}\n`);
    expect(isWorktreeCheckout(worktree)).toBe(true);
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

  it("with absolute, gives no project whose first compose file is not an absolute path", () => {
    const out = JSON.stringify([
      { Name: "a", ConfigFiles: "/r/.worktrees/a/compose.yaml" },
      { Name: "stdin", ConfigFiles: "-" },
      { Name: "rel", ConfigFiles: "docker/compose.yaml" },
    ]);
    expect(parseComposeLs(out, { absolute: true })).toEqual([{ name: "a", dir: "/r/.worktrees/a" }]);
    expect(parseComposeLs(out).map((p) => p.name)).toEqual(["a", "stdin", "rel"]);
  });

  const warning = "WARNING: Error parsing config file (/root/.docker/config.json): unexpected end of JSON input";
  const warn = "WARN[0000] Error parsing config file";
  const array = JSON.stringify([{ Name: "a", ConfigFiles: "/r/.worktrees/a/compose.yaml" }]);

  it("reads the projects as with no warning, when a warning line is before or after the JSON", () => {
    const projects = [{ name: "a", dir: "/r/.worktrees/a" }];
    expect(parseComposeLs(`${warning}\n${array}\n`)).toEqual(projects);
    expect(parseComposeLs(`${array}\n${warn}\n`)).toEqual(projects);
    expect(parseComposeLs(`${warning}\n  ${array}\n${warn}`)).toEqual(projects);
  });

  it("throws for only warning lines: docker compose ls gives [] when it lists no project", () => {
    expect(() => parseComposeLs(`${warning}\n${warn}\n`)).toThrow("no JSON line");
  });

  it("throws for a JSON line that does not parse, with a warning line or not", () => {
    expect(() => parseComposeLs(`${warning}\n[{"Name": "cut\n`)).toThrow();
  });
});

describe("the sweep in the runner", () => {
  function runnerWith(stacks: StackSweepPort | undefined, clock: { t: number }, log: (line: string) => void = () => {}) {
    return createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      client: fakeClient().client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      ...(stacks && { stacks }),
      stackSweepMs: 5 * 60_000,
      pollMs: 1_000,
      now: () => clock.t,
      log,
      lease: TEST_LEASE,
    });
  }

  it("removes no worktree when the checkout of the runner is a git worktree, as the WORKTREE test of the Makefile finds it", async () => {
    const repo = await repoWith(["wt-1"]);
    const dir = join(repo, ".worktrees", "wt-1");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
    const primary = await temp();
    git(primary, "init", "-q");
    git(primary, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
    const checkout = join(await temp(), "wt");
    git(primary, "worktree", "add", "-q", checkout);
    const { exec } = fakeExec({}, lsOf(repo, ["wt-1"]));
    const runs = [run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", worktree: dir })];
    const client = { runs: { listReadable: async () => ({ runs, unreadable: [] }), update: async () => run() }, watches: { list: async () => [watch("w1", DONE)] } };
    const serial: Serial = (fn) => fn();
    const fromEnv = (from: string) => stackSweepFromEnv({ repo, checkout: from, client, serial, env: {}, exec, log: () => {} });
    const serve = async (stacks: StackSweepPort | undefined) => {
      const runner = runnerWith(stacks, { t: 1_000_000 });
      const signal = new AbortController();
      const serving = runner.serve(signal.signal);
      await new Promise((r) => setTimeout(r, 100));
      signal.abort();
      await serving;
      await runner.stop();
    };
    await serve(fromEnv(checkout));
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(true);
    // The primary runner sweeps, and removes the worktree.
    await serve(fromEnv(primary));
    expect(existsSync(dir)).toBe(false);
  });

  it("sweeps at the start, then at most once in stackSweepMs", async () => {
    const sweep = vi.fn(async () => {});
    const clock = { t: 1_000_000 };
    const runner = runnerWith({ sweep, stop: vi.fn(), slot: () => undefined }, clock);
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

  it("logs stacks: <err> for a sweep that throws", async () => {
    const lines: string[] = [];
    const sweep = vi.fn(async () => {
      throw new Error("x");
    });
    const runner = runnerWith({ sweep, stop: vi.fn(), slot: () => undefined }, { t: 1_000_000 }, (line) => lines.push(line));
    const signal = new AbortController();
    const serving = runner.serve(signal.signal);
    await vi.waitFor(() => expect(lines).toContain("stacks: Error: x"));
    signal.abort();
    await serving;
    await runner.stop();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("stops the sweep at stop()", async () => {
    const stop = vi.fn();
    const runner = runnerWith({ sweep: async () => {}, stop, slot: () => undefined }, { t: 0 });
    await runner.stop();
    expect(stop).toHaveBeenCalled();
  });

  it("waits at stop() for the sweep that runs", async () => {
    let endSweep!: () => void;
    const sweep = vi.fn(() => new Promise<void>((r) => (endSweep = r)));
    const runner = runnerWith({ sweep, stop: vi.fn(), slot: () => undefined }, { t: 0 });
    const signal = new AbortController();
    const serving = runner.serve(signal.signal);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalled());
    signal.abort();
    let stopped = false;
    const stopping = runner.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    endSweep();
    await stopping;
    await serving;
    expect(stopped).toBe(true);
  });

  it("runs the make worktree of a dev run, and its turn, after the make down of the sweep there", async () => {
    const repo = await repoWith(["wt-12"]);
    const dir = join(repo, ".worktrees", "wt-12");
    const events: string[] = [];
    const { worktrees, release: releaseMake } = queuedWorktrees(repo, events);
    // A done watch of WT-12 with a stack. Its make down waits for the release.
    const { exec, release: releaseDown } = gatedExec([{ Name: "wt-wt-12", Status: "running(4)", ConfigFiles: join(dir, "compose.yaml") }], events);
    const runs = [run({ id: "r0", watchId: "w0", issue: "WT-12", status: "done", worktree: dir })];
    const { sweep: stacks } = sweepWith(repo, runs, [watch("w0", DONE)], exec, [repo], { serial: worktrees.serial });
    const { fake, client } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run({ kind: "dev" }));
    const q = fakeQuery(async function* () {
      yield init("sdk-1");
      yield result();
    });
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: q.query,
      toolset: q.toolset,
      linear: fakeLinear(issue()),
      github: fakeGitHub(),
      worktrees,
      stacks,
      log: () => {},
    });
    const sweeping = stacks.sweep();
    await vi.waitFor(() => expect(events).toEqual(["make down start"]));
    await runner.claim();
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual(["make down start"]);
    expect(q.calls).toHaveLength(0);
    releaseDown();
    await sweeping;
    await vi.waitFor(() => expect(events).toEqual(["make down start", "make down end", "make worktree wt-12 start"]));
    releaseMake();
    await runner.idle();
    expect(q.calls).toHaveLength(1);
    expect(q.calls[0]!.options.cwd).toBe(dir);
    await runner.stop();
  });
});
