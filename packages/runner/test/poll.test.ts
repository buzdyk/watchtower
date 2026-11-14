import type { TeamClient } from "../src/team.ts";
import { describe, expect, it, vi } from "vitest";
import type { Client, Wakeup } from "@watchtower/contract";
import { createAcks } from "../src/acks.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import { createNotes } from "../src/notes.ts";
import { createPoll, haltLine } from "../src/poll.ts";
import { createSlots } from "../src/slots.ts";
import type { Turns } from "../src/turns.ts";
import { deferred, fakeGitHub, fakeLinear, fakeProcesses, wakeup } from "./fakes.ts";

function pollOf(pending: Wakeup[], { drained = false } = {}) {
  const client = {
    runs: { listReadable: vi.fn(async () => ({ runs: [], unreadable: [] })) },
    wakeups: { pending: vi.fn(async () => pending), ack: vi.fn(async () => {}) },
  };
  const processes = fakeProcesses();
  const turns = { isActive: () => false, activeTask: () => undefined, exclusive: vi.fn(), run: vi.fn(), beat: vi.fn() };
  const actions = { sendReplies: vi.fn(), publish: vi.fn(), file: vi.fn(), prune: vi.fn(), withChangedIssues: vi.fn() };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  // The drain record of the store, and the drain that the last readDrain read.
  const drain = { record: drained, read: drained };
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
    slots: createSlots({ maxRuns: 2, wake: () => {} }),
    turns: turns as unknown as Turns,
    actions,
    acks: createAcks({ client: client as unknown as TeamClient, log }),
    notes: createNotes({ client: client as unknown as TeamClient, log }),
    claiming: { readPause: () => {}, usagePaused: () => false, readDrain: async () => { drain.read = drain.record; }, drained: () => drain.read, skipUnreadable: () => {}, unfailed: () => false },
    liveWorktree: async (_r, worktree) => worktree,
    inFetchQueue: (task) => task(),
    diskHeld: async () => false,
    leaseGone: () => false,
    runnerStopped: () => false,
    runsSeen: () => null,
    wake: () => {},
    now: Date.now,
    log,
  });
  return { polling, client, processes, actions, turns, drain, lines };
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

  it("says when processes of a stopped run are left", () => {
    expect(haltLine("run1", { killed: [1], left: [2, 3] })).toBe(
      "stop run run1: processes of the run are left after the kills: 2, 3. The next poll tries again.",
    );
  });
});
