import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, type Run, RUN_IS_STOPPED, STOPPED_BY_USER } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { DiskPort } from "../src/disk.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner } from "../src/runner.ts";
import {
  deferred,
  draft,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeProcesses,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  question,
  result,
  run,
  settled,
  TEST_LEASE,
  message,
  wakeup,
  type Script,
  memoryBundleFs,
} from "./fakes.ts";

// The stop of a run by the user, in the runner (WT-698): the run-stopped wakeup and the heartbeat that gets 409
// RUN_IS_STOPPED end the work on that run only, kill its processes, and write no status.

const stoppedWakeup = (runId = "run1") => wakeup({ id: `stop-${runId}`, runId, refId: runId, reason: "run-stopped" });
const isStopped = () => new ApiRequestError(409, { error: RUN_IS_STOPPED });

// A turn that waits until its query is aborted. events gets "turn ended" when the query ends.
function untilAborted(events: string[], started: { resolve: () => void }): Script {
  return async function* ({ options }) {
    yield init("sdk-1");
    started.resolve();
    try {
      await new Promise((_, reject) => options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    } finally {
      events.push("turn ended");
    }
  };
}

function setup({
  script,
  queue = [],
  heartbeatMs,
  maxRuns,
  disk,
}: { script?: Script; queue?: Run[]; heartbeatMs?: number; maxRuns?: number; disk?: DiskPort } = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(script ?? (async function* () {
    yield init("sdk-1");
    yield result();
  }));
  const linear = fakeLinear();
  const worktrees = fakeWorktrees();
  const processes = fakeProcesses();
  const github = fakeGitHub();
  const lines: string[] = [];
  const runner = createRunner({
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees,
    processes,
    heartbeatMs,
    settings: fixedSettings({ maxRuns }),
    disk,
    log: (line) => lines.push(line),
  });
  const statusWrites = () => fake.runs.update.mock.calls.filter(([, input]) => (input as object) && "status" in (input as object));
  return { fake, runner, calls: q.calls, linear, github, worktrees, processes, lines, statusWrites };
}

describe("stop of a run", () => {
  it("in a turn: aborts the turn with STOPPED_BY_USER, kills, kills again when the turn settles, acks, and writes no status", async () => {
    const events: string[] = [];
    const started = deferred();
    const { fake, runner, calls, processes, lines, statusWrites } = setup({
      queue: [run({ kind: "dev" })],
      script: untilAborted(events, started),
    });
    // The kills: the first kill of halt, the sweep of the end of the turn, and the second kill of halt.
    const killed = [[41, 42], [], [43, 44]];
    processes.killRun.mockImplementation(async () => {
      events.push("kill");
      return { killed: killed.shift()!, left: [], children: [] };
    });
    await runner.claim();
    await started.promise;
    // The env of the agent has the marker of its run.
    expect(calls[0]!.options.env).toMatchObject({ WATCHTOWER_RUN_ID: "run1" });
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect((calls[0]!.options as Options).abortController!.signal.reason).toBe(STOPPED_BY_USER);
    expect(events).toEqual(["kill", "turn ended", "kill", "kill"]);
    expect(processes.killRun.mock.calls).toEqual([["run1"], ["run1"], ["run1"]]);
    expect(statusWrites()).toEqual([]);
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    expect(lines).toContain("stop run run1: the user stopped the run. The runner killed 4 processes of the run.");
  });

  // The stop closed the exchange of the turn with commits null (WT-1027): the runner of the turn reads them, and sends them.
  describe("the commits of the stopped exchange", () => {
    const HEAD = "a".repeat(40);
    const commit = { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 };

    async function stopTurn(read: (s: ReturnType<typeof setup>) => void) {
      const started = deferred();
      const s = setup({ queue: [run({ kind: "dev" })], script: untilAborted([], started) });
      read(s);
      await s.runner.claim();
      await started.promise;
      s.fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
      await s.runner.poll();
      await s.runner.idle();
      return s;
    }

    it("a stop of a turn in a worktree with a commit sends the commits of the exchange after the stop", async () => {
      const { fake, github, statusWrites } = await stopTurn(({ github }) => {
        github.exchangeHead.mockResolvedValue(HEAD);
        github.exchangeCommits.mockResolvedValue([commit]);
      });
      expect(github.exchangeCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: HEAD });
      expect(fake.runs.exchangeCommits).toHaveBeenCalledExactlyOnceWith("run1", { runner: TEST_LEASE.runner, commits: [commit] });
      expect(statusWrites()).toEqual([]);
    });

    it("the read of git comes after the end of a kill of the processes of the run: no commit ends after the read", async () => {
      const events: string[] = [];
      const { fake } = await stopTurn(({ github, processes }) => {
        github.exchangeHead.mockResolvedValue(HEAD);
        github.exchangeCommits.mockImplementation(async () => (events.push("git read"), [commit]));
        processes.killRun.mockImplementation(async () => {
          events.push("kill start");
          await new Promise((resolve) => setTimeout(resolve, 20));
          events.push("kill end");
          return { killed: [], left: [], children: [] };
        });
      });
      expect(events.indexOf("kill end")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("kill end")).toBeLessThan(events.indexOf("git read"));
      expect(fake.runs.exchangeCommits).toHaveBeenCalledExactlyOnceWith("run1", { runner: TEST_LEASE.runner, commits: [commit] });
    });

    it("a stop of a turn with no HEAD of the exchange sends nothing: the commits are not known", async () => {
      const { fake, github } = await stopTurn(() => {});
      expect(github.exchangeCommits).not.toHaveBeenCalled();
      expect(fake.runs.exchangeCommits).not.toHaveBeenCalled();
    });

    it("a failed read of git after the stop logs one line and sends nothing", async () => {
      const { fake, lines } = await stopTurn(({ github }) => {
        github.exchangeHead.mockResolvedValue(HEAD);
        github.exchangeCommits.mockRejectedValue(new Error("git log failed: bad revision"));
      });
      expect(fake.runs.exchangeCommits).not.toHaveBeenCalled();
      expect(lines).toContain("run run1: the commits of the exchange: git log failed: bad revision");
    });

    it("a failed send of the commits logs one line", async () => {
      const { fake, lines } = await stopTurn(({ fake, github }) => {
        github.exchangeHead.mockResolvedValue(HEAD);
        github.exchangeCommits.mockResolvedValue([commit]);
        fake.runs.exchangeCommits.mockRejectedValue(new ApiRequestError(409, { error: "the exchange has commits" }));
      });
      expect(fake.runs.exchangeCommits).toHaveBeenCalledOnce();
      expect(lines.filter((line) => line.startsWith("run run1: the commits of the stopped exchange: "))).toHaveLength(1);
    });
  });

  it("a stop after the query ends, before the end of the turn, moves no Linear status and writes no status", async () => {
    const { fake, runner, linear, github, processes, lines, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
    // The dev run opened no PR, and its branch has no work: one document of the run would end it done and move its
    // issue to In Review. The read of the documents waits until the stop came.
    github.ahead.mockResolvedValue(0);
    const documents = deferred();
    fake.runs.documents.mockImplementationOnce(async () => {
      await documents.promise;
      return [{ runId: "run1" } as Awaited<ReturnType<typeof fake.runs.documents>>[number]];
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.documents).toHaveBeenCalled());
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await vi.waitFor(() => expect(processes.killRun).toHaveBeenCalledTimes(1));
    documents.resolve();
    await runner.idle();
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
    expect(statusWrites()).toEqual([]);
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.startsWith("end run"))).toEqual([]);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
  });

  it("a stop that comes during the write of the end of the turn: the 409 RUN_IS_STOPPED gives no end run error line", async () => {
    const { fake, runner, lines } = setup({ queue: [run({ watchId: null, chatId: "c1", issue: null, kind: "chat" })] });
    fake.runs.update.mockImplementation(async (_id, input) => {
      if ("status" in (input as object)) throw isStopped();
      return run();
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: TEST_LEASE.runner, commits: [] });
    expect(lines.filter((line) => line.startsWith("end run"))).toEqual([]);
  });

  it("in the setup of a claimed run: the setup step ends, no turn starts, and the work writes no status", async () => {
    const { fake, runner, calls, linear, processes, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
    // The Linear read never answers.
    linear.getIssue.mockImplementationOnce(() => new Promise(() => {}));
    await runner.claim();
    await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalled());
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(statusWrites()).toEqual([]);
    expect(processes.killRun).toHaveBeenCalledWith("run1");
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
  });

  it("in a resume, before the change to running: the 409 RUN_IS_STOPPED acks the wakeups of the batch, and no turn starts", async () => {
    const { fake, runner, calls, statusWrites } = setup();
    fake.runs.get.mockResolvedValue(run({ status: "waiting", sdkSessionId: "sdk-1" }));
    fake.runs.update.mockRejectedValueOnce(isStopped());
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "w1", reason: "question-answered", refId: "q1" })]);
    await runner.poll();
    await runner.idle();
    expect(statusWrites()).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
  });

  it("in a resume, before the change to running: a chat-reply goes back with delivered false", async () => {
    const { fake, runner, calls } = setup();
    fake.runs.get.mockResolvedValue(run({ kind: "dev", status: "done", sdkSessionId: "sdk-1" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Rename the table." })]);
    fake.runs.update.mockRejectedValueOnce(isStopped());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "c1", reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.wakeups.ack.mock.calls).toEqual([["c1", { delivered: false }]]);
    expect(calls).toEqual([]);
  });

  it("in a resume, the stop ends the setup of the turn: no turn starts, and the resume writes no status", async () => {
    const { fake, runner, calls, worktrees, processes, statusWrites } = setup();
    fake.runs.get.mockResolvedValue(run({ status: "waiting", sdkSessionId: "sdk-1", worktree: "/repo/.worktrees/wt-12", branch: "b" }));
    // The check of the worktree never answers.
    worktrees.present.mockImplementationOnce(() => new Promise(() => {}));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "question-answered", refId: "q1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(worktrees.present).toHaveBeenCalled());
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun.mock.calls).toEqual([["run1"], ["run1"]]);
    expect(calls).toEqual([]);
    // The change to running only.
    expect(statusWrites()).toHaveLength(1);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
  });

  // WT-709: make worktree and git fetch get the stop of the run, and the work waits for the exit of their process, not
  // only for the abort. The fake step records its signal, and ends only when the test lets its process exit.
  function untilExit() {
    const exited = deferred();
    const seen: AbortSignal[] = [];
    const step = async (signal: AbortSignal | undefined): Promise<never> => {
      seen.push(signal!);
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
      await exited.promise;
      throw signal!.reason;
    };
    return { exited, seen, step };
  }

  // True when the promise has settled.
  async function isSettled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(() => (done = true));
    await settled();
    return done;
  }

  it.each(["handoff", "answer", "merge", "dev"] as const)(
    "in make worktree of a claimed %s run: make gets the abort, and the work ends only after make exits",
    async (kind) => {
      const { fake, runner, calls, worktrees, github, lines, statusWrites } = setup({ queue: [run({ kind })] });
      const make = untilExit();
      worktrees.ensureWorktree.mockImplementationOnce((input) => make.step(input.signal));
      await runner.claim();
      await vi.waitFor(() => expect(worktrees.ensureWorktree).toHaveBeenCalled());
      fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
      const polled = runner.poll();
      await vi.waitFor(() => expect(make.seen[0]!.aborted).toBe(true));
      expect(make.seen[0]!.reason).toBe(STOPPED_BY_USER);
      const idle = runner.idle();
      expect(await isSettled(idle)).toBe(false);
      make.exited.resolve();
      await polled;
      await idle;
      expect(calls).toEqual([]);
      expect(statusWrites()).toEqual([]);
      expect(github.fetch.mock.calls.map(([input]) => input.cwd)).toEqual(["/repo"]);
      expect(lines).toContain("run run1: the user stopped the run before its turn. The runner starts no turn.");
    },
  );

  it.each(["handoff", "answer", "merge"] as const)(
    "in the git fetch in the worktree of a claimed %s run: git gets the abort, and the work ends only after git exits",
    async (kind) => {
      const { fake, runner, calls, github, statusWrites } = setup({ queue: [run({ kind })] });
      const git = untilExit();
      // The first fetch is in the root, before make worktree. The second is in the worktree.
      github.fetch.mockResolvedValueOnce(undefined).mockImplementationOnce((input) => git.step(input.signal));
      await runner.claim();
      await vi.waitFor(() => expect(github.fetch).toHaveBeenCalledTimes(2));
      fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
      const polled = runner.poll();
      await vi.waitFor(() => expect(git.seen[0]!.aborted).toBe(true));
      const idle = runner.idle();
      expect(await isSettled(idle)).toBe(false);
      git.exited.resolve();
      await polled;
      await idle;
      expect(github.fetch.mock.calls[1]![0].cwd).toBe("/repo/.worktrees/wt-12");
      expect(calls).toEqual([]);
      expect(statusWrites()).toEqual([]);
    },
  );

  it("in the make worktree of a resume (liveWorktree): make gets the abort, and the resume ends only after make exits", async () => {
    const { fake, runner, calls, worktrees, statusWrites } = setup();
    fake.runs.get.mockResolvedValue(run({ status: "waiting", sdkSessionId: "sdk-1", issue: "WT-12", worktree: "/repo/.worktrees/wt-12", branch: "b" }));
    // The sweep removed the worktree: the resume makes it again.
    worktrees.present.mockResolvedValue(false);
    const make = untilExit();
    worktrees.ensureWorktree.mockImplementationOnce((input) => make.step(input.signal));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "question-answered", refId: "q1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(worktrees.ensureWorktree).toHaveBeenCalled());
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    const polled = runner.poll();
    await vi.waitFor(() => expect(make.seen[0]!.aborted).toBe(true));
    expect(make.seen[0]!.reason).toBe(STOPPED_BY_USER);
    const idle = runner.idle();
    expect(await isSettled(idle)).toBe(false);
    make.exited.resolve();
    await polled;
    await idle;
    expect(calls).toEqual([]);
    // The change to running only.
    expect(statusWrites()).toHaveLength(1);
  });

  it.each(["dev", "merge"] as const)(
    "in the git fetch before the turn of a %s resume: git gets the abort, and the resume ends only after git exits",
    async (kind) => {
      const { fake, runner, calls, github, lines, statusWrites } = setup();
      fake.runs.get.mockResolvedValue(run({ kind, status: "waiting", sdkSessionId: "sdk-1", issue: "WT-12", worktree: "/repo/.worktrees/wt-12", branch: "b" }));
      const git = untilExit();
      github.fetch.mockImplementationOnce((input) => git.step(input.signal));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "question-answered", refId: "q1" })]);
      await runner.poll();
      await vi.waitFor(() => expect(github.fetch).toHaveBeenCalled());
      fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
      const polled = runner.poll();
      await vi.waitFor(() => expect(git.seen[0]!.aborted).toBe(true));
      expect(git.seen[0]!.reason).toBe(STOPPED_BY_USER);
      const idle = runner.idle();
      expect(await isSettled(idle)).toBe(false);
      git.exited.resolve();
      await polled;
      await idle;
      expect(calls).toEqual([]);
      // The change to running only.
      expect(statusWrites()).toHaveLength(1);
      // A stop is not a failed fetch.
      expect(lines.filter((l) => l.includes("git fetch origin failed"))).toEqual([]);
      expect(lines).toContain("run run1: the user stopped the run before its turn. The runner starts no turn.");
    },
  );

  it("during the acks of a turn on a PR that the check did not find: no stop activity, as no agent ran", async () => {
    const { fake, runner, calls, processes } = setup();
    fake.runs.get.mockResolvedValue(run({ kind: "handoff", status: "waiting", sdkSessionId: "sdk-1", worktree: "/wt", branch: null }));
    // The ack of the wakeup of the turn waits until the stop came.
    const acked = deferred();
    fake.wakeups.ack.mockImplementationOnce(async (id: string) => {
      await acked.promise;
      return wakeup({ id });
    });
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "question-answered", refId: "q1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledWith("w1"));
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await vi.waitFor(() => expect(processes.killRun).toHaveBeenCalled());
    acked.resolve();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(fake.runs.addActivity).not.toHaveBeenCalled();
  });

  it("in the setup of a claimed run, after a failed step: the 409 RUN_IS_STOPPED on the change to failed gives no error line", async () => {
    const { fake, runner, calls, linear, lines } = setup({ queue: [run({ kind: "dev" })] });
    // The user stopped the run before the claim read the issue. The issue is Done, so the setup fails, and each
    // status write gets 409 RUN_IS_STOPPED.
    linear.getIssue.mockResolvedValue(issue({ status: "Done" }));
    fake.runs.update.mockImplementation(async (_id, input) => {
      if ("status" in (input as object)) throw isStopped();
      return run();
    });
    await runner.claim();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
    expect(lines.filter((line) => line.startsWith("run run1:") && line.includes(RUN_IS_STOPPED))).toEqual([]);
    expect(lines).toContain("run run1: the user stopped the run before its turn. The runner starts no turn.");
  });

  it("a second claimed run of an issue with a run in this runner: the 409 RUN_IS_STOPPED on its change to failed ends the claim with no error", async () => {
    const gate = deferred();
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" }), run({ id: "run2", kind: "dev" })],
      script: async function* () {
        yield init("sdk-1");
        await gate.promise;
        yield result();
      },
    });
    fake.runs.update.mockImplementation(async (id, input) => {
      if (id === "run2" && "status" in (input as object)) throw isStopped();
      return run();
    });
    await expect(runner.claim()).resolves.toBeUndefined();
    expect(fake.runs.update).toHaveBeenCalledWith("run2", expect.objectContaining({ status: "failed" }));
    gate.resolve();
    await runner.idle();
  });

  // A cut run with no session goes back to the queue (WT-869). Another wakeup of a run with no session fails it.
  it.each([
    ["the change to queued", "interrupted", "runner-restarted", { status: "queued", error: null }],
    ["the change to failed", "waiting", "question-answered", { status: "failed", error: "No Agent SDK session to resume." }],
  ] as const)("in a resume of a run with no session: the 409 RUN_IS_STOPPED on %s gives no error line", async (_, status, reason, change) => {
    const { fake, runner, calls, lines } = setup();
    fake.runs.get.mockResolvedValue(run({ status, sdkSessionId: null }));
    fake.runs.update.mockRejectedValueOnce(isStopped());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason, refId: reason === "runner-restarted" ? "run1" : "q1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", change);
    expect(calls).toEqual([]);
    expect(lines.filter((line) => line.includes(RUN_IS_STOPPED))).toEqual([]);
  });

  it("a stop during the read of the questions at the end of a failed chat turn of a waiting run: no message of the end", async () => {
    const { fake, runner, processes, statusWrites } = setup({
      script: async function* () {
        throw new Error("overloaded");
      },
    });
    fake.runs.get.mockResolvedValue(run({ status: "waiting", sdkSessionId: "sdk-1" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    const open = [question({ status: "open", answer: null })];
    // The first read is the check of the resume. The second read is at the end of the turn: it waits until the stop came.
    const endRead = deferred();
    fake.questions.list.mockResolvedValueOnce(open).mockImplementationOnce(async () => {
      await endRead.promise;
      return open;
    });
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "c1", reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(2));
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await vi.waitFor(() => expect(processes.killRun).toHaveBeenCalled());
    endRead.resolve();
    await runner.idle();
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
    // The change to running only.
    expect(statusWrites()).toHaveLength(1);
  });

  it("a stop during the read of the draft at the end of a scoping run on an issue: no publish", async () => {
    const { fake, runner, processes, statusWrites } = setup({ queue: [run({ kind: "scoping" })] });
    // The first read is the check that the run holds the draft. The second read is at the end of the turn: it waits
    // until the stop came.
    const endRead = deferred();
    fake.drafts.get.mockResolvedValueOnce(draft()).mockImplementationOnce(async () => {
      await endRead.promise;
      return draft();
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.drafts.get).toHaveBeenCalledTimes(2));
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await vi.waitFor(() => expect(processes.killRun).toHaveBeenCalled());
    endRead.resolve();
    await runner.idle();
    expect(fake.drafts.complete).not.toHaveBeenCalled();
    expect(statusWrites()).toEqual([]);
  });

  it("of a run with no turn in this runner: kills only, acks, and starts no turn", async () => {
    const { fake, runner, calls, processes, lines } = setup();
    processes.killRun.mockResolvedValueOnce({ killed: [7, 8, 9], left: [], children: [] });
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun.mock.calls).toEqual([["run1"]]);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(lines).toContain("stop run run1: the user stopped the run. The runner killed 3 processes of the run.");
  });

  it("a new runner that finds a pending run-stopped wakeup kills, acks, and starts no turn", async () => {
    const { fake, runner, calls, processes } = setup();
    fake.runs.get.mockResolvedValue(run({ status: "failed", stoppedAt: run().createdAt, sdkSessionId: "sdk-1" }));
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    // The stop does not read the run.
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(processes.killRun.mock.calls).toEqual([["run1"]]);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("goes before the other wakeups of its run: the poll starts no resume of the run while it stops", async () => {
    const { fake, runner, calls, processes } = setup();
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "question-answered", refId: "q1" }), stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun).toHaveBeenCalledWith("run1");
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("counts a process once when the first kill leaves it in its exit and the second kill kills it again", async () => {
    const started = deferred();
    const { fake, runner, processes, lines } = setup({ queue: [run({ kind: "dev" })], script: untilAborted([], started) });
    // The kills: the first kill of halt, the sweep of the end of the turn, and the second kill of halt.
    processes.killRun
      .mockResolvedValueOnce({ killed: [42], left: [42], children: [] })
      .mockResolvedValueOnce({ killed: [], left: [], children: [] })
      .mockResolvedValueOnce({ killed: [42], left: [], children: [] });
    await runner.claim();
    await started.promise;
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun).toHaveBeenCalledTimes(3);
    expect(lines).toContain("stop run run1: the user stopped the run. The runner killed 1 processes of the run.");
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
  });

  it("two polls and a heartbeat during one stop: one halt and one ack", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const gate = deferred();
      const started = deferred();
      // The turn does not end at the abort: it ends when the gate opens.
      const { fake, runner, processes } = setup({
        queue: [run({ kind: "dev" })],
        heartbeatMs: 1_000,
        script: async function* () {
          yield init("sdk-1");
          started.resolve();
          await gate.promise;
          yield result();
        },
      });
      await runner.claim();
      await started.promise;
      fake.wakeups.pending.mockResolvedValue([stoppedWakeup()]);
      await runner.poll();
      await settled();
      await runner.poll();
      fake.runs.heartbeat.mockRejectedValue(isStopped());
      await vi.advanceTimersByTimeAsync(1_000);
      gate.resolve();
      await runner.idle();
      // The first kill of halt, the sweep of the end of the turn, and the second kill of halt.
      expect(processes.killRun.mock.calls).toEqual([["run1"], ["run1"], ["run1"]]);
      expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("during a disk hold: the stop kills and acks, and the other wakeups wait", async () => {
    const disk: DiskPort = { minFree: 10, check: async () => [{ path: "/", free: 1, size: 100, error: null }] };
    const { fake, runner, calls, processes } = setup({ disk });
    fake.wakeups.pending.mockResolvedValueOnce([
      wakeup({ id: "w2", runId: "run2", reason: "question-answered", refId: "q2" }),
      stoppedWakeup(),
    ]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun.mock.calls).toEqual([["run1"]]);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("with processes left after the kills: logs the pids, and the wakeup stays pending until a later poll kills them all", async () => {
    const { fake, runner, processes, lines } = setup();
    processes.killRun.mockResolvedValueOnce({ killed: [4320], left: [4321, 4322], children: [] });
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(lines).toContain("stop run run1: processes of the run are left after the kills: 4321, 4322. The next poll tries again.");
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(processes.killRun).toHaveBeenCalledTimes(2);
    expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
  });

  it("a heartbeat that gets 409 RUN_IS_STOPPED stops the turn as the wakeup does, and the poll acks the wakeup later", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const events: string[] = [];
      const started = deferred();
      const { fake, runner, calls, processes, statusWrites } = setup({
        queue: [run({ kind: "dev" })],
        script: untilAborted(events, started),
        heartbeatMs: 1_000,
      });
      await runner.claim();
      await started.promise;
      fake.runs.heartbeat.mockRejectedValue(isStopped());
      await vi.advanceTimersByTimeAsync(1_000);
      await runner.idle();
      expect((calls[0]!.options as Options).abortController!.signal.reason).toBe(STOPPED_BY_USER);
      expect(processes.killRun.mock.calls).toEqual([["run1"], ["run1"], ["run1"]]);
      expect(statusWrites()).toEqual([]);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
      await runner.poll();
      await runner.idle();
      expect(processes.killRun).toHaveBeenCalledTimes(4);
      expect(fake.wakeups.ack.mock.calls).toEqual([["stop-run1"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("with two runs in one runner: the stop of one leaves the turn of the other running", async () => {
    const gate = deferred();
    const both = { run1: deferred(), run2: deferred() };
    const signals = new Map<string, AbortSignal>();
    const { fake, runner, processes, statusWrites } = setup({
      queue: [
        run({ id: "run1", watchId: "wa", issue: "WT-1", kind: "scoping" }),
        run({ id: "run2", watchId: "wb", issue: "WT-2", kind: "scoping" }),
      ],
      script: async function* ({ options }) {
        const id = options.env!.WATCHTOWER_RUN_ID as "run1" | "run2";
        const signal = options.abortController!.signal;
        signals.set(id, signal);
        yield init(`sdk-${id}`);
        both[id].resolve();
        const aborted = new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
        await Promise.race([aborted, gate.promise]);
        yield result();
      },
    });
    await runner.claim();
    await Promise.all([both.run1.promise, both.run2.promise]);
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup("run1")]);
    await runner.poll();
    await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledWith("stop-run1"));
    expect(signals.get("run1")!.reason).toBe(STOPPED_BY_USER);
    expect(signals.get("run2")!.aborted).toBe(false);
    expect(processes.killRun.mock.calls.every(([id]) => id === "run1")).toBe(true);
    await settled();
    expect(statusWrites()).toEqual([]);
    gate.resolve();
    await runner.idle();
    expect(statusWrites()).toEqual([["run2", { status: "done", runner: TEST_LEASE.runner, commits: [] }]]);
  });
});

// After the abort of the turn, a tool of the run makes no call (WT-711). The turn gives its signal to the toolset and
// to the queue of the fetches.
describe("the tools after a stop of the turn", () => {
  const STOPPED_TEXT = "The run stopped: Stopped by the user.";
  const textOf = (res: unknown) => ((res as { content: { text: string }[] }).content[0]!.text);
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));

  it("record_extraction after the abort records nothing, and gives the stop as a tool error", async () => {
    const started = deferred();
    const results: unknown[] = [];
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        started.resolve();
        try {
          await new Promise((_, reject) => options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        } finally {
          results.push(await call("record_extraction", { title: "Retry the sync", body: "It stops.", team: "WT" }));
        }
      },
    });
    await runner.claim();
    await started.promise;
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(results).toHaveLength(1);
    expect((results[0] as { isError?: boolean }).isError).toBe(true);
    expect(textOf(results[0])).toBe(STOPPED_TEXT);
    expect(fake.extractions.record).not.toHaveBeenCalled();
  });

  it("open_pr: a push that waits in the queue of the fetches at the abort makes no call", async () => {
    const ready = deferred();
    const held = deferred();
    const results: unknown[] = [];
    const { fake, runner, github } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        const stopped = aborted(options.abortController!.signal);
        // The first push holds the queue. The second open_pr reads the decisions of the run just before its push.
        const first = call("open_pr", { title: "T", body: "B" });
        while (github.push.mock.calls.length < 1) await settle();
        const reads = fake.questions.list.mock.calls.length;
        const second = call("open_pr", { title: "T", body: "B" });
        while (fake.questions.list.mock.calls.length <= reads) await settle();
        await settle();
        ready.resolve();
        await stopped;
        held.resolve();
        results.push(await first, await second);
      },
    });
    github.push.mockImplementationOnce(() => held.promise);
    await runner.claim();
    await ready.promise;
    fake.wakeups.pending.mockResolvedValueOnce([stoppedWakeup()]);
    await runner.poll();
    await runner.idle();
    expect(results).toHaveLength(2);
    expect(textOf(results[1])).toBe(STOPPED_TEXT);
    expect(github.push).toHaveBeenCalledTimes(1);
    expect(github.openDraftPr).not.toHaveBeenCalled();
  });
});
