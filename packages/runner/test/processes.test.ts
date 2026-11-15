import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProcessPort, RUN_ID_ENV } from "../src/processes.ts";

const exec = promisify(execFile);
const port = createProcessPort();
// The runs of the test. afterEach kills what a failed test leaves.
const runs: string[] = [];

afterEach(async () => {
  for (const runId of runs.splice(0)) await port.killRun(runId);
});

// Waits until the scan finds the count of processes of the run, with a sleep between two scans: no busy loop.
async function until(runId: string, count: number): Promise<number[]> {
  const scan = createProcessPort({ rounds: 1 });
  for (let i = 0; i < 100; i++) {
    const { left } = await scan.killRun(runId);
    if (left.length === count) return left;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no ${count} processes of ${runId}`);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.runIf(process.platform === "linux")("the /proc port", () => {
  it("kills each process with the marker of the run, also after setsid and nohup, and no process of another run", async () => {
    const stopped = randomUUID();
    const other = randomUUID();
    runs.push(stopped, other);
    // sh exits at once: each sleep leaves the tree of the test, and setsid leaves its group and its session too.
    await exec("sh", ["-c", "setsid sleep 600 >/dev/null 2>&1 & nohup sleep 600 >/dev/null 2>&1 &"], {
      env: { ...process.env, [RUN_ID_ENV]: stopped },
    });
    const kept = spawn("sleep", ["600"], { env: { ...process.env, [RUN_ID_ENV]: other }, stdio: "ignore" });
    const pids = await until(stopped, 2);
    expect(pids).toHaveLength(2);
    expect(await until(other, 1)).toEqual([kept.pid]);

    const killed = await port.killRun(stopped);

    // sh exited, so no sleep is a child of the test process: children is empty.
    expect(killed).toEqual({ killed: expect.arrayContaining(pids), left: [], children: [] });
    expect(killed.killed).toHaveLength(2);
    expect(await createProcessPort({ rounds: 1 }).killRun(stopped)).toEqual({ killed: [], left: [], children: [] });
    expect(alive(kept.pid!)).toBe(true);
  });

  it("gives the pids of the last scan when processes of the run are left after KILL_ROUNDS scans", async () => {
    const runId = randomUUID();
    runs.push(runId);
    spawn("sleep", ["600"], { env: { ...process.env, [RUN_ID_ENV]: runId }, stdio: "ignore" });
    const [pid] = await until(runId, 1);
    // A kill that does nothing: the process stays.
    const stubborn = createProcessPort({ kill: () => {}, rounds: 3, waitMs: 10 });
    // The sleep is a child of the test process, as the Claude Code process of a turn is a child of the runner.
    expect(await stubborn.killRun(runId)).toEqual({ killed: [pid], left: [pid], children: [pid] });
  });
});
