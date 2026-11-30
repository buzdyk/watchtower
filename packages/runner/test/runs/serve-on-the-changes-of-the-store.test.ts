import { ApiRequestError, Run, UnreadableRunError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createRunner, type RunnerDeps } from "../../src/runner.ts";
import { LEASE_RENEW_MS } from "../../src/lease.ts";
import type { ChangeStream, StreamEvent } from "../../src/events.ts";
import {
  storeSettings,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  result,
  run,
  settled,
  TEST_LEASE,
  wakeup,
  memoryBundleFs,
  fakeProcesses,
} from "../fakes.ts";

describe("serve on the changes of the store", () => {
  // A stream of GET /events that the test drives.
  function fakeChanges() {
    let send: (event: StreamEvent) => void = () => {};
    let opened!: () => void;
    const open = new Promise<void>((resolve) => (opened = resolve));
    const changes: ChangeStream = (onEvent, signal) => {
      send = onEvent;
      opened();
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    return { changes, open, send: (event: StreamEvent) => send(event) };
  }

  function serving(pollMs: number, settings?: RunnerDeps["settings"], now?: () => number) {
    const { fake, client } = fakeClient();
    const stream = fakeChanges();
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs,
      changes: stream.changes,
      ...(settings && { settings }),
      ...(now && { now }),
      log: () => {},
    });
    const stop = new AbortController();
    const done = runner.serve(stop.signal);
    return { fake, stream, end: async () => (stop.abort(), await done, await runner.stop()) };
  }

  // ADR 0036: a change of the settings needs no restart. A ready can follow a missed change, so it reads too.
  it("reads the settings again on a change of the settings topic and on a new ready, and not on another topic", async () => {
    const store = await storeSettings();
    const { stream, end } = serving(60 * 60_000, store.settings);
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(2));
    store.put({ autoMerge: "rules" });
    stream.send({ kind: "change", topic: "team_settings_versions" });
    await vi.waitFor(() => expect(store.settings.current().autoMerge).toBe("rules"));
    stream.send({ kind: "change", topic: "watches" });
    stream.send({ kind: "lost" });
    await settled();
    expect(store.read).toHaveBeenCalledTimes(3);
    // A failed read keeps the last values and logs. The next ready reads again.
    store.fail(new Error("HTTP 503"));
    store.put({ autoMerge: "never" });
    stream.send({ kind: "change", topic: "team_settings_versions" });
    await vi.waitFor(() => expect(store.lines).toContain("settings: the read failed, so the runner keeps the values of store v2: HTTP 503"));
    expect(store.settings.current().autoMerge).toBe("rules");
    store.fail(null);
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(store.settings.current().autoMerge).toBe("never"));
    expect(store.lines).toEqual([
      "settings: store v2, 1 value changed",
      "settings: auto_merge: rules (store v2)",
      "settings: the read failed, so the runner keeps the values of store v2: HTTP 503",
      "settings: store v3, 1 value changed",
      "settings: auto_merge: never (store v3)",
    ]);
    await end();
  });

  it("ticks at once on ready and on a change of the runs or the wakeups, and not on another topic", async () => {
    const { fake, stream, end } = serving(60 * 60_000);
    await stream.open;
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
    expect(fake.wakeups.pending).toHaveBeenCalledTimes(1);

    stream.send({ kind: "change", topic: "messages" });
    stream.send({ kind: "change", topic: "activity" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);

    stream.send({ kind: "change", topic: "runs" });
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(2));
    stream.send({ kind: "change", topic: "wakeups" });
    await vi.waitFor(() => expect(fake.wakeups.pending).toHaveBeenCalledTimes(3));
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(4));
    await end();
  });

  it("ticks again after a wake that comes during a tick", async () => {
    const { fake, stream, end } = serving(60 * 60_000);
    await stream.open;
    let release!: () => void;
    fake.runs.claim.mockImplementationOnce(async () => {
      // The run is queued after the claim read the store.
      stream.send({ kind: "change", topic: "runs" });
      await new Promise<void>((resolve) => (release = resolve));
      return null;
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(2));
    await end();
  });

  // An answer wakeup whose run is done while another run of the watch waits: no run beats, and only a change
  // of the runs can end the block.
  function blockedServing(pollMs = 5) {
    const { fake, client } = fakeClient();
    const stream = fakeChanges();
    const calls: string[] = [];
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () =>
        (async function* () {
          calls.push("turn");
          yield result();
        })(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs,
      changes: stream.changes,
      log: () => {},
    });
    fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "done", sdkSessionId: "sdk-1", worktree: "/repo" }));
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    // The ack ends the wakeup.
    fake.wakeups.ack.mockImplementation(async () => (fake.wakeups.pending.mockResolvedValue([]), wakeup()));
    const stop = new AbortController();
    const start = () => runner.serve(stop.signal);
    const end = async (done: Promise<unknown>) => (stop.abort(), await done, await runner.stop());
    return { fake, stream, calls, start, end };
  }

  const conflict = () => new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });

  // Each row: the event of the stream that ends the block. A new connection can miss changes. With no connection,
  // the stream gives no change of the runs, and it can stay down, so the polls try the wakeup again, as with no stream.
  it.each<[string, StreamEvent]>([
    ["only after a change of the runs, with no call on the polls before it", { kind: "change", topic: "runs" }],
    ["after a new connection of the stream, which can miss changes", { kind: "ready" }],
    ["when the connection of the stream is lost, before a new connection", { kind: "lost" }],
  ])("tries a blocked wakeup again %s", async (_name, event) => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    // The polls before the event skip the wakeup.
    const polls = fake.wakeups.pending.mock.calls.length;
    await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 4));
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    // The read of the kind of the run in the first poll, and the read of the resume. The poll keeps the kind.
    expect(fake.runs.get).toHaveBeenCalledTimes(2);
    expect(fake.watches.get).toHaveBeenCalledTimes(1);

    stream.send(event);
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    expect(fake.runs.update).toHaveBeenNthCalledWith(2, "run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) });
    await end(done);
  });

  // A resume that started no turn skips its wakeup for pollMs. A blocked wakeup with a count of the stream does not
  // wait for that time: the change of the runs can end the block.
  it("tries a blocked wakeup again at once on a change of the runs, also with a long pollMs", async () => {
    const { fake, stream, calls, start, end } = blockedServing(60 * 60_000);
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    stream.send({ kind: "change", topic: "runs" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    await end(done);
  });

  // The run that blocks the wakeup is a running run of another watch on the same issue. Each heartbeat of that run
  // is a change of the runs, but the poll reads it as running, so the wakeup makes no call.
  it("skips a blocked wakeup with no call while a running run of another watch has the same issue", async () => {
    const { fake, stream, start, end } = blockedServing();
    const other = run({ id: "run9", watchId: "w9", issue: "WT-12", lastHeartbeatAt: new Date().toISOString() });
    fake.runs.list.mockResolvedValue([other]);
    fake.runs.update.mockRejectedValue(
      new ApiRequestError(409, { error: "issue WT-12 already has a queued, running, waiting or interrupted run" }),
    );
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i++) {
      stream.send({ kind: "change", topic: "runs" });
      const polls = fake.wakeups.pending.mock.calls.length;
      await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 2));
    }
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    await end(done);
  });

  // The change of the runs comes after the reads of the resume and before its 409 is handled: it is not lost.
  it("tries a blocked wakeup again when the runs change during the resume that found the block", async () => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockImplementationOnce(async () => {
      stream.send({ kind: "change", topic: "runs" });
      throw conflict();
    });
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    await end(done);
  });

  // The retry after the change of the runs ends with no turn for another cause: the runner cannot read the run.
  // The block of the first resume does not wake serve again, so the wakeup gets a skip and no loop of polls.
  it("serve does not poll again at once when the run of a blocked wakeup is unreadable at the retry", async () => {
    const { fake, stream, start, end } = blockedServing(60 * 60_000);
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    const raw = { ...run({ id: "run1" }), kind: "deploy" };
    fake.runs.get.mockRejectedValue(new UnreadableRunError("run1", raw, Run.safeParse(raw).error!));
    // Each read of the wakeups waits for a timer, so that a loop of ticks does not stop the timers of the test.
    fake.wakeups.pending.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return [wakeup()];
    });
    const gets = fake.runs.get.mock.calls.length;
    stream.send({ kind: "change", topic: "runs" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.runs.get.mock.calls.length - gets).toBeGreaterThanOrEqual(1);
    expect(fake.runs.get.mock.calls.length - gets).toBeLessThanOrEqual(2);
    await end(done);
  });

  it("works on the next tick after the clock steps back past the last work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let clock = 10 * 60 * 60_000;
      const { fake, stream, end } = serving(60 * 60_000, undefined, () => clock);
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      clock = 1000;
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(fake.runs.claim).toHaveBeenCalledTimes(2);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not work again on the next tick when the clock does not move and nothing changed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fake, stream, end } = serving(60 * 60_000, undefined, () => 10 * 60 * 60_000);
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  // The clock steps back between the end of the work and the wait. The wait then is 0, not LEASE_RENEW_MS.
  it("does not wait for the next tick when the clock steps back right after the last work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let clock = 10 * 60 * 60_000;
      let claims = () => 0;
      // After the first claim, each read of the clock is 1 ms before the last read. The end of the work is thus
      // after each later read. After the second claim, the clock stops.
      const now = () => (claims() === 1 ? --clock : clock);
      const { fake, stream, end } = serving(60 * 60_000, undefined, now);
      claims = () => fake.runs.claim.mock.calls.length;
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.runs.claim).toHaveBeenCalledTimes(2);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls after pollMs with no change", async () => {
    const { fake, stream, end } = serving(20);
    await stream.open;
    await vi.waitFor(() => expect(fake.runs.claim.mock.calls.length).toBeGreaterThanOrEqual(3));
    await end();
  });
});
