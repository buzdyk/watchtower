import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { DiskSpace } from "@watchtower/contract";
import { commandEnv, type Exec, type ExecResult, spawnExec } from "./ops.ts";

export type Statfs = { bsize: number; blocks: number; bavail: number };

// A child process that reads the statfs of one path.
export type DiskChild = {
  // Settles with the statfs values, or rejects with the error of the child.
  result: Promise<Statfs>;
  // Settles when the child exits, or when it does not start. A child in a stuck syscall can stay alive after SIGKILL.
  exited: Promise<void>;
  kill: () => void;
};
export type ReadInChild = (path: string) => DiskChild;

export type DiskPort = {
  // The least free bytes on each disk. Below it on one disk, the runner claims no run and resumes no run.
  minFree: number;
  // Reads the free space of each disk. A disk that the runner cannot read gives its error, not a throw.
  // The calls are serial: a check that starts while an earlier one runs gets "still hangs" for each path.
  check: () => Promise<DiskSpace[]>;
  // Kills the live children of the checks, and the prune that runs. A check that runs settles at once with an error.
  stop?: () => void;
  // Runs the prune script, with commandEnv (no WATCHTOWER_RUN) and the default PRUNE_AGE.
  // Settles by the time limit: a prune that does not end in time is killed and exits 124.
  prune?: () => Promise<ExecResult>;
};

// The docker prune of the runner package: the recipe of make prune (docs/stack.md). The package has it, so a runner
// from the package can prune also when WATCHTOWER_REPO and the checkout of the cli have no make prune.
export const PRUNE_SCRIPT = fileURLToPath(new URL("../bin/prune", import.meta.url));

// Docker keeps its images, containers and volumes in /var/lib/docker. The repo, the worktrees and the
// Agent SDK sessions are on the disk of /. The two can be different disks.
export const DOCKER_DISK = "/var/lib/docker";
export const DISK_PATHS = [DOCKER_DISK, "/"];
export const GIB = 1024 ** 3;
export const MIN_FREE_ENV = "WATCHTOWER_DISK_MIN_FREE_GIB";
const DEFAULT_MIN_FREE_GIB = 5;
// The most time that the statfs of one path gets. A failing disk or a stuck mount can hang statfs.
export const DISK_TIMEOUT_MS = 10_000;
// After a prune, the runner starts no new prune for this time, also when the docker disk is still low.
export const PRUNE_COOLDOWN_MS = 60 * 60_000;
// The most time that a prune gets. On a full docker disk, dockerd can hang, and a docker command of the prune
// does not return.
export const PRUNE_TIMEOUT_MS = 30 * 60_000;
// The report carries the limit in bytes as a safe integer, so the limit cannot be more than this.
const MAX_MIN_FREE_GIB = Math.floor(Number.MAX_SAFE_INTEGER / GIB);

