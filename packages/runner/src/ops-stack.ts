import { readFileSync } from "node:fs";
import { open, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunStackService } from "@watchtower/contract";
import { envValue } from "./dotenv.ts";
import { type Exec, type ExecOptions, startTime, tail } from "./ops-exec.ts";
import { lines, parseComposePs } from "./ops-parse.ts";
import { CONTRACT_PATTERN, SERVICES } from "./ops-steps.ts";

// The most lines of .data/runner.log that a result keeps.
const LOG_LINES = 40;

// The reads of the stack and of the runner of the checkout at cwd: docker compose ps of the project of the checkout,
// the runner of .data/runner.pid, its log and the DIGEST of its package.
export function createStack({ exec, options, cwd }: { exec: Exec; options: ExecOptions; cwd: string }) {
  // The project name of .env wins over the shell, as in the Makefile.
  async function project(): Promise<string | null> {
    return envValue(await readFile(join(cwd, ".env"), "utf8").catch(() => ""), "COMPOSE_PROJECT_NAME");
  }

  // The arguments of docker compose for the project of the checkout.
  async function compose(...args: string[]): Promise<string[]> {
    const name = await project();
    return ["compose", ...(name ? ["-p", name] : []), ...args];
  }

  // The services of the stack, with a missing service as state "missing". timeout: the most time of docker compose ps.
  async function services(timeout?: number): Promise<RunStackService[]> {
    const args = await compose("ps", "--all", "--format", "json", ...SERVICES);
    const { exitCode, output } = await exec("docker", args, { ...options, ...(timeout ? { timeout } : {}) });
    if (exitCode !== 0) throw new Error(`docker compose ps exited with ${exitCode}: ${tail(output, 500)}`);
    const found = parseComposePs(output);
    return SERVICES.map((s) => found.find((f) => f.name === s) ?? { name: s, state: "missing", health: null });
  }

  const runnerPid = () => runnerPidOf(cwd);

  async function runnerLogTail(): Promise<string> {
    const file = await open(join(cwd, ".data", "runner.log")).catch(() => null);
    if (!file) return "";
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 16_384);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
      return lines(buffer.toString("utf8")).slice(-LOG_LINES).join("\n");
    } finally {
      await file.close();
    }
  }

  // The DIGEST of the runner package of the runner of .data/runner.pid: the bin starts the runner with the cwd
  // packages/runner of its package. Null when no runner runs, or when the package of the runner has no DIGEST that is
  // 64 lowercase hex characters.
  async function runnerPackageDigest(): Promise<string | null> {
    const pid = await runnerPid();
    if (pid === null) return null;
    const dir = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (dir === null) return null;
    const digest = (await readFile(join(dir, "..", "..", "DIGEST"), "utf8").catch(() => "")).trim();
    return CONTRACT_PATTERN.test(digest) ? digest : null;
  }

  return { compose, services, runnerPid, runnerLogTail, runnerPackageDigest };
}

// The pid of <dir>/.data/runner.pid when that process is alive and started at or before the mtime of the file
// plus 1 s (the 1 s resolution of btime and the mtime), as runner_pid_file of the Makefile. Else null: after
// an exit, the system can give the pid to a new process (WT-495). Without the start time (no /proc), null.
export async function runnerPidOf(dir: string): Promise<number | null> {
  const file = join(dir, ".data", "runner.pid");
  const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as { code?: string }).code !== "EPERM") return null;
  }
  const started = startSeconds(pid);
  const mtime = await stat(file).then((s) => Math.floor(s.mtimeMs / 1000), () => null);
  return started !== null && mtime !== null && started <= mtime + 1 ? pid : null;
}

// Linux gives the start time of /proc/<pid>/stat in USER_HZ ticks, and USER_HZ is 100 on each architecture.
const CLK_TCK = 100;

// The start time of a process in seconds since the epoch: btime of /proc/stat plus the ticks of startTime.
function startSeconds(pid: number): number | null {
  const ticks = Number(startTime(pid) ?? NaN);
  let btime = NaN;
  try {
    btime = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  } catch {}
  return Number.isInteger(ticks) && Number.isInteger(btime) ? btime + Math.floor(ticks / CLK_TCK) : null;
}
