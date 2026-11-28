import { type DiskSpace, ReportDisk } from "@watchtower/contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createDisk,
  type DiskChild,
  type DiskPort,
  GIB,
  lowDisks,
  minFreeFromEnv,
  PRUNE_COOLDOWN_MS,
  PRUNE_TIMEOUT_MS,
  type Statfs,
  statfsInChild,
} from "../src/disk.ts";
import type { Exec, ExecResult } from "../src/ops.ts";
import { createRunner } from "../src/runner.ts";
import { draft,
  draftDoc,
  extraction,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  MAIN_SHA,
  replyRound,
  result,
  run,
  RUNNER_ID,
  TEST_LEASE,
  wakeup,
  WT,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

const MIN_FREE = 5 * GIB;
const space = (path: string, free: number | null, error: string | null = null, size = 100 * GIB): DiskSpace => ({
  path,
  free,
  size: free === null ? null : size,
  error,
});
const roomy = [space("/var/lib/docker", 40 * GIB), space("/", 30 * GIB)];
const full = [space("/var/lib/docker", 2 * GIB), space("/", 30 * GIB)];

// A child that answers with the values, or fails with the error.
function answers(values: Statfs | Error) {
  const kill = vi.fn();
  const child: DiskChild = {
    result: values instanceof Error ? Promise.reject(values) : Promise.resolve(values),
    exited: Promise.resolve(),
    kill,
  };
  return { child, kill };
}

// A child in a stuck syscall: it never answers and does not exit after SIGKILL.
function hangs() {
  const kill = vi.fn();
  const child: DiskChild = { result: new Promise(() => {}), exited: new Promise(() => {}), kill };
  return { child, kill };
}

const execFileAsync = promisify(execFile);
const hasMkfifo = (() => {
  try {
    execFileSync("sh", ["-c", "command -v mkfifo"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const slow = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createDisk", () => {
  it("reads the free and the whole size of each path, in bytes", async () => {
    const readInChild = vi.fn((path: string) =>
      answers(path === "/" ? { bsize: 4096, blocks: 1000, bavail: 250 } : { bsize: 1024, blocks: 10, bavail: 0 }).child,
    );
    const disk = createDisk({ minFree: MIN_FREE, readInChild });
    expect(disk.minFree).toBe(MIN_FREE);
    expect(await disk.check()).toEqual([
      { path: "/var/lib/docker", free: 0, size: 10 * 1024, error: null },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
  });

  it("gives the error of a path that it cannot read, and reads the other paths", async () => {
    const readInChild = vi.fn((path: string) =>
      path === "/var/lib/docker"
        ? answers(new Error("ENOENT: no such file or directory, statfs '/var/lib/docker'")).child
        : answers({ bsize: 4096, blocks: 1000, bavail: 250 }).child,
    );
    expect(await createDisk({ minFree: MIN_FREE, readInChild }).check()).toEqual([
      { path: "/var/lib/docker", free: null, size: null, error: "ENOENT: no such file or directory, statfs '/var/lib/docker'" },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
  });

  it("gives an error for a path with more bytes than a safe integer, and reads the other paths", async () => {
    const readInChild = vi.fn((path: string) =>
      answers(path === "/" ? { bsize: 4096, blocks: 1000, bavail: 250 } : { bsize: 4096, blocks: 2 ** 50, bavail: 1 }).child,
    );
    const disks = await createDisk({ minFree: MIN_FREE, readInChild }).check();
    expect(disks).toEqual([
      { path: "/var/lib/docker", free: null, size: null, error: "statfs of /var/lib/docker gave more bytes than a safe integer" },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
    expect(ReportDisk.safeParse({ held: false, minFree: MIN_FREE, disks }).success).toBe(true);
  });

  it("reads the real disk of / in a child with the statfs of node", async () => {
    const [root] = await createDisk({ minFree: 0, paths: ["/"] }).check();
    expect(root!.error).toBeNull();
    expect(root!.size).toBeGreaterThan(0);
  });

  it("gives the statfs error of the child", async () => {
    const [missing] = await createDisk({ minFree: 0, paths: ["/no/such/path"] }).check();
    expect(missing).toEqual({
      path: "/no/such/path",
      free: null,
      size: null,
      error: expect.stringContaining("ENOENT"),
    });
  });

  it.each([
    ["bad output", 'process.stdout.write("nope")', 'statfs of / gave bad output: "nope"'],
    ["values that are not numbers", 'process.stdout.write(JSON.stringify({ bsize: "1", blocks: 1, bavail: 1 }))', "statfs of / gave bad output"],
    ["fractions", 'process.stdout.write(JSON.stringify({ bsize: 1.5, blocks: 1, bavail: 1 }))', "statfs of / gave bad output"],
    ["negative values", 'process.stdout.write(JSON.stringify({ bsize: 1, blocks: 1, bavail: -1 }))', "statfs of / gave bad output"],
    ["a non-zero exit", "process.exit(3)", "statfs of / exited with code 3"],
  ])("gives an error for %s of the child", async (_, script, error) => {
    const readInChild = (path: string) => statfsInChild(path, script);
    const [root] = await createDisk({ minFree: 0, paths: ["/"], readInChild }).check();
    expect(root).toEqual({ path: "/", free: null, size: null, error: expect.stringContaining(error) });
  });

  it("gives the spawn error of a child that does not start, and starts a new child on the next check", async () => {
    const execPath = process.execPath;
    process.execPath = "/no/such/node";
    try {
      const child = statfsInChild("/");
      await expect(child.result).rejects.toThrow(/ENOENT/);
      await child.exited;
      const readInChild = vi.fn((path: string) => statfsInChild(path));
      const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 5000, readInChild });
      expect(await disk.check()).toEqual([{ path: "/", free: null, size: null, error: expect.stringMatching(/ENOENT/) }]);
      await slow(0);
      expect(await disk.check()).toEqual([{ path: "/", free: null, size: null, error: expect.stringMatching(/ENOENT/) }]);
      expect(readInChild).toHaveBeenCalledTimes(2);
    } finally {
      process.execPath = execPath;
    }
  });

  it("kills a real child that does not answer in time, and settles on time", async () => {
    let child: DiskChild | undefined;
    const readInChild = (path: string) => (child = statfsInChild(path, "setInterval(() => {}, 1e9)"));
    const started = Date.now();
    const [root] = await createDisk({ minFree: 0, paths: ["/"], timeoutMs: 200, readInChild }).check();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(root).toEqual({ path: "/", free: null, size: null, error: "statfs of / did not answer in 0.2 s" });
    const exited = await Promise.race([child!.exited.then(() => true), slow(1000).then(() => false)]);
    expect(exited).toBe(true);
  });

  it("settles exited when the child exits, while a grandchild keeps the pipes open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-disk-"));
    const pidFile = join(dir, "pid");
    onTestFinished(async () => {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 0) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    });
    // The grandchild gets the stdout and stderr of the child, and sleeps for 5 s after the child exits.
    const hold = `const g = require("node:child_process").spawn("sleep", ["5"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); process.exit(0);`;
    const child = statfsInChild("/", hold);
    // The pipes close only on kill(), and the child printed no values.
    child.result.catch(() => {});
    const exited = await Promise.race([child.exited.then(() => true), slow(1000).then(() => false)]);
    child.kill();
    expect(exited).toBe(true);
  });

  it("lets the runner process exit after stop, while a killed child keeps its pipes open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-disk-"));
    const pidFile = join(dir, "pid");
    onTestFinished(async () => {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      try {
        if (pid > 0) process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await rm(dir, { recursive: true, force: true });
    });
    // The child gives its stdout and stderr to a grandchild that sleeps for 5 s, so the pipes stay open
    // after the SIGKILL of the child.
    const hold = `const g = require("node:child_process").spawn("sleep", ["5"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setInterval(() => {}, 1e9);`;
    const script = join(dir, "runner.mts");
    await writeFile(
      script,
      `import { createDisk, statfsInChild } from ${JSON.stringify(fileURLToPath(new URL("../src/disk.ts", import.meta.url)))};
const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 1000, readInChild: (p) => statfsInChild(p, ${JSON.stringify(hold)}) });
const [root] = await disk.check();
process.stdout.write(JSON.stringify({ error: root.error, stopAt: Date.now() }));
disk.stop();
`,
    );
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      timeout: 10_000,
    });
    // The time comes from the script just before the stop, so the start of tsx and the check do not count.
    const { error, stopAt } = JSON.parse(stdout) as { error: string; stopAt: number };
    const elapsed = Date.now() - stopAt;
    expect(error).toBe("statfs of / did not answer in 1 s");
    // Without the grandchild, no process holds the pipes, and the test does not show the bug.
    await expect(readFile(pidFile, "utf8")).resolves.toMatch(/^\d+$/);
    expect(elapsed).toBeLessThan(2000);
  }, 15_000);

  it("sends SIGKILL to a child that does not answer, and settles while the child stays alive", async () => {
    const hung = hangs();
    const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 20, readInChild: () => hung.child });
    expect(await disk.check()).toEqual([{ path: "/", free: null, size: null, error: "statfs of / did not answer in 0.02 s" }]);
    expect(hung.kill).toHaveBeenCalledOnce();
  });

  it("starts no new child for a path while the child of an earlier check is alive", async () => {
    const hung = hangs();
    const readInChild = vi.fn(() => hung.child);
    const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 20, readInChild });
    await disk.check();
    expect(await disk.check()).toEqual([
      { path: "/", free: null, size: null, error: "statfs of / still hangs from an earlier check" },
    ]);
    expect(readInChild).toHaveBeenCalledOnce();
  });

  it("starts a new child for the path when the hung child exits", async () => {
    let exit!: () => void;
    const killed: DiskChild = { result: new Promise(() => {}), exited: new Promise((resolve) => (exit = resolve)), kill: vi.fn() };
    const readInChild = vi
      .fn<(path: string) => DiskChild>()
      .mockReturnValueOnce(killed)
      .mockReturnValueOnce(answers({ bsize: 1, blocks: 10, bavail: 5 }).child);
    const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 20, readInChild });
    await disk.check();
    exit();
    await slow(0);
    expect(await disk.check()).toEqual([{ path: "/", free: 5, size: 10, error: null }]);
  });

  it("gives the values of the path that answers when the other path hangs", async () => {
    const hung = hangs();
    const readInChild = (path: string) =>
      path === "/var/lib/docker" ? hung.child : answers({ bsize: 4096, blocks: 1000, bavail: 250 }).child;
    const disks = await createDisk({ minFree: MIN_FREE, timeoutMs: 20, readInChild }).check();
    expect(disks).toEqual([
      { path: "/var/lib/docker", free: null, size: null, error: "statfs of /var/lib/docker did not answer in 0.02 s" },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
    expect(lowDisks(disks, MIN_FREE)).toEqual([space("/", 250 * 4096, null, 1000 * 4096)]);
  });

  it("starts no child for a check after stop", async () => {
    const readInChild = vi.fn(() => answers({ bsize: 1, blocks: 10, bavail: 5 }).child);
    const disk = createDisk({ minFree: 0, paths: ["/"], readInChild });
    disk.stop!();
    expect(await disk.check()).toEqual([{ path: "/", free: null, size: null, error: "the runner stops" }]);
    expect(readInChild).not.toHaveBeenCalled();
  });

  it("kills the live children on stop, and the check that runs settles at once", async () => {
    const hung = hangs();
    const disk = createDisk({ minFree: 0, paths: ["/"], timeoutMs: 60_000, readInChild: () => hung.child });
    const checking = disk.check();
    disk.stop!();
    expect(await checking).toEqual([{ path: "/", free: null, size: null, error: "the runner stops" }]);
    expect(hung.kill).toHaveBeenCalled();
  });
});

