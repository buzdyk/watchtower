import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, type Client, type DiskSpace, type InProgressWatch, LEASE_TTL_MS, Run, RUN_TURN_OF_OTHER_RUNNER, UnreadableRunError } from "@watchtower/contract";
import type { CheckoutPort, CheckoutUpdate } from "../src/checkout.ts";
import type { ChangeStream, StreamEvent } from "../src/events.ts";
import { SETUP_RUNNER_STOP } from "../src/claim.ts";
import { ACTIVITY_FLUSH_MS, createRunner, LEASE_LAPSED, LEASE_RENEW_MS, serveUntilStop } from "../src/runner.ts";
import { deferred, fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, init, issue, MAIN_SHA, release, result, run, settled, type Script, wakeup, memoryBundleFs, fakeProcesses } from "./fakes.ts";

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
  {
    pollMs = 5,
    changes,
    publishCwd,
    worktrees = fakeWorktrees(),
    ports,
  }: { pollMs?: number; changes?: ChangeStream; publishCwd?: string; worktrees?: ReturnType<typeof fakeWorktrees>; ports?: Pick<Parameters<typeof createRunner>[0], "disk" | "checkout" | "stacksReport"> } = {},
) {
  const logs: string[] = [];
  const linear = fakeLinear();
  const github = fakeGitHub();
  const fq = fakeQuery(script);
  const processes = fakeProcesses();
  const runner = createRunner({
    processes,
    team: "WT",
    bundleFs: memoryBundleFs(),
    client,
    query: fq.query,
    toolset: fq.toolset,
    linear,
    github,
    worktrees,
    pollMs,
    changes,
    lease,
    ...(publishCwd && { publishCwd }),
    ...ports,
    log: (line) => logs.push(line),
  });
  return { runner, logs, linear, github, processes, calls: fq.calls };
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

// The calls of each mock of the fake client, nested in its groups.
function allCalls(fake: object): number {
  const seen = new Set<object>();
  const count = (value: unknown): number => {
    if (vi.isMockFunction(value)) return value.mock.calls.length;
    if (value === null || typeof value !== "object" || seen.has(value)) return 0;
    seen.add(value);
    return Object.values(value).reduce((n: number, v) => n + count(v), 0);
  };
  return count(fake);
}

// The calls that the work of a wakeup starts with.
const started = (fake: ReturnType<typeof fakeClient>["fake"], a: ReturnType<typeof runnerOn>) =>
  a.calls.length +
  fake.runs.get.mock.calls.length +
  fake.drafts.get.mock.calls.length +
  fake.extractions.get.mock.calls.length +
  fake.wakeups.ack.mock.calls.length;

// The count of the takes before each poll, after the previous poll. A tick that only renews takes the lease
// and does no work, so the takes and the polls do not pair by index.
function takesBeforeEachPoll(fake: ReturnType<typeof fakeClient>["fake"]): number[] {
  const takes = fake.runner.lease.mock.invocationCallOrder;
  const polls = fake.wakeups.pending.mock.invocationCallOrder;
  return polls.map((poll, i) => takes.filter((take) => take > (polls[i - 1] ?? 0) && take < poll).length);
}

// Before each poll, a take of the lease after the previous poll.
function expectTakeBeforeEachPoll(fake: ReturnType<typeof fakeClient>["fake"]) {
  const counts = takesBeforeEachPoll(fake);
  expect(counts.length).toBeGreaterThan(0);
  counts.forEach((n, i) => expect(n, `the takes before poll ${i}`).toBeGreaterThan(0));
}

const leaseCalls = (fake: ReturnType<typeof fakeClient>["fake"], who: { runner: string }) =>
  fake.runner.lease.mock.calls.filter(([input]) => input.runner === who.runner).length;

// The wakeups that a poll after the stop must not work on: a resume, a publish, a send of replies and a filing.
const workWakeups = [
  wakeup({ id: "w-answer", reason: "question-answered", runId: "run1", refId: "q1" }),
  wakeup({ id: "w-publish", reason: "scoping-complete", runId: "run2", refId: "WT-1" }),
  wakeup({ id: "w-replies", reason: "send-replies", runId: "run3", refId: "rr1" }),
  wakeup({ id: "w-file", reason: "file-extraction", runId: "run4", refId: "x1" }),
];

describe("a poll call that hangs at the stop", () => {
  it.each([
    ["wakeups.pending", (fake: ReturnType<typeof fakeClient>["fake"], hang: Promise<unknown>) =>
      fake.wakeups.pending.mockImplementationOnce(() => hang.then(() => [...workWakeups]))],
    ["runs.listReadable", (fake: ReturnType<typeof fakeClient>["fake"], hang: Promise<unknown>) => {
      fake.wakeups.pending.mockResolvedValue([...workWakeups]);
      return fake.runs.listReadable.mockImplementationOnce(() => hang.then(() => ({ runs: [], unreadable: [] })));
    }],
  ])("exits 0 and releases the lease when %s does not answer, and the poll starts no work when it ends later", async (_call, hangOn) => {
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const hung = hangOn(fake, gate.promise);
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    expect(fake.runner.release.mock.calls).toEqual([[{ runner: A.runner }, expect.anything()]]);
    expect(lease.holder).toBeNull();
    // The signal cut the poll: no claim after it.
    expect(fake.runs.claim).not.toHaveBeenCalled();

    // The call answers after the stop. The poll starts no turn, publish, send of replies, filing or ack.
    gate.resolve();
    await settled();
    expect(started(fake, a)).toBe(0);
    expect(a.linear.createIssue).not.toHaveBeenCalled();
  });

  // WT-709: the stop of the runner aborts the setup of a claimed run. make worktree gets SIGTERM at once, and the
  // runner exits only after make exits.
  it("does not resolve while a make worktree of a setup runs, and aborts it with the runner-stop reason", async () => {
    const { fake, client } = fakeClient();
    fake.runs.claim.mockResolvedValueOnce(run({ kind: "dev" }));
    const worktrees = fakeWorktrees();
    const exited = deferred();
    let signal: AbortSignal | undefined;
    worktrees.ensureWorktree.mockImplementationOnce(async (input) => {
      signal = input.signal;
      await exited.promise;
      throw signal!.reason;
    });
    const a = runnerOn(client, A, done, { worktrees });
    const stop = new AbortController();
    let code: number | undefined;
    const exit = serveUntilStop(a.runner, stop.signal).then((c) => (code = c));
    await vi.waitFor(() => expect(worktrees.ensureWorktree).toHaveBeenCalled());
    stop.abort();
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
    expect(signal!.reason).toBe(SETUP_RUNNER_STOP);
    await settled();
    expect(code).toBeUndefined();
    expect(fake.runner.release).not.toHaveBeenCalled();
    exited.resolve();
    await exit;
    expect(code).toBe(0);
    expect(a.calls).toHaveLength(0);
    // The run is not failed: the runner interrupts it, and the next runner handles it as a run that a restart cut.
    expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", "The runner stopped before the turn ended.", { runner: A.runner });
    expect(fake.runs.update.mock.calls.filter(([, patch]) => "status" in (patch as object))).toEqual([]);
  });

  it("interrupts no stale run when runs.listReadable answers after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    // Another runner can hold the lease after the stop and run a turn of this run.
    const stale = run({ id: "run-stale", status: "running", lastHeartbeatAt: new Date(Date.now() - 3_600_000).toISOString() });
    const hung = fake.runs.listReadable.mockImplementationOnce(() => gate.promise.then(() => ({ runs: [stale], unreadable: [] })));
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    gate.resolve();
    await settled();
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
  });

  it("reads no run of runs.listReadable that answers after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const raw = { id: "run-new", kind: "deploy" };
    const unreadable = [new UnreadableRunError("run-new", raw, Run.safeParse(raw).error!)];
    const hung = fake.runs.listReadable.mockImplementationOnce(() => gate.promise.then(() => ({ runs: [], unreadable })));
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    gate.resolve();
    await settled();
    expect(a.logs.filter((line) => line.startsWith("heartbeat check"))).toEqual([]);
  });

  it("interrupts no second stale run when the interrupt of the first answers after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const beat = new Date(Date.now() - 3_600_000).toISOString();
    const stale = [run({ id: "run-stale1", status: "running", lastHeartbeatAt: beat }), run({ id: "run-stale2", status: "running", lastHeartbeatAt: beat })];
    fake.runs.listReadable.mockResolvedValueOnce({ runs: stale, unreadable: [] });
    const hung = fake.runs.interrupt.mockImplementationOnce((id: string, reason: string) =>
      gate.promise.then(() => run({ id, status: "interrupted", error: reason })),
    );
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    gate.resolve();
    await settled();
    expect(fake.runs.interrupt.mock.calls.map(([id]) => id)).toEqual(["run-stale1"]);
  });

  it("starts no work when the poll ends after the signal and before stop()", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const hung = fake.wakeups.pending.mockImplementationOnce(() => gate.promise.then(() => [...workWakeups]));
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    stop.abort();
    expect(await serving).toBe("stopped");

    // serve ended, and stop() did not come yet.
    gate.resolve();
    await settled();
    expect(started(fake, a)).toBe(0);
    await a.runner.stop();
    expect(started(fake, a)).toBe(0);
  });
});

