import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiRequestError, ApiTimeoutError, type Client, DRAIN_MS, drainedError, type Run, type RunnerDrain, type RunnerLease, UnreadableRunError } from "@watchtower/contract";
import { drainRunner, RESUME_AFTER_CUT } from "../src/drain.ts";
import { run } from "./fakes.ts";

const RUNNER = "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11";
const OPS_RUN = "0b7e7a1e-3c55-4b8e-9a51-1f0a4d2c6e10";
const iso = (ms: number) => new Date(ms).toISOString();

// A fake api of one team: the lease, the drain record and the running runs. lengthMs is until minus since of the
// record that it writes. Each list of the running runs takes the next entry of lists, and the last entry stays. As the
// route, endDrain with since removes only the record with that since, and endDrain with no since removes each record.
// ended: the run that runs.get gives for the ID of a run that left the list. Another ID gets an error.
function fakeApi({
  lease = { runner: RUNNER, pid: 4242, expiresAt: iso(Date.now() + 60_000) } as RunnerLease | null,
  lists = [[run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" })]] as (Run[] | Error)[],
  lengthMs = DRAIN_MS,
  unreadable = [] as UnreadableRunError[],
  ended = {} as Record<string, Run>,
} = {}) {
  const state = { drain: null as RunnerDrain | null };
  const fake = {
    runner: {
      get: vi.fn(async (_options?: { team?: string }) => ({ team: "WT", report: null, lease, drain: state.drain })),
      drain: vi.fn(async (input: { opsRunId: string | null; runner: string }, _options?: { team?: string }) => {
        const since = Date.now();
        state.drain = { ...input, since: iso(since), until: iso(since + lengthMs), stopAt: null };
        return state.drain;
      }),
      endDrain: vi.fn(async ({ since }: { team?: string; since?: string } = {}): Promise<RunnerDrain | null> => {
        const gone = state.drain;
        if (!gone || (since !== undefined && gone.since !== since)) return null;
        state.drain = null;
        return gone;
      }),
    },
    runs: {
      listReadable: vi.fn(async (_params?: { status?: string; team?: string }) => {
        const next = lists.length > 1 ? lists.shift()! : lists[0]!;
        if (next instanceof Error) throw next;
        return { runs: next, unreadable };
      }),
      get: vi.fn(async (id: string) => {
        if (!ended[id]) throw new Error(`no run ${id}`);
        return ended[id];
      }),
    },
  };
  return { fake, state, client: fake as unknown as Client };
}

function lines() {
  const said: string[] = [];
  return { said, say: (line: string) => said.push(line) };
}

describe("drainRunner", () => {
  it("writes the record that names the runner of the lease, waits until no non-ops run is running, then removes it", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const ops = run({ id: "o1", issue: null, kind: "ops", status: "running" });
    const { fake, state, client } = fakeApi({ lists: [[r1, ops], [r1, ops], [ops]] });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "NS", opsRunId: OPS_RUN, say, pollMs: 1 });
    expect(result).toEqual({ end: "idle" });
    expect(fake.runner.drain).toHaveBeenCalledWith({ opsRunId: OPS_RUN, runner: RUNNER }, { team: "NS" });
    expect(fake.runner.get).toHaveBeenCalledWith({ team: "NS" });
    expect(fake.runs.listReadable).toHaveBeenCalledWith({ status: "running", team: "NS" });
    const written = await fake.runner.drain.mock.results[0]!.value;
    expect(fake.runner.endDrain).toHaveBeenCalledExactlyOnceWith({ team: "NS", since: written.since });
    expect(state.drain).toBeNull();
    expect(said[0]).toMatch(/^The runner 6f1c2a52-.* claims no run and resumes no run until .*\. It asks each running run to stop at a safe point\. The drain waits for these running runs:$/);
    expect(said[1]).toBe("  r1 WT-1 dev");
    expect(said.at(-1)).toBe("The drain ended: no run is running.");
  });

  it.each([
    ["no runner holds a lease", null],
    ["the lease expired", { runner: RUNNER, pid: 4242, expiresAt: iso(Date.now() - 1) }],
  ])("writes no record when %s", async (_case, lease) => {
    const { fake, client } = fakeApi({ lease });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(said).toEqual(["No drain: no runner holds a lease that has not expired. The restart runs at once."]);
  });

  it("writes no record when the read of the lease fails", async () => {
    const { fake, client } = fakeApi();
    fake.runner.get.mockRejectedValueOnce(new Error("fetch failed"));
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(said).toEqual(["No drain: the read of the lease failed (Error: fetch failed). The restart runs at once."]);
  });

  it("writes no record when no non-ops run is running", async () => {
    const { fake, client } = fakeApi({ lists: [[run({ id: "o1", kind: "ops", status: "running" })]] });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(said).toEqual(["No drain: no run is running. The restart runs at once."]);
  });

  it("counts a running run that the contract cannot read, unless its raw kind is ops", async () => {
    const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
    const unreadable = [
      new UnreadableRunError("x1", { id: "x1", kind: "nope" }, parsed.error!),
      new UnreadableRunError("x2", { id: "x2", kind: "ops" }, parsed.error!),
    ];
    const { fake, client } = fakeApi({ lists: [[]], unreadable, lengthMs: 30 });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 });
    expect(fake.runner.drain).toHaveBeenCalled();
    expect(result).toEqual({ end: "until", interrupted: ["x1 nope (unreadable)"], listed: true });
    expect(said).toContain("  x1 nope (unreadable)");
  });

  it("ends at until, removes the record and lists the runs that the restart cuts", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const r2 = run({ id: "r2", issue: null, kind: "chat", status: "running" });
    const { fake, state, client } = fakeApi({ lists: [[r1], [r1, r2]], lengthMs: 50 });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 10 });
    expect(result).toEqual({ end: "until", interrupted: ["r1 WT-1 dev", "r2 no issue chat"], listed: true });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(state.drain).toBeNull();
    expect(said.slice(-4)).toEqual([
      expect.stringMatching(/^The drain ended at .*\. These runs are still in a turn, and the restart cuts them:$/),
      "  r1 WT-1 dev",
      "  r2 no issue chat",
      RESUME_AFTER_CUT,
    ]);
  });

  // The agent of a run stops at a safe point with drain_stop, and the run is interrupted with its note (WT-847).
  it("says each run that stopped at a safe point with its note, and not a run that ended its turn another way", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "handoff", status: "running" });
    const r2 = run({ id: "r2", issue: "WT-2", kind: "dev", status: "running" });
    const r3 = run({ id: "r3", issue: null, kind: "chat", status: "running" });
    const r4 = run({ id: "r4", issue: "WT-4", kind: "dev", status: "running" });
    const ended = {
      r1: { ...r1, status: "interrupted" as const, error: drainedError("Step 4 of the handoff: the proof.") },
      r2: { ...r2, status: "waiting" as const },
      r3: { ...r3, status: "interrupted" as const, error: drainedError("The reply is done.") },
      // Interrupted, but not with a drained stop.
      r4: { ...r4, status: "interrupted" as const, error: "Claude usage limit." },
    };
    const { fake, client } = fakeApi({ lists: [[r1, r2, r3, r4], [r1, r2, r3, r4], [r3], []], ended });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "idle" });
    expect(said.slice(5)).toEqual([
      "Stopped at a safe point: r1 WT-1 handoff. Note: Step 4 of the handoff: the proof.",
      "The drain waits for these running runs:",
      "  r3 no issue chat",
      "Stopped at a safe point: r3 no issue chat. Note: The reply is done.",
      "The drain ended: no run is running.",
    ]);
    expect(fake.runs.get.mock.calls.map(([id]) => id)).toEqual(["r1", "r2", "r4", "r3"]);
  });

  it("says nothing of a run that left the list when the read of the run fails", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const { fake, client } = fakeApi({ lists: [[r1], [r1], []] });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "idle" });
    expect(fake.runs.get).toHaveBeenCalledExactlyOnceWith("r1");
    expect(said.slice(2)).toEqual(["The drain ended: no run is running."]);
  });

  it("at until, says the runs that stopped at a safe point, then the runs that the restart cuts in a turn", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "handoff", status: "running" });
    const r2 = run({ id: "r2", issue: "WT-2", kind: "dev", status: "running" });
    const ended = { r1: { ...r1, status: "interrupted" as const, error: drainedError("Step 2: the grill.") } };
    const { client } = fakeApi({ lists: [[r1, r2], [r2]], lengthMs: 0, ended });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 100 });
    expect(result).toEqual({ end: "until", interrupted: ["r2 WT-2 dev"], listed: true });
    expect(said.slice(-4)).toEqual([
      "Stopped at a safe point: r1 WT-1 handoff. Note: Step 2: the grill.",
      expect.stringMatching(/^The drain ended at .*\. These runs are still in a turn, and the restart cuts them:$/),
      "  r2 WT-2 dev",
      RESUME_AFTER_CUT,
    ]);
  });

  it("waits up to DRAIN_MS, 20 min, for a run in a turn, then ends at the cap", async () => {
    expect(DRAIN_MS).toBe(20 * 60_000);
    // A clock that moves 1 min at each list of the running runs. The cap starts at the write of the record.
    let clock = Date.now();
    const r1 = run({ id: "r1", issue: "WT-1", kind: "handoff", status: "running" });
    const { fake, client } = fakeApi();
    fake.runs.listReadable.mockImplementation(async () => {
      clock += 60_000;
      return { runs: [r1], unreadable: [] };
    });
    let writtenAt = 0;
    const write = fake.runner.drain.getMockImplementation()!;
    fake.runner.drain.mockImplementation(async (...args) => {
      writtenAt = clock;
      return write(...args);
    });
    let removedAt = 0;
    fake.runner.endDrain.mockImplementation(async () => {
      removedAt = clock;
      return null;
    });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1, now: () => clock });
    expect(result).toEqual({ end: "until", interrupted: ["r1 WT-1 handoff"], listed: true });
    expect(removedAt - writtenAt).toBeGreaterThanOrEqual(DRAIN_MS);
    expect(removedAt - writtenAt).toBeLessThanOrEqual(DRAIN_MS + 60_000);
    expect(said.slice(-2)).toEqual(["  r1 WT-1 handoff", RESUME_AFTER_CUT]);
  });

  it("ends at once when the record is gone, and does not remove it", async () => {
    const { fake, state, client } = fakeApi();
    const { said, say } = lines();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 5 });
    await vi.waitFor(() => expect(state.drain).not.toBeNull());
    // Force on the Ops page.
    state.drain = null;
    expect(await drained).toEqual({ end: "removed" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(said.at(-1)).toBe("A person ended the drain.");
  });

  it("says a run that stopped at a safe point in the last poll before the record is gone", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "handoff", status: "running" });
    const ended = { r1: { ...r1, status: "interrupted" as const, error: drainedError("Step 3: the fix.") } };
    const { fake, state, client } = fakeApi({ lists: [[r1], []], ended });
    // Force before the first poll: the record is gone at the first read.
    const write = fake.runner.drain.getMockImplementation()!;
    fake.runner.drain.mockImplementationOnce(async (...args) => {
      const record = await write(...args);
      state.drain = null;
      return record;
    });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "removed" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(said.slice(-2)).toEqual(["Stopped at a safe point: r1 WT-1 handoff. Note: Step 3: the fix.", "A person ended the drain."]);
  });

  // Stop on the Ops page (WT-997): the api sets stopAt. The drain removes its own record, also while runs are running.
  it("ends stopped at the first read with stopAt, removes the record, and lists no runs", async () => {
    const { fake, state, client } = fakeApi();
    const { said, say } = lines();
    const drained = drainRunner({ client, team: "WT", opsRunId: OPS_RUN, say, pollMs: 5 });
    await vi.waitFor(() => expect(state.drain).not.toBeNull());
    const since = state.drain!.since;
    const lists = fake.runs.listReadable.mock.calls.length;
    state.drain = { ...state.drain!, stopAt: iso(Date.now()) };
    expect(await drained).toEqual({ end: "stopped" });
    expect(fake.runner.endDrain).toHaveBeenCalledExactlyOnceWith({ team: "WT", since });
    expect(state.drain).toBeNull();
    expect(fake.runs.listReadable.mock.calls.length).toBe(lists);
    expect(said.at(-1)).toBe("A person stopped the drain. The restart does not run.");
  });

  it("a record with stopAt null, or with no stopAt from an older api, does not stop the drain", async () => {
    for (const stopAt of [null, undefined]) {
      const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
      const { fake, state, client } = fakeApi({ lists: [[r1], [r1], []] });
      const write = fake.runner.drain.getMockImplementation()!;
      fake.runner.drain.mockImplementationOnce(async (...args) => {
        const record = await write(...args);
        state.drain = { ...record, stopAt } as RunnerDrain;
        return state.drain;
      });
      const { say } = lines();
      expect(await drainRunner({ client, team: "WT", opsRunId: OPS_RUN, say, pollMs: 1 })).toEqual({ end: "idle" });
    }
  });

  // A stop after the last read of the record: the removal gives the record with its stopAt (WT-997).
  it("ends stopped when a person stops the drain in the wait before until", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const { fake, state, client } = fakeApi({ lists: [[r1]], lengthMs: 50 });
    // Stop right after the write: the write gives the record with no stopAt, as the api gave it before the stop.
    const write = fake.runner.drain.getMockImplementation()!;
    fake.runner.drain.mockImplementationOnce(async (...args) => {
      const record = await write(...args);
      state.drain = { ...record, stopAt: iso(Date.now()) };
      return record;
    });
    const { said, say } = lines();
    // The poll is longer than the record, so the drain reads no record before until.
    expect(await drainRunner({ client, team: "WT", opsRunId: OPS_RUN, say, pollMs: 60_000 })).toEqual({ end: "stopped" });
    expect(fake.runner.get).toHaveBeenCalledTimes(1);
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(state.drain).toBeNull();
    expect(said.at(-1)).toBe("A person stopped the drain. The restart does not run.");
    expect(said).not.toContainEqual(expect.stringMatching(/^The drain ended/));
  });

  it("ends stopped when a person stops the drain during the last list of the idle end", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const { fake, state, client } = fakeApi({ lists: [[r1], []] });
    const list = fake.runs.listReadable.getMockImplementation()!;
    fake.runs.listReadable.mockImplementation(async (...args) => {
      const result = await list(...args);
      // The read of the record came before this list, with no stopAt.
      if (result.runs.length === 0 && state.drain) state.drain = { ...state.drain, stopAt: iso(Date.now()) };
      return result;
    });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: OPS_RUN, say, pollMs: 1 })).toEqual({ end: "stopped" });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(state.drain).toBeNull();
    expect(said.at(-1)).toBe("A person stopped the drain. The restart does not run.");
    expect(said).not.toContain("The drain ended: no run is running.");
  });

  it("ends at once when a new record replaced it, and does not remove it", async () => {
    const { fake, state, client } = fakeApi();
    const { said, say } = lines();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 5 });
    await vi.waitFor(() => expect(state.drain).not.toBeNull());
    const next = { ...state.drain!, since: iso(Date.parse(state.drain!.since) + 1) };
    state.drain = next;
    expect(await drained).toEqual({ end: "removed" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(state.drain).toBe(next);
    expect(said.at(-1)).toBe("Another drain replaced the drain record.");
    expect(said).not.toContain("A person ended the drain.");
  });

  it("goes on through a read that fails, and says it once", async () => {
    const r1 = run({ id: "r1", status: "running" });
    const { fake, client } = fakeApi({ lists: [[r1], new Error("down"), new Error("down"), []] });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "idle" });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(said.filter((line) => line.startsWith("No read of the drain (Error: down)."))).toHaveLength(1);
  });

  it("says each new list of the running runs", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const r2 = run({ id: "r2", issue: "WT-2", kind: "answer", status: "running" });
    const { client } = fakeApi({ lists: [[r1, r2], [r1, r2], [r2], []] });
    const { said, say } = lines();
    await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 });
    expect(said).toEqual([
      expect.stringMatching(/claims no run/),
      "  r1 WT-1 dev",
      "  r2 WT-2 answer",
      "The drain waits for these running runs:",
      "  r2 WT-2 answer",
      "The drain ended: no run is running.",
    ]);
  });

  it("removes the record on an abort and ends aborted", async () => {
    const { fake, state, client } = fakeApi();
    const { said, say } = lines();
    const abort = new AbortController();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 60_000, signal: abort.signal });
    await vi.waitFor(() => expect(state.drain).not.toBeNull());
    abort.abort();
    expect(await drained).toEqual({ end: "aborted" });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(state.drain).toBeNull();
    expect(said.at(-1)).toBe("The drain stopped before its end. The drain record is removed.");
  });

  // A write that the abort does not stop: it waits on a gate, then stores the record.
  function gatedWrite(fake: ReturnType<typeof fakeApi>["fake"], state: ReturnType<typeof fakeApi>["state"], fail?: Error) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stored = 0;
    fake.runner.drain.mockImplementationOnce(async (input) => {
      await gate;
      if (fail) throw fail;
      state.drain = { ...input, since: iso(Date.now()), until: iso(Date.now() + DRAIN_MS), stopAt: null };
      stored = performance.now();
      return state.drain;
    });
    return { release, stored: () => stored };
  }

  it("removes the record when the abort comes during the write, after the write stores it", async () => {
    const { fake, state, client } = fakeApi();
    const write = gatedWrite(fake, state);
    let removed = 0;
    fake.runner.endDrain.mockImplementationOnce(async () => {
      removed = performance.now();
      state.drain = null;
      return null;
    });
    const { said, say } = lines();
    const abort = new AbortController();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 60_000, signal: abort.signal });
    await vi.waitFor(() => expect(fake.runner.drain).toHaveBeenCalled());
    abort.abort();
    // The write lands after the abort.
    await new Promise((resolve) => setTimeout(resolve, 20));
    write.release();
    expect(await drained).toEqual({ end: "aborted" });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(removed).toBeGreaterThanOrEqual(write.stored());
    expect(state.drain).toBeNull();
    expect(said).toEqual([
      "The drain stopped. It waits for the answer to the write of the drain record.",
      "The drain stopped before its end. The drain record is removed.",
    ]);
  });

  it.each([
    ["the api then refuses", new ApiRequestError(400, { error: "run x is not the active ops run of team WT" })],
    ["then gets no answer", new ApiTimeoutError(30_000)],
  ])("sends no removal when the abort comes during a write that %s", async (_case, failure) => {
    const { fake, state, client } = fakeApi();
    const write = gatedWrite(fake, state, failure);
    const { said, say } = lines();
    const abort = new AbortController();
    const drained = drainRunner({ client, team: "WT", opsRunId: "x", say, pollMs: 60_000, signal: abort.signal });
    await vi.waitFor(() => expect(fake.runner.drain).toHaveBeenCalled());
    abort.abort();
    write.release();
    expect(await drained).toEqual({ end: "aborted" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(said.at(-1)).toBe("The drain stopped before its start. A record that the api stored ends at its until.");
  });

  it("does not say that the record is removed when the removal after an abort fails", async () => {
    const { fake, state, client } = fakeApi();
    fake.runner.endDrain.mockRejectedValueOnce(new Error("fetch failed"));
    const { said, say } = lines();
    const abort = new AbortController();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 60_000, signal: abort.signal });
    await vi.waitFor(() => expect(state.drain).not.toBeNull());
    abort.abort();
    expect(await drained).toEqual({ end: "aborted" });
    expect(said.at(-2)).toMatch(/^The removal of the drain record failed \(Error: fetch failed\)\./);
    expect(said.at(-1)).toBe("The drain stopped before its end.");
  });

  it("writes no record after an abort before the write", async () => {
    const { fake, client } = fakeApi();
    const abort = new AbortController();
    fake.runner.get.mockImplementationOnce(() => new Promise(() => {}));
    const { said, say } = lines();
    const drained = drainRunner({ client, team: "WT", opsRunId: null, say, signal: abort.signal });
    abort.abort();
    expect(await drained).toEqual({ end: "aborted" });
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(said).toEqual(["The drain stopped before its start."]);
  });

  it("sends no removal and goes on with the restart when the write of the record gets no answer", async () => {
    const { fake, state, client } = fakeApi();
    const other = { opsRunId: OPS_RUN, runner: RUNNER, since: iso(Date.now()), until: iso(Date.now() + DRAIN_MS), stopAt: null };
    state.drain = other;
    fake.runner.drain.mockRejectedValueOnce(new Error("fetch failed"));
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: OPS_RUN, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(state.drain).toBe(other);
    expect(said).toEqual([
      "No drain: the write of the drain record failed (Error: fetch failed). The restart runs at once. A record that the api stored ends at its until.",
    ]);
  });

  // The drain knows no since of the record, so a removal could only remove each record of the team.
  it("sends no removal when the write times out after the api stored the record, and the record stays until its until", async () => {
    const { fake, state, client } = fakeApi();
    fake.runner.drain.mockImplementationOnce(async (input) => {
      state.drain = { ...input, since: iso(Date.now()), until: iso(Date.now() + DRAIN_MS), stopAt: null };
      throw new ApiTimeoutError(30_000);
    });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(state.drain).not.toBeNull();
    expect(said).toEqual([
      "No drain: the write of the drain record failed (ApiTimeoutError: the API did not answer in 30 s). The restart runs at once. A record that the api stored ends at its until.",
    ]);
  });

  it("does not remove a record when the api refuses the write", async () => {
    const { fake, state, client } = fakeApi();
    const other = { opsRunId: OPS_RUN, runner: RUNNER, since: iso(Date.now()), until: iso(Date.now() + DRAIN_MS), stopAt: null };
    state.drain = other;
    fake.runner.drain.mockRejectedValueOnce(new ApiRequestError(400, { error: "run x is not the active ops run of team WT" }));
    const { say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: "x", say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(state.drain).toBe(other);
  });

  // Another caller writes a newer record (a second make runner, or the supervisor) just before this drain removes its
  // own. The removal gives the since of its own record, so the newer record stays.
  describe("removes only its own record", () => {
    const newer = (state: ReturnType<typeof fakeApi>["state"]) => {
      const next = { ...state.drain!, opsRunId: OPS_RUN, since: iso(Date.parse(state.drain!.since) + 1_000) };
      state.drain = next;
      return next;
    };

    it("at the idle end", async () => {
      const r1 = run({ id: "r1", status: "running" });
      const { fake, state, client } = fakeApi({ lists: [[r1]] });
      let next: RunnerDrain | null = null;
      fake.runs.listReadable.mockImplementation(async () => {
        if (!state.drain || fake.runs.listReadable.mock.calls.length < 2) return { runs: [r1], unreadable: [] };
        next ??= newer(state);
        return { runs: [], unreadable: [] };
      });
      const { say } = lines();
      expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "idle" });
      const own = await fake.runner.drain.mock.results[0]!.value;
      expect(fake.runner.endDrain).toHaveBeenCalledExactlyOnceWith({ team: "WT", since: own.since });
      expect(state.drain).toBe(next);
    });

    it("at until", async () => {
      const r1 = run({ id: "r1", status: "running" });
      const { fake, state, client } = fakeApi({ lists: [[r1]], lengthMs: 0 });
      let next: RunnerDrain | null = null;
      // The newer record comes with the list at until: the drain reads no record after it.
      fake.runs.listReadable.mockImplementation(async () => {
        if (state.drain && fake.runs.listReadable.mock.calls.length > 1) next ??= newer(state);
        return { runs: [r1], unreadable: [] };
      });
      const { say } = lines();
      const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1_000 });
      expect(result).toEqual({ end: "until", interrupted: [expect.stringMatching(/^r1 /)], listed: true });
      const own = await fake.runner.drain.mock.results[0]!.value;
      expect(fake.runner.endDrain).toHaveBeenCalledExactlyOnceWith({ team: "WT", since: own.since });
      expect(next).not.toBeNull();
      expect(state.drain).toBe(next);
    });

    it("on an abort", async () => {
      const { fake, state, client } = fakeApi();
      const abort = new AbortController();
      const { say } = lines();
      const drained = drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 60_000, signal: abort.signal });
      await vi.waitFor(() => expect(state.drain).not.toBeNull());
      const own = state.drain!;
      const next = newer(state);
      abort.abort();
      expect(await drained).toEqual({ end: "aborted" });
      expect(fake.runner.endDrain).toHaveBeenCalledExactlyOnceWith({ team: "WT", since: own.since });
      expect(state.drain).toBe(next);
    });
  });

  it("writes no record when the list of the running runs fails", async () => {
    const { fake, client } = fakeApi({ lists: [new Error("down")] });
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "skipped" });
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(said).toEqual(["No drain: no list of the running runs (Error: down). The restart runs at once."]);
  });

  it("keeps the last list without the runs that stopped at a safe point when the list fails at until", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "handoff", status: "running" });
    const r2 = run({ id: "r2", issue: "WT-2", kind: "dev", status: "running" });
    const ended = { r1: { ...r1, status: "interrupted" as const, error: drainedError("Step 2: the grill.") } };
    const { fake, state, client } = fakeApi({ lists: [[r1, r2], new Error("down")], lengthMs: 30, ended });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1_000 });
    expect(result).toEqual({ end: "until", interrupted: ["r2 WT-2 dev"], listed: false });
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
    expect(state.drain).toBeNull();
    expect(said.slice(-5)).toEqual([
      "No list of the running runs at the end of the drain (Error: down). The last list follows.",
      "Stopped at a safe point: r1 WT-1 handoff. Note: Step 2: the grill.",
      expect.stringMatching(/^The drain ended at .*\. These runs were in a turn at the last read, and the restart cuts each one that is still in a turn:$/),
      "  r2 WT-2 dev",
      RESUME_AFTER_CUT,
    ]);
  });

  it("keeps only the runs that a read gives as running, or that have no read, when the list fails at until", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const r2 = run({ id: "r2", issue: "WT-2", kind: "dev", status: "running" });
    const r3 = run({ id: "r3", issue: "WT-3", kind: "dev", status: "running" });
    const r4 = run({ id: "r4", issue: "WT-4", kind: "dev", status: "running" });
    const r5 = run({ id: "r5", issue: "WT-5", kind: "dev", status: "running" });
    // r1 is done, r2 waits for an answer, r3 failed, r4 still runs. r5 has no read.
    const ended = { r1: { ...r1, status: "done" as const }, r2: { ...r2, status: "waiting" as const }, r3: { ...r3, status: "failed" as const }, r4 };
    const { client } = fakeApi({ lists: [[r1, r2, r3, r4, r5], new Error("down")], lengthMs: 30, ended });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1_000 });
    expect(result).toEqual({ end: "until", interrupted: ["r4 WT-4 dev", "r5 WT-5 dev"], listed: false });
    expect(said.slice(-3)).toEqual(["  r4 WT-4 dev", "  r5 WT-5 dev", RESUME_AFTER_CUT]);
  });

  it("ends at until with no cut run when no run of the last list still runs and the list fails at until", async () => {
    const r1 = run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" });
    const { client } = fakeApi({ lists: [[r1], new Error("down")], lengthMs: 30, ended: { r1: { ...r1, status: "done" as const } } });
    const { said, say } = lines();
    const result = await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1_000 });
    expect(result).toEqual({ end: "until", interrupted: [], listed: false });
    expect(said.at(-1)).toMatch(/^The drain ended at .*\. No run of the last list is still in a turn\.$/);
  });

  it("says when the removal of the record fails", async () => {
    const { fake, client } = fakeApi({ lists: [[run({ id: "r1", status: "running" })], []] });
    fake.runner.endDrain.mockRejectedValueOnce(new Error("fetch failed"));
    const { said, say } = lines();
    expect(await drainRunner({ client, team: "WT", opsRunId: null, say, pollMs: 1 })).toEqual({ end: "idle" });
    expect(said).toContainEqual(expect.stringMatching(/^The removal of the drain record failed \(Error: fetch failed\)\. The record ends at 20\d\d-.*Z\.$/));
  });
});
