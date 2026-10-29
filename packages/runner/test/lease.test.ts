import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiTimeoutError, type Client, type InProgressWatch } from "@watchtower/contract";
import type { ChangeStream, StreamEvent } from "../src/events.ts";
import { createRunner, LEASE_RENEW_MS, serveUntilStop } from "../src/runner.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, init, result, run, settled, type Script } from "./fakes.ts";

const A = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
const B = { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 };

const done: Script = async function* () {
  yield init("sdk-1");
  yield result();
};

// A script that waits until stop() aborts its query.
const untilAborted: Script = async function* ({ options }) {
  yield init("sdk-1");
  await new Promise((_, reject) => options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
};

// One runner process on the shared fake API.
function runnerOn(
  client: Client,
  lease: { runner: string; pid: number },
  script: Script = done,
  { pollMs = 5, changes }: { pollMs?: number; changes?: ChangeStream } = {},
) {
  const logs: string[] = [];
  const linear = fakeLinear();
  const github = fakeGitHub();
  const runner = createRunner({
    client,
    query: fakeQuery(script).query,
    linear,
    github,
    worktrees: fakeWorktrees(),
    pollMs,
    changes,
    lease,
    log: (line) => logs.push(line),
  });
  return { runner, logs, linear, github };
}

// A stream of GET /events that the test drives. It ends only when its signal aborts.
function fakeChanges() {
  let send: (event: StreamEvent) => void = () => {};
  let signal: AbortSignal | undefined;
  const changes: ChangeStream = (onEvent, s) => {
    send = onEvent;
    signal = s;
    return new Promise((resolve) => s.addEventListener("abort", () => resolve(), { once: true }));
  };
  return { changes, send: (event: StreamEvent) => send(event), signal: () => signal };
}

// The calls of the work of a tick: the poll, the claim, the sync, the report of the claim and the merge check.
const work = (fake: ReturnType<typeof fakeClient>["fake"]) =>
  fake.wakeups.pending.mock.calls.length +
  fake.runs.claim.mock.calls.length +
  fake.issues.cursor.mock.calls.length +
  fake.runner.report.mock.calls.length +
  fake.inProgress.list.mock.calls.length;

// Before each poll, a take of the lease after the previous poll. A tick that only renews takes the lease and
// does no work, so the takes and the polls do not pair by index.
function expectTakeBeforeEachPoll(fake: ReturnType<typeof fakeClient>["fake"]) {
  const takes = fake.runner.lease.mock.invocationCallOrder;
  const polls = fake.wakeups.pending.mock.invocationCallOrder;
  expect(polls.length).toBeGreaterThan(0);
  polls.forEach((poll, i) => {
    const previous = polls[i - 1] ?? 0;
    expect(takes.some((take) => take > previous && take < poll), `a take before poll ${i}`).toBe(true);
  });
}

// The count of the takes before each poll, after the previous poll.
function takesBeforeEachPoll(fake: ReturnType<typeof fakeClient>["fake"]): number[] {
  const takes = fake.runner.lease.mock.invocationCallOrder;
  const polls = fake.wakeups.pending.mock.invocationCallOrder;
  return polls.map((poll, i) => takes.filter((take) => take > (polls[i - 1] ?? 0) && take < poll).length);
}

const leaseCalls = (fake: ReturnType<typeof fakeClient>["fake"], who: { runner: string }) =>
  fake.runner.lease.mock.calls.filter(([input]) => input.runner === who.runner).length;

describe("the runner lease", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the lease before the work of each tick", async () => {
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A);
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runner.lease.mock.calls.length).toBeGreaterThanOrEqual(3));
    stop.abort();
    expect(await serving).toBe("stopped");
    await a.runner.stop();
    // A take before each poll, and before the first claim.
    expectTakeBeforeEachPoll(fake);
    expect(fake.runner.lease.mock.invocationCallOrder[0]!).toBeLessThan(fake.runs.claim.mock.invocationCallOrder[0]!);
    expect(lease.holder).toEqual({ ...A, expiresAt: expect.any(String) });
    expect(a.logs).toEqual(["lease: this runner (pid 101) holds the runner lease."]);
  });

  it("takes the lease before each work, also on the ticks that only renew", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    // Work at 0 s, 30 s and 60 s. The ticks at 10, 20, 40 and 50 s only renew.
    await vi.advanceTimersByTimeAsync(60_000);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await serving).toBe("stopped");
    await a.runner.stop();
    expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fake.runner.lease.mock.calls.length).toBeGreaterThan(fake.wakeups.pending.mock.calls.length);
    expectTakeBeforeEachPoll(fake);
    // A renew-only take does not stand in for the take of a working tick: one take before the first poll,
    // and pollMs / LEASE_RENEW_MS takes between two polls, the last one on the working tick.
    const gaps = fake.wakeups.pending.mock.calls.length - 1;
    expect(takesBeforeEachPoll(fake)).toEqual([1, ...Array(gaps).fill(30_000 / LEASE_RENEW_MS)]);
  });

  it("waits while another runner holds the lease, logs the pid of the holder once, and takes it on its release", async () => {
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A);
    const b = runnerOn(client, B);
    const stopA = new AbortController();
    const servingA = a.runner.serve(stopA.signal);
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled());
    stopA.abort();
    await servingA;
    await a.runner.stop();
    // A stopped with SIGKILL: it holds the lease, and B waits.
    const before = work(fake);

    const stopB = new AbortController();
    const servingB = b.runner.serve(stopB.signal);
    await vi.waitFor(() => expect(leaseCalls(fake, B)).toBeGreaterThanOrEqual(3));
    expect(work(fake)).toBe(before);
    expect(b.linear.listIssues).not.toHaveBeenCalled();
    expect(b.logs).toEqual([
      `lease: the runner with pid 101 holds the runner lease until ${lease.holder!.expiresAt}. This runner waits for it.`,
    ]);

    await a.runner.release();
    await vi.waitFor(() => expect(lease.holder?.runner).toBe(B.runner));
    await vi.waitFor(() => expect(work(fake)).toBeGreaterThan(before));
    stopB.abort();
    expect(await servingB).toBe("stopped");
    await b.runner.stop();
    expect(b.logs.at(-1)).toBe("lease: this runner (pid 202) holds the runner lease.");
  });

  it("does not check the PRs of the open watches for a merge while another runner holds the lease", async () => {
    const { fake, client, lease } = fakeClient();
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    fake.inProgress.list.mockResolvedValue([{ id: "w1", prUrl, prMergedAt: null, mergeDoneAt: null } as InProgressWatch]);
    const b = runnerOn(client, B);
    b.github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T09:00:00.000Z", base: "main" });
    lease.holder = { ...A, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const stop = new AbortController();
    const serving = b.runner.serve(stop.signal);
    await vi.waitFor(() => expect(leaseCalls(fake, B)).toBeGreaterThanOrEqual(3));
    expect(b.github.prState).not.toHaveBeenCalled();
    expect(fake.watches.merged).not.toHaveBeenCalled();

    // The same watch gets the check once this runner holds the lease.
    lease.holder = null;
    await vi.waitFor(() => expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: "2026-10-28T09:00:00.000Z" }));
    stop.abort();
    await serving;
    await b.runner.stop();
  });

  it("takes the lease of a killed runner after it expires", async () => {
    const { fake, client, lease } = fakeClient();
    const b = runnerOn(client, B);
    lease.holder = { ...A, expiresAt: new Date(Date.now() + 100).toISOString() };
    const stop = new AbortController();
    const serving = b.runner.serve(stop.signal);
    await vi.waitFor(() => expect(leaseCalls(fake, B)).toBeGreaterThanOrEqual(2));
    expect(fake.runs.claim).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled());
    expect(lease.holder?.runner).toBe(B.runner);
    stop.abort();
    await serving;
    await b.runner.stop();
  });

  it("stops as on SIGTERM and exits 1 when another runner took the lease", async () => {
    const { fake, client, lease } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run());
    const a = runnerOn(client, A, untilAborted);
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));

    // B takes the lease: A's lease expired while the API was down, for example.
    lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(await exit).toBe(1);
    expect(a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.");
    expect(fake.runner.release).not.toHaveBeenCalled();
    expect(lease.holder.runner).toBe(B.runner);
  });

  it("skips the tick when the take fails without a 409, and the turns in progress go on", async () => {
    const { fake, client, lease } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run());
    const a = runnerOn(client, A, untilAborted);
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));

    // The API is down.
    fake.runner.lease.mockRejectedValue(new ApiTimeoutError(10_000));
    await settled();
    const before = work(fake);
    const takes = fake.runner.lease.mock.calls.length;
    await vi.waitFor(() => expect(fake.runner.lease.mock.calls.length).toBeGreaterThanOrEqual(takes + 3));
    expect(work(fake)).toBe(before);
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(a.logs.filter((l) => l.startsWith("lease: ApiTimeoutError"))).toEqual([
      "lease: ApiTimeoutError: the API did not answer in 10 s. The runner skips this tick.",
    ]);

    // The API is back: the runner renews its lease and works.
    fake.runner.lease.mockRestore();
    await vi.waitFor(() => expect(work(fake)).toBeGreaterThan(before));
    expect(lease.holder?.runner).toBe(A.runner);
    stop.abort();
    expect(await serving).toBe("stopped");
    await a.runner.stop();
  });

  it("releases the lease after stop() ends on a clean stop, so the next runner takes it at once", async () => {
    const { fake, client, lease } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run());
    const a = runnerOn(client, A, untilAborted);
    const b = runnerOn(client, B);
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));

    stop.abort();
    expect(await exit).toBe(0);
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.");
    expect(fake.runner.release.mock.calls).toEqual([[{ runner: A.runner }, expect.anything()]]);
    expect(fake.runner.release.mock.invocationCallOrder[0]).toBeGreaterThan(fake.runs.interrupt.mock.invocationCallOrder[0]!);
    expect(lease.holder).toBeNull();

    const stopB = new AbortController();
    const servingB = b.runner.serve(stopB.signal);
    await vi.waitFor(() => expect(lease.holder?.runner).toBe(B.runner));
    expect(leaseCalls(fake, B)).toBe(1);
    stopB.abort();
    await servingB;
    await b.runner.stop();
  });

  it("renews the lease each 10 s, so one take that times out does not let it expire, and works only each pollMs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const b = runnerOn(client, B, done, { pollMs: 30_000 });
    const stop = new AbortController();
    const servingA = a.runner.serve(stop.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.holder?.runner).toBe(A.runner);
    const servingB = b.runner.serve(stop.signal);
    await vi.advanceTimersByTimeAsync(500);

    // The next take of A times out after 10 s.
    fake.runner.lease.mockImplementationOnce(
      () => new Promise((_, reject) => setTimeout(() => reject(new ApiTimeoutError(10_000)), 10_000)),
    );
    await vi.advanceTimersByTimeAsync(90_000);
    expect(lease.holder?.runner).toBe(A.runner);
    expect(b.logs.filter((l) => l.includes("pid 202) holds"))).toEqual([]);
    expect(leaseCalls(fake, A)).toBeGreaterThanOrEqual(8);
    // Work at 0 s, 30 s, 60 s and 90 s: not on each renew.
    expect(fake.runs.claim.mock.calls.length).toBeLessThanOrEqual(4);
    expect(fake.wakeups.pending.mock.calls.length).toBeLessThanOrEqual(4);

    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await servingA).toBe("stopped");
    expect(await servingB).toBe("stopped");
    await a.runner.stop();
    await b.runner.stop();
  });

  it("does not claim after a poll that took longer than the lease", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    fake.wakeups.pending.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            // The lease of A expired during the poll, and B took it.
            lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
            resolve([]);
          }, 61_000),
        ),
    );
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(await serving).toBe("lost");
    expect(fake.runs.claim).not.toHaveBeenCalled();
    await a.runner.stop();
  });

  it("ends the change stream, not the stop signal, when another runner took the lease", async () => {
    const { fake, client, lease } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run());
    const stream = fakeChanges();
    const a = runnerOn(client, A, untilAborted, { changes: stream.changes });
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    expect(stream.signal()?.aborted).toBe(false);

    lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 2_000));
    expect(await Promise.race([exit, timeout])).toBe(1);
    expect(stream.signal()?.aborted).toBe(true);
    expect(stop.signal.aborted).toBe(false);
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.");
  });

  it("takes the lease at once on a change of the runner report while it waits for the lease", async () => {
    const { fake, client, lease } = fakeClient();
    const stream = fakeChanges();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const b = runnerOn(client, B, done, { pollMs: 30_000, changes: stream.changes });
    const stopA = new AbortController();
    const exitA = serveUntilStop(a.runner, stopA.signal);
    await vi.waitFor(() => expect(lease.holder?.runner).toBe(A.runner));
    const stopB = new AbortController();
    const servingB = b.runner.serve(stopB.signal);
    await vi.waitFor(() => expect(leaseCalls(fake, B)).toBe(1));
    await settled();

    stopA.abort();
    expect(await exitA).toBe(0);
    expect(lease.holder).toBeNull();
    // The DELETE of the lease changes the runner report.
    stream.send({ kind: "change", topic: "runner_report" });
    await vi.waitFor(() => expect(lease.holder?.runner).toBe(B.runner), { timeout: 2_000 });
    stopB.abort();
    expect(await servingB).toBe("stopped");
    await b.runner.stop();
  });
});