describe("the prune of createDisk", () => {
  it("runs the prune script in its directory, with no WATCHTOWER_RUN, no state of make and no PRUNE_AGE", async () => {
    const exec = vi.fn<Exec>(async () => ({ exitCode: 0, output: "prune: done\n" }));
    const env = { PATH: "/usr/bin", WATCHTOWER_RUN: "run-1", MAKEFLAGS: "-j2", PRUNE_AGE: "1h", HOME: "/home/x" };
    const disk = createDisk({ minFree: MIN_FREE, pruneScript: "/pkg/bin/prune", exec, env });
    expect(await disk.prune!()).toEqual({ exitCode: 0, output: "prune: done\n" });
    expect(exec).toHaveBeenCalledExactlyOnceWith("/pkg/bin/prune", [], {
      cwd: "/pkg/bin",
      env: { PATH: "/usr/bin", HOME: "/home/x" },
      signal: expect.any(AbortSignal),
    });
    expect(env.WATCHTOWER_RUN).toBe("run-1");
  });

  it("has no prune without the prune script", () => {
    expect(createDisk({ minFree: MIN_FREE }).prune).toBeUndefined();
  });

  it("aborts the prune on stop, and starts no prune after stop", async () => {
    const exec = vi.fn<Exec>(() => new Promise(() => {}));
    const disk = createDisk({ minFree: MIN_FREE, pruneScript: "/pkg/bin/prune", exec });
    void disk.prune!();
    const { signal } = exec.mock.calls[0]![2];
    expect(signal!.aborted).toBe(false);
    disk.stop!();
    expect(signal!.aborted).toBe(true);
    expect((await disk.prune!()).exitCode).not.toBe(0);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("kills a real prune script and the docker command of its shell on stop, and the prune settles at once", async () => {
    const dir = await sleepingPrune();
    const disk = createDisk({ minFree: MIN_FREE, pruneScript: join(dir, "prune") });
    const pruning = disk.prune!();
    const pid = await vi.waitFor(
      async () => {
        const pid = Number(await readFile(join(dir, "child.pid"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5000 },
    );
    const started = Date.now();
    disk.stop!();
    const result = await pruning;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toEqual({ exitCode: 127, output: expect.stringContaining("The operation was aborted"), stdout: expect.any(String), stderr: expect.stringContaining("The operation was aborted") });
    // The shell of the recipe dies with make, and its child must not live on.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })));
  });

  it("kills a real prune script that does not end in the time limit, and the prune settles with exit code 124", async () => {
    const dir = await sleepingPrune();
    const disk = createDisk({ minFree: MIN_FREE, pruneScript: join(dir, "prune"), pruneTimeoutMs: 1500 });
    const started = Date.now();
    const pruning = disk.prune!();
    // The pid is read while the prune runs: the file can be empty for a moment, and pid 0 is the group of the test.
    const pid = await vi.waitFor(
      async () => {
        const pid = Number(await readFile(join(dir, "child.pid"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 1500 },
    );
    const result = await pruning;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toEqual({ exitCode: 124, output: expect.stringMatching(/the prune did not end in .* min\n$/) });
    expect(result.output).not.toContain("The operation was aborted");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })));
  });

  it("has a time limit of 30 minutes, and a stop before it gives the abort error", async () => {
    expect(PRUNE_TIMEOUT_MS).toBe(30 * 60_000);
    const hung = createDisk({ minFree: MIN_FREE, pruneScript: "/pkg/bin/prune", exec: abortable(vi.fn()), pruneTimeoutMs: 60_000 });
    const pruning = hung.prune!();
    hung.stop!();
    expect(await pruning).toEqual({ exitCode: 127, output: "The operation was aborted\n" });
  });

  it("gives the abort error for a stop, also when the time limit ends before the prune settles", async () => {
    // An exec that settles 100 ms after its abort: the time limit of 50 ms ends after the stop and before the settle.
    const late: Exec = (_file, _args, { signal }) =>
      new Promise((resolve) => {
        signal!.addEventListener(
          "abort",
          () => setTimeout(() => resolve({ exitCode: 127, output: "The operation was aborted\n" }), 100),
          { once: true },
        );
      });
    const disk = createDisk({ minFree: MIN_FREE, pruneScript: "/pkg/bin/prune", exec: late, pruneTimeoutMs: 50 });
    const pruning = disk.prune!();
    disk.stop!();
    expect(await pruning).toEqual({ exitCode: 127, output: "The operation was aborted\n" });
  });

  it("lets the runner process exit after stop, while the prune runs a command in the shell of the recipe", async () => {
    const dir = await sleepingPrune();
    const script = join(dir, "runner.mts");
    await writeFile(
      script,
      `import { existsSync } from "node:fs";
import { createDisk } from ${JSON.stringify(fileURLToPath(new URL("../src/disk.ts", import.meta.url)))};
const disk = createDisk({ minFree: ${MIN_FREE}, pruneScript: ${JSON.stringify(join(dir, "prune"))} });
void disk.prune();
while (!existsSync(${JSON.stringify(join(dir, "child.pid"))})) await new Promise((resolve) => setTimeout(resolve, 20));
process.stdout.write(String(Date.now()));
disk.stop();
`,
    );
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      timeout: 10_000,
    });
    expect(Date.now() - Number(stdout)).toBeLessThan(2000);
  }, 15_000);
});

// An exec that never ends by itself: it settles as spawnExec does when its signal aborts.
function abortable(calls: (signal: AbortSignal) => void): Exec {
  return (_file, _args, { signal }) =>
    new Promise((resolve) => {
      calls(signal!);
      signal!.addEventListener("abort", () => resolve({ exitCode: 127, output: "The operation was aborted\n" }), {
        once: true,
      });
    });
}

// A temp directory with a prune script that runs more than one command in its shell, as bin/prune does.
// The child of the shell writes its pid to child.pid and sleeps. The test kills a child that stays alive.
async function sleepingPrune(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wt-prune-"));
  onTestFinished(async () => {
    const pid = Number(await readFile(join(dir, "child.pid"), "utf8").catch(() => ""));
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "prune"), "#!/bin/sh\necho started; sh -c 'echo $$ > child.pid; exec sleep 30'; echo after\n", { mode: 0o755 });
  return dir;
}

describe("lowDisks", () => {
  it("gives the disks below the limit, and not a disk at the limit or one that it could not read", () => {
    const disks = [space("/a", MIN_FREE - 1), space("/b", MIN_FREE), space("/c", null, "EACCES")];
    expect(lowDisks(disks, MIN_FREE)).toEqual([disks[0]]);
  });
});

describe("minFreeFromEnv", () => {
  it("is 5 GiB without the variable, or with an empty one", () => {
    expect(minFreeFromEnv({})).toBe(5 * GIB);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: " " })).toBe(5 * GIB);
  });

  it("reads GiB, also a part of one, and 0", () => {
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "20" })).toBe(20 * GIB);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "0.5" })).toBe(GIB / 2);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "0" })).toBe(0);
  });

  it.each(["-1", "five", "5GB", "Infinity", "1e7", "1e300"])("rejects %s", (value) => {
    expect(() => minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: value })).toThrow(
      "WATCHTOWER_DISK_MIN_FREE_GIB must be a number of GiB, from 0 to 8388607.",
    );
  });

  it("gives a limit that the report accepts, also the largest limit", () => {
    const largest = Math.floor(Number.MAX_SAFE_INTEGER / GIB);
    const minFree = minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: String(largest) });
    expect(() => ReportDisk.parse({ minFree, disks: roomy, held: false })).not.toThrow();
    expect(() => minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: String(largest + 1) })).toThrow();
  });
});

