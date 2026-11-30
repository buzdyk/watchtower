import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, type Client, Run, UnreadableRunError } from "@watchtower/contract";
import { createRunner } from "../../src/runner.ts";
import { createWorktrees, type ExecFn } from "../../src/worktree.ts";
import {
  askInput,
  calling,
  deferred,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  fakeQuery,
  init,
  message,
  result,
  run,
  RUNNER_ID,
  serveRuns,
  STACK_TARGETS,
  wakeup,
  memoryBundleFs,
  fakeProcesses,
} from "../fakes.ts";
import {
  claimed,
  start,
  ends,
  POLL_MS,
  skipPoll,
  stored,
  openQuestion,
  setup,
  untilAborted,
  STOPPED,
} from "../runner-harness.ts";

describe("restarts", () => {
  it("stop aborts a running query and interrupts the run", async () => {
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      await untilAborted(options);
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    await runner.stop();
    expect(await run).toBe("interrupted");
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", STOPPED, { runner: RUNNER_ID, commits: [] });
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.anything() }));
  });

  it("records a stop activity when stop aborts a running query", async () => {
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      await untilAborted(options);
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    await runner.stop();
    expect(await run).toBe("interrupted");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("leaves the run waiting and does not interrupt it when stop comes after ask_question", async () => {
    const { fake, runner } = setup(async function* ({ options, call }) {
      yield init("sdk-1");
      await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
      await untilAborted(options);
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.questions.create).toHaveBeenCalled());
    await runner.stop();
    expect(await run).toBe("waiting");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  it("ends failed when the API fails the run at the interrupt limit", async () => {
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      await untilAborted(options);
    });
    fake.runs.interrupt.mockResolvedValueOnce(run({ status: "failed", error: "Interrupted 3 times in a row." }));
    const started = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    await runner.stop();
    expect(await started).toBe("failed");
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.anything() }));
  });

  it("records a stop activity at the end of a turn that hand_back ends", async () => {
    const { fake, runner } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("hand_back", { gap: "No store chosen." });
      yield result();
    });
    const started = runner.startRun(claimed, {
      kind: "dev",
      prompt: "Build it.",
      cwd: "/wt",
      branch: "greg/wt-12-store-the-runs",
      worktree: "/wt",
    });
    expect(await started).toBe("done");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("ends done and does not interrupt the run when stop comes after hand_back", async () => {
    const { fake, runner, linear } = setup(async function* ({ options, call }) {
      yield init("sdk-1");
      await call("hand_back", { gap: "No store chosen." });
      await untilAborted(options);
    });
    const started = runner.startRun(claimed, {
      kind: "dev",
      prompt: "Build it.",
      cwd: "/wt",
      branch: "greg/wt-12-store-the-runs",
      worktree: "/wt",
    });
    await vi.waitFor(() => expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "Scoping"));
    await runner.stop();
    expect(await started).toBe("done");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } });
  });

  it("resumes an interrupted run with its SDK session ID and the restart prompt, and acks the wakeup on start", async () => {
    // True when the runner acked the wakeup before the turn gave its result.
    let ackedBeforeResult = false;
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      ackedBeforeResult = fake.wakeups.ack.mock.calls.length > 0;
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "interrupted", error: STOPPED }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toBe(
      "The runner restarted before your last turn ended. Check the state of the worktree, then continue the work.",
    );
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(ackedBeforeResult).toBe(true);
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
  });

  it("leaves the run waiting after the restart turn when its question is open", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    openQuestion(fake);
    fake.runs.get.mockResolvedValue(stored({ status: "interrupted", error: STOPPED }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(
      [
        "The runner restarted before your last turn ended. Check the state of the worktree, then continue the work.",
        "Your question to the user is still open. Do not ask it again. Its answer comes in a later turn.",
      ].join("\n"),
    );
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  // A restart, a drain or a usage limit cut the run before its agent started (WT-869).
  it.each(["runner-restarted", "drained", "usage-limit"] as const)(
    "puts an interrupted run with no SDK session ID back in the queue on a %s wakeup, and does not fail it",
    async (reason) => {
      const { fake, runner, calls } = setup(ends);
      fake.runs.get.mockResolvedValue(stored({ status: "interrupted", sdkSessionId: null }));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason, refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
      expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", error: null }]]);
    },
  );

  it("keeps the wakeup of a cut run with no SDK session ID when the update fails, so the poll after the skip queues the run", async () => {
    const { fake, runner, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "interrupted", sdkSessionId: null }));
    fake.runs.update.mockRejectedValueOnce(new Error("API down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    await vi.waitFor(() => expect(logs).toEqual(["resume run1: Error: API down"]));
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "queued", error: null });
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it.each(["done", "failed", "running", "waiting"] as const)(
    "acks a runner-restarted wakeup of a %s run with no turn",
    async (status) => {
      const { fake, runner, calls } = setup(ends);
      fake.runs.get.mockResolvedValue(stored({ status }));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
      expect(fake.runs.update).not.toHaveBeenCalled();
    },
  );

  it("resumes an interrupted run with its runner-restarted wakeup before an older chat-reply wakeup", async () => {
    // One store: the run and the wakeups that the API keeps.
    let current = stored({ kind: "dev", status: "interrupted", error: STOPPED, branch: "b", worktree: "/wt" });
    const pending = [
      wakeup({ id: "wc", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" }),
    ];
    const { fake, runner, calls } = setup(async function* ({ call }) {
      yield init("sdk-1");
      if (calls.length === 1) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      yield result();
    });
    fake.runs.get.mockImplementation(async () => current);
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => (current = { ...current, ...(input as object) }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Use SQLite." })]);
    fake.wakeups.pending.mockImplementation(async () => [...pending]);
    fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);
    await runner.poll();
    await runner.idle();
    await runner.poll();
    await runner.idle();
    expect(calls.map((c) => c.prompt.split("\n")[0])).toEqual([
      "The runner restarted before your last turn ended. Check the state of the worktree, then continue the work.",
      "The user wrote in the messages of the watch. Answer the message. Then stop and wait for the next message.",
    ]);
    expect(pending).toEqual([]);
    expect(current).toMatchObject({ status: "done", error: null });
  });

  it("resumes a run in its worktree after the slot of the sweep that runs in the queue of make worktree", async () => {
    let current = stored({ kind: "dev", status: "interrupted", error: STOPPED, branch: "b", worktree: "/wt" });
    // A slot of the sweep runs: it read the runs before the resume, and its make down waits for endDown.
    let endDown!: () => void;
    let slot: Promise<void> | undefined = new Promise<void>((r) => (endDown = r));
    const { fake, runner, calls } = setup(
      calling(),
      60_000,
      {},
      { stacks: { sweep: async () => {}, stop: () => {}, slot: () => slot }, worktrees: fakeWorktrees("/wt") },
    );
    fake.runs.get.mockImplementation(async () => current);
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => (current = { ...current, ...(input as object) }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(current.status).toBe("running"));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
    endDown();
    slot = undefined;
    await runner.idle();
    expect(calls).toHaveLength(1);
  });

  it("resumes a run in its worktree while a make worktree of another issue runs", async () => {
    let current = stored({ kind: "dev", status: "interrupted", error: STOPPED, branch: "b", worktree: "/repo/.worktrees/wt-1" });
    // The real queue of make worktree. The make worktree of WT-2 holds it until release.
    let release!: () => void;
    const make = vi.fn<ExecFn>(async () => {
      await new Promise<void>((r) => (release = r));
      return { stdout: "WORKTREE=/repo/.worktrees/wt-2\n", stderr: "" };
    });
    const worktrees = createWorktrees({ repo: "/repo", base: "origin/main", exec: make, exists: () => true, log: () => {}, targets: async () => STACK_TARGETS });
    const making = worktrees.ensureWorktree({ key: "WT-2", branch: "b2" });
    await vi.waitFor(() => expect(make).toHaveBeenCalled());
    // No slot of the sweep runs.
    const { fake, runner, calls } = setup(
      calling(),
      60_000,
      {},
      { stacks: { sweep: async () => {}, stop: () => {}, slot: () => undefined }, worktrees },
    );
    fake.runs.get.mockImplementation(async () => current);
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => (current = { ...current, ...(input as object) }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    release();
    await making;
    await runner.idle();
  });

  it("interrupts a running run of no process here whose last heartbeat, else its claim, is older than 3 heartbeats", async () => {
    const { fake, runner, clock } = setup(ends, 1_000);
    const at = new Date(0).toISOString();
    const recent = new Date(1_000).toISOString();
    fake.runs.list.mockResolvedValue([
      run({ id: "stale", lastHeartbeatAt: at, claimedAt: at }),
      // A crash before the first heartbeat: the claim is the last sign of life.
      run({ id: "crashed", lastHeartbeatAt: null, claimedAt: at }),
      run({ id: "unstarted", lastHeartbeatAt: null, claimedAt: recent }),
      // The heartbeat decides, not the old claim.
      run({ id: "beating", lastHeartbeatAt: recent, claimedAt: at }),
      // No sign of life to measure.
      run({ id: "unclaimed", lastHeartbeatAt: null, claimedAt: null }),
    ]);
    clock.now = 3_000;
    await runner.poll();
    expect(fake.runs.list).toHaveBeenCalledWith({ status: "running", team: "WT" });
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    clock.now = 3_001;
    await runner.poll();
    expect(fake.runs.interrupt.mock.calls).toEqual([
      ["stale", "No heartbeat. The runner stopped without a clean shutdown."],
      ["crashed", "No heartbeat. The runner stopped without a clean shutdown."],
    ]);
  });

  it("does not claim, resume or interrupt an ops run: the claim and the wakeups have no kind, and the check skips ops runs", async () => {
    const { fake, runner, clock } = setup(ends, 1_000);
    const at = new Date(0).toISOString();
    // The supervisor runs the ops run, so the run beats in the supervisor, not here.
    fake.runs.list.mockResolvedValue([
      run({ id: "ops", kind: "ops", opsAction: "up", issue: null, lastHeartbeatAt: at, claimedAt: at }),
      run({ id: "stale", lastHeartbeatAt: at, claimedAt: at }),
    ]);
    clock.now = 60_000;
    await runner.poll();
    await runner.claim();
    expect(fake.runs.interrupt.mock.calls).toEqual([["stale", "No heartbeat. The runner stopped without a clean shutdown."]]);
    // Without kind, the API gives no ops run and no wakeup of an ops run.
    expect(fake.wakeups.pending.mock.calls).toEqual([[{ team: "WT" }]]);
    expect(fake.runs.claim.mock.calls).toEqual([[{ runner: RUNNER_ID, team: "WT" }]]);
  });

  describe("a run that the contract cannot read", () => {
    const at = new Date(0).toISOString();
    // A running run of a kind that is newer than this runner, next to a stale readable run.
    const rows = [
      { ...run({ id: "newer", lastHeartbeatAt: at, claimedAt: at, status: "running" }), kind: "deploy" },
      run({ id: "stale", lastHeartbeatAt: at, claimedAt: at, status: "running" }),
    ];
    const unreadableLines = (logs: string[]) => logs.filter((l) => l.includes("The run newer does not parse"));

    it("interrupts the stale readable run, leaves the unreadable run as it is, and logs it once", async () => {
      const { fake, runner, clock, logs } = setup(ends, 1_000);
      serveRuns(fake, rows);
      clock.now = 60_000;
      await runner.poll();
      await runner.poll();
      expect(fake.runs.interrupt.mock.calls).toEqual([
        ["stale", "No heartbeat. The runner stopped without a clean shutdown."],
        ["stale", "No heartbeat. The runner stopped without a clean shutdown."],
      ]);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.runs.failUnreadable).not.toHaveBeenCalled();
      expect(unreadableLines(logs)).toHaveLength(1);
      expect(unreadableLines(logs)[0]).toMatch(
        /^heartbeat check: The run newer does not parse: kind: .+\. The runner skips the run: a newer runner can read it\.$/,
      );
      expect(logs.filter((l) => l.startsWith("heartbeat check:"))).toHaveLength(1);
    });

    it("starts no turn and does not ack a wakeup of the unreadable run, and logs it once", async () => {
      const { fake, runner, calls, logs } = setup(ends);
      serveRuns(fake, [{ ...run({ id: "newer", status: "interrupted", sdkSessionId: "sdk-1" }), kind: "deploy" }]);
      fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "newer", reason: "runner-restarted" })]);
      await runner.poll();
      await runner.idle();
      await runner.poll();
      await runner.idle();
      expect(calls).toEqual([]);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(unreadableLines(logs)).toHaveLength(1);
      expect(unreadableLines(logs)[0]).toMatch(/^resume: /);
      expect(logs.filter((l) => l.startsWith("resume "))).toEqual([]);
    });

    it("skips with no log an unreadable running ops run: the supervisor checks it", async () => {
      const { fake, runner, clock, logs } = setup(ends, 1_000);
      serveRuns(fake, [{ ...run({ id: "newer", kind: "ops", lastHeartbeatAt: at, claimedAt: at, status: "running" }), opsAction: "reboot" }]);
      clock.now = 60_000;
      await runner.poll();
      expect(logs.filter((l) => l.includes("does not parse"))).toEqual([]);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
    });

    it("does not say that a newer runner can read a claimed run that it fails later", async () => {
      const { fake, runner, logs } = setup(ends);
      const raw = rows[0]!;
      // The claim sets the run running.
      const served: unknown[] = [];
      serveRuns(fake, served);
      fake.runs.claim.mockRejectedValueOnce(new UnreadableRunError("newer", raw, Run.safeParse(raw).error!));
      fake.runs.failUnreadable.mockRejectedValueOnce(new Error("503"));
      await runner.claim();
      served.push(raw);
      await runner.poll();
      expect(logs.filter((l) => l.includes("can read it"))).toEqual([]);
      await runner.claim();
      const failed = ["newer", "This runner does not know the kind deploy. Restart the runner."];
      expect(fake.runs.failUnreadable.mock.calls).toEqual([failed, failed]);
    });

    it("keys the log of a resume on the run ID of the wakeup, not on the ID of the error", async () => {
      const { fake, runner, calls, logs } = setup(ends);
      const raw = { id: 7, kind: "deploy" };
      fake.runs.get.mockRejectedValue(new UnreadableRunError(null, raw, Run.safeParse(raw).error!));
      fake.wakeups.pending.mockResolvedValue([
        wakeup({ id: "wk1", runId: "newer", reason: "runner-restarted" }),
        wakeup({ id: "wk2", runId: "other", reason: "runner-restarted" }),
      ]);
      await runner.poll();
      await runner.idle();
      await runner.poll();
      await runner.idle();
      expect(calls).toEqual([]);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.startsWith("resume:"))).toEqual([
        expect.stringMatching(/^resume: The run newer does not parse: /),
        expect.stringMatching(/^resume: The run other does not parse: /),
      ]);
    });
  });

  it("does not interrupt a run that this process runs, and goes on after a 409", async () => {
    const gate = deferred();
    const { fake, runner, clock, logs } = setup(async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    }, 1_000);
    const at = new Date(0).toISOString();
    const started = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    fake.runs.list.mockResolvedValue([
      run({ id: "run1", lastHeartbeatAt: at }),
      run({ id: "stale1", lastHeartbeatAt: at }),
      run({ id: "ended", lastHeartbeatAt: at }),
      run({ id: "stale2", lastHeartbeatAt: at }),
    ]);
    fake.runs.interrupt
      .mockImplementationOnce(async (id: string) => run({ id, status: "interrupted" }))
      .mockRejectedValueOnce(new ApiRequestError(409, { error: "only a running run can be interrupted" }));
    clock.now = 60_000;
    await runner.poll();
    const reason = "No heartbeat. The runner stopped without a clean shutdown.";
    expect(fake.runs.interrupt.mock.calls).toEqual([
      ["stale1", reason],
      ["ended", reason],
      ["stale2", reason],
    ]);
    // The 409 logs nothing, and the run after it is interrupted.
    expect(await fake.runs.interrupt.mock.results[2]!.value).toMatchObject({ id: "stale2", status: "interrupted" });
    expect(logs).toEqual([`run stale1: ${reason}`, `run stale2: ${reason}`]);
    gate.resolve();
    await started;
  });

  it("resumes the same SDK session with the restart prompt in a new runner after a stop", async () => {
    // One store for both runners: the run and the wakeups that the API keeps.
    let current = stored({ status: "running", sdkSessionId: null });
    const pending: ReturnType<typeof wakeup>[] = [];
    const first = setup(async function* ({ options }) {
      yield init("sdk-7");
      await untilAborted(options);
    });
    const { fake } = first;
    fake.runs.get.mockImplementation(async () => current);
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => (current = { ...current, ...(input as object) }));
    fake.runs.interrupt.mockImplementation(async (id: string, reason: string) => {
      pending.push(wakeup({ id: "wr", reason: "runner-restarted", refId: id }));
      return (current = { ...current, status: "interrupted", error: reason });
    });
    fake.wakeups.pending.mockImplementation(async () => [...pending]);
    fake.wakeups.ack.mockImplementation(async (id: string) => {
      const i = pending.findIndex((w) => w.id === id);
      return pending.splice(i, 1)[0]!;
    });

    const started = first.runner.startRun(claimed, start);
    await vi.waitFor(() => expect(current.sdkSessionId).toBe("sdk-7"));
    await first.runner.stop();
    expect(await started).toBe("interrupted");
    expect(current.status).toBe("interrupted");

    const second = fakeQuery(async function* () {
      yield init("sdk-7");
      yield result();
    });
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      client: fake as unknown as Client,
      query: second.query,
      toolset: second.toolset,
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      log: () => {},
    });
    await runner.poll();
    await runner.idle();
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.options.resume).toBe("sdk-7");
    expect(second.calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
    expect(pending).toEqual([]);
    expect(current).toMatchObject({ status: "done", error: null });
  });
});
