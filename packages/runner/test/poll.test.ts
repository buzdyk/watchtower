import type { TeamClient } from "../src/team.ts";
import { describe, expect, it, vi } from "vitest";
import type { Client, Run, Wakeup } from "@watchtower/contract";
import { createAcks } from "../src/acks.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import { createNotes } from "../src/notes.ts";
import { createPoll, haltLine } from "../src/poll.ts";
import { createSlots } from "../src/slots.ts";
import type { Turns } from "../src/turns.ts";
import { deferred, fakeGitHub, fakeLinear, fakeProcesses, run, wakeup } from "./fakes.ts";

// lease.gone: the runner has no held renew of the lease (a lapse).
function pollOf(pending: Wakeup[], { drained = false, maxRuns = 2, runs = [] as Run[] } = {}) {
  const lease = { gone: false };
  const client = {
    runs: {
      listReadable: vi.fn(async (): Promise<{ runs: Run[]; unreadable: [] }> => ({ runs: [], unreadable: [] })),
      interrupt: vi.fn(async () => {}),
      get: vi.fn(async (id: string) => {
        const found = runs.find((r) => r.id === id);
        if (!found) throw new Error(`run ${id} not found`);
        return found;
      }),
    },
    wakeups: { pending: vi.fn(async () => pending), ack: vi.fn(async (_id: string) => {}) },
  };
  const processes = fakeProcesses();
  const turns = { isActive: () => false, activeTask: () => undefined, exclusive: vi.fn(), run: vi.fn(), beat: vi.fn() };
  const actions = { sendReplies: vi.fn(), publish: vi.fn(), file: vi.fn(), prune: vi.fn(), withChangedIssues: vi.fn() };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  // The drain record of the store, and the drain that the last readDrain read.
  const drain = { record: drained, read: drained };
  const slots = createSlots({ maxRuns, wake: () => {} });
  const acks = createAcks({ client: client as unknown as TeamClient, log });
  const polling = createPoll({
    client: client as unknown as TeamClient,
    linear: fakeLinear() as unknown as LinearPort,
    github: fakeGitHub() as unknown as GitHubPort,
    root: "/repo",
    runner: "runner-1",
    env: {},
    pollMs: 5_000,
    heartbeatMs: 30_000,
    processes,
    slots,
    turns: turns as unknown as Turns,
    actions,
    acks,
    notes: createNotes({ client: client as unknown as TeamClient, log }),
    claiming: { readPause: () => {}, usagePaused: () => false, readDrain: async () => { drain.read = drain.record; }, drained: () => drain.read, skipUnreadable: () => {}, unfailed: () => false },
    liveWorktree: async (_r, worktree) => ({ path: worktree, made: false }),
    inFetchQueue: (task) => task(),
    diskHeld: async () => false,
    leaseGone: () => lease.gone,
    runnerStopped: () => false,
    runsSeen: () => null,
    wake: () => {},
    now: Date.now,
    log,
  });
  return { polling, client, processes, actions, turns, drain, lines, slots, acks, lease };
}

