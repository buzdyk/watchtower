import type { TeamClient } from "../src/team.ts";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, type Client, RUN_IS_RUNNING, type Run, type Wakeup } from "@watchtower/contract";
import { createAcks } from "../src/acks.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import { createNotes } from "../src/notes.ts";
import { createPoll, haltLine } from "../src/poll.ts";
import { createSlots } from "../src/slots.ts";
import type { Turns } from "../src/turns.ts";
import { deferred, fakeGitHub, fakeLinear, fakeProcesses, message, run, settled, wakeup } from "./fakes.ts";

// lease.gone: the runner has no held renew of the lease (a lapse). slotWake: the wake of the slots, when a turn frees a
// slot while a wakeup waits for one. disk: a full disk holds the agent turns.
function pollOf(
  pending: Wakeup[],
  { drained = false, usage = false, disk = false, maxRuns = 2, runs = [] as Run[], slotWake = () => {} } = {},
) {
  const lease = { gone: false };
  const client = {
    runs: {
      listReadable: vi.fn(async (): Promise<{ runs: Run[]; unreadable: [] }> => ({ runs: [], unreadable: [] })),
      interrupt: vi.fn(async () => {}),
      update: vi.fn(async (_id: string, _patch: unknown) => {}),
      get: vi.fn(async (id: string) => {
        const found = runs.find((r) => r.id === id);
        if (!found) throw new Error(`run ${id} not found`);
        return found;
      }),
    },
    wakeups: { pending: vi.fn(async () => pending), ack: vi.fn(async (_id: string, _options?: unknown) => {}) },
    questions: { list: vi.fn(async () => []) },
    watches: { get: vi.fn(async (_id: string) => ({ runs: [] as { id: string }[], doneAt: null as string | null })) },
  };
  const processes = fakeProcesses();
  const turns = { isActive: () => false, activeTask: () => undefined, exclusive: vi.fn(), run: vi.fn(), beat: vi.fn() };
  const actions = { sendReplies: vi.fn(), publish: vi.fn(), file: vi.fn(), prune: vi.fn(), withChangedIssues: vi.fn() };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  // The drain record of the store, and the drain that the last readDrain read.
  const drain = { record: drained, read: drained };
  const slots = createSlots({ maxRuns, wake: slotWake });
  const acks = createAcks({ client: client as unknown as TeamClient, log });
  const claiming = {
    readPause: () => {},
    usagePaused: () => usage,
    readDrain: async () => {
      drain.read = drain.record;
    },
    drained: () => drain.read,
    skipUnreadable: () => {},
    unfailed: () => false,
    devRunResumed: vi.fn((_r: Run) => {}),
    devRunEnded: vi.fn((_runId: string) => {}),
  };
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
    claiming,
    liveWorktree: async (_r, worktree) => ({ path: worktree, made: false }),
    inFetchQueue: (task) => task(),
    diskHeld: async () => disk,
    leaseGone: () => lease.gone,
    runnerStopped: () => false,
    runsSeen: () => null,
    wake: () => {},
    now: Date.now,
    log,
  });
  return { polling, client, processes, actions, turns, drain, lines, slots, acks, lease, claiming };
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
    expect(lines).toContain(haltLine("run1", { killed: [], left: [], children: [] }));
  });

  // The count of the open PRs counts a resumed dev run from the read of the run to the end of the resume.
  it("gives the claim the run of a resume when it reads the run, and the end of the resume", async () => {
    const w = wakeup({ id: "w6", reason: "runner-restarted", runId: "run6" });
    const r = run({ id: "run6", kind: "dev", status: "waiting" });
    const { polling, turns, claiming } = pollOf([w], { runs: [r] });
    turns.exclusive.mockImplementation((_id: string, fn: () => Promise<unknown>) => fn());
    await polling.poll();
    await Promise.allSettled(turns.exclusive.mock.results.map((result) => result.value));
    await vi.waitFor(() => expect(claiming.devRunEnded).toHaveBeenCalledWith("run6"));
    expect(claiming.devRunResumed).toHaveBeenCalledWith(expect.objectContaining({ id: "run6", kind: "dev" }));
  });

  it("shares a stop of a run that is in progress", async () => {
    const { polling, processes } = pollOf([]);
    const gate = deferred();
    processes.killRun.mockImplementation(async () => (await gate.promise, { killed: [7], left: [], children: [] }));
    const first = polling.halt("run1");
    expect(polling.halt("run1")).toBe(first);
    expect(polling.tasks()).toHaveLength(1);
    gate.resolve();
    await expect(first).resolves.toEqual({ killed: [7], left: [], children: [] });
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

    it("does the pending wakeups at the next poll after a renew ends the lapse", async () => {
      const wakeups = each();
      const { polling, client, processes, actions, turns, acks, lease } = pollOf([]);
      acks.add(wakeups[4]!);
      client.runs.listReadable.mockImplementation(async () => ({ runs: [stale()], unreadable: [] }));
      const pending = deferred();
      client.wakeups.pending.mockImplementationOnce(async () => (await pending.promise, wakeups));
      client.wakeups.pending.mockImplementation(async () => wakeups);
      turns.exclusive.mockImplementation(async () => {});
      // The first poll: the wakeups answer in a lapse, so the poll does none of them.
      const first = polling.poll();
      await vi.waitFor(() => expect(client.wakeups.pending).toHaveBeenCalled());
      lease.gone = true;
      pending.resolve();
      await first;
      await Promise.all(polling.tasks());
      expect(turns.exclusive).not.toHaveBeenCalled();
      expect(actions.file).not.toHaveBeenCalled();
      expect(client.wakeups.ack).not.toHaveBeenCalled();
      expect(processes.killRun).not.toHaveBeenCalled();
      // The heartbeat check of the first poll answered before the lapse.
      expect(client.runs.interrupt).toHaveBeenCalledTimes(1);
      // A renew holds the lease again: the next poll does the wakeups.
      lease.gone = false;
      await polling.poll();
      await Promise.all(polling.tasks());
      expect(client.runs.interrupt).toHaveBeenCalledTimes(2);
      expect(client.runs.interrupt).toHaveBeenLastCalledWith("stale", expect.any(String));
      expect(processes.killRun).toHaveBeenCalledWith("run1");
      expect(turns.exclusive.mock.calls.map(([id]) => id)).toEqual(["run6", "run2", "run3"]);
      expect(actions.file).toHaveBeenCalledWith(wakeups[3]);
      expect(client.wakeups.ack.mock.calls.map(([id]) => id).sort()).toEqual(["w1", "w5"]);
    });

    it("starts its work when the lapse ends before the wakeups answer", async () => {
      const wakeups = each();
      const { polling, client, processes, actions, turns, acks, lease } = pollOf([]);
      acks.add(wakeups[4]!);
      const pending = deferred();
      client.wakeups.pending.mockImplementation(async () => (await pending.promise, wakeups));
      turns.exclusive.mockImplementation(async () => {});
      const polled = polling.poll();
      await vi.waitFor(() => expect(client.wakeups.pending).toHaveBeenCalled());
      // A lapse starts and ends while the call is in flight: the lease is held again when the wakeups answer.
      lease.gone = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
      lease.gone = false;
      pending.resolve();
      await polled;
      await Promise.all(polling.tasks());
      expect(processes.killRun).toHaveBeenCalledWith("run1");
      expect(turns.exclusive.mock.calls.map(([id]) => id)).toEqual(["run6", "run2", "run3"]);
      expect(actions.file).toHaveBeenCalledWith(wakeups[3]);
      expect(client.wakeups.ack.mock.calls.map(([id]) => id).sort()).toEqual(["w1", "w5"]);
    });

    describe("a resume whose read answers in a lapse", () => {
      // A runner-restarted wakeup on a run. The resume runs in the turn of the run.
      const restarted = (status: Run["status"]) => {
        const w = wakeup({ id: "w6", reason: "runner-restarted", runId: "run6" });
        const r = run({ id: "run6", issue: null, status, sdkSessionId: null });
        const setup = pollOf([w], { runs: [r] });
        setup.turns.exclusive.mockImplementation((_id: string, fn: () => Promise<unknown>) => fn());
        // The end of the resume: the poll does not await it.
        const resumed = () => Promise.allSettled(setup.turns.exclusive.mock.results.map((result) => result.value));
        return { ...setup, w, r, resumed };
      };

      it("acks no wakeup and writes no run when the run answers in a lapse", async () => {
        const { polling, client, lease, r, resumed } = restarted("waiting");
        const got = deferred();
        // The first read is the read of the kind in the poll. The read of the resume answers in the lapse.
        client.runs.get.mockResolvedValueOnce(r).mockImplementation(async () => (await got.promise, r));
        await polling.poll();
        await vi.waitFor(() => expect(client.runs.get).toHaveBeenCalledTimes(2));
        lease.gone = true;
        got.resolve();
        await resumed();
        expect(client.wakeups.ack).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalled();
      });

      it("reads no run in the resume and writes nothing when the pending answers of the resume answer in a lapse", async () => {
        const { polling, client, lease, w, resumed } = restarted("interrupted");
        const pending = deferred();
        client.wakeups.pending.mockImplementationOnce(async () => [w]);
        client.wakeups.pending.mockImplementationOnce(async () => (await pending.promise, [w]));
        await polling.poll();
        await vi.waitFor(() => expect(client.wakeups.pending).toHaveBeenCalledTimes(2));
        lease.gone = true;
        pending.resolve();
        await resumed();
        // Only the read of the kind in the poll, before the lapse.
        expect(client.runs.get).toHaveBeenCalledTimes(1);
        expect(client.wakeups.ack).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalled();
      });

      it("acks no wakeup when the 409 of the change to running answers in a lapse", async () => {
        const { polling, client, lease, r, resumed } = restarted("interrupted");
        client.runs.get.mockImplementation(async () => ({ ...r, sdkSessionId: "s1" }));
        const updated = deferred();
        client.runs.update.mockImplementation(async () => {
          await updated.promise;
          throw new ApiRequestError(409, { error: RUN_IS_RUNNING });
        });
        await polling.poll();
        await vi.waitFor(() => expect(client.runs.update).toHaveBeenCalled());
        lease.gone = true;
        updated.resolve();
        await resumed();
        expect(client.wakeups.ack).not.toHaveBeenCalled();
      });

      it("acks no wakeup when the watch of a 409 answers in a lapse", async () => {
        const { polling, client, lease, r, resumed } = restarted("interrupted");
        client.runs.get.mockImplementation(async () => ({ ...r, sdkSessionId: "s1" }));
        client.runs.update.mockRejectedValue(new ApiRequestError(409, { error: "the watch is done" }));
        const read = deferred();
        client.watches.get.mockImplementation(async () => (await read.promise, { runs: [{ id: r.id }], doneAt: new Date().toISOString() }));
        await polling.poll();
        await vi.waitFor(() => expect(client.watches.get).toHaveBeenCalled());
        lease.gone = true;
        read.resolve();
        await resumed();
        expect(client.wakeups.ack).not.toHaveBeenCalled();
      });
    });
  });

  it("says when processes of a stopped run are left", () => {
    expect(haltLine("run1", { killed: [1], left: [2, 3], children: [] })).toBe(
      "stop run run1: processes of the run are left after the kills: 2, 3. The next poll tries again.",
    );
  });

  // A turn of a chat run takes no slot of maxRuns: a person waits for its reply (WT-929).
  describe("the chat runs (WT-929)", () => {
    const holdTurns = (turns: { exclusive: ReturnType<typeof vi.fn> }) => turns.exclusive.mockImplementation(() => new Promise(() => {}));
    const chatRun = () => run({ id: "chat-run", kind: "chat" });

    for (const reason of ["chat-reply", "runner-restarted", "usage-limit"] as const) {
      it(`resumes a ${reason} wakeup of a chat run at once while the watch turns take each slot, with no slot wait`, async () => {
        const earlier = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
        const w = wakeup({ id: "w2", reason, runId: "chat-run" });
        const { polling, turns, slots, lines } = pollOf([earlier, w], { maxRuns: 1, runs: [run({ id: "run1" }), chatRun()] });
        holdTurns(turns);
        slots.resumeStarted("busy");
        slots.resumeStarted("other-forced", "forced");
        await polling.poll();
        expect(turns.exclusive.mock.calls.map(([id]) => id)).toEqual(["chat-run"]);
        expect(slots.counts()).toEqual({ maxRuns: 1, active: 2, forced: 1, chats: 1 });
        expect(lines).not.toContain(`${reason} ${w.refId}: run chat-run waits for a free slot: max_runs is 1.`);
        // The earlier wakeup of a watch run waits for a slot, and the chat turn did not take it.
        expect(slots.waiting()).toBe(true);
        expect(slots.free()).toBe(false);
      });
    }

    it("sets no slot wait for a wakeup of a chat run when no slot is free", async () => {
      const w = wakeup({ id: "w1", reason: "chat-reply", runId: "chat-run" });
      const { polling, turns, slots } = pollOf([w], { maxRuns: 1, runs: [chatRun()] });
      holdTurns(turns);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledWith("chat-run", expect.any(Function));
      expect(slots.waiting()).toBe(false);
    });

    it("leaves a chat-reply wakeup of a watch run waiting for a slot of maxRuns", async () => {
      const w = wakeup({ id: "w1", reason: "chat-reply", runId: "run1" });
      const { polling, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", kind: "dev" })] });
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive).not.toHaveBeenCalled();
      expect(slots.waiting()).toBe(true);
      expect(lines).toContain(`chat-reply ${w.refId}: run run1 waits for a free slot: max_runs is 1.`);
    });

    it("takes the chat turn out of the chat count at its end, and the slots of maxRuns stay taken", async () => {
      const w = wakeup({ id: "w1", reason: "chat-reply", runId: "chat-run" });
      const { polling, turns, slots } = pollOf([w], { maxRuns: 1, runs: [chatRun()] });
      const turn = deferred();
      turns.exclusive.mockImplementation(() => turn.promise);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 1 });
      turn.resolve();
      await vi.waitFor(() => expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 0 }));
      expect(slots.free()).toBe(false);
    });

    // The resume runs, so the chat turn starts and ends as a turn: the end of a watch turn frees a slot and wakes serve.
    it("does not wake serve for a slot at the end of a chat turn while a wakeup of a watch run waits for a slot", async () => {
      const earlier = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const w = wakeup({ id: "w2", reason: "chat-reply", runId: "chat-run", refId: "m1" });
      const chat = run({ id: "chat-run", kind: "chat", status: "done", sdkSessionId: "sdk-chat-run" });
      const slotWake = vi.fn();
      const { polling, client, turns, slots } = pollOf([earlier, w], { maxRuns: 1, runs: [run({ id: "run1" }), chat], slotWake });
      Object.assign(client, { chats: { messages: vi.fn(async () => [message({ id: "m1", watchId: null, chatId: "c1", text: "Go on." })]) } });
      const turn = deferred();
      turns.exclusive.mockImplementation((_id: string, work: () => Promise<unknown>) => work());
      turns.beat.mockReturnValue(() => {});
      turns.run.mockImplementation(() => turn.promise.then(() => "done"));
      slots.resumeStarted("busy");
      await polling.poll();
      await vi.waitFor(() => expect(turns.run).toHaveBeenCalled());
      expect(slots.waiting()).toBe(true);
      turn.resolve();
      await vi.waitFor(() => expect(slots.counts().chats).toBe(0));
      await settled();
      expect(slotWake).not.toHaveBeenCalled();
      expect(slots.free()).toBe(false);
    });

    it("resumes no chat run during a usage-limit pause, a drain or a disk hold", async () => {
      const w = wakeup({ id: "w1", reason: "chat-reply", runId: "chat-run" });
      for (const options of [{ usage: true }, { drained: true }, { disk: true }]) {
        const { polling, turns } = pollOf([w], { ...options, runs: [chatRun()] });
        await polling.poll();
        expect(turns.exclusive).not.toHaveBeenCalled();
      }
    });

    it("gives a slot of maxRuns to the turn when the read of the run fails, and reads the run again at the next poll", async () => {
      const w = wakeup({ id: "w1", reason: "chat-reply", runId: "chat-run" });
      const { polling, client, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [chatRun()] });
      holdTurns(turns);
      // The forced slot is busy too, so that the poll does not read the run for the force.
      slots.resumeStarted("busy");
      slots.resumeStarted("other-forced", "forced");
      client.runs.get.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      await polling.poll();
      expect(turns.exclusive).not.toHaveBeenCalled();
      expect(slots.waiting()).toBe(true);
      expect(lines).toContain(`chat-reply ${w.refId}: the runner cannot read the kind of run chat-run: Error: ECONNREFUSED`);
      expect(lines).toContain(`chat-reply ${w.refId}: run chat-run waits for a free slot: max_runs is 1.`);
      await polling.poll();
      expect(client.runs.get.mock.calls.filter(([id]) => id === "chat-run")).toHaveLength(2);
      expect(turns.exclusive).toHaveBeenCalledWith("chat-run", expect.any(Function));
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 2, forced: 1, chats: 1 });
    });

    it("reads the run of a chat run once for a second wakeup of the run in a later poll", async () => {
      const first = wakeup({ id: "w1", reason: "chat-reply", runId: "chat-run", refId: "m1" });
      const second = wakeup({ id: "w2", reason: "chat-reply", runId: "chat-run", refId: "m2" });
      const { polling, client, turns, slots } = pollOf([first], { maxRuns: 1, runs: [chatRun()] });
      const turn = deferred();
      turns.exclusive.mockImplementation(() => turn.promise);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledTimes(1);
      turn.resolve();
      await vi.waitFor(() => expect(slots.counts().chats).toBe(0));
      client.wakeups.pending.mockResolvedValue([second]);
      holdTurns(turns);
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledTimes(2);
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 1 });
      expect(client.runs.get).toHaveBeenCalledTimes(1);
    });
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
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 0 });
      // A slot of maxRuns was free, so the poll read the run only for its kind.
      expect(client.runs.get).toHaveBeenCalledTimes(1);
    });

    it("gives a resume of a forced run the forced slot when each slot of maxRuns is taken", async () => {
      const w = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const { polling, client, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", forcedAt: FORCED_AT })] });
      holdTurns(turns);
      slots.resumeStarted("busy");
      await polling.poll();
      expect(turns.exclusive).toHaveBeenCalledWith("run1", expect.any(Function));
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 2, forced: 1, chats: 0 });
      // The read of the kind and the read of the force are one read of the run.
      expect(client.runs.get).toHaveBeenCalledTimes(1);
      expect(slots.waiting()).toBe(false);
      expect(lines).toContain(`runner-restarted ${w.refId}: run run1 is forced, and takes the forced slot: max_runs is 1.`);
    });

    it("leaves a resume of a forced run waiting when the forced slot is busy too, as a wakeup with no slot", async () => {
      const w = wakeup({ id: "w1", reason: "runner-restarted", runId: "run1" });
      const { polling, turns, slots, lines } = pollOf([w], { maxRuns: 1, runs: [run({ id: "run1", forcedAt: FORCED_AT })] });
      slots.resumeStarted("busy");
      slots.resumeStarted("other-forced", "forced");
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