describe("a claim call that hangs at the stop", () => {
  type Fake = ReturnType<typeof fakeClient>["fake"];
  it.each([
    // The poll fails before its read of the pause, so the claim reads the wakeups.
    ["wakeups.pending", (fake: Fake, hang: Promise<unknown>) =>
      fake.wakeups.pending.mockRejectedValueOnce(new ApiTimeoutError(30_000)).mockImplementationOnce(() => hang.then(() => []))],
    ["runs.listReadable", (fake: Fake, hang: Promise<unknown>) => {
      const list = fake.runs.listReadable.getMockImplementation()!;
      return fake.runs.listReadable.mockImplementation((input) =>
        input?.status === "queued" ? hang.then(() => ({ runs: [], unreadable: [] })) : list(input),
      );
    }],
    ["runs.claim", (fake: Fake, hang: Promise<unknown>) => fake.runs.claim.mockImplementationOnce(() => hang.then(() => null))],
  ])("exits 0 and releases the lease when %s does not answer", async (_call, hangOn) => {
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const hung = hangOn(fake, gate.promise);
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    expect(fake.runner.release.mock.calls).toEqual([[{ runner: A.runner }, expect.anything()]]);
    expect(lease.holder).toBeNull();

    // The call answers after the stop. The claim makes no other call.
    const calls = allCalls(fake);
    expect(calls).toBeGreaterThan(work(fake));
    gate.resolve();
    await settled();
    expect(allCalls(fake)).toBe(calls);
  });

  it("starts no work and makes no call for a run that runs.claim gives after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const hung = fake.runs.claim.mockImplementationOnce(() => gate.promise.then(() => run({ kind: "chat", issue: null })));
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    const reports = fake.runner.report.mock.calls.length;
    const claims = fake.runs.claim.mock.calls.length;
    const updates = fake.runs.update.mock.calls.length;
    gate.resolve();
    await settled();
    expect(a.calls).toHaveLength(0);
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(fake.runner.report.mock.calls.length).toBe(reports);
    expect(fake.runs.claim.mock.calls.length).toBe(claims);
    expect(fake.runs.update.mock.calls.length).toBe(updates);
    await a.runner.idle();
    expect(a.calls).toHaveLength(0);
  });

  it("fails no unreadable run that runs.claim gives after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const raw = { id: "run-new", kind: "deploy" };
    const err = new UnreadableRunError("run-new", raw, Run.safeParse(raw).error!);
    const hung = fake.runs.claim.mockImplementationOnce(() => gate.promise.then(() => Promise.reject(err)));
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    // The run stays running: this runner does not fail it, and the heartbeat check of the next runner skips it.
    gate.resolve();
    await settled();
    expect(fake.runs.failUnreadable).not.toHaveBeenCalled();
  });

  // The check of run-q2 returns before its first read also without the catch of holdQueued. Only the log pins the catch.
  it("logs no hold check failed line and checks the hold of no other queued run when a read of the hold check fails after the stop", async () => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const queued = [
      run({ id: "run-q1", issue: "WT-1", kind: "dev", status: "queued" }),
      run({ id: "run-q2", issue: "WT-2", kind: "dev", status: "queued" }),
    ];
    const list = fake.runs.listReadable.getMockImplementation()!;
    // The first read of the hold check of run-q1 does not answer until the stop. Then it fails.
    fake.runs.listReadable.mockImplementation((input) => {
      if (input?.status === "queued") return Promise.resolve({ runs: queued, unreadable: [] });
      if (input?.issue === "WT-1") return gate.promise.then(() => Promise.reject(new Error("socket hang up")));
      return list(input);
    });
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(() => expect(fake.runs.listReadable).toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-1" })));
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    const reads = () =>
      fake.runs.listReadable.mock.calls.length +
      fake.issues.syncStatus.mock.calls.length +
      fake.issues.get.mock.calls.length +
      a.github.remoteBranches.mock.calls.length;
    const before = reads();
    const lines = a.logs.length;
    gate.resolve();
    await settled();
    expect(fake.runs.listReadable).not.toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-2" }));
    expect(reads()).toBe(before);
    expect(a.logs.slice(lines).filter((line) => line.includes("the hold check failed"))).toEqual([]);
  });

  type GitHub = ReturnType<typeof fakeGitHub>;
  type Gate = ReturnType<typeof deferred>;
  type List = Parameters<Fake["runs"]["listReadable"]["mockImplementation"]>[0];
  const own = "wt-1-own";
  const earlierBranch = "wt-1-earlier";
  const earlierRuns = { runs: [run({ id: "run-old", issue: "WT-1", kind: "dev", status: "done", branch: earlierBranch })], unreadable: [] };
  const noRuns = { runs: [], unreadable: [] };
  const openBlocker = { key: "WT-2", title: null, status: "In Progress", closedAt: null };
  // Each await of orderOf that another call follows. The read of the case waits for gate. When the read answers after
  // the stop, the check makes no other call. hangOn gives a check that the read started.
  it.each<[string, Partial<Run>, (fake: Fake, github: GitHub, gate: Gate, list: List) => () => void]>([
    ["github.head of the branch of the run", { branch: own }, (_fake, github, gate) => {
      github.head.mockImplementation(async ({ ref }) => (ref === `refs/heads/${own}` ? gate.promise.then(() => null) : MAIN_SHA));
      return () => expect(github.head).toHaveBeenCalledWith(expect.objectContaining({ ref: `refs/heads/${own}` }));
    }],
    ["github.remoteBranches for the branch of the run", { branch: own }, (_fake, github, gate) => {
      github.head.mockImplementation(async ({ ref }) => (ref === `refs/heads/${own}` ? null : MAIN_SHA));
      github.remoteBranches.mockImplementation(() => gate.promise.then(() => []));
      return () => expect(github.remoteBranches).toHaveBeenCalled();
    }],
    ["runs.listReadable of the earlier runs of the issue", {}, (fake, _github, gate, list) => {
      fake.runs.listReadable.mockImplementation(async (input) => (input?.issue === "WT-1" ? gate.promise.then(() => earlierRuns) : list(input)));
      return () => expect(fake.runs.listReadable).toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-1" }));
    }],
    ["github.head of the branch of the earlier run", {}, (fake, github, gate, list) => {
      fake.runs.listReadable.mockImplementation(async (input) => (input?.issue === "WT-1" ? earlierRuns : list(input)));
      github.head.mockImplementation(async ({ ref }) => (ref === `refs/heads/${earlierBranch}` ? gate.promise.then(() => null) : MAIN_SHA));
      return () => expect(github.head).toHaveBeenCalledWith(expect.objectContaining({ ref: `refs/heads/${earlierBranch}` }));
    }],
    ["github.remoteBranches for the branch of the earlier run", {}, (fake, github, gate, list) => {
      fake.runs.listReadable.mockImplementation(async (input) => (input?.issue === "WT-1" ? earlierRuns : list(input)));
      github.head.mockImplementation(async ({ ref }) => (ref === `refs/heads/${earlierBranch}` ? null : MAIN_SHA));
      github.remoteBranches.mockImplementation(() => gate.promise.then(() => []));
      return () => expect(github.remoteBranches).toHaveBeenCalled();
    }],
    ["issues.syncStatus of a held run", { heldBy: ["WT-9"], updatedAt: "2026-10-01T10:00:00.000Z" }, (fake, _github, gate) => {
      fake.issues.syncStatus.mockImplementation(() => gate.promise.then(() => ({ lastSyncAt: "2026-10-23T10:00:00.000Z" })));
      return () => expect(fake.issues.syncStatus).toHaveBeenCalled();
    }],
    ["issues.get of the issue", {}, (fake, _github, gate) => {
      const get = fake.issues.get.getMockImplementation()!;
      fake.issues.get.mockImplementation((key) => gate.promise.then(async () => ({ ...(await get(key)), blockers: [openBlocker] })));
      return () => expect(fake.issues.get).toHaveBeenCalledWith("WT-1");
    }],
    ["runs.listReadable of the runs of an open blocker", {}, (fake, _github, gate, list) => {
      const get = fake.issues.get.getMockImplementation()!;
      fake.issues.get.mockImplementation(async (key) => ({ ...(await get(key)), blockers: [openBlocker] }));
      const blockerRuns = { runs: [run({ id: "run-b", issue: "WT-2", kind: "dev", status: "running", branch: "wt-2" })], unreadable: [] };
      fake.runs.listReadable.mockImplementation(async (input) =>
        input?.issue === "WT-2" ? gate.promise.then(() => blockerRuns) : input?.issue === "WT-1" ? noRuns : list(input));
      return () => expect(fake.runs.listReadable).toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-2" }));
    }],
  ])("makes no other call of the hold check when %s answers after the stop", async (_read, over, hangOn) => {
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A);
    const gate = deferred();
    const queued = [run({ id: "run-q1", issue: "WT-1", kind: "dev", status: "queued", heldBy: [], ...over })];
    const base = fake.runs.listReadable.getMockImplementation()!;
    const list: List = (input) => (input?.status === "queued" ? Promise.resolve({ runs: queued, unreadable: [] }) : base(input));
    fake.runs.listReadable.mockImplementation(list);
    const hung = hangOn(fake, a.github, gate, list);
    const stop = new AbortController();
    const exit = serveUntilStop(a.runner, stop.signal);
    await vi.waitFor(hung);
    await settled();

    stop.abort();
    expect(await exit).toBe(0);
    const calls = allCalls(fake) + allCalls(a.github);
    gate.resolve();
    await settled();
    expect(allCalls(fake) + allCalls(a.github)).toBe(calls);
  });
});