describe("createPoll", () => {
  it("gives a file-extraction wakeup to the filing, and prunes with the pending wakeups", async () => {
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    const { polling, actions } = pollOf([w]);
    await polling.poll();
    expect(actions.prune).toHaveBeenCalledWith(new Set(["w1"]));
    expect(actions.file).toHaveBeenCalledWith(w);
  });

  it("resumes no run during a drain of this runner, and a filing goes on (WT-818)", async () => {
    const restart = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
    const filing = wakeup({ id: "w2", reason: "file-extraction", refId: "x1" });
    const { polling, actions, turns } = pollOf([restart, filing], { drained: true });
    await polling.poll();
    expect(turns.exclusive).not.toHaveBeenCalled();
    expect(actions.file).toHaveBeenCalledWith(filing);
  });

  it("reads the drain record at each poll, and resumes no run when a drain starts after the first poll (WT-818)", async () => {
    const { polling, client, drain, turns } = pollOf([]);
    await polling.poll();
    drain.record = true;
    client.wakeups.pending.mockResolvedValue([wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" })]);
    await polling.poll();
    expect(turns.exclusive).not.toHaveBeenCalled();
  });

  it("stops the run of a run-stopped wakeup, and acks the wakeup when no process is left", async () => {
    const w = wakeup({ id: "w1", reason: "run-stopped", runId: "run1" });
    const { polling, client, processes, lines } = pollOf([w]);
    await polling.poll();
    await Promise.all(polling.tasks());
    expect(processes.killRun).toHaveBeenCalledWith("run1");
    expect(client.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(lines).toContain(haltLine("run1", { killed: [], left: [] }));
  });

  it("shares a stop of a run that is in progress", async () => {
    const { polling, processes } = pollOf([]);
    const gate = deferred();
    processes.killRun.mockImplementation(async () => (await gate.promise, { killed: [7], left: [] }));
    const first = polling.halt("run1");
    expect(polling.halt("run1")).toBe(first);
    expect(polling.tasks()).toHaveLength(1);
    gate.resolve();
    await expect(first).resolves.toEqual({ killed: [7], left: [] });
    expect(processes.killRun).toHaveBeenCalledTimes(1);
    expect(polling.tasks()).toEqual([]);
  });

  describe("a lapse of the lease (WT-888)", () => {
    // A wakeup of each kind of work of the poll.
    const each = () => [
      wakeup({ id: "w1", reason: "run-stopped", runId: "run1" }),
      wakeup({ id: "w2", reason: "scoping-complete", runId: "run2" }),
      wakeup({ id: "w3", reason: "send-replies", runId: "run3" }),
      wakeup({ id: "w4", reason: "file-extraction", refId: "x1" }),
      wakeup({ id: "w5", reason: "chat-reply", runId: "run5" }),
      wakeup({ id: "w6", reason: "runner-restarted", runId: "run6" }),
    ];
    // An hour ago: older than STALE_BEATS heartbeats.
    const stale = () => run({ id: "stale", claimedAt: new Date(Date.now() - 3_600_000).toISOString() });

    it("starts no publish, send, filing, ack, stop or turn when the wakeups answer in a lapse", async () => {
      const wakeups = each();
      const { polling, client, processes, actions, turns, acks, lease } = pollOf([]);
      acks.add(wakeups[4]!);
      const pending = deferred();
      client.wakeups.pending.mockImplementation(async () => (await pending.promise, wakeups));
      const polled = polling.poll();
      await vi.waitFor(() => expect(client.wakeups.pending).toHaveBeenCalled());
      lease.gone = true;
      pending.resolve();
      await polled;
      await Promise.all(polling.tasks());
      expect(turns.exclusive).not.toHaveBeenCalled();
      expect(actions.file).not.toHaveBeenCalled();
      expect(client.wakeups.ack).not.toHaveBeenCalled();
      expect(processes.killRun).not.toHaveBeenCalled();
    });

    it("interrupts no stale run when the runs answer in a lapse", async () => {
      const { polling, client, lease } = pollOf([]);
      const listed = deferred();
      client.runs.listReadable.mockImplementation(async () => (await listed.promise, { runs: [stale()], unreadable: [] }));
      const polled = polling.poll();
      await vi.waitFor(() => expect(client.runs.listReadable).toHaveBeenCalled());
      lease.gone = true;
      listed.resolve();
      await polled;
      expect(client.runs.interrupt).not.toHaveBeenCalled();
      expect(client.wakeups.pending).not.toHaveBeenCalled();
    });

    it("starts its work as before when the lapse ends before the calls answer", async () => {
      const wakeups = each();
      const { polling, client, processes, actions, turns, acks, lease } = pollOf([]);
      acks.add(wakeups[4]!);
      const listed = deferred();
      client.runs.listReadable.mockImplementation(async () => (await listed.promise, { runs: [stale()], unreadable: [] }));
      const pending = deferred();
      client.wakeups.pending.mockImplementation(async () => (await pending.promise, wakeups));
      turns.exclusive.mockImplementation(async () => {});
      const polled = polling.poll();
      await vi.waitFor(() => expect(client.runs.listReadable).toHaveBeenCalled());
      // The lease lapses, and a renew holds it again before the call answers.
      lease.gone = true;
      lease.gone = false;
      listed.resolve();
      await vi.waitFor(() => expect(client.wakeups.pending).toHaveBeenCalled());
      lease.gone = true;
      lease.gone = false;
      pending.resolve();
      await polled;
      await Promise.all(polling.tasks());
      expect(client.runs.interrupt).toHaveBeenCalledWith("stale", expect.any(String));
      expect(processes.killRun).toHaveBeenCalledWith("run1");
      expect(turns.exclusive.mock.calls.map(([id]) => id)).toEqual(["run6", "run2", "run3"]);
      expect(actions.file).toHaveBeenCalledWith(wakeups[3]);
      expect(client.wakeups.ack.mock.calls.map(([id]) => id).sort()).toEqual(["w1", "w5"]);
    });
  });

  it("says when processes of a stopped run are left", () => {
    expect(haltLine("run1", { killed: [1], left: [2, 3] })).toBe(
      "stop run run1: processes of the run are left after the kills: 2, 3. The next poll tries again.",
    );
  });

  describe("the forced slot (WT-817)", () => {
    const FORCED_AT = "2026-11-14T09:00:00.000Z";
    // A resume turn that does not end in the test, so that it keeps its slot.
    const holdTurns = (turns: { exclusive: ReturnType<typeof vi.fn> }) => turns.exclusive.mockImplementation(() => new Promise(() => {}));

    it("gives a resume of a forced run a slot of maxRuns when one is free", async () => {
      const w = wakeup({ id: "w1", reason: "question-answered", runId: "run1" });
      const { polling, client, turns, slots } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", forcedAt: FORCED_AT })] });
      Object.assign(client, { questions: { list: vi.fn(async () => []) } });
      holdTurns(turns);
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledWith("run1", expect.any(Function));
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0 });
      // A slot of maxRuns was free, so the poll did not read the run.
      expect(client.runs.get).not.toHaveBeenCalled();
    });

    it("gives a resume of a forced run the forced slot when each slot of maxRuns is taken", async () => {
      const w = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const { polling, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", forcedAt: FORCED_AT })] });
      holdTurns(turns);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledWith("run1", expect.any(Function));
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 2, forced: 1 });
      expect(slots.waiting()).toBe(false);
      expect(lines).toContain(`runner-restarted ${w.refId}: run run1 is forced, and takes the forced slot: max_runs is 1.`);
    });

    it("leaves a resume of a forced run waiting when the forced slot is busy too, as a wakeup with no slot", async () => {
      const w = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const { polling, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", forcedAt: FORCED_AT })] });
      slots.resumeStarted("busy");
      slots.resumeStarted("other-forced", true);
      await polling.poll();
      expect(turns.exclusive).not.toHaveBeenCalled();
      expect(slots.waiting()).toBe(true);
      expect(lines).toContain(`runner-restarted ${w.refId}: run run1 waits for a free slot: max_runs is 1.`);
    });

    it("leaves a resume of a run that is not forced waiting, and the forced run after it takes the forced slot", async () => {
      const plain = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const forced = wakeup({ id: "w2", reason: "runner-restarted", runId: "run2" });
      const runs = [run({ id: "run1" }), run({ id: "run2", forcedAt: FORCED_AT })];
      const { polling, client, turns, slots } = pollOf([plain, forced], { maxRuns: 1, runs });
      holdTurns(turns);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive.mock.calls.map(([id]) => id)).toEqual(["run2"]);
      expect(slots.waiting()).toBe(true);
      // The next poll does not read the run of the plain wakeup again.
      await polling.poll();
      expect(client.runs.get.mock.calls.filter(([id]) => id === "run1")).toHaveLength(1);
    });
  });
});