// Each path is read in a child process. A statfs that hangs in the runner keeps a thread of the node
// thread pool for good. After a few checks, each fs call of the runner waits. The check settles on its
// own timer, not on the exit of the child.
export function createDisk({
  minFree,
  paths = DISK_PATHS,
  timeoutMs = DISK_TIMEOUT_MS,
  readInChild = statfsInChild,
  pruneScript,
  pruneTimeoutMs = PRUNE_TIMEOUT_MS,
  exec = spawnExec,
  env = process.env,
}: {
  minFree: number;
  paths?: string[];
  timeoutMs?: number;
  readInChild?: ReadInChild;
  // The prune script, PRUNE_SCRIPT for the runner. It runs in its own directory. Without it, the port has no prune.
  pruneScript?: string;
  pruneTimeoutMs?: number;
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
}): DiskPort {
  // The child of each path that has not exited. While it is alive, the path gets no new child.
  const live = new Map<string, DiskChild>();
  // The reads that run. stop() settles them.
  const pending = new Set<(error: string) => void>();
  // stop() aborts it, and so kills the prune that runs.
  const pruneStop = new AbortController();
  let stopped = false;

  async function read(path: string): Promise<DiskSpace> {
    try {
      const { bsize, blocks, bavail } = await readOnce(path);
      const free = bavail * bsize;
      const size = blocks * bsize;
      // The report carries the bytes as safe integers. A product that is larger cannot go in the report.
      if (!Number.isSafeInteger(free) || !Number.isSafeInteger(size)) {
        throw new Error(`statfs of ${path} gave more bytes than a safe integer`);
      }
      return { path, free, size, error: null };
    } catch (err) {
      return { path, free: null, size: null, error: (err instanceof Error ? err.message : String(err)) || "unknown error" };
    }
  }

  function readOnce(path: string): Promise<Statfs> {
    if (stopped) return Promise.reject(new Error("the runner stops"));
    if (live.has(path)) return Promise.reject(new Error(`statfs of ${path} still hangs from an earlier check`));
    const child = readInChild(path);
    live.set(path, child);
    void child.exited.finally(() => {
      if (live.get(path) === child) live.delete(path);
    });
    return new Promise<Statfs>((resolve, reject) => {
      const settle = (error: string) => {
        clearTimeout(timer);
        pending.delete(settle);
        child.kill();
        reject(new Error(error));
      };
      const timer = setTimeout(() => settle(`statfs of ${path} did not answer in ${timeoutMs / 1000} s`), timeoutMs);
      pending.add(settle);
      child.result.then(
        (value) => {
          clearTimeout(timer);
          pending.delete(settle);
          resolve(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          pending.delete(settle);
          reject(err);
        },
      );
    });
  }

  // The env of the prune has no PRUNE_AGE, so the prune uses the default of the script.
  const pruneEnv = commandEnv(env);
  delete pruneEnv.PRUNE_AGE;

  return {
    minFree,
    check: () => Promise.all(paths.map(read)),
    stop: () => {
      stopped = true;
      for (const settle of [...pending]) settle("the runner stops");
      for (const child of live.values()) child.kill();
      pruneStop.abort();
    },
    ...(pruneScript !== undefined && {
      prune: async () => {
        if (stopped) return { exitCode: 127, output: "the runner stops\n" };
        // The time limit aborts the prune as stop() does, and the result says that the prune did not end.
        const timeout = AbortSignal.timeout(pruneTimeoutMs);
        const signal = AbortSignal.any([pruneStop.signal, timeout]);
        const result = await exec(pruneScript, [], { cwd: dirname(pruneScript), env: pruneEnv, signal });
        if (!timeout.aborted || pruneStop.signal.aborted) return result;
        const output = result.output.replace(/The operation was aborted\n$/, "");
        return { exitCode: 124, output: `${output}the prune did not end in ${pruneTimeoutMs / 60_000} min\n` };
      },
    }),
  };
}

// Prints the statfs values of the path in process.argv[1] as JSON, or the error on stderr with exit code 1.
const STATFS_SCRIPT = `require("node:fs").statfs(process.argv[1], (err, s) => {
  if (err) { process.stderr.write(err.message); process.exitCode = 1; return; }
  process.stdout.write(JSON.stringify({ bsize: s.bsize, blocks: s.blocks, bavail: s.bavail }));
});`;

// Reads the statfs of one path in a child node process that runs the script.
export function statfsInChild(path: string, script = STATFS_SCRIPT): DiskChild {
  const child = spawn(process.execPath, ["-e", script, "--", path], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  // "close" comes after the exit of the child and the end of its pipes, so the result reads all of stdout.
  // A failed spawn gives "error". A kill() can give one more "error", so the listener stays.
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  // "exit" comes when the child exits, also while a grandchild keeps the pipes open.
  const exited = new Promise<void>((resolve) => {
    child.on("error", () => resolve());
    child.once("exit", () => resolve());
  });
  const result = closed.then(({ code, signal }) => {
    if (code !== 0) throw new Error(stderr.trim() || `statfs of ${path} exited with ${signal ?? `code ${code}`}`);
    let value: unknown;
    try {
      value = JSON.parse(stdout);
    } catch {
      value = undefined;
    }
    const { bsize, blocks, bavail } = (value ?? {}) as Partial<Statfs>;
    if (![bsize, blocks, bavail].every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) {
      throw new Error(`statfs of ${path} gave bad output: ${JSON.stringify(stdout.slice(0, 200))}`);
    }
    return { bsize, blocks, bavail } as Statfs;
  });
  return {
    result,
    exited,
    // After SIGKILL, the child and its pipes do not keep the event loop of the runner alive. A child in a
    // stuck syscall, or a grandchild with the pipes, can stay alive, and the runner process can still exit.
    kill: () => {
      child.kill("SIGKILL");
      child.unref();
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
}

// The disks with less free space than minFree. A disk that the runner could not read is not low.
export function lowDisks(disks: DiskSpace[], minFree: number): DiskSpace[] {
  return disks.filter((d) => d.free !== null && d.free < minFree);
}

// The limit in bytes, from WATCHTOWER_DISK_MIN_FREE_GIB. 0 holds no run. Throws on a value that is not a
// number of 0 or more, and on a value with more bytes than a safe integer, which the report cannot carry.
export function minFreeFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env[MIN_FREE_ENV]?.trim();
  if (!value) return DEFAULT_MIN_FREE_GIB * GIB;
  const gib = Number(value);
  const bytes = Math.round(gib * GIB);
  if (!Number.isFinite(gib) || gib < 0 || !Number.isSafeInteger(bytes)) {
    throw new Error(`${MIN_FREE_ENV} must be a number of GiB, from 0 to ${MAX_MIN_FREE_GIB}.`);
  }
  return bytes;
}

export function formatGib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}