describe("a poll call that hangs at a lost lease", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Runner A on fake timers. The poll of the first tick hangs on the call of hangOn until gate resolves.
  async function hangingPoll(hangOn: (fake: ReturnType<typeof fakeClient>["fake"], hang: Promise<unknown>) => unknown) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const gate = deferred();
    hangOn(fake, gate.promise);
    const stop = new AbortController();
    let code: number | undefined;
    const exit = serveUntilStop(a.runner, stop.signal).then((c) => (code = c));
    await vi.advanceTimersByTimeAsync(0);
    return { fake, lease, a, gate, stop, exit, code: () => code };
  }

  it.each([
    ["wakeups.pending", (fake: ReturnType<typeof fakeClient>["fake"], hang: Promise<unknown>) =>
      fake.wakeups.pending.mockImplementationOnce(() => hang.then(() => [...workWakeups]))],
    ["runs.listReadable", (fake: ReturnType<typeof fakeClient>["fake"], hang: Promise<unknown>) => {
      fake.wakeups.pending.mockResolvedValue([...workWakeups]);
      return fake.runs.listReadable.mockImplementationOnce(() => hang.then(() => ({ runs: [], unreadable: [] })));
    }],
  ])("returns lost and exits 1 when %s hangs and a renew gives lost, and the poll starts no work when the call ends later", async (call, hangOn) => {
    const s = await hangingPoll(hangOn);
    const hung = call === "wakeups.pending" ? s.fake.wakeups.pending : s.fake.runs.listReadable;
    expect(hung).toHaveBeenCalledOnce();

    // B takes the lease, and the renew of the poll at 10 s gives lost.
    s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(s.a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");
    // serve returned lost before the call answered.
    expect(s.code()).toBe(1);
    expect(s.fake.runs.claim).not.toHaveBeenCalled();
    expect(s.fake.runner.release).not.toHaveBeenCalled();

    // The call answers after the lost. The poll starts no turn, publish, send of replies, filing or ack.
    s.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(started(s.fake, s.a)).toBe(0);
    expect(s.a.linear.createIssue).not.toHaveBeenCalled();
    expect(s.fake.runs.claim).not.toHaveBeenCalled();
  });

  it("starts no work when the poll ends after the lost and before stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const gate = deferred();
    const hung = fake.wakeups.pending.mockImplementationOnce(() => gate.promise.then(() => [...workWakeups]));
    const stop = new AbortController();
    let outcome: string | undefined;
    const serving = a.runner.serve(stop.signal).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(0);
    expect(hung).toHaveBeenCalledOnce();

    // B takes the lease, and the renew of the poll at 10 s gives lost. stop.signal does not abort.
    lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(outcome).toBe("lost");
    await serving;

    // serve ended, and stop() did not come yet.
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(started(fake, a)).toBe(0);
    expect(a.linear.createIssue).not.toHaveBeenCalled();
    expect(fake.runs.claim).not.toHaveBeenCalled();
  });

  it("interrupts no stale run when runs.listReadable answers after the lost", async () => {
    const stale = run({ id: "run-stale", status: "running", lastHeartbeatAt: new Date(Date.now() - 3_600_000).toISOString() });
    const s = await hangingPoll((fake, hang) =>
      fake.runs.listReadable.mockImplementationOnce(() => hang.then(() => ({ runs: [stale], unreadable: [] }))),
    );
    s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(s.code()).toBe(1);

    s.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
  });

  it("returns lost and exits 1 when runs.claim hangs and a renew gives lost, and the claim makes no other call when runs.claim ends later", async () => {
    const s = await hangingPoll((fake, hang) => fake.runs.claim.mockImplementationOnce(() => hang.then(() => run({ kind: "chat", issue: null }))));
    expect(s.fake.runs.claim).toHaveBeenCalledOnce();

    // B takes the lease, and the renew of the claim at 10 s gives lost.
    s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(s.a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");
    // serve returned lost before runs.claim answered.
    expect(s.code()).toBe(1);
    expect(s.fake.runner.release).not.toHaveBeenCalled();

    // runs.claim answers after the lost. The claim makes no other call, and the run gets no work and no beats.
    const calls = allCalls(s.fake);
    s.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(allCalls(s.fake)).toBe(calls);
    expect(s.a.calls).toHaveLength(0);
    expect(s.fake.runs.heartbeat).not.toHaveBeenCalled();
  });

  it("makes no other call of the claim when runs.claim ends after the lost and before stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const gate = deferred();
    fake.runs.claim.mockImplementationOnce(() => gate.promise.then(() => run({ kind: "chat", issue: null })));
    const stop = new AbortController();
    let outcome: string | undefined;
    const serving = a.runner.serve(stop.signal).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.runs.claim).toHaveBeenCalledOnce();

    // B takes the lease, and the renew of the claim at 10 s gives lost. stop.signal does not abort.
    lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(outcome).toBe("lost");
    await serving;

    // serve ended, and stop() did not come yet. runs.claim answers with a readable run.
    const calls = allCalls(fake);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(allCalls(fake)).toBe(calls);
    expect(a.calls).toHaveLength(0);
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
  });

  it.each([
    ["held", () => {}],
    ["failed", (fake: ReturnType<typeof fakeClient>["fake"]) => fake.runner.lease.mockRejectedValueOnce(new ApiTimeoutError(10_000))],
  ])("waits for the poll when a renew gives %s", async (_take, renew) => {
    const s = await hangingPoll((fake, hang) => fake.wakeups.pending.mockImplementationOnce(() => hang.then(() => [])));
    const takes = s.fake.runner.lease.mock.calls.length;
    renew(s.fake);
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(s.fake.runner.lease.mock.calls.length).toBe(takes + 1);
    expect(s.code()).toBeUndefined();
    expect(s.fake.runs.claim).not.toHaveBeenCalled();

    // The poll ends, and the claim runs.
    s.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.fake.runs.claim).toHaveBeenCalledOnce();
    s.stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    await s.exit;
    expect(s.code()).toBe(0);
  });
});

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
    expect(a.logs).toEqual(["lease: this runner (pid 101) holds the runner lease.", "linear: LINEAR_TOKEN reads the Linear team WT."]);
  });

  it("takes the lease before each work, also on the ticks that only renew", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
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
    // and pollMs / LEASE_RENEW_MS takes, rounded up, between two polls, the last one on the working tick.
    const gaps = fake.wakeups.pending.mock.calls.length - 1;
    expect(takesBeforeEachPoll(fake)).toEqual([1, ...Array(gaps).fill(Math.ceil(30_000 / LEASE_RENEW_MS))]);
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
    expect(b.logs.at(-2)).toBe("lease: this runner (pid 202) holds the runner lease.");
    expect(b.logs.at(-1)).toBe("linear: LINEAR_TOKEN reads the Linear team WT.");
  });

  it("does not check the PRs of the open watches for a merge while another runner holds the lease", async () => {
    const { fake, client, lease } = fakeClient();
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    fake.inProgress.list.mockResolvedValue([{ id: "w1", team: "WT", prUrl, prMergedAt: null, mergeDoneAt: null } as InProgressWatch]);
    const b = runnerOn(client, B);
    b.github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T09:00:00.000Z", base: "main", closedAt: "2026-10-28T09:00:00.000Z" });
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

  // Serve starts the pass over the unsettled PRs of the done watches on the first tick that holds the lease, once for
  // each start of the runner (WT-1056).
  it("reads the unsettled PRs once while it holds the lease, and not while another runner holds it", async () => {
    const { fake, client, lease } = fakeClient();
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    fake.watches.unsettledPrs.mockResolvedValue([{ watchId: "w1", prUrl }]);
    const b = runnerOn(client, B);
    b.github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    lease.holder = { ...A, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const stop = new AbortController();
    const serving = b.runner.serve(stop.signal);
    await vi.waitFor(() => expect(leaseCalls(fake, B)).toBeGreaterThanOrEqual(3));
    expect(fake.watches.unsettledPrs).not.toHaveBeenCalled();
    expect(b.github.prState).not.toHaveBeenCalled();

    lease.holder = null;
    await vi.waitFor(() => expect(b.github.prState).toHaveBeenCalledWith({ cwd: expect.any(String), url: prUrl }));
    expect(fake.watches.unsettledPrs).toHaveBeenCalledExactlyOnceWith({ team: "WT" });
    // More ticks with the lease: no second pass.
    const pending = fake.wakeups.pending.mock.calls.length;
    await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThanOrEqual(pending + 2));
    expect(fake.watches.unsettledPrs).toHaveBeenCalledOnce();
    expect(b.github.prState).toHaveBeenCalledOnce();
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
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.", { runner: A.runner, commits: null });
    expect(fake.runner.release).not.toHaveBeenCalled();
    expect(lease.holder.runner).toBe(B.runner);
  });

  it("skips the tick when the take fails without a 409, and the turns in progress go on before the abort deadline", async () => {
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
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.", { runner: A.runner, commits: null });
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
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

  it("ends at once when the signal aborts during a take in flight", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const stop = new AbortController();
    let ended = false;
    const serving = a.runner.serve(stop.signal).finally(() => (ended = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.wakeups.pending).toHaveBeenCalledOnce();

    // The SIGTERM comes during the take of the tick at 10 s.
    fake.runner.lease.mockImplementationOnce(async () => {
      stop.abort();
      throw new ApiTimeoutError(10_000);
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stop.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(ended).toBe(true);
    expect(await serving).toBe("stopped");
    await a.runner.stop();
  });

  // The renews during the poll fail, so the lease of A can end in it.
  it("does not claim after a poll that took longer than the lease with failed renews", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client, lease } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const take = fake.runner.lease.getMockImplementation()!;
    let apiDown = false;
    fake.runner.lease.mockImplementation(async (input, options) => {
      if (apiDown) throw new ApiTimeoutError(10_000);
      return take(input, options);
    });
    fake.wakeups.pending.mockImplementationOnce(() => {
      apiDown = true;
      return new Promise((resolve) =>
        setTimeout(() => {
          // The lease of A expired during the poll, and B took it.
          lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
          apiDown = false;
          resolve([]);
        }, 61_000),
      );
    });
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(await serving).toBe("lost");
    expect(fake.runs.claim).not.toHaveBeenCalled();
    await a.runner.stop();
  });

  // The renews during the poll fail. The poll ends after LEASE_CLAIM_AGE_MS (50 s) and before LEASE_TTL_MS,
  // so the abort deadline did not pass, but the last held renew is too old for a claim.
  it("does not claim when the last held renew is older than the claim age at the end of the poll", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const { fake, client } = fakeClient();
    const a = runnerOn(client, A, done, { pollMs: 30_000 });
    const take = fake.runner.lease.getMockImplementation()!;
    let apiDown = false;
    fake.runner.lease.mockImplementation(async (input, options) => {
      if (apiDown) throw new ApiTimeoutError(10_000);
      return take(input, options);
    });
    fake.wakeups.pending.mockImplementationOnce(() => {
      apiDown = true;
      return new Promise((resolve) =>
        setTimeout(() => {
          apiDown = false;
          resolve([]);
        }, 55_000),
      );
    });
    const stop = new AbortController();
    const serving = a.runner.serve(stop.signal);
    // At 56 s the poll ended, and the abort deadline at 60 s did not pass.
    await vi.advanceTimersByTimeAsync(56_000);
    expect(fake.wakeups.pending).toHaveBeenCalledTimes(1);
    expect(a.logs.filter((l) => l.includes("no held renew"))).toEqual([]);
    expect(fake.runs.claim).not.toHaveBeenCalled();
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await serving).toBe("stopped");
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
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.", { runner: A.runner, commits: null });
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

  // The API sets the end of the lease from the time that it got the take, so the deadline of the runner, from the
  // time of its request, comes first. Another runner can take the lease only after the abort (WT-589).
  describe("the abort deadline", () => {
    // A on fake timers, with one turn in progress. heldAt: the time of the request of each take that held.
    // down(true): each take times out. ask: the turn calls ask_question before it waits for the abort. script: the
    // query of the turn in place of the wait for the abort.
    async function servingTurn({ ask = false, script }: { ask?: boolean; script?: Script } = {}) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { fake, client, lease } = fakeClient();
      const take = fake.runner.lease.getMockImplementation()!;
      const heldAt: number[] = [];
      let apiDown = false;
      fake.runner.lease.mockImplementation(async (input, options) => {
        if (apiDown) throw new ApiTimeoutError(10_000);
        const asked = Date.now();
        const result = await take(input, options);
        if (result.held) heldAt.push(asked);
        return result;
      });
      fake.runs.claim.mockResolvedValueOnce(run());
      let aborted = 0;
      const a = runnerOn(client, A, script ?? async function* ({ options, call }) {
        yield init("sdk-1");
        if (ask) await call("ask_question", { question: "Which?", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }], recommendation: "a" });
        await new Promise((_, reject) =>
          options.abortController!.signal.addEventListener("abort", () => {
            aborted += 1;
            reject(new Error("aborted"));
          }),
        );
      }, { pollMs: 30_000 });
      const stop = new AbortController();
      const serving = a.runner.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" });
      const end = async () => {
        stop.abort();
        await vi.advanceTimersByTimeAsync(0);
        await serving;
        await a.runner.stop();
      };
      return { fake, lease, a, heldAt, aborted: () => aborted, end, stopServe: () => stop.abort(), serving, down: (d: boolean) => (apiDown = d) };
    }

    it("aborts the turns in progress after failed renews for LEASE_TTL_MS from the last held request, and claims nothing", async () => {
      const s = await servingTurn();
      const last = s.heldAt.at(-1)!;
      s.down(true);
      await vi.advanceTimersByTimeAsync(last + LEASE_TTL_MS - 1 - Date.now());
      expect(s.aborted()).toBe(0);
      expect(s.fake.runs.interrupt).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(s.aborted()).toBe(1);
      expect(s.fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", LEASE_LAPSED, { runner: A.runner, commits: null });
      expect(s.a.logs).toContain(
        "lease: no held renew of the runner lease for 60 s. The runner aborts its turns, and claims and resumes nothing until a renew holds the lease.",
      );
      // The lease of the API ends only after the abort.
      expect(Date.parse(s.lease.holder!.expiresAt)).toBeGreaterThanOrEqual(Date.now());

      // The takes still fail, so the runner claims nothing until a renew holds the lease.
      const claims = s.fake.runs.claim.mock.calls.length;
      const polls = s.fake.wakeups.pending.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.fake.runs.claim.mock.calls.length).toBe(claims);
      expect(s.fake.wakeups.pending.mock.calls.length).toBe(polls);

      // A renew that holds the lease ends the lapse.
      s.down(false);
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.fake.runs.claim.mock.calls.length).toBeGreaterThan(claims);
      expect(s.a.logs).toContain("lease: a renew holds the runner lease again. The runner claims and resumes runs again.");
      await s.end();
    });

    // The end of the turn drops the error of the lapse after ask_question, and the run gets waiting. Another runner can
    // hold the run, so the end of the turn kills no process of the run.
    it("kills no process of the run at the end of a turn that the deadline aborted after ask_question", async () => {
      const s = await servingTurn({ ask: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.questions.create).toHaveBeenCalledOnce();
      s.down(true);
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS);
      expect(s.aborted()).toBe(1);
      await vi.waitFor(() => expect(s.fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
      expect(s.a.processes.killRun).not.toHaveBeenCalled();
      await s.end();
    });

    // The controller of the turn leaves controllers before the wait for the activity posts, so a lapse during that
    // wait does not abort the turn. Another runner can hold the run, so the end of the turn kills no process of the run.
    it("kills no process of the run when the lease lapses during the wait for the activity posts", async () => {
      const held = deferred();
      const s = await servingTurn({
        script: async function* ({ options }) {
          yield init("sdk-1");
          await held.promise;
          const record = options.hooks!.Stop![0]!.hooks[0]!;
          const signal = new AbortController().signal;
          await record({ session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false } as never, undefined, { signal });
          yield result();
        },
      });
      // The API never answers the activity post, so the end of the turn waits ACTIVITY_FLUSH_MS.
      s.fake.runs.addActivity.mockImplementation(() => new Promise(() => {}));
      const last = s.heldAt.at(-1)!;
      s.down(true);
      // The query ends ACTIVITY_FLUSH_MS / 2 before the deadline: the lapse comes during the wait.
      await vi.advanceTimersByTimeAsync(last + LEASE_TTL_MS - ACTIVITY_FLUSH_MS / 2 - Date.now());
      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.addActivity).toHaveBeenCalled();
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.any(String) }));

      await vi.advanceTimersByTimeAsync(ACTIVITY_FLUSH_MS);
      expect(s.a.logs).toContain(
        "lease: no held renew of the runner lease for 60 s. The runner aborts its turns, and claims and resumes nothing until a renew holds the lease.",
      );
      await vi.waitFor(() => expect(s.fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.any(String) })));
      expect(s.aborted()).toBe(0);
      expect(s.a.processes.killRun).not.toHaveBeenCalled();
      await s.end();
    });

    it("keeps the turns in progress when a renew holds the lease before the deadline", async () => {
      const s = await servingTurn();
      const last = s.heldAt.at(-1)!;
      s.down(true);
      // The API answers again 15 s before the deadline: the next renew, at most LEASE_RENEW_MS later, holds.
      await vi.advanceTimersByTimeAsync(last + LEASE_TTL_MS - 15_000 - Date.now());
      s.down(false);
      // Past the deadline of the last held request before the failures, and of the renews after it.
      await vi.advanceTimersByTimeAsync(2 * LEASE_TTL_MS);
      expect(s.heldAt.at(-1)!).toBeGreaterThan(last);
      expect(s.aborted()).toBe(0);
      expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
      expect(s.a.logs.filter((l) => l.includes("no held renew"))).toEqual([]);
      await s.end();
      // The stop interrupts the turn, with the stop reason.
      expect(s.fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", "The runner stopped before the turn ended.", { runner: A.runner, commits: null });
    });

    it("aborts at once a turn that begins after the deadline, also a first turn", async () => {
      const s = await servingTurn();
      s.down(true);
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS);
      expect(s.aborted()).toBe(1);
      // A claimed run whose setup ended after the deadline: its first turn does not run the agent.
      const started = s.a.runner.startRun(run({ id: "run2", issue: "WT-13" }), {
        kind: "scoping",
        prompt: "p",
        cwd: "/repo",
        branch: null,
        worktree: null,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await started).toBe("interrupted");
      expect(s.aborted()).toBe(1);
      expect(s.fake.runs.interrupt).toHaveBeenCalledWith("run2", LEASE_LAPSED, { runner: A.runner, commits: [] });
      await s.end();
    });

    // A slow poll, for example a git fetch or a Linear call near its timeout, takes longer than the lease. The
    // renews go on during the poll, so the deadline does not pass while the api answers.
    it("keeps the turns in progress in a poll longer than LEASE_TTL_MS when each renew holds", async () => {
      const s = await servingTurn();
      s.fake.wakeups.pending.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve([]), LEASE_TTL_MS + 10_000)),
      );
      // The next work starts at 30 s, and its poll ends LEASE_TTL_MS + 10 s later.
      await vi.advanceTimersByTimeAsync(30_000);
      const held = s.heldAt.length;
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS + 10_000);
      expect(s.heldAt.length).toBeGreaterThanOrEqual(held + LEASE_TTL_MS / LEASE_RENEW_MS);
      expect(s.aborted()).toBe(0);
      expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
      expect(s.a.logs.filter((l) => l.includes("no held renew"))).toEqual([]);
      await s.end();
    });

    // The publish check writes to GitHub and Linear with the tokens of this runner. After the deadline, another runner
    // can hold the lease and publish the same release.
    it("stops the publish check between two steps when the deadline passes during the GitHub release", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { fake, client } = fakeClient();
      const take = fake.runner.lease.getMockImplementation()!;
      let apiDown = false;
      fake.runner.lease.mockImplementation(async (input, options) => {
        if (apiDown) throw new ApiTimeoutError(10_000);
        return take(input, options);
      });
      const pr = { number: 9, title: "PR 9", url: "https://github.com/buzdyk/watchtower/pull/9", issue: "WT-12" };
      fake.releases.unpublished.mockResolvedValue([release({ id: "rel3", status: "done", sha: MAIN_SHA, number: 3, prs: [pr] })]);
      const a = runnerOn(client, A, done, { pollMs: 30_000, publishCwd: "/cli" });
      const created = deferred();
      a.github.createRelease.mockImplementation(async ({ tag }) => {
        await created.promise;
        return `https://github.com/buzdyk/watchtower/releases/tag/${tag}`;
      });
      const stop = new AbortController();
      const serving = a.runner.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(a.github.createRelease).toHaveBeenCalledOnce();
      apiDown = true;
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS);
      expect(a.logs.some((l) => l.includes("no held renew"))).toBe(true);
      created.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(a.linear.comments).not.toHaveBeenCalled();
      expect(a.linear.comment).not.toHaveBeenCalled();
      expect(fake.releases.publish).not.toHaveBeenCalled();
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      await serving;
      await a.runner.stop();
    });

    // After a lost lease, the other runner can publish the same release: A stops its publish check.
    it("stops the publish check between two steps when another runner takes the lease during the GitHub release", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { fake, client, lease } = fakeClient();
      const pr = { number: 9, title: "PR 9", url: "https://github.com/buzdyk/watchtower/pull/9", issue: "WT-12" };
      fake.releases.unpublished.mockResolvedValue([release({ id: "rel3", status: "done", sha: MAIN_SHA, number: 3, prs: [pr] })]);
      const a = runnerOn(client, A, done, { pollMs: 30_000, publishCwd: "/cli" });
      const created = deferred();
      a.github.createRelease.mockImplementation(async ({ tag }) => {
        await created.promise;
        return `https://github.com/buzdyk/watchtower/releases/tag/${tag}`;
      });
      const stop = new AbortController();
      const serving = a.runner.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(a.github.createRelease).toHaveBeenCalledOnce();
      // B takes the lease: the next renew of A does not hold it.
      lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");
      created.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(a.linear.comments).not.toHaveBeenCalled();
      expect(a.linear.comment).not.toHaveBeenCalled();
      expect(fake.releases.publish).not.toHaveBeenCalled();
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      await serving;
      await a.runner.stop();
    });

    // A jump of the wall clock is not time without a renew: the deadline runs on the monotonic clock.
    it("keeps the turns in progress when the wall clock jumps forward in a held renew", async () => {
      const s = await servingTurn();
      const take = s.fake.runner.lease.getMockImplementation()!;
      s.fake.runner.lease.mockImplementationOnce(async (input, options) => {
        const result = await take(input, options);
        vi.setSystemTime(Date.now() + LEASE_TTL_MS + 1_000);
        return result;
      });
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.aborted()).toBe(0);
      expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
      expect(s.a.logs.filter((l) => l.includes("no held renew"))).toEqual([]);
      await s.end();
    });

    // The claim that is in flight at the deadline gives a run. The runner starts no more claims, and the turn of
    // that run aborts at once.
    it("claims no more runs when the deadline passes during a claim", async () => {
      const s = await servingTurn();
      const claimed = deferred();
      s.fake.runs.claim.mockImplementationOnce(async () => {
        await claimed.promise;
        return run({ id: "run2", issue: "WT-13" });
      });
      // The next work starts at 30 s, and its claim waits.
      const claims = s.fake.runs.claim.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.fake.runs.claim.mock.calls.length).toBe(claims + 1);
      s.down(true);
      await vi.advanceTimersByTimeAsync(s.heldAt.at(-1)! + LEASE_TTL_MS - Date.now());
      expect(s.aborted()).toBe(1);

      claimed.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.claim.mock.calls.length).toBe(claims + 1);
      await vi.waitFor(() => expect(s.fake.runs.interrupt).toHaveBeenCalledWith("run2", LEASE_LAPSED, { runner: A.runner, commits: null }));
      await s.end();
    });

    // A renew during the work of a tick finds that another runner took the lease. The claim in flight ends, the
    // runner starts no more claims, and serve ends with lost after the work.
    it("claims no more runs when a renew during a claim gives lost", async () => {
      const s = await servingTurn();
      const claimed = deferred();
      s.fake.runs.claim.mockImplementationOnce(async () => {
        await claimed.promise;
        return run({ id: "run2", issue: "WT-13" });
      });
      const claims = s.fake.runs.claim.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.fake.runs.claim.mock.calls.length).toBe(claims + 1);
      s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");

      claimed.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(await s.serving).toBe("lost");
      expect(s.fake.runs.claim.mock.calls.length).toBe(claims + 1);
      await s.a.runner.stop();
    });

    // A poll that began before the deadline reads a wakeup, and its read of the run ends after the deadline. The
    // runner does not set the run running: no turn that aborts at once, and no interrupt that counts toward
    // INTERRUPT_LIMIT. The wakeup stays pending.
    it("resumes no run in a poll that the deadline passes", async () => {
      const s = await servingTurn();
      const cut = wakeup({ id: "wr2", runId: "run2", reason: "runner-restarted", refId: "run2" });
      s.fake.wakeups.pending.mockResolvedValue([cut]);
      const gate = deferred();
      s.fake.runs.get.mockImplementation(async (id: string) => {
        if (id === "run2") await gate.promise;
        return run({ id, issue: "WT-13", status: "interrupted", sdkSessionId: "sdk-2" });
      });
      // The next work reads the wakeup, and the read of run2 waits.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.fake.runs.get).toHaveBeenCalledWith("run2");
      s.down(true);
      await vi.advanceTimersByTimeAsync(s.heldAt.at(-1)! + LEASE_TTL_MS - Date.now());
      expect(s.aborted()).toBe(1);

      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("run2", expect.objectContaining({ status: "running" }));
      expect(s.fake.runs.interrupt).not.toHaveBeenCalledWith("run2", expect.anything(), expect.anything());
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2", expect.anything());
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2");
      await s.end();
    });

    // The lapse starts and ends while the read of the wakeups of a poll is in flight. The poll then does its work:
    // the lapse does not abort the poll, so a runner that lapses once still resumes runs.
    it("resumes a run in a poll whose read of the wakeups a lapse starts and ends in", async () => {
      const s = await servingTurn();
      const cut = wakeup({ id: "wr2", runId: "run2", reason: "runner-restarted", refId: "run2" });
      const gate = deferred();
      s.fake.wakeups.pending.mockImplementationOnce(async () => {
        await gate.promise;
        return [cut];
      });
      s.fake.wakeups.pending.mockResolvedValue([cut]);
      s.fake.runs.get.mockImplementation(async (id: string) => run({ id, issue: "WT-13", status: "interrupted", sdkSessionId: "sdk-2" }));
      // The next work reads the wakeups, and the read waits.
      const polls = s.fake.wakeups.pending.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.fake.wakeups.pending.mock.calls.length).toBe(polls + 1);
      s.down(true);
      await vi.advanceTimersByTimeAsync(s.heldAt.at(-1)! + LEASE_TTL_MS - Date.now());
      expect(s.aborted()).toBe(1);
      // A renew during the poll holds the lease again, and ends the lapse.
      s.down(false);
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.a.logs).toContain("lease: a renew holds the runner lease again. The runner claims and resumes runs again.");
      expect(s.fake.runs.get).not.toHaveBeenCalledWith("run2");

      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.get).toHaveBeenCalledWith("run2");
      await vi.waitFor(() => expect(s.fake.runs.update).toHaveBeenCalledWith("run2", expect.objectContaining({ status: "running" })));
      await s.end();
    });

    // The read of the live issue of the run ends after the deadline, and the issue is closed (WT-674). The runner
    // does not hold the lease, so it does not fail the run and does not ack the wakeup.
    it("refuses no run in a poll whose read of the issue the deadline passes", async () => {
      const s = await servingTurn();
      const cut = wakeup({ id: "wr2", runId: "run2", reason: "runner-restarted", refId: "run2" });
      s.fake.wakeups.pending.mockResolvedValue([cut]);
      s.fake.runs.get.mockImplementation(async (id: string) => run({ id, issue: "WT-13", status: "interrupted", sdkSessionId: "sdk-2" }));
      const gate = deferred();
      s.a.linear.getIssue.mockImplementation(async (key: string) => {
        if (key === "WT-13") await gate.promise;
        return issue({ key, status: "Done", closedAt: "2026-11-01T09:00:00.000Z" });
      });
      // The next work reads the wakeup, and the read of WT-13 waits.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.a.linear.getIssue).toHaveBeenCalledWith("WT-13");
      s.down(true);
      await vi.advanceTimersByTimeAsync(s.heldAt.at(-1)! + LEASE_TTL_MS - Date.now());
      expect(s.aborted()).toBe(1);

      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("run2", expect.anything());
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2", expect.anything());
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2");
      await s.end();
    });

    // A renew during the poll finds that another runner took the lease, before the deadline. The read of the run
    // ends after it: the runner does not set the run running, and the wakeup stays pending for the new holder.
    it("resumes no run in a poll when a renew during the poll gives lost", async () => {
      const s = await servingTurn();
      const cut = wakeup({ id: "wr2", runId: "run2", reason: "runner-restarted", refId: "run2" });
      s.fake.wakeups.pending.mockResolvedValue([cut]);
      const gate = deferred();
      s.fake.runs.get.mockImplementation(async (id: string) => {
        if (id === "run2") await gate.promise;
        return run({ id, issue: "WT-13", status: "interrupted", sdkSessionId: "sdk-2" });
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.fake.runs.get).toHaveBeenCalledWith("run2");
      s.lease.holder = { ...B, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.a.logs).toContain("lease: the runner with pid 202 took the runner lease. This runner stops.");
      expect(s.aborted()).toBe(0);

      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("run2", expect.objectContaining({ status: "running" }));
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2", expect.anything());
      expect(s.fake.wakeups.ack).not.toHaveBeenCalledWith("wr2");
      await s.end();
    });

    // stop() waits for a first turn that begins after it, and serve renews no more.
    it("aborts a first turn that runs after the stop at the deadline", async () => {
      const s = await servingTurn();
      const last = s.heldAt.at(-1)!;
      s.stopServe();
      await vi.advanceTimersByTimeAsync(0);
      expect(await s.serving).toBe("stopped");
      // A claimed run whose setup ends while the stop waits: its first turn runs.
      const stopping = s.a.runner.stop();
      const started = s.a.runner.startRun(run({ id: "run2", issue: "WT-13" }), {
        kind: "scoping",
        prompt: "p",
        cwd: "/repo",
        branch: null,
        worktree: null,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(s.aborted()).toBe(1);
      expect(s.fake.runs.update).toHaveBeenCalledWith("run2", { sdkSessionId: "sdk-1" });
      await vi.advanceTimersByTimeAsync(last + LEASE_TTL_MS - 1 - Date.now());
      expect(s.aborted()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await started).toBe("interrupted");
      expect(s.aborted()).toBe(2);
      expect(s.fake.runs.interrupt).toHaveBeenCalledWith("run2", LEASE_LAPSED, { runner: A.runner, commits: [] });
      await stopping;
    });

    // The disk, checkout and stacks jobs of a runner on fake timers. The first check, update and stacks pass of each
    // job wait for the test. down(true): each take times out (WT-888).
    async function servingJobs() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const { fake, client } = fakeClient();
      const take = fake.runner.lease.getMockImplementation()!;
      const heldAt: number[] = [];
      let apiDown = false;
      fake.runner.lease.mockImplementation(async (input, options) => {
        if (apiDown) throw new ApiTimeoutError(10_000);
        const asked = Date.now();
        const result = await take(input, options);
        if (result.held) heldAt.push(asked);
        return result;
      });
      const disks: DiskSpace[] = [{ path: "/", free: 50, size: 100, error: null }];
      const checked = deferred();
      const disk = { minFree: 10, check: vi.fn(async () => disks) };
      disk.check.mockImplementationOnce(async () => (await checked.promise, disks));
      const current: CheckoutUpdate = { status: "current", commit: "abc1234" };
      const updated = deferred();
      const checkout: CheckoutPort = {
        base: "main",
        update: vi.fn(async () => current),
        blocked: vi.fn(async () => null),
        skip: vi.fn(async () => current),
        check: vi.fn(async () => current),
      };
      vi.mocked(checkout.update).mockImplementationOnce(async () => (await updated.promise, current));
      // A pass of the stacks report sends its PUT only while leaseGone gives false, as stack-report.ts does.
      const passed = deferred();
      const put = vi.fn();
      const stacksReport = {
        report: vi.fn(async (_signal: AbortSignal, leaseGone: () => boolean = () => false) => {
          if (stacksReport.report.mock.calls.length === 1) await passed.promise;
          if (!leaseGone()) put();
        }),
      };
      // pollMs below LEASE_RENEW_MS: the first held renew after the lapse also works.
      const a = runnerOn(client, A, done, { pollMs: 5_000, ports: { disk, checkout, stacksReport } });
      const stop = new AbortController();
      const serving = a.runner.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(disk.check).toHaveBeenCalledTimes(1);
      expect(checkout.update).toHaveBeenCalledTimes(1);
      expect(stacksReport.report).toHaveBeenCalledTimes(1);
      const end = async () => {
        stop.abort();
        await vi.advanceTimersByTimeAsync(0);
        await serving;
        await a.runner.stop();
      };
      return { fake, heldAt, disk, checkout, put, end, settle: () => (checked.resolve(), updated.resolve(), passed.resolve()), down: (d: boolean) => (apiDown = d) };
    }

    it("sends no disk, checkout or stacks report that settles after the deadline, and reports after a renew holds the lease", async () => {
      const s = await servingJobs();
      const last = s.heldAt.at(-1)!;
      s.down(true);
      await vi.advanceTimersByTimeAsync(last + LEASE_TTL_MS - Date.now());
      s.settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.disk.report).not.toHaveBeenCalled();
      expect(s.fake.checkout.report).not.toHaveBeenCalled();
      expect(s.put).not.toHaveBeenCalled();

      // A renew that holds the lease ends the lapse: the next check, update and pass report.
      s.down(false);
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(s.disk.check.mock.calls.length).toBeGreaterThan(1);
      expect(s.fake.disk.report).toHaveBeenCalled();
      expect(vi.mocked(s.checkout.update).mock.calls.length).toBeGreaterThan(1);
      expect(s.fake.checkout.report).toHaveBeenCalled();
      expect(s.put).toHaveBeenCalled();
      await s.end();
    });

    // The runner sends its runner in the claim and the end of a turn. The change to running and the heartbeat
    // check have their tests in runner.test.ts.
    it("sends the runner of its lease in the claim and in the end of a turn", async () => {
      const { fake, client } = fakeClient();
      fake.runs.claim.mockResolvedValueOnce(run());
      const a = runnerOn(client, A);
      await a.runner.claim();
      await a.runner.idle();
      expect(fake.runs.claim).toHaveBeenCalledWith({ runner: A.runner, team: "WT" });
      // The dev run of run() opens no PR, so its turn ends failed.
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: "The agent ended without a PR.", runner: A.runner, commits: null });
      await a.runner.stop();
    });
  });
  // Another runner resumed the run since the turn of this runner began. The api refuses the late interrupt or
  // end with 409: the runner logs it, and its stop and idle end (WT-589).
  describe("the 409 of a turn of another runner", () => {
    const refused = () => new ApiRequestError(409, { error: RUN_TURN_OF_OTHER_RUNNER });

    it("logs a refused interrupt at the stop", async () => {
      const { fake, client } = fakeClient();
      fake.runs.claim.mockResolvedValueOnce(run());
      fake.runs.interrupt.mockRejectedValue(refused());
      const a = runnerOn(client, A, untilAborted);
      await a.runner.claim();
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
      await a.runner.stop();
      expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.", { runner: A.runner, commits: null });
      expect(a.logs).toContain(`interrupt run run1: ApiRequestError: ${RUN_TURN_OF_OTHER_RUNNER}`);
    });

    it("logs a refused end of a turn", async () => {
      const { fake, client } = fakeClient();
      fake.runs.claim.mockResolvedValueOnce(run());
      const update = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
        if ((input as { status?: string }).status === "failed") throw refused();
        return update(id, input);
      });
      const a = runnerOn(client, A);
      await a.runner.claim();
      await a.runner.idle();
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: "The agent ended without a PR.", runner: A.runner, commits: null });
      expect(a.logs).toContain(`end run run1: ApiRequestError: ${RUN_TURN_OF_OTHER_RUNNER}`);
      await a.runner.stop();
    });
  });
});