function setup(disks: DiskSpace[] | (() => Promise<DiskSpace[]>) | DiskPort) {
  const { fake, client } = fakeClient();
  fake.runs.get.mockImplementation(async (id: string) =>
    run({ id, kind: "scoping", status: "waiting", sdkSessionId: "sdk-1", worktree: "/repo", lastHeartbeatAt: run().createdAt }),
  );
  const q = fakeQuery(async function* () {
    yield init("sdk-1");
    yield result();
  });
  const linear = fakeLinear();
  const logs: string[] = [];
  const clock = { now: 0 };
  const port: DiskPort = Array.isArray(disks)
    ? { minFree: MIN_FREE, check: async () => disks }
    : typeof disks === "function"
      ? { minFree: MIN_FREE, check: disks }
      : disks;
  const disk: DiskPort & { check: ReturnType<typeof vi.fn<DiskPort["check"]>> } = {
    ...port,
    check: vi.fn<DiskPort["check"]>(port.check),
  };
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    disk,
    diskReportMs: 60_000,
    log: (line) => logs.push(line),
    now: () => clock.now,
  });
  return { fake, runner, calls: q.calls, linear, logs, clock, disk };
}

describe("the disks of the runner", () => {
  it("claims no run while a disk is below the limit, and reports the hold", async () => {
    const { fake, runner, calls, logs } = setup(full);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(fake.disk.report).toHaveBeenCalledExactlyOnceWith({ minFree: MIN_FREE, disks: full, held: true }, WT);
    expect(logs).toEqual([
      "disk: /var/lib/docker has 2.0 GiB free, less than 5.0 GiB. The runner claims no run and resumes no run until the disk has space.",
    ]);
  });

  it("claims when each disk has space, and reports the disks", async () => {
    const { fake, runner } = setup(roomy);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).toHaveBeenCalledExactlyOnceWith({ minFree: MIN_FREE, disks: roomy, held: false }, WT);
  });

  it("holds nothing for a disk that it cannot read, and reports and logs the error", async () => {
    const disks = [space("/var/lib/docker", null, "EACCES: permission denied"), space("/", 30 * GIB)];
    const { fake, runner, logs } = setup(disks);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).toHaveBeenCalledWith({ minFree: MIN_FREE, disks, held: false }, WT);
    expect(logs).toEqual(["disk: cannot read /var/lib/docker: EACCES: permission denied"]);
  });

  it("holds nothing when the check throws", async () => {
    const { fake, runner, logs } = setup(async () => {
      throw new Error("boom");
    });
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).not.toHaveBeenCalled();
    expect(logs).toEqual(["disk: Error: boom"]);
  });

  it("holds nothing when the check of the disks that the port gave throws", async () => {
    // A port that breaks its type: the check after the read throws on it.
    const { fake, runner, logs } = setup(async () => null as unknown as DiskSpace[]);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^disk: TypeError: /);
  });

  it("resumes no run on a wakeup while a disk is low, and keeps the wakeup", async () => {
    const { fake, runner, calls } = setup(full);
    fake.wakeups.pending.mockResolvedValue([
      wakeup(),
      wakeup({ id: "w2", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "w3", reason: "runner-restarted", refId: "run1" }),
    ]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("files an extraction while a disk is low: the filing writes only to Linear", async () => {
    const { fake, runner, linear } = setup(full);
    fake.extractions.get.mockResolvedValueOnce(extraction());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup(), wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(fake.wakeups.ack).toHaveBeenCalledExactlyOnceWith("wk1");
    await runner.stop();
  });

  it("does not read the disks on a poll with no wakeup that starts a turn", async () => {
    const { fake, runner, disk } = setup(full);
    fake.extractions.get.mockResolvedValueOnce(extraction());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.stop();
    expect(disk.check).not.toHaveBeenCalled();
  });

  it("sends the round of a send-replies wakeup on a full disk, with no turn and no read of the disks", async () => {
    const { fake, runner, calls, disk } = setup(full);
    fake.runs.get.mockResolvedValue(run({ kind: "answer", worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12" }));
    fake.watches.replyRounds.mockResolvedValue([replyRound({ pushSha: MAIN_SHA })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "send-replies", refId: "rr1" })]);
    await runner.poll();
    await runner.idle();
    await runner.stop();
    expect(calls).toHaveLength(0);
    expect(fake.replyRounds.finish).toHaveBeenCalledWith("rr1", expect.objectContaining({ wakeupId: "wk1", status: "sent" }));
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(disk.check).not.toHaveBeenCalled();
  });

  it("resumes the run on the next poll when the disk has space again, and logs the end of the hold once", async () => {
    let disks = full;
    const { fake, runner, calls, logs } = setup(async () => disks);
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.poll();
    expect(calls).toHaveLength(0);
    disks = roomy;
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]).mockResolvedValue([]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    await runner.claim();
    await runner.stop();
    expect(logs.filter((l) => l.startsWith("disk:"))).toEqual([
      expect.stringContaining("/var/lib/docker has 2.0 GiB free"),
      "disk: no disk is below the limit. Runs start again.",
    ]);
  });

  it("reports a change of the hold at once, and the same state at most once each diskReportMs", async () => {
    let disks = roomy;
    const { fake, runner, clock } = setup(async () => disks);
    await runner.claim();
    clock.now = 59_999;
    disks = [space("/var/lib/docker", 39 * GIB), space("/", 30 * GIB)];
    await runner.claim();
    expect(fake.disk.report).toHaveBeenCalledTimes(1);
    clock.now = 60_000;
    await runner.claim();
    expect(fake.disk.report).toHaveBeenCalledTimes(2);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks, held: false }, WT);
    clock.now = 60_001;
    disks = full;
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: full, held: true }, WT);
  });

  it("reports the same state after the clock steps back past the last report", async () => {
    const { fake, runner, clock } = setup(roomy);
    clock.now = 100_000;
    await runner.claim();
    clock.now = 100_001;
    await runner.claim();
    expect(fake.disk.report).toHaveBeenCalledTimes(1);
    clock.now = 1000;
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(2);
  });

  it("reports the same state once when the clock does not move between two checks", async () => {
    const { fake, runner, clock } = setup(roomy);
    clock.now = 100_000;
    await runner.claim();
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(1);
  });

  it("logs the report error and goes on", async () => {
    const { fake, runner, logs } = setup(roomy);
    fake.disk.report.mockRejectedValueOnce(new Error("api down"));
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(logs).toEqual(["disk: report failed: Error: api down"]);
  });

  it("logs the same report error once while the api is down, and again after a report that works", async () => {
    const { fake, runner, clock, logs } = setup(full);
    fake.disk.report
      .mockRejectedValueOnce(new Error("api down"))
      .mockRejectedValueOnce(new Error("api down"))
      .mockImplementationOnce(async (input) => ({ report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } }))
      .mockRejectedValueOnce(new Error("api down"));
    for (const t of [0, 1000, 2000, 62_000]) {
      clock.now = t;
      await runner.claim();
      await runner.idle();
    }
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(4);
    expect(logs.filter((l) => l.startsWith("disk: report failed"))).toEqual([
      "disk: report failed: Error: api down",
      "disk: report failed: Error: api down",
    ]);
  });

  it("does not say that a disk has space when the low disk becomes one that it cannot read", async () => {
    let disks = full;
    const { runner, logs } = setup(async () => disks);
    await runner.claim();
    disks = [space("/var/lib/docker", null, "EIO: i/o error"), space("/", 30 * GIB)];
    await runner.claim();
    await runner.stop();
    expect(logs).toEqual([
      expect.stringContaining("/var/lib/docker has 2.0 GiB free"),
      "disk: no disk is below the limit. Runs start again.",
      "disk: cannot read /var/lib/docker: EIO: i/o error",
    ]);
  });

  it("reports a hold again on the next check when its report failed", async () => {
    let disks = roomy;
    const { fake, runner, clock, logs } = setup(async () => disks);
    await runner.claim();
    disks = full;
    fake.disk.report.mockRejectedValueOnce(new Error("api down"));
    await runner.claim();
    await runner.idle();
    expect(fake.disk.report).toHaveBeenCalledTimes(2);
    clock.now = 1000;
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: full, held: true }, WT);
    expect(logs.filter((l) => l.includes("claims no run"))).toHaveLength(1);
  });

  it("publishes a scoping-complete wakeup while a disk is low", async () => {
    const { fake, runner, disk } = setup(full);
    fake.drafts.get.mockResolvedValue(draft({ docs: [draftDoc({ publishedAt: "2026-10-22T09:00:00.000Z" })] }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w9", reason: "scoping-complete", refId: "WT-12" })]);
    await runner.poll();
    await runner.idle();
    await runner.stop();
    expect(disk.check).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
    expect(fake.drafts.published).toHaveBeenCalledExactlyOnceWith("WT-12", { runId: "run1", wakeupId: "w9" });
  });

  it("publishes after 3 checks with a hung disk, and the hung disk holds no run", async () => {
    const hung = hangs();
    const readInChild = vi.fn((path: string) =>
      path === "/var/lib/docker" ? hung.child : answers({ bsize: GIB, blocks: 100, bavail: 30 }).child,
    );
    const { fake, runner, logs, disk } = setup(createDisk({ minFree: MIN_FREE, timeoutMs: 20, readInChild }));
    for (let i = 0; i < 3; i++) await runner.claim();
    expect(readInChild.mock.calls.filter(([path]) => path === "/var/lib/docker")).toHaveLength(1);
    expect(fake.runs.claim).toHaveBeenCalledTimes(3);
    fake.drafts.get.mockResolvedValue(draft({ docs: [draftDoc({ publishedAt: "2026-10-22T09:00:00.000Z" })] }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ runId: "run2" }), wakeup({ id: "w9", reason: "scoping-complete", refId: "WT-12" })]);
    await runner.poll();
    await runner.idle();
    await runner.stop();
    expect(disk.check).toHaveBeenCalledTimes(4);
    expect(fake.drafts.published).toHaveBeenCalledExactlyOnceWith("WT-12", { runId: "run1", wakeupId: "w9" });
    expect(logs).toEqual([
      "disk: cannot read /var/lib/docker: statfs of /var/lib/docker did not answer in 0.02 s",
      "disk: cannot read /var/lib/docker: statfs of /var/lib/docker still hangs from an earlier check",
      // The forced sync after the publish checks the Linear team first.
      "linear: LINEAR_TOKEN reads the Linear team WT.",
    ]);
  });

  // A FIFO with no writer blocks each open() for reading, as a stuck mount blocks statfs. 6 checks are more
  // than the 4 threads of the node thread pool. In the runner process, the blocked reads take each thread.
  it("still settles fs calls and publishes after 6 checks with a disk that hangs in a real child", async ({ skip }) => {
    skip(!hasMkfifo, "mkfifo is missing, and the test needs a FIFO");
    const dir = await mkdtemp(join(tmpdir(), "wt-disk-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    const blocks = `require("node:fs").open(${JSON.stringify(fifo)}, "r", () => {});`;
    const readInChild = vi.fn((path: string) =>
      path === "/var/lib/docker" ? statfsInChild(path, blocks) : answers({ bsize: GIB, blocks: 100, bavail: 30 }).child,
    );
    const { fake, runner, logs, disk } = setup(createDisk({ minFree: MIN_FREE, timeoutMs: 100, readInChild }));
    const dockerChildren = () =>
      readInChild.mock.calls.flatMap(([path], i) => (path === "/var/lib/docker" ? [readInChild.mock.results[i]!.value as DiskChild] : []));
    for (let i = 0; i < 5; i++) {
      await runner.claim();
      // The exit of a killed child comes some ms after the SIGKILL. Without the wait, the next check can come first.
      await Promise.race([Promise.all(dockerChildren().map((child) => child.exited)), slow(500)]);
    }
    expect(fake.runs.claim).toHaveBeenCalledTimes(5);
    const fsCalls = Promise.all([stat("/"), readdir("/"), stat(import.meta.filename), stat(dir), readdir(dir), stat(fifo)]);
    const settled = await Promise.race([fsCalls.then(() => true), slow(2000).then(() => false)]);
    expect(settled).toBe(true);
    fake.drafts.get.mockResolvedValue(draft({ docs: [draftDoc({ publishedAt: "2026-10-22T09:00:00.000Z" })] }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ runId: "run2" }), wakeup({ id: "w9", reason: "scoping-complete", refId: "WT-12" })]);
    await runner.poll();
    await runner.idle();
    await runner.stop();
    expect(disk.check).toHaveBeenCalledTimes(6);
    expect(fake.drafts.published).toHaveBeenCalledExactlyOnceWith("WT-12", { runId: "run1", wakeupId: "w9" });
    // The killed child exits and frees the path, so a later check starts a new child.
    expect(readInChild.mock.calls.filter(([path]) => path === "/var/lib/docker").length).toBeGreaterThanOrEqual(2);
    // The forced sync after the publish checks the Linear team first.
    const diskLines = logs.filter((line) => line !== "linear: LINEAR_TOKEN reads the Linear team WT.");
    expect(diskLines.length).toBeGreaterThanOrEqual(1);
    for (const line of diskLines) {
      expect(line).toMatch(/^disk: cannot read \/var\/lib\/docker: statfs of \/var\/lib\/docker (did not answer in 0\.1 s|still hangs from an earlier check)$/);
    }
  });

  it("stops while a disk child hangs, and kills the child", async () => {
    const hung = hangs();
    const { fake, runner } = setup(
      createDisk({ minFree: MIN_FREE, paths: ["/"], timeoutMs: 60_000, readInChild: () => hung.child }),
    );
    const claiming = runner.claim();
    await slow(0);
    const started = Date.now();
    await runner.stop();
    await claiming;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(hung.kill).toHaveBeenCalled();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.disk.report).not.toHaveBeenCalled();
  });

  it("claims no run and logs nothing when the check throws while the runner stops", async () => {
    let fail!: (err: Error) => void;
    const { fake, runner, logs } = setup(() => new Promise<DiskSpace[]>((_, reject) => (fail = reject)));
    const claiming = runner.claim();
    await slow(0);
    const stopping = runner.stop();
    fail(new Error("boom"));
    await stopping;
    await claiming;
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });
});

