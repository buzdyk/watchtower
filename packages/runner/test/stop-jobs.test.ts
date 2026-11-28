import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiTimeoutError, type Client } from "@watchtower/contract";
import { createRunner, serveUntilStop, STOP_ACK_TIMEOUT_MS, STOP_JOBS_TIMEOUT_MS, STOP_RELEASE_TIMEOUT_MS } from "../src/runner.ts";
import { deferred, fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, init, result, run, type Script, settled, memoryBundleFs } from "./fakes.ts";

// The bound of the wait of stop() for the background jobs, and the timeout of the release (WT-695): a job call that
// hangs, or a release that does not answer, does not hold the exit past STOP_TIMEOUT of make runner.

const A = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
const B = { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 };

const MAKEFILE = fileURLToPath(new URL("../../../Makefile", import.meta.url));

const done: Script = async function* () {
  yield init("sdk-1");
  yield result();
};

function runnerOn(client: Client, script: Script = done) {
  const logs: string[] = [];
  const runner = createRunner({
    team: "WT",
    bundleFs: memoryBundleFs(),
    client,
    query: fakeQuery(script).query,
    linear: fakeLinear(),
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    pollMs: 5,
    lease: A,
    log: (line) => logs.push(line),
  });
  return { runner, logs };
}

// The lines of the jobs that still run at the bound.
const jobLines = (logs: string[]) => logs.filter((line) => line.startsWith("stop: jobs still running"));

const LOST = "lease: the runner with pid 202 took the runner lease. This runner stops.";

// A call that never answers.
const never = () => new Promise<never>(() => {});

// A runner whose sync hangs on the api: the read of the cursor never answers. serveUntilStop runs with real timers
// until the sync is in flight. After that, a new timer is fake, but a wait of serve that is already pending stays on
// a real timer.
async function hungSync(script?: Script) {
  const { fake, client, lease } = fakeClient();
  fake.issues.cursor.mockImplementation(never);
  const a = runnerOn(client, script);
  const stop = new AbortController();
  let code: number | undefined;
  const exit = serveUntilStop(a.runner, stop.signal).then((c) => (code = c));
  await vi.waitFor(() => expect(fake.issues.cursor).toHaveBeenCalled());
  await settled();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { fake, lease, ...a, stop, exit, code: () => code };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the wait of stop() for the background jobs", () => {
  it("waits for jobs that end before STOP_JOBS_TIMEOUT_MS, and logs no line", async () => {
    const { fake, client, lease } = fakeClient();
    const gate = deferred();
    fake.issues.cursor.mockImplementation(() => gate.promise.then(() => ({ at: null, keys: [], noSpans: [], project: null, rescoping: false, linearTeam: null })));
    const a = runnerOn(client);
    const stop = new AbortController();
    let code: number | undefined;
    const exit = serveUntilStop(a.runner, stop.signal).then((c) => (code = c));
    await vi.waitFor(() => expect(fake.issues.cursor).toHaveBeenCalled());
    await settled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stop.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(code).toBeUndefined();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await exit;
    expect(code).toBe(0);
    expect(jobLines(a.logs)).toEqual([]);
    expect(lease.holder).toBeNull();
  });

  it("stops the wait at STOP_JOBS_TIMEOUT_MS when a job call hangs, logs the jobs that still run, and releases the lease", async () => {
    const s = await hungSync();
    s.stop.abort();
    await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS - 1);
    expect(s.code()).toBeUndefined();
    expect(s.fake.runner.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await s.exit;
    expect(s.code()).toBe(0);
    expect(jobLines(s.logs)).toEqual([`stop: jobs still running after 5000 ms: sync`]);
    expect(s.fake.runner.release.mock.calls).toEqual([[{ runner: A.runner }, expect.objectContaining({ timeoutMs: STOP_RELEASE_TIMEOUT_MS })]]);
    expect(s.lease.holder).toBeNull();
  });

  it("ends the release that does not answer at STOP_RELEASE_TIMEOUT_MS, after the bound of the jobs", async () => {
    const s = await hungSync();
    // The client ends a call at its timeoutMs with ApiTimeoutError.
    s.fake.runner.release.mockImplementation(
      (_input, options) =>
        new Promise((_, reject) => {
          const timeoutMs = (options as { timeoutMs: number }).timeoutMs;
          setTimeout(() => reject(new ApiTimeoutError(timeoutMs)), timeoutMs);
        }),
    );
    s.stop.abort();
    await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS + STOP_RELEASE_TIMEOUT_MS - 1);
    expect(s.code()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await s.exit;
    expect(s.code()).toBe(0);
    expect(s.logs.filter((line) => line.startsWith("lease: release: "))).toEqual([
      `lease: release: ${new ApiTimeoutError(STOP_RELEASE_TIMEOUT_MS)}`,
    ]);
  });

  it("waits for a turn in flight past the bound", async () => {
    const gate = deferred();
    // The turn does not end at the abort: it ends when the gate opens.
    const turn: Script = async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    };
    const { fake, client } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run());
    fake.issues.cursor.mockImplementation(never);
    const a = runnerOn(client, turn);
    const stop = new AbortController();
    let code: number | undefined;
    const exit = serveUntilStop(a.runner, stop.signal).then((c) => (code = c));
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    await settled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stop.abort();
    await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS * 2);
    expect(code).toBeUndefined();
    expect(jobLines(a.logs)).toHaveLength(1);
    expect(fake.runner.release).not.toHaveBeenCalled();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await exit;
    expect(code).toBe(0);
    expect(fake.runner.release).toHaveBeenCalledTimes(1);
  });

  it("ends both stop() calls of a SIGTERM by the same deadline, and logs the line once", async () => {
    const s = await hungSync();
    s.stop.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    let second = false;
    const again = s.runner.stop().then(() => (second = true));
    await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS - 2_000 - 1);
    expect(second).toBe(false);
    expect(s.code()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([again, s.exit]);
    expect(second).toBe(true);
    expect(s.code()).toBe(0);
    expect(jobLines(s.logs)).toHaveLength(1);
  });

  it("sends no release after a lost lease, also when a job call hangs", async () => {
    const s = await hungSync();
    s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    // The next tick of serve sees the lost lease.
    await vi.waitFor(() => expect(s.logs).toContain(LOST));
    await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS);
    await s.exit;
    expect(s.code()).toBe(1);
    expect(jobLines(s.logs)).toHaveLength(1);
    expect(s.fake.runner.release).not.toHaveBeenCalled();
  });
});

describe("STOP_TIMEOUT of the Makefile", () => {
  // With no work of idle() and no lease call in flight, the jobs and the acks run in parallel, then the release runs.
  // A SIGKILL before the end of the release leaves the lease until it expires, and the next runner waits for it.
  it("is more than the bound of the jobs or the acks, plus the timeout of the release", () => {
    const match = readFileSync(MAKEFILE, "utf8").match(/^STOP_TIMEOUT \?= (\d+)$/m);
    if (!match) throw new Error('The Makefile has no line "STOP_TIMEOUT ?= <seconds>".');
    expect(Math.max(STOP_JOBS_TIMEOUT_MS, STOP_ACK_TIMEOUT_MS) + STOP_RELEASE_TIMEOUT_MS).toBeLessThan(Number(match[1]) * 1000);
  });
});
