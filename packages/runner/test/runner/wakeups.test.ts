import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, RUN_IS_RUNNING } from "@watchtower/contract";
import { NO_CHECK_RUN } from "../../src/check-run.ts";
import { fixedSettings } from "../../src/config.ts";
import { LinearLastingError } from "../../src/linear.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import {
  assistant,
  deferred,
  draft,
  extraction,
  fakeClient,
  fakeWorktrees,
  init,
  message,
  question,
  result,
  review,
  run,
  RUNNER_ID,
  wakeup,
  watchWithRuns,
} from "../fakes.ts";
import { claimed, start, ends, POLL_MS, skipPoll, stored, openQuestion, setup } from "../runner-harness.ts";

describe("wakeups", () => {
  // The answer resumes the waiting run with its SDK session ID. The run is running for the turn.
  it("resumes the run with its SDK session ID on an answer, sets it running and acks the wakeup", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toContain("SQLite or Postgres?");
    expect(calls[0]!.prompt).toContain("a (SQLite)");
    expect(calls[0]!.prompt).toContain("Keep it local.");
    expect(fake.runs.get).toHaveBeenCalledWith("run1");
    expect(fake.runs.update).toHaveBeenNthCalledWith(1, "run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: RUNNER_ID });
    // The change to running sets the heartbeat. The first beat of the runner comes after heartbeatMs.
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("logs the answer as a Linear comment on the issue of the question", async () => {
    const { fake, runner, linear } = setup(ends);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      "**Answered:** SQLite or Postgres?\nChosen: SQLite (a)\nAnswer: Keep it local.\nBy greg.",
    );
    expect(fake.wakeups.ack.mock.invocationCallOrder[0]).toBeLessThan(linear.comment.mock.invocationCallOrder[0]!);
  });

  // A question in a watch without an issue has no issue to comment on.
  it("resumes a run in a watch without an issue with the answer, and logs no Linear comment", async () => {
    const { fake, runner, linear, calls } = setup(ends);
    fake.runs.get.mockImplementation(async (id: string) => stored({ id, issue: null }));
    fake.questions.get.mockResolvedValue(question({ issue: null }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toContain("Keep it local.");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(linear.comment).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("goes on with the resume when the answer comment fails", async () => {
    const { fake, runner, linear } = setup(ends);
    linear.comment.mockRejectedValueOnce(new Error("Linear is down"));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("runs a failed run again on an answer: the same run, not a new one", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "failed", error: "The runner stopped before the turn ended." }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
  });

  // The run card shows the command that resumes the session in its directory. A run that has the directory of the
  // turn gets no write.
  it("sets cwd at the start of a resume turn only when the run has another directory", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "failed", error: "boom", cwd: "/repo" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
  });

  // Only the run card reads cwd, so a failed write of it does not stop the turn.
  it("goes on with the resume when the write of cwd fails", async () => {
    const { fake, runner, calls, logs } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "failed", error: "boom" }));
    fake.runs.update.mockImplementation(async (id: string, body: unknown) => {
      if (typeof body === "object" && body !== null && "cwd" in body) throw new Error("HTTP 503");
      return run({ id });
    });
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(logs).toContainEqual(expect.stringMatching(/^run run1: set cwd: .*HTTP 503/));
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("does not comment for a review wakeup", async () => {
    const { fake, runner, linear } = setup(ends);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("builds the review prompt with findings and answers", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.reviews.get).toHaveBeenCalledWith("r1");
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain(`${review().repo}#7`);
    expect(prompt).toContain("B1 (blocking, answered) src/a.ts:3");
    expect(prompt).toContain("Answer (fix): Guarded. [fixed in def5678, pinning test test/a.test.ts]");
  });

  it("resumes the author run with the dispute prompt on a review-disputed wakeup, and acks it", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-disputed", refId: "f1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.findings.get).toHaveBeenCalledWith("f1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toMatch(/^The reviewer disputed your answer to finding B1 \(f1\) of review r1\./);
    expect(calls[0]!.prompt).toContain("answer_finding and findingId f1");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  // The default run waits for the answer to a question.
  for (const [reason, refId] of [
    ["review-answered", "r1"],
    ["review-disputed", "f1"],
  ] as const) {
    it(`tells the agent in a ${reason} turn that its question is open, and the run waits again after the turn`, async () => {
      const { fake, runner, calls } = setup(ends);
      openQuestion(fake);
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason, refId })]);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.prompt).toMatch(/\n\nYour question to the user is still open\. Do not ask it again\. Its answer comes in a later turn\.$/);
      expect(fake.runs.update.mock.calls).toEqual([
        ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: { status: "waiting", error: null } }],
        ["run1", { cwd: "/repo" }],
        ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
      ]);
    });
  }

  it("leaves a waiting run with no open question waiting after a review turn", async () => {
    const { fake, runner, calls } = setup(ends);
    // The draft of the run is not published. The turn publishes it, and the publish ends the run done.
    fake.drafts.get.mockResolvedValue(draft());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    // A scoping run on an issue waits for the publish of its draft, not for an answer.
    expect(calls[0]!.prompt).not.toContain("Your question to the user is still open.");
    expect(fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  it("ends a done run done after a review turn, with no line of an open question and no chatBefore", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.prompt).not.toContain("Your question to the user is still open.");
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
  });

  it("never runs one run twice at once", async () => {
    const gate = deferred();
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    });
    // Two reviews: the answers of two questions of a run go to one turn.
    const answered = { reason: "review-answered" as const, refId: "r1" };
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "w1", ...answered }), wakeup({ id: "w2", ...answered })]);
    await runner.poll();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await runner.poll();
    gate.resolve();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).toHaveBeenCalledTimes(1);
  });

  it("skips a wakeup for a run that startRun runs", async () => {
    const gate = deferred();
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    gate.resolve();
    await run;
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
  });

  it("fails a run that has no SDK session ID to resume", async () => {
    const { fake, runner, calls } = setup(ends);
    // The poll reads the run for its kind, and the resume reads it again.
    fake.runs.get.mockResolvedValue(stored({ sdkSessionId: null }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "No Agent SDK session to resume." });
  });

  // The runner starts no check run, also when a stored check run has a session.
  it.each([
    { reason: "runner-restarted", status: "interrupted", ack: ["w1"], failed: true },
    { reason: "question-answered", status: "waiting", ack: ["w1"], failed: true },
    { reason: "chat-reply", status: "waiting", ack: ["w1", { delivered: false }], failed: true },
    // A chat message changes neither the status nor the error of an ended check run.
    { reason: "chat-reply", status: "done", ack: ["w1", { delivered: false }], failed: false },
    { reason: "chat-reply", status: "failed", ack: ["w1", { delivered: false }], failed: false },
  ] as const)("starts no turn for a $status check run with a session on a $reason wakeup", async ({ reason, status, ack, failed }) => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ kind: "check", issue: null, status }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason, refId: reason === "chat-reply" ? "m1" : "q1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.update.mock.calls).toEqual(failed ? [["run1", { status: "failed", error: NO_CHECK_RUN }]] : []);
    expect(fake.wakeups.ack).toHaveBeenCalledWith(...ack);
  });

  it("gives back a chat reply to a run that has no SDK session ID, and keeps its error", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "failed", error: "Linear is down", sdkSessionId: null }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
    expect(fake.runs.update).not.toHaveBeenCalled();
  });

  it("resumes the run with the user text on a chat-reply wakeup and posts the reply to the run", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield assistant([{ type: "text", text: "SQLite it is." }]);
      yield result();
    });
    // A run that does not wait for an answer: the turn ends it.
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Use SQLite." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.watches.messages).toHaveBeenCalledWith("w1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toContain("Message from the user:\n\nUse SQLite.");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "SQLite it is.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: { status: "done", error: null } }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
  });

  it("runs a done or failed run again for the turn of a chat reply", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield assistant([{ type: "text", text: "Retried." }]);
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "failed", error: "boom" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Try again." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    // The change to running keeps the error of the failed run as chatBefore of the turn.
    expect(fake.runs.update).toHaveBeenNthCalledWith(1, "run1", {
      status: "running",
      error: null,
      wakeupId: "w1",
      wakeupIds: ["w1"],
      runner: expect.any(String),
      chatBefore: { status: "failed", error: "boom" },
    });
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "Retried.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenNthCalledWith(2, "run1", { cwd: "/repo" });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
    expect(fake.runs.update).toHaveBeenCalledTimes(3);
  });

  it("resumes the latest run in its worktree on the message of Fix here, and fix_extraction marks the extraction fixed", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    // The runner catches an error in the SDK stream, so the test reads the tool result after the run.
    let fixed: unknown;
    const { fake, runner, calls } = setup(async function* ({ call }) {
      yield init("sdk-1");
      fixed = await call("fix_extraction", { extractionId: "e1", sha });
      yield result();
    });
    // The latest run of the watch: a done dev run with its worktree and branch.
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "done", branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" }),
    );
    const text = 'Fix the extraction "Retry the Linear sync" here (extraction ID: e1).';
    fake.watches.messages.mockResolvedValue([message({ id: "m1", author: "user", runId: null, text })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.cwd).toBe("/wt/WT-12");
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toContain(text);
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__fix_extraction");
    expect(fake.extractions.fixed).toHaveBeenCalledWith("e1", { runId: "run1", sha });
    expect(fixed).toBeDefined();
    expect(fixed).not.toHaveProperty("isError", true);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("fix_extraction of a turn does not mark the extraction fixed when GitHub says that the PR of the watch merged (WT-595)", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    let fixed: unknown;
    const { fake, runner, github } = setup(async function* ({ call }) {
      yield init("sdk-1");
      fixed = await call("fix_extraction", { extractionId: "e1", sha });
      yield result();
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "done", branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" }),
    );
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main", closedAt: "2026-10-28T09:00:00Z" });
    const text = 'Fix the extraction "Retry the Linear sync" here (extraction ID: e1).';
    fake.watches.messages.mockResolvedValue([message({ id: "m1", author: "user", runId: null, text })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.extractions.fixed).not.toHaveBeenCalled();
    expect(JSON.stringify(fixed)).toContain("not marked fixed");
  });

  it("a chat-reply resume after the removal waits for the slot of the sweep, makes the worktree again at r.worktree, and continues the session", async () => {
    // A slot of the sweep runs: it removes the worktree of the done watch, and ends at endSlot.
    let endSlot!: () => void;
    let slot: Promise<void> | undefined = new Promise<void>((r) => (endSlot = r));
    const worktrees = fakeWorktrees("/repo/.worktrees/wt-12");
    const { fake, runner, calls } = setup(
      async function* () {
        yield result();
      },
      60_000,
      {},
      { stacks: { sweep: async () => {}, stop: () => {}, slot: () => slot }, worktrees },
    );
    const branch = "greg/wt-12-store-the-runs";
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "done", branch, worktree: "/repo/.worktrees/wt-12", sdkSessionId: "sdk-1" }),
    );
    worktrees.present.mockResolvedValue(false);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more change." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await new Promise((r) => setTimeout(r, 20));
    // The check of the worktree waits for the end of the removal.
    expect(worktrees.present).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    endSlot();
    slot = undefined;
    await runner.idle();
    expect(worktrees.present).toHaveBeenCalledWith("/repo/.worktrees/wt-12");
    // make worktree gets the branch: scripts/worktree fast-forwards the local branch to origin/<branch>.
    expect(worktrees.ensureWorktree).toHaveBeenCalledExactlyOnceWith({ key: "WT-12", runId: expect.any(String), branch, fetched: true, signal: expect.any(AbortSignal) });
    // The same path: the run keeps its worktree.
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ worktree: expect.anything() }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    // The Agent SDK session continues.
    expect(calls[0]!.options.resume).toBe("sdk-1");
  });

  // The sweep clears the cwd of an ended run whose worktree is gone (WT-700). A resume makes the worktree again and
  // writes the cwd again: the run card shows the command again. The read of the run can come before the clear, so the
  // run can have the stale cwd: the write comes also then.
  it.each([
    ["the sweep cleared the cwd", null],
    ["the read of the run came before the clear of the cwd", "/repo/.worktrees/wt-12"],
  ])("writes cwd when a resume makes the worktree again, when %s", async (_case, cwd) => {
    const { fake, runner, calls, worktrees } = setup(ends);
    const branch = "greg/wt-12-store-the-runs";
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch, worktree: "/repo/.worktrees/wt-12", cwd }));
    worktrees.present.mockResolvedValue(false);
    worktrees.ensureWorktree.mockResolvedValue("/repo/.worktrees/wt-12");
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more change." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledOnce();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { cwd: "/repo/.worktrees/wt-12" });
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
  });

  it("writes no cwd when the worktree of the resume is there and the run has its path", async () => {
    const { fake, runner, calls, worktrees } = setup(ends);
    const worktree = "/repo/.worktrees/wt-12";
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree, cwd: worktree }));
    worktrees.present.mockResolvedValue(true);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more change." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ cwd: expect.anything() }));
    expect(calls[0]!.options.cwd).toBe(worktree);
  });

  it("makes the worktree again with make worktree before the turn of a chat reply when the sweep removed it", async () => {
    const { fake, runner, calls, worktrees, github, logs } = setup(ends);
    // The done run of a watch that the user reopened. The sweep removed its worktree, and make worktree makes it
    // at another path: a worktree of another name has the branch.
    const branch = "greg/wt-12-store-the-runs";
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch, worktree: "/repo/.worktrees/wt-12" }));
    worktrees.present.mockResolvedValue(false);
    worktrees.ensureWorktree.mockResolvedValue("/repo/.worktrees/wt-12-again");
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more change." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(worktrees.present).toHaveBeenCalledWith("/repo/.worktrees/wt-12");
    expect(worktrees.ensureWorktree).toHaveBeenCalledExactlyOnceWith({ key: "WT-12", runId: expect.any(String), branch, fetched: true, signal: expect.any(AbortSignal) });
    // make worktree runs after the run is running, so that the sweep does not remove the worktree again.
    const running = fake.runs.update.mock.calls.findIndex(([, set]) => (set as { status?: string }).status === "running");
    expect(fake.runs.update.mock.invocationCallOrder[running]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { worktree: "/repo/.worktrees/wt-12-again" });
    expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12-again", signal: expect.any(AbortSignal) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12-again");
    expect(logs).toContain("run run1: /repo/.worktrees/wt-12 was gone, make worktree made /repo/.worktrees/wt-12-again");
  });

  it("a resume whose missing worktree is outside the .worktrees/ of the repo runs no make worktree and fails", async () => {
    const { fake, runner, calls, worktrees, logs } = setup(ends);
    // A run of the repo before a change of WATCHTOWER_REPO: its worktree is not in /repo/.worktrees/.
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/old/.worktrees/wt-12" }));
    worktrees.present.mockResolvedValue(false);
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(logs.some((l) => l.includes("The worktree /old/.worktrees/wt-12 of the run is gone, and it is not in /repo/.worktrees/"))).toBe(true);
  });

  // A temp repo for the real-path check of a gone worktree. The tests give the runner the root through a symlink, or
  // a .worktrees that is a symlink to another directory, and the run has the real path, as git gives it.
  function resumeWithRealPaths(root: string, worktree: string) {
    const worktrees = { ...fakeWorktrees(), root };
    worktrees.present.mockResolvedValue(false);
    worktrees.ensureWorktree.mockResolvedValue(worktree);
    const { fake, runner, calls } = setup(
      async function* () {
        yield result();
      },
      60_000,
      {},
      { worktrees },
    );
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    return { runner, calls, worktrees };
  }

  it("makes the worktree again when the root of the repo is a symlink and .worktrees is not there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-real-"));
    mkdirSync(join(dir, "real", "repo"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const { runner, calls, worktrees } = resumeWithRealPaths(
      join(dir, "link", "repo"),
      join(dir, "real", "repo", ".worktrees", "wt-12"),
    );
    await runner.poll();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
  });

  it("makes the worktree again when .worktrees is a symlink and the run has the path in its target", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-real-"));
    mkdirSync(join(dir, "repo"));
    mkdirSync(join(dir, "disk"));
    symlinkSync(join(dir, "disk"), join(dir, "repo", ".worktrees"));
    const { runner, calls, worktrees } = resumeWithRealPaths(join(dir, "repo"), join(dir, "disk", "wt-12"));
    await runner.poll();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
  });

  it("resumes in the worktree of the run with no make worktree when the worktree is there", async () => {
    const { fake, runner, calls, worktrees } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt/WT-12" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(worktrees.present).toHaveBeenCalledWith("/wt/WT-12");
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls[0]!.options.cwd).toBe("/wt/WT-12");
  });

  it("gives a chat message to the agent when the turn ends", async () => {
    const gate = deferred();
    let turns = 0;
    const { fake, runner, calls } = setup(async function* () {
      turns += 1;
      if (turns === 1) {
        yield init("sdk-1");
        await gate.promise;
      }
      yield result();
    });
    // The first turn ends the run done.
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Also check the logs." })]);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    const first = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // The agent works: the wakeup waits.
    await runner.poll();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    gate.resolve();
    await first;
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]).mockResolvedValue([]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Also check the logs.");
    expect(calls[1]!.options.resume).toBe("sdk-1");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("gives a message from the start of the run to the agent after the first turn, not before", async () => {
    const attached = deferred();
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Also check the logs." })]);
    // The API makes the wakeup on the first heartbeat of the run.
    fake.runs.heartbeat.mockImplementationOnce(async () => {
      await attached.promise;
      return run({ lastHeartbeatAt: claimed.createdAt });
    });
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    const first = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.heartbeat).toHaveBeenCalledTimes(1));
    await runner.poll();
    expect(fake.runs.get).not.toHaveBeenCalled();
    attached.resolve();
    await first;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toBe("Scope it.");
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]).mockResolvedValue([]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Also check the logs.");
    expect(calls[1]!.options.resume).toBe("sdk-1");
  });

  it("sets a waiting run running for the turn of a chat reply, and waiting again after it", async () => {
    let turns = 0;
    const { fake, runner, calls } = setup(async function* () {
      turns += 1;
      yield assistant([{ type: "text", text: turns === 1 ? "I wait for your answer." : "SQLite it is." }]);
      yield result();
    });
    // The default run waits for the answer to a question.
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.prompt).toContain("Your question to the user is still open.");
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "I wait for your answer.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: { status: "waiting", error: null } }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
    ]);
    expect(fake.drafts.complete).not.toHaveBeenCalled();

    // The answer resumes the run, and its text goes to the same run.
    fake.questions.list.mockResolvedValue([]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w2" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(fake.runs.addMessage).toHaveBeenLastCalledWith("run1", { text: "SQLite it is.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("leaves a waiting run waiting when the turn of a chat reply fails", async () => {
    let turns = 0;
    const { fake, runner, calls } = setup(async function* () {
      turns += 1;
      if (turns === 1) throw new Error("overloaded");
      yield assistant([{ type: "text", text: "SQLite it is." }]);
      yield result();
    });
    // The default run waits for the answer to a question.
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });

    // The answer resumes the same run.
    fake.questions.list.mockResolvedValue([]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w2" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(fake.runs.addMessage).toHaveBeenLastCalledWith("run1", { text: "SQLite it is.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("posts a masked agent message when the chat turn of a waiting run fails", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret" };
    const { fake, runner } = setup(async function* () {
      throw new Error("overloaded lin_api_secret");
    }, 60_000, env);
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: overloaded [redacted]. It still waits for your answer.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  it("says that the chat turn of a waiting run failed when the agent replied before the error", async () => {
    const { fake, runner } = setup(async function* () {
      yield assistant([{ type: "text", text: "Because X." }]);
      throw new Error("overloaded");
    });
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: "Because X.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "The turn of the agent failed: Error: overloaded. It still waits for your answer.", note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  // A subagent text is not a reply of the agent.
  it("says that the agent could not reply when only a subagent wrote before the error", async () => {
    const { fake, runner } = setup(async function* () {
      yield assistant([{ type: "text", text: "Looking." }], "toolu_1");
      throw new Error("overloaded");
    });
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenLastCalledWith("run1", {
      text: "The agent could not reply: Error: overloaded. It still waits for your answer.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
  });

  // A text that the messages did not get is not a reply of the agent.
  it("says that the agent could not reply when the post of its text failed before the error", async () => {
    const { fake, runner } = setup(async function* () {
      yield assistant([{ type: "text", text: "Because X." }]);
      throw new Error("overloaded");
    });
    openQuestion(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    fake.runs.addMessage.mockRejectedValueOnce(new Error("api down"));
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: "Because X.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "The agent could not reply: Error: overloaded. It still waits for your answer.", note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  // A run without an issue has no draft. With no question open, it waits for the turn of an answer.
  it("says that the answer resumes a run without an issue when its chat turn fails with no question open", async () => {
    const { fake, runner } = setup(async function* () {
      throw new Error("overloaded");
    });
    fake.runs.get.mockImplementation(async (id: string) => stored({ id, issue: null }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending
      .mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })])
      .mockResolvedValueOnce([wakeup({ id: "wa", reason: "question-answered", refId: "q1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: overloaded. Your answer resumes it.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  it("does not say that a run without an issue waits for an answer when its chat turn fails with no question and no answer", async () => {
    const { fake, runner } = setup(async function* () {
      throw new Error("overloaded");
    });
    fake.runs.get.mockImplementation(async (id: string) => stored({ id, issue: null }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
  });

  // The change to running is the lock of the turn: a run that the runner reads as running gets the change
  // too, and its 409 starts no turn.
  it("starts no turn for a chat reply on a running run, and keeps the wakeup pending", async () => {
    const { fake, runner, calls, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "running" }));
    fake.watches.get.mockImplementation(async (id: string) => ({
      ...(await fakeClient().client.watches.get(id)),
      runs: [stored({ status: "running" })],
    }));
    fake.runs.update.mockRejectedValue(new ApiRequestError(409, { error: RUN_IS_RUNNING }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    // Three tries, each after a skipped poll: each 409 sets the block again, and the block keeps the note mark.
    for (let i = 0; i < 3; i++) {
      await runner.poll();
      await runner.idle();
      await skipPoll(runner, () => (clock.now += POLL_MS));
    }
    expect(calls).toHaveLength(0);
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
    ]);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(logs).toEqual([`chat-reply m1: ${RUN_IS_RUNNING}. Run run1 resumes when it stops running.`]);
    // One note for the wakeup, not one for each poll.
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your message waits: ${RUN_IS_RUNNING}. The agent gets it when it stops running.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  // A note whose post fails is not marked, so the poll after the skip posts it.
  it("posts the note of a blocked chat reply on the poll after the skip when its post fails", async () => {
    const { fake, runner, calls, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "running" }));
    fake.runs.update.mockRejectedValue(new ApiRequestError(409, { error: RUN_IS_RUNNING }));
    fake.runs.addMessage.mockRejectedValueOnce(new Error("api down"));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    const note = ["run1", { text: `Your message waits: ${RUN_IS_RUNNING}. The agent gets it when it stops running.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }];
    for (let i = 0; i < 3; i++) {
      await runner.poll();
      await runner.idle();
      await skipPoll(runner, () => (clock.now += POLL_MS));
    }
    expect(calls).toHaveLength(0);
    expect(fake.runs.update).toHaveBeenCalledTimes(3);
    expect(fake.runs.addMessage.mock.calls).toEqual([note, note]);
    expect(logs.filter((l) => l.startsWith("note run1:"))).toHaveLength(1);
  });

  // The 409 gives the reason, not a second read of the watch: the turn can end between the two reads.
  it("logs the case of the run on a 409 for a running run, also when the watch shows it waiting", async () => {
    const { fake, runner, calls, logs } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "running" }));
    fake.watches.get.mockImplementation(async (id: string) => ({
      ...(await fakeClient().client.watches.get(id)),
      runs: [stored({ status: "waiting" })],
    }));
    fake.runs.update.mockRejectedValue(new ApiRequestError(409, { error: RUN_IS_RUNNING }));
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([`question-answered q1: ${RUN_IS_RUNNING}. Run run1 resumes when it stops running.`]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your answer waits: ${RUN_IS_RUNNING}. The agent gets it when it stops running.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  it("keeps a waiting run waiting after a chat turn while the answer to its question waits", async () => {
    // The user answered the question after the message: no question is open, and the answer
    // resumes the run after the chat turn.
    let turns = 0;
    const { fake, runner } = setup(async function* () {
      turns += 1;
      yield assistant([{ type: "text", text: turns === 1 ? "Noted." : "SQLite it is." }]);
      yield result();
    });
    // The draft of the run is not published. The answer gets its turn first, so the draft does not publish.
    fake.drafts.get.mockResolvedValue(draft());
    const pending = [wakeup({ reason: "chat-reply", refId: "m1" }), wakeup({ id: "w2" })];
    fake.wakeups.pending.mockImplementation(async () => [...pending]);
    fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "done" }));
    expect(fake.drafts.complete).not.toHaveBeenCalled();
    expect(pending.map((w) => w.id)).toEqual(["w2"]);

    await runner.poll();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenLastCalledWith("run1", { text: "SQLite it is.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("gives back a chat reply and resumes no run when the watch is done", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.watches.get.mockImplementationOnce(async (id: string) => watchWithRuns({ id, doneAt: "2026-10-23T11:00:00.000Z" }));
    fake.runs.update.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch is done" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
  });

  it("keeps a chat-reply wakeup pending while another run of the issue is active", async () => {
    const { fake, runner, calls, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
    const conflict = new ApiRequestError(409, { error: "issue WT-12 already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.includes("resumes when the other run ends"))).toHaveLength(1);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your message waits: ${conflict.message}. The agent gets it when the other run ends.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);

    // The other run ended: the poll after the skip resumes the run with the message.
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toContain("One more thing.");
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("gives a chat-reply wakeup back when a later run of the watch is active", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.watches.get.mockImplementationOnce(async (id: string) =>
      watchWithRuns({ id, runs: [run({ id: "run1", status: "done", sdkSessionId: "sdk-1" }), run({ id: "run2", status: "queued" })], messageWaits: true }),
    );
    const conflict = new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValueOnce(conflict);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
  });

  // The poll reads the running runs for the heartbeat check. While the run that blocks the wakeup is in them,
  // each change to running gets a 409, so the poll makes no call for the wakeup.
  it("skips a blocked wakeup with no call while the running run that blocks it is still running", async () => {
    const { fake, runner, calls, clock } = setup(ends);
    const other = run({ id: "run2", status: "running", lastHeartbeatAt: claimed.createdAt });
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ runs: [stored({ status: "done" }), other] }));
    fake.runs.list.mockResolvedValue([other]);
    const conflict = new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValueOnce(conflict);
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.idle();
    for (const mock of [fake.runs.get, fake.runs.update, fake.watches.get, fake.questions.list]) mock.mockClear();
    await runner.poll();
    await runner.idle();
    await runner.poll();
    await runner.idle();
    for (const mock of [fake.runs.get, fake.runs.update, fake.watches.get, fake.questions.list]) {
      expect(mock).not.toHaveBeenCalled();
    }

    // The other run stopped running: the poll after the skip resumes the run.
    fake.runs.list.mockResolvedValue([]);
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("keeps the wakeup of an answer pending when another run is active, and logs it once", async () => {
    const { fake, runner, calls, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "waiting" }));
    const conflict = new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.idle();
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.includes("resumes when the other run ends"))).toHaveLength(1);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your answer waits: ${conflict.message}. The agent gets it when the other run ends.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);

    // The other run ended: the poll after the skip resumes the run.
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("keeps the wakeup of a review answer pending when another run is active", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    const conflict = new ApiRequestError(409, { error: "issue WT-12 already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValueOnce(conflict);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your answer waits: ${conflict.message}. The agent gets it when the other run ends.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  // The user sent nothing for a restart wakeup, so the messages get no note. The log has the 409.
  it("logs a blocked restart wakeup and posts no note", async () => {
    const { fake, runner, calls, logs } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "interrupted" }));
    const conflict = new ApiRequestError(409, { error: "issue WT-12 already has a queued, running, waiting or interrupted run" });
    fake.runs.update.mockRejectedValue(conflict);
    fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(logs).toEqual([`runner-restarted run1: ${conflict.message}. Run run1 resumes when the other run ends.`]);
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
  });

  // A turn takes each pending answer of the run, so the answers get the 409 together, and one note.
  it("posts one note for a batch of blocked answers", async () => {
    const { fake, runner, calls, logs, clock } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "running" }));
    fake.runs.update.mockRejectedValue(new ApiRequestError(409, { error: RUN_IS_RUNNING }));
    fake.wakeups.pending.mockResolvedValue([
      wakeup({ id: "w1", refId: "q1" }),
      wakeup({ id: "w2", refId: "q2" }),
      wakeup({ id: "w3", refId: "q3" }),
    ]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(logs.filter((l) => l.includes(RUN_IS_RUNNING))).toHaveLength(3);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `Your answers wait: ${RUN_IS_RUNNING}. The agent gets them when it stops running.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);

    // A later poll gets the 409 again, and posts no note.
    await skipPoll(runner, () => (clock.now += POLL_MS));
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update.mock.calls.length).toBeGreaterThan(1);
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
  });

  it("acks the wakeup of an answer and resumes no run when the watch is done", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "waiting" }));
    fake.watches.get.mockImplementationOnce(async (id: string) => watchWithRuns({ id, doneAt: "2026-10-23T11:00:00.000Z" }));
    fake.runs.update.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch is done" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("keeps the chat-reply wakeup when the run cannot run again, so a later poll tries again", async () => {
    const { fake, runner, calls } = setup(ends);
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.runs.update.mockRejectedValueOnce(new ApiRequestError(500, { error: "boom" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
  });

  it("files an extraction to Linear in Backlog with no model call, links it and acks", async () => {
    const { fake, runner, calls, linear } = setup(ends);
    fake.extractions.get.mockResolvedValueOnce(extraction({ title: "Retry the sync", team: "NS" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(linear.createIssue).toHaveBeenCalledWith({
      id: "e1",
      team: "NS",
      title: "Retry the sync",
      description: "It stops after one error.",
      status: "Backlog",
    });
    expect(fake.extractions.link).toHaveBeenCalledWith("e1", { issue: "WT-200" });
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
    expect(fake.extractions.link.mock.invocationCallOrder[0]).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
  });

  it("files an extraction of the team in the Linear project of the settings", async () => {
    const { fake, runner, linear } = setup(
      async function* () {
        yield result();
      },
      60_000,
      {},
      { settings: fixedSettings("WT", { linearProject: "slug-p" }) },
    );
    linear.resolveProject.mockResolvedValue("project-p");
    fake.extractions.get.mockResolvedValueOnce(extraction({ team: "WT" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.resolveProject).toHaveBeenCalledWith("WT", "slug-p");
    expect(linear.createIssue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "e1", team: "WT", project: "project-p" }));
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  // Watch Tower team NS with Linear team DEV (WT-1077): the runner of NS files the extraction of NS to DEV, in the project
  // of DEV.
  it("files an extraction of the team to the Linear team of the settings, with its project", async () => {
    const { fake, runner, linear } = setup(
      async function* () {
        yield result();
      },
      60_000,
      {},
      { team: "NS", settings: fixedSettings("NS", { linearTeam: "DEV", linearProject: "slug-p" }) },
    );
    linear.resolveProject.mockResolvedValue("project-p");
    linear.createIssue.mockResolvedValueOnce("DEV-40");
    fake.extractions.get.mockResolvedValueOnce(extraction({ team: "NS" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.resolveProject).toHaveBeenCalledWith("DEV", "slug-p");
    expect(linear.createIssue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "e1", team: "DEV", project: "project-p" }));
    expect(fake.extractions.link).toHaveBeenCalledWith("e1", { issue: "DEV-40" });
  });

  it.each([
    ["scope", "Scoping"],
    ["dev", "Todo"],
  ] as const)("files an extraction with then %s to Linear in %s", async (then, status) => {
    const { fake, runner, calls, linear } = setup(ends);
    fake.extractions.get.mockResolvedValueOnce(extraction());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1", then })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(linear.createIssue).toHaveBeenCalledWith(expect.objectContaining({ id: "e1", status }));
    // The api starts the watch on the link. The runner starts no run.
    expect(fake.extractions.link).toHaveBeenCalledWith("e1", { issue: "WT-200" });
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  it("files an extraction while the run that recorded it runs", async () => {
    const gate = deferred();
    const { fake, runner, calls, linear } = setup(async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1"));
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    gate.resolve();
    await run;
  });

  it("only acks a filed extraction, and does not create a second issue", async () => {
    const { fake, runner, linear } = setup(ends);
    fake.extractions.get.mockResolvedValueOnce(extraction({ status: "filed", issue: "WT-200" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(fake.extractions.link).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  it("does not ack the wakeup when Linear fails, so the next poll tries again", async () => {
    const { fake, runner, linear } = setup(ends);
    linear.createIssue.mockRejectedValueOnce(new Error("Linear is down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(2);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  it("reports a lasting Linear error after the first try", async () => {
    const { fake, runner, linear } = setup(ends);
    linear.createIssue.mockRejectedValue(new LinearLastingError('Linear team WT has no status "Backlog".'));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(fake.extractions.fail).toHaveBeenCalledWith("e1", {
      wakeupId: "wk1",
      error: 'Linear team WT has no status "Backlog".',
    });
    // The API acks the wakeup when it ends the filing.
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    // A lasting error comes before Linear creates the issue: no last lookup.
    expect(linear.findIssue).not.toHaveBeenCalled();
  });

  it("reports the error when 10 minutes have passed since the first failed try, for each wakeup", async () => {
    const { fake, runner, linear, clock } = setup(
      async function* () {
        yield result();
      },
      60_000,
      { LINEAR_TOKEN: "lin_api_secret" },
    );
    linear.createIssue.mockRejectedValue(new Error("Linear is down for lin_api_secret"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    // The first try of wk2 is 5 minutes after the first try of wk1.
    fake.wakeups.pending.mockResolvedValue([
      wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" }),
      wakeup({ id: "wk2", reason: "file-extraction", refId: "e2" }),
    ]);
    for (const at of [5, 9, 9.99]) {
      clock.now = at * 60_000;
      await runner.poll();
      await runner.idle();
    }
    expect(linear.createIssue).toHaveBeenCalledTimes(7);
    expect(fake.extractions.fail).not.toHaveBeenCalled();
    clock.now = 10 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(linear.findIssue).toHaveBeenCalledWith("e1");
    expect(linear.findIssue).not.toHaveBeenCalledWith("e2");
    expect(fake.extractions.fail.mock.calls).toEqual([
      ["e1", { wakeupId: "wk1", error: expect.stringContaining("Linear is down") }],
    ]);
    expect(fake.extractions.fail.mock.calls[0]![1].error).not.toContain("lin_api_secret");
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
  });

  it("links the issue that Linear created on the last try, after the window, when the response was lost", async () => {
    const { fake, runner, linear, clock } = setup(ends);
    linear.createIssue.mockRejectedValueOnce(new Error("Linear is down"));
    // Linear creates the issue, and the response does not come back.
    linear.createIssue.mockImplementationOnce(async (input) => {
      linear.created.set(input.id, "WT-200");
      throw new Error("Linear could not create the issue: timeout");
    });
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    clock.now = 10 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(2);
    expect(linear.findIssue).toHaveBeenCalledWith("e1");
    expect(fake.extractions.link).toHaveBeenCalledWith("e1", { issue: "WT-200" });
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
    expect(fake.extractions.fail).not.toHaveBeenCalled();
  });

  it("reports the error after the window when the last lookup fails", async () => {
    const { fake, runner, linear, logs, clock } = setup(ends);
    linear.createIssue.mockRejectedValue(new Error("Linear is down"));
    linear.findIssue.mockRejectedValue(new Error("Linear could not look up the issue e1: timeout"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    clock.now = 10 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(logs).toContainEqual(expect.stringContaining("look up the issue of extraction e1"));
    expect(fake.extractions.fail).toHaveBeenCalledWith("e1", { wakeupId: "wk1", error: "Linear is down" });
    expect(fake.extractions.link).not.toHaveBeenCalled();
  });

  it("measures the time again from the next failure after a report that got 409", async () => {
    const { fake, runner, linear, clock } = setup(ends);
    linear.createIssue.mockRejectedValue(new Error("Linear is down"));
    fake.extractions.fail.mockRejectedValueOnce(new ApiRequestError(409, { error: "the filing of the wakeup already ended" }));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    clock.now = 10 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledTimes(1);
    // The runner forgot the first failure, so the next failure starts a new window.
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledTimes(1);
  });

  it("reports only the first line of a long error, with a maximum of 500 characters", async () => {
    const { fake, runner, linear } = setup(ends);
    const page = `<html><head><title>502 Bad Gateway</title>${"x".repeat(1000)}</head>\n${"<p>Bad Gateway</p>\n".repeat(250)}`;
    linear.createIssue.mockRejectedValue(new LinearLastingError(`Linear could not create the issue: ${page}`));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    const { error } = fake.extractions.fail.mock.calls[0]![1];
    expect(error).toMatch(/^Linear could not create the issue: <html><head><title>502 Bad Gateway<\/title>x+…$/);
    expect(error).toHaveLength(500);
  });

  it.each([
    [
      "\n  Linear could not create the issue: Bad Gateway\n<html><body>Bad Gateway</body></html>",
      "Linear could not create the issue: Bad Gateway",
    ],
    [" \n", "The filing failed with no error text."],
  ])("reports the first line that is not blank of the error %j", async (text, reported) => {
    const { fake, runner, linear } = setup(ends);
    linear.createIssue.mockRejectedValue(new LinearLastingError(text));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledWith("e1", { wakeupId: "wk1", error: reported });
  });

  it("tries the filing and the report again when the report fails", async () => {
    const { fake, runner, linear, logs } = setup(ends);
    linear.createIssue.mockRejectedValue(new LinearLastingError("Linear has no team WT."));
    fake.extractions.fail.mockRejectedValueOnce(new Error("the API is down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(logs).toContainEqual(expect.stringContaining("report the failed filing of extraction e1: Error: the API is down"));
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(2);
    expect(fake.extractions.fail).toHaveBeenCalledTimes(2);
  });

  it("measures the time again for a wakeup that was not pending at a poll", async () => {
    const { fake, runner, linear, clock } = setup(ends);
    linear.createIssue.mockRejectedValue(new Error("Linear is down"));
    // The API ends the filing, and the response does not come back.
    fake.extractions.fail.mockRejectedValueOnce(new Error("the API is down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    clock.now = 10 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledTimes(1);
    fake.wakeups.pending.mockResolvedValueOnce([]);
    await runner.poll();
    await runner.idle();
    // The wakeup comes back and fails: a new window starts, so no report.
    clock.now = 19 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(3);
    expect(fake.extractions.fail).toHaveBeenCalledTimes(1);
    clock.now = 29 * 60_000;
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledTimes(2);
  });

  it("keeps the failure time of a filing in progress when its wakeup is not pending at a poll", async () => {
    const { fake, runner, linear, clock } = setup(ends);
    linear.createIssue.mockRejectedValueOnce(new Error("Linear is down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    // The second try is slow. A poll in that time does not give the wakeup.
    let release!: () => void;
    linear.createIssue.mockImplementationOnce(
      () => new Promise((_, reject) => (release = () => reject(new Error("Linear is down")))),
    );
    clock.now = 10 * 60_000;
    await runner.poll();
    fake.wakeups.pending.mockResolvedValueOnce([]);
    await runner.poll();
    release();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledWith("e1", { wakeupId: "wk1", error: "Linear is down" });
  });

  it("makes one Linear issue when the link fails after Linear created the issue", async () => {
    const { fake, runner, linear } = setup(ends);
    fake.extractions.link.mockRejectedValueOnce(new Error("the API is down"));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(2);
    expect(linear.createIssue.mock.calls.map(([input]) => input.id)).toEqual(["e1", "e1"]);
    expect([...linear.created.values()]).toEqual(["WT-200"]);
    expect(fake.extractions.link.mock.calls).toEqual([
      ["e1", { issue: "WT-200" }],
      ["e1", { issue: "WT-200" }],
    ]);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  it("files one extraction once when two polls see its wakeup", async () => {
    const gate = deferred();
    const { fake, runner, linear } = setup(ends);
    linear.createIssue.mockImplementationOnce(async () => {
      await gate.promise;
      return "WT-200";
    });
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.poll();
    gate.resolve();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
  });

});