// A disk port with a fake prune. Each prune waits until the test settles it.
function pruning(disks: () => DiskSpace[], minFree = MIN_FREE) {
  const settles: ((result: ExecResult | Error) => void)[] = [];
  const prune = vi.fn(
    () =>
      new Promise<ExecResult>((resolve, reject) =>
        settles.push((result) => (result instanceof Error ? reject(result) : resolve(result))),
      ),
  );
  const stop = vi.fn();
  const port: DiskPort = { minFree, check: async () => disks(), prune, stop };
  const settle = (result: ExecResult | Error) => settles.at(-1)!(result);
  return { port, prune, stop, settle };
}

const PRUNE_LOG = "disk: /var/lib/docker is low, the runner runs bin/prune";

describe("the prune of the runner on a low docker disk", () => {
  it("prunes once on a low /var/lib/docker, and a check with space after the prune ends the hold", async () => {
    let disks = full;
    const p = pruning(() => disks);
    const { fake, runner, logs, disk } = setup(p.port);
    await runner.claim();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(p.prune).toHaveBeenCalledTimes(1);
    expect(logs).toContain(PRUNE_LOG);
    disks = roomy;
    p.settle({ exitCode: 0, output: "prune: build cache older than 72h\nTotal reclaimed space: 30GB\n" });
    await vi.waitFor(() => expect(logs).toContain("disk: no disk is below the limit. Runs start again."));
    expect(logs.slice(logs.indexOf(PRUNE_LOG) + 1)).toEqual([
      "disk: bin/prune exited with code 0",
      "disk: prune: build cache older than 72h",
      "disk: Total reclaimed space: 30GB",
      "disk: no disk is below the limit. Runs start again.",
    ]);
    expect(disk.check).toHaveBeenCalledTimes(2);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: roomy, held: false }, WT);
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(p.prune).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("a check that runs when the prune ends does not hide the space that the prune freed", async () => {
    // The second check reads the disks before the prune ends, and settles after it.
    let release!: () => void;
    const late = new Promise<void>((resolve) => (release = resolve));
    let checks = 0;
    const p = pruning(() => full);
    const { fake, runner, logs, disk } = setup({
      ...p.port,
      check: async () => {
        checks += 1;
        if (checks === 1) return full;
        if (checks === 2) {
          await late;
          return full;
        }
        return roomy;
      },
    });
    await runner.claim();
    const second = runner.claim();
    await vi.waitFor(() => expect(disk.check).toHaveBeenCalledTimes(2));
    p.settle({ exitCode: 0, output: "" });
    await vi.waitFor(() => expect(logs).toContain("disk: bin/prune exited with code 0"));
    release();
    await second;
    await vi.waitFor(() => expect(logs).toContain("disk: no disk is below the limit. Runs start again."));
    expect(disk.check).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: roomy, held: false }, WT);
    await runner.stop();
  });

  it("returns the hold at once and does not wait for the prune", async () => {
    const p = pruning(() => full);
    const { fake, runner } = setup(p.port);
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(p.prune).toHaveBeenCalledTimes(1);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("logs only the last lines of the output", async () => {
    let disks = full;
    const p = pruning(() => disks);
    const { runner, logs } = setup(p.port);
    await runner.claim();
    disks = roomy;
    const output = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
    p.settle({ exitCode: 0, output });
    await vi.waitFor(() => expect(logs).toContain("disk: no disk is below the limit. Runs start again."));
    const lines = logs.filter((l) => l.startsWith("disk: line "));
    expect(lines).toHaveLength(10);
    expect(lines.at(-1)).toBe("disk: line 30");
    await runner.stop();
  });

  it.each([
    ["exits non-zero", { exitCode: 2, output: "prune: docker is not reachable\n" }, ["disk: bin/prune exited with code 2", "disk: prune: docker is not reachable"]],
    ["does not start", { exitCode: 127, output: "spawn make ENOENT\n" }, ["disk: bin/prune exited with code 127", "disk: spawn make ENOENT"]],
    ["throws", new Error("boom"), ["disk: bin/prune exited with code 127", "disk: boom"]],
  ])("logs the exit and checks again when the prune %s, and the hold stays while the disk is low", async (_, result, lines) => {
    const p = pruning(() => full);
    const { fake, runner, logs, disk } = setup(p.port);
    await runner.claim();
    p.settle(result);
    await vi.waitFor(() => expect(disk.check).toHaveBeenCalledTimes(2));
    await runner.claim();
    expect(logs).toEqual([expect.stringContaining("/var/lib/docker has 2.0 GiB free"), PRUNE_LOG, ...lines]);
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(p.prune).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("starts no second prune while a prune runs, or before the cooldown ends, and one after it", async () => {
    const p = pruning(() => full);
    const { runner, clock, disk } = setup(p.port);
    await runner.claim();
    await runner.claim();
    expect(p.prune).toHaveBeenCalledTimes(1);
    clock.now = 1000;
    p.settle({ exitCode: 0, output: "" });
    await vi.waitFor(() => expect(disk.check).toHaveBeenCalledTimes(3));
    expect(p.prune).toHaveBeenCalledTimes(1);
    clock.now = 1000 + PRUNE_COOLDOWN_MS - 1;
    await runner.claim();
    expect(p.prune).toHaveBeenCalledTimes(1);
    clock.now = 1000 + PRUNE_COOLDOWN_MS;
    await runner.claim();
    expect(p.prune).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  it("starts a prune on a low docker disk after the clock steps back past the end of the last prune", async () => {
    const p = pruning(() => full);
    const { runner, clock, disk } = setup(p.port);
    clock.now = 100_000;
    await runner.claim();
    p.settle({ exitCode: 0, output: "" });
    await vi.waitFor(() => expect(disk.check).toHaveBeenCalledTimes(2));
    expect(p.prune).toHaveBeenCalledTimes(1);
    clock.now = 1000;
    await runner.claim();
    expect(p.prune).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  it("does not prune when only / is low", async () => {
    const p = pruning(() => [space("/var/lib/docker", 40 * GIB), space("/", 1 * GIB)]);
    const { fake, runner, logs } = setup(p.port);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(p.prune).not.toHaveBeenCalled();
    expect(logs).not.toContain(PRUNE_LOG);
  });

  it("does not prune with a limit of 0", async () => {
    const p = pruning(() => [space("/var/lib/docker", 0), space("/", 0)], 0);
    const { fake, runner } = setup(p.port);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(p.prune).not.toHaveBeenCalled();
  });

  it("does not prune with a disk port that has no prune", async () => {
    const { runner, logs } = setup({ minFree: MIN_FREE, check: async () => full });
    await runner.claim();
    await runner.stop();
    expect(logs).not.toContain(PRUNE_LOG);
  });

  it("logs a prune that does not end in the time limit, checks again, and starts no prune until the cooldown ends", async () => {
    const signals: AbortSignal[] = [];
    const port = createDisk({ minFree: MIN_FREE, pruneScript: "/pkg/bin/prune", exec: abortable((s) => signals.push(s)), pruneTimeoutMs: 50 });
    const { runner, logs, clock, disk } = setup({ ...port, check: async () => full });
    clock.now = 1000;
    await runner.claim();
    expect(signals).toHaveLength(1);
    await vi.waitFor(() => expect(disk.check).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(signals[0]!.aborted).toBe(true);
    expect(logs).toEqual([
      expect.stringContaining("/var/lib/docker has 2.0 GiB free"),
      PRUNE_LOG,
      "disk: bin/prune exited with code 124",
      expect.stringMatching(/^disk: the prune did not end in .* min$/),
    ]);
    clock.now = 1000 + PRUNE_COOLDOWN_MS - 1;
    await runner.claim();
    expect(signals).toHaveLength(1);
    clock.now = 1000 + PRUNE_COOLDOWN_MS;
    await runner.claim();
    expect(signals).toHaveLength(2);
    await runner.stop();
  });

  it("kills the prune on stop and does not wait for it, and logs and checks nothing after it", async () => {
    const p = pruning(() => full);
    const { runner, logs, disk } = setup(p.port);
    await runner.claim();
    const started = Date.now();
    await runner.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(p.stop).toHaveBeenCalled();
    p.settle({ exitCode: 127, output: "The operation was aborted\n" });
    await slow(10);
    expect(disk.check).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([expect.stringContaining("/var/lib/docker has 2.0 GiB free"), PRUNE_LOG]);
  });
});
