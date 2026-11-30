import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, drainedError } from "@watchtower/contract";
import { SETUP_RUNNER_STOP } from "../../src/claim.ts";
import { drainedPrompt } from "../../src/prompts.ts";
import {
  deferred,
  draft,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  init,
  message,
  result,
  run,
  settled,
  wakeup,
} from "../fakes.ts";
import { claimed, stored, STOPPED, store, runner } from "../runner-harness.ts";

describe("restarts", () => {
  // A stop in a resume turn after the change to running and before query(): the turn did not start. The
  // runner acks no wakeup and puts the run back, so a later resume delivers each wakeup.
  describe("a stop before the turn starts", () => {
    // Holds the first read of the draft until the test lets it go: the turn reads it before query().
    function holdDraft(fake: ReturnType<typeof store>["fake"]) {
      const gate = deferred();
      fake.drafts.get.mockImplementationOnce(async () => {
        await gate.promise;
        return draft({ completedAt: claimed.createdAt });
      });
      return gate;
    }

    // Stops the runner while the await holds the turn, then lets the await go on.
    async function stopDuring(r: ReturnType<typeof runner>["runner"], held: () => void, gate: { resolve: () => void }) {
      await r.poll();
      await vi.waitFor(held);
      const stopping = r.stop();
      gate.resolve();
      await stopping;
    }

    it("keeps the answer pending and the run waiting with its error, and a later resume delivers the answer", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "waiting", error: "Earlier." }), [wakeup()]);
      const gate = holdDraft(fake);
      const linear = fakeLinear();
      const a = runner(client, async function* () {
        yield result();
      }, { linear });
      await stopDuring(a.runner, () => expect(fake.drafts.get).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(linear.comment).not.toHaveBeenCalled();
      // No agent ran, so the turn has no stop activity.
      expect(fake.runs.addActivity).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(pending.map((w) => w.id)).toEqual(["w1"]);
      expect(current()).toMatchObject({ status: "waiting", error: "Earlier." });
      // The put back carries the runner: a late put back does not end the turn of another runner. putBack: the api drops
      // the exchange that the change to running opened.
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", error: "Earlier.", runner: a.id, putBack: true });

      const b = runner(client, async function* () {
        yield result();
      }, { linear });
      await b.runner.poll();
      await b.runner.idle();
      expect(b.calls).toHaveLength(1);
      expect(b.calls[0]!.prompt).toContain("Keep it local.");
      expect(pending).toEqual([]);
      expect(linear.comment).toHaveBeenCalledTimes(1);
      expect(current().status).toBe("done");
    });

    it.each([
      ["done", null],
      ["failed", "The agent ended without a PR."],
    ] as const)("keeps a chat message pending and puts a %s run back with its error", async (status, error) => {
      const { fake, client, pending, run: current } = store(stored({ status, error }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Use SQLite." })]);
      const gate = holdDraft(fake);
      const a = runner(client, async function* () {
        yield result();
      });
      await stopDuring(a.runner, () => expect(fake.drafts.get).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(pending.map((w) => w.id)).toEqual(["w1"]);
      expect(current()).toMatchObject({ status, error });
    });

    // PATCH cannot set interrupted. The interrupt gives a second runner-restarted wakeup, which ends at the
    // CUT check after the first one resumes the run.
    it("interrupts an interrupted run again, and keeps its wakeup pending", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: STOPPED }), [
        wakeup({ reason: "runner-restarted", refId: "run1" }),
      ]);
      const gate = holdDraft(fake);
      const a = runner(client, async function* () {
        yield result();
      });
      await stopDuring(a.runner, () => expect(fake.drafts.get).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", STOPPED, { runner: a.id, commits: null, putBack: true });
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "interrupted" }));
      expect(pending.map((w) => w.id)).toEqual(["w1", "wr"]);
      expect(current().status).toBe("interrupted");
    });

    // The error of a drained run keeps the note. The interrupt again gives it back, so the pending drained wakeup
    // resumes the run with the note, not with STOPPED.
    it("interrupts a drained run again with its note, and the next runner resumes it with the note", async () => {
      const NOTE = "Step 3 of the handoff: the fixes are committed. Next: re-grill the fix commits.";
      const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: drainedError(NOTE) }), [
        wakeup({ reason: "drained", refId: "run1" }),
      ]);
      const gate = holdDraft(fake);
      const a = runner(client, async function* () {
        yield result();
      });
      await stopDuring(a.runner, () => expect(fake.drafts.get).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", drainedError(NOTE), { runner: a.id, commits: null, putBack: true });
      expect(current()).toMatchObject({ status: "interrupted", error: drainedError(NOTE) });
      expect(pending.map((w) => w.reason)).toEqual(["drained", "runner-restarted"]);

      const b = runner(client, async function* () {
        yield result();
      });
      await b.runner.poll();
      await b.runner.idle();
      expect(b.calls).toHaveLength(1);
      expect(b.calls[0]!.prompt).toBe(drainedPrompt(drainedError(NOTE)));
      expect(b.calls[0]!.prompt).toContain(NOTE);
    });

    it("logs one line and leaves the run running when the put back fails, and keeps the answer pending", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const update = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
        if ((input as { status?: string }).status === "waiting") throw new Error("API is down");
        return update(id, input as never);
      });
      const gate = holdDraft(fake);
      const a = runner(client, async function* () {
        yield result();
      });
      await stopDuring(a.runner, () => expect(fake.drafts.get).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(pending.map((w) => w.id)).toEqual(["w1"]);
      expect(current().status).toBe("running");
      expect(a.logs.filter((l) => l.includes("run1"))).toEqual([
        "put back run run1 after a stop before its turn: Error: API is down",
      ]);
    });

    // The PR check can end with the PR or with an error. Neither starts the turn after a stop.
    it.each([
      ["finds the PR", false],
      ["fails", true],
    ])("keeps the answer pending and the run waiting when stop comes while the PR check of a handoff run %s", async (_, fails) => {
      const { client, fake, pending, run: current } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [
        wakeup(),
      ]);
      const gate = deferred();
      const github = fakeGitHub();
      const open = github.findOpenPr.getMockImplementation()!;
      github.findOpenPr.mockImplementation(async (input) => {
        await gate.promise;
        if (fails) throw new Error("gh is down");
        return open(input);
      });
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await stopDuring(a.runner, () => expect(github.findOpenPr).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(pending.map((w) => w.id)).toEqual(["w1"]);
      expect(current()).toMatchObject({ status: "waiting", error: null });
    });

    // The ack of a failed PR check delivers the wakeup, so the turn started: a stop during the ack interrupts
    // the run and does not put it back.
    it("interrupts the run when stop comes during the ack of a failed PR check of a handoff run", async () => {
      const { client, fake, pending, run: current } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [
        wakeup(),
      ]);
      const github = fakeGitHub();
      github.findOpenPr.mockRejectedValue(new Error("gh is down"));
      const gate = deferred();
      const ack = fake.wakeups.ack.getMockImplementation()!;
      fake.wakeups.ack.mockImplementation(async (id: string) => {
        await gate.promise;
        return ack(id);
      });
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await stopDuring(a.runner, () => expect(fake.wakeups.ack).toHaveBeenCalled(), gate);
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", STOPPED, { runner: a.id, commits: null });
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" }));
      expect(pending.map((w) => w.id)).toEqual(["wr"]);
      expect(current().status).toBe("interrupted");
    });

    // No agent read the message after a failed PR check, so its ack has delivered false: the message waits for a run
    // again, and a Fix here message is not kept as read (WT-813). Another wakeup of the turn is delivered.
    it.each([
      ["chat-reply", "m1", [["w1", { delivered: false }]]],
      ["question-answered", "q1", [["w1"]]],
    ] as const)("acks a %s wakeup after a failed PR check of a handoff run with no agent", async (reason, refId, acks) => {
      const { client, fake } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [wakeup({ reason, refId })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
      const github = fakeGitHub();
      github.findOpenPr.mockRejectedValue(new Error("gh is down"));
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(fake.wakeups.ack.mock.calls).toEqual(acks);
      // The api drops the exchange of the turn at the ack of a given back chat-reply wakeup, so the ack comes before
      // the end of the turn, and the end sends no putBack (WT-1033).
      const writes = fake.runs.update.mock.calls.map(([, body]) => body as { status?: string; putBack?: boolean });
      const end = writes.findIndex((body) => body.status !== undefined && body.status !== "running");
      expect(end).toBeGreaterThanOrEqual(0);
      expect(fake.wakeups.ack.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[end]!);
      expect(writes.filter((body) => body.putBack !== undefined)).toEqual([]);
    });

    // A failed give-back ack leaves the exchange of the turn open: the end of the turn puts the run back, so the API
    // drops that exchange. The wakeup stays pending, and the next poll acks it with delivered false (WT-1039). An ack
    // that landed with a lost response dropped the exchange already: the put back changes nothing in the API.
    it.each([
      ["fails", false],
      ["lands and its response is lost", true],
    ])("puts the run back at the end when the give-back ack of a chat-reply wakeup %s after a failed PR check", async (_, lands) => {
      const { client, fake, pending } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
      const ack = fake.wakeups.ack.getMockImplementation()!;
      fake.wakeups.ack.mockImplementationOnce(async (id: string) => {
        if (lands) await ack(id);
        throw new ApiTimeoutError(30_000);
      });
      const github = fakeGitHub();
      github.findOpenPr.mockRejectedValue(new Error("gh is down"));
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      const ends = fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status === "waiting");
      expect(ends).toEqual([["run1", expect.objectContaining({ status: "waiting", runner: a.id, putBack: true })]]);
      expect(pending.map((w) => w.id)).toEqual(lands ? [] : ["w1"]);
      // The later ack of the wakeup runs as before: the next poll acks it with delivered false, and starts no turn.
      await a.runner.poll();
      await a.runner.idle();
      const later = lands ? [] : [["w1", { delivered: false }, expect.anything()]];
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false }], ...later]);
      expect(pending).toEqual([]);
      expect(a.calls).toHaveLength(0);
    });

    // A stop of the runner while the give-back ack waits ends the refused turn interrupted. The interrupt puts the run
    // back too: else the restart turn continues the exchange of a message that no agent read (WT-1039).
    it("puts the run back in the interrupt when the runner stops while the give-back ack of a chat-reply wakeup fails", async () => {
      const { client, fake } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
      const gate = deferred();
      fake.wakeups.ack.mockImplementationOnce(async () => {
        await gate.promise;
        throw new ApiTimeoutError(30_000);
      });
      const github = fakeGitHub();
      github.findOpenPr.mockRejectedValue(new Error("gh is down"));
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await a.runner.poll();
      await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalled());
      const stopping = a.runner.stop();
      gate.resolve();
      await stopping;
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", STOPPED, expect.objectContaining({ runner: a.id, putBack: true }));
    });

    // The put back is only for a given back chat-reply wakeup: the ack of another wakeup of a refused turn delivers
    // it, and the end closes the exchange of the turn (WT-1039).
    it.each([
      ["question-answered", "q1", "waiting"],
      ["runner-restarted", "run1", "interrupted"],
    ] as const)("sends no putBack when the ack of a %s wakeup fails after a failed PR check", async (reason, refId, status) => {
      const { client, fake } = store(stored({ kind: "handoff", status, branch: "wt-12" }), [wakeup({ reason, refId })]);
      fake.wakeups.ack.mockRejectedValueOnce(new ApiTimeoutError(30_000));
      const github = fakeGitHub();
      github.findOpenPr.mockRejectedValue(new Error("gh is down"));
      const a = runner(client, async function* () {
        yield result();
      }, { github });
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      const ends = fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status !== "running");
      expect(ends.some(([, body]) => (body as { status?: string }).status !== undefined)).toBe(true);
      expect(ends.filter(([, body]) => (body as { putBack?: boolean }).putBack !== undefined)).toEqual([]);
    });

    // A turn whose agent started delivered its chat-reply wakeup: a failed ack does not put the run back (WT-1039).
    it("sends no putBack when the ack of a chat-reply wakeup fails after the agent started", async () => {
      const { client, fake } = store(stored({ kind: "handoff", status: "waiting", branch: "wt-12" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
      fake.wakeups.ack.mockRejectedValueOnce(new ApiTimeoutError(30_000));
      const a = runner(client, async function* () {
        yield result();
      });
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(fake.wakeups.ack.mock.calls[0]).toEqual(["w1"]);
      const ends = fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status === "waiting");
      expect(ends).toHaveLength(1);
      expect(ends[0]![1]).not.toHaveProperty("putBack");
    });

    // The read of the digest of the watch is a step of the setup (WT-948): a stop during it is a stop, not a failed read.
    it("starts no first turn when stop comes during the read of the digest of the watch, and interrupts the run with STOPPED", async () => {
      const { fake, client, run: current } = store(
        run({ kind: "scoping", status: "running", lastHeartbeatAt: null, claimedAt: new Date().toISOString() }),
        [],
      );
      fake.runs.claim.mockResolvedValueOnce(current());
      const gate = deferred();
      fake.watches.digest.mockImplementation(async () => {
        await gate.promise;
        return { items: [] };
      });
      const a = runner(client, async function* () {
        yield init("sdk-1");
        yield result();
      });
      await a.runner.claim();
      await vi.waitFor(() => expect(fake.watches.digest).toHaveBeenCalled());
      const stopping = a.runner.stop();
      gate.resolve();
      await stopping;
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(current().id, "The runner stopped before the turn ended.", { runner: a.id });
      expect(a.logs.filter((l) => l.includes("the read of the digest of the watch failed"))).toEqual([]);
      expect(a.logs).toContain(
        `run ${current().id}: the runner stopped during the read of the digest of the watch of the setup (abort). The runner interrupts the run, and the next runner puts it back in the queue.`,
      );
    });

    // stop() aborts the setup of each claimed run with SETUP_RUNNER_STOP (WT-709). No turn starts, and the run is not
    // failed: the runner interrupts it, as a run that a restart cut, and the next runner puts it back in the queue.
    it("starts no first turn of a claimed run when stop comes during the setup of the work, interrupts the run with STOPPED, and writes no PATCH status", async () => {
      const { fake, client, run: current } = store(
        run({ kind: "scoping", status: "running", lastHeartbeatAt: null, claimedAt: new Date().toISOString() }),
        [],
      );
      fake.runs.claim.mockResolvedValueOnce(current());
      const gate = deferred();
      const linear = fakeLinear();
      const get = linear.getIssue.getMockImplementation()!;
      linear.getIssue.mockImplementation(async (key) => {
        await gate.promise;
        return get(key);
      });
      const a = runner(client, async function* () {
        yield init("sdk-1");
        yield result();
      }, { linear });
      await a.runner.claim();
      await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalled());
      const stopping = a.runner.stop();
      gate.resolve();
      await stopping;
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(current().id, "The runner stopped before the turn ended.", { runner: a.id });
      expect(fake.runs.update.mock.calls.filter(([, patch]) => "status" in (patch as object))).toEqual([]);
      expect(current()).toMatchObject({ status: "interrupted" });
      // The stop sends no signal to the Linear read: it only aborts the wait for it.
      expect(a.logs).toContain(
        `run ${current().id}: the runner stopped during the Linear read of the issue of the setup (abort). The runner interrupts the run, and the next runner puts it back in the queue.`,
      );
      // The run has no Agent SDK session: the next runner puts it back in the queue with no error.
      const b = runner(client, async function* () {
        yield result();
      });
      await b.runner.poll();
      await b.runner.idle();
      expect(b.calls).toHaveLength(0);
      expect(current()).toMatchObject({ status: "queued", error: null });
    });

    // An error after the start of the turn is not an error of the setup: a stop of the runner before it does not
    // change how the work handles it. startRun fails the write before the turn, and the run is failed, not interrupted.
    it("fails a claimed run when the write of startRun fails after stop, and does not interrupt it", async () => {
      const { fake, client, run: current } = store(
        run({ kind: "scoping", status: "running", lastHeartbeatAt: null, claimedAt: new Date().toISOString() }),
        [],
      );
      fake.runs.claim.mockResolvedValueOnce(current());
      const update = fake.runs.update.getMockImplementation()!;
      let stopping: Promise<void> | undefined;
      fake.runs.update.mockImplementation(async (id: string, patch: unknown) => {
        if (!("cwd" in (patch as object))) return update(id, patch);
        stopping = a.runner.stop();
        throw new ApiRequestError(500, { error: "boom" });
      });
      const a = runner(client, async function* () {
        yield init("sdk-1");
        yield result();
      });
      await a.runner.claim();
      await vi.waitFor(() => expect(stopping).toBeDefined());
      await stopping;
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.runs.update).toHaveBeenCalledWith(current().id, expect.objectContaining({ status: "failed", runner: a.id }));
      expect(current()).toMatchObject({ status: "failed" });
    });

    // The pinning test of WT-709: make worktree gets the abort of the setup with SETUP_RUNNER_STOP, not
    // STOPPED_BY_USER, and stop() and idle() wait for the exit of make, not only for the abort.
    it("aborts make worktree of a claimed dev run at stop, and stop and idle wait for the exit of make", async () => {
      const { fake, client, run: current } = store(
        run({ kind: "dev", status: "running", lastHeartbeatAt: null, claimedAt: new Date().toISOString() }),
        [],
      );
      fake.runs.claim.mockResolvedValueOnce(current());
      const worktrees = fakeWorktrees();
      const exited = deferred();
      let signal: AbortSignal | undefined;
      worktrees.ensureWorktree.mockImplementation(async (input) => {
        signal = input.signal;
        // As the port: make starts after its wait in the queue.
        input.onStep?.({ name: "make worktree", signal: "SIGTERM" });
        await exited.promise;
        throw signal!.reason;
      });
      const a = runner(client, async function* () {
        yield result();
      }, { worktrees });
      await a.runner.claim();
      await vi.waitFor(() => expect(worktrees.ensureWorktree).toHaveBeenCalled());
      expect(signal!.aborted).toBe(false);
      let stopped = false;
      const stopping = a.runner.stop().then(() => (stopped = true));
      await settled();
      expect(signal!.aborted).toBe(true);
      expect(signal!.reason).toBe(SETUP_RUNNER_STOP);
      expect(stopped).toBe(false);
      let idle = false;
      void a.runner.idle().then(() => (idle = true));
      await settled();
      expect(idle).toBe(false);
      exited.resolve();
      await stopping;
      await vi.waitFor(() => expect(idle).toBe(true));
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(current().id, "The runner stopped before the turn ended.", { runner: a.id });
      expect(fake.runs.update.mock.calls.filter(([, patch]) => "status" in (patch as object))).toEqual([]);
      expect(current()).toMatchObject({ status: "interrupted" });
      expect(a.logs).toContain(
        `run ${current().id}: the runner stopped during make worktree of the setup (SIGTERM). The runner interrupts the run, and the next runner puts it back in the queue.`,
      );
    });
  });
});
