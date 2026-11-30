import { describe, expect, it } from "vitest";
import { ApiRequestError, RUN_IS_RUNNING } from "@watchtower/contract";
import { LinearLastingError, LinearWorkspaceError } from "../../src/linear.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import { draft, init, issue, message, result, wakeup } from "../fakes.ts";
import { POLL_MS, skipPoll, stored, setup } from "../runner-harness.ts";

// A resume reads the live issue of a scoping run on an issue, a dev, handoff, merge or answer run before the change to
// running (WT-674, WT-717).
describe("a resume on a closed issue", () => {
  const CUT_REASONS = new Set(["runner-restarted", "usage-limit", "drained"]);
  const kinds = [
    { kind: "scoping" as const, name: "scoping", over: {} },
    { kind: "dev" as const, name: "dev", over: { branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" } },
  ];
  const answerReasons = ["question-answered", "review-answered", "review-disputed", "runner-restarted", "usage-limit", "drained"] as const;
  const refOf = (reason: string) => (reason === "chat-reply" ? "m1" : reason === "question-answered" ? "q1" : "run1");
  const closedAt = "2026-11-01T09:00:00.000Z";
  // Done and Canceled are closed by their status. Released is closed only by its closedAt.
  const closed = [
    { status: "Done", closedAt },
    { status: "Canceled", closedAt },
    { status: "Released", closedAt },
  ];
  const open = { status: "In Progress", closedAt: null };

  function resumeSetup(kind: (typeof kinds)[number], reason: string, found: Parameters<typeof issue>[0]) {
    const s = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    // The draft of the scoping run is open, so a turn would call autoPublish().
    s.fake.drafts.get.mockResolvedValue(draft({ completedAt: null }));
    s.linear.getIssue.mockResolvedValue(issue(found));
    const runStatus = CUT_REASONS.has(reason) ? "interrupted" : "done";
    s.fake.runs.get.mockResolvedValue(stored({ kind: kind.kind, status: runStatus, error: "boom", ...kind.over }));
    s.fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: reason as never, refId: refOf(reason) })]);
    return s;
  }

  describe.each(kinds)("a $name run", (kind) => {
    it.each(["chat-reply", ...answerReasons])("starts the turn of a %s wakeup on an open issue", async (reason) => {
      const { fake, runner, calls, linear } = resumeSetup(kind, reason, open);
      await runner.poll();
      await runner.idle();
      expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
      expect(calls).toHaveLength(1);
      expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w1" }));
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    });

    // The ack has refused true: the api gives the message back when a later run of the watch can still read it, else
    // it withdraws the message (WT-701). The runner reads no watch for it.
    it.each(closed)("gives no turn to a chat-reply wakeup on a $status issue, keeps the run, acks it as refused and notes", async (found) => {
      const { fake, runner, calls } = resumeSetup(kind, "chat-reply", found);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      expect(fake.watches.get).not.toHaveBeenCalled();
      expect(fake.runs.addMessage).toHaveBeenCalledWith(
        "run1",
        { text: `Your message did not reach the agent: WT-12 is ${found.status} in Linear.`, note: true },
        { timeoutMs: POST_TIMEOUT_MS },
      );
      expect(fake.drafts.complete).not.toHaveBeenCalled();
    });

    it.each(answerReasons.flatMap((reason) => closed.map((found) => [reason, found.status, found] as const)))(
      "gives no turn to a %s wakeup on a %s issue, fails the run and closes its open questions, then acks",
      async (reason, status, found) => {
        const { fake, runner, calls } = resumeSetup(kind, reason, found);
        await runner.poll();
        await runner.idle();
        expect(calls).toHaveLength(0);
        expect(fake.runs.update.mock.calls).toEqual([
          [
            "run1",
            {
              status: "failed",
              error: `WT-12 is ${status}. A ${kind.name} run needs an open issue.`,
              closeQuestions: `WT-12 is ${status} in Linear. No run reads this answer.`,
            },
          ],
        ]);
        expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
        expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        expect(fake.drafts.complete).not.toHaveBeenCalled();
      },
    );

    // A restart turn reads the open questions of the run before its turn. The refusal comes before that read: the
    // failed update sends closeQuestions, and the API closes each open question of the run with it (WT-704).
    it("fails the run with closeQuestions before it reads the questions of the run", async () => {
      const { fake, runner, calls } = resumeSetup(kind, "runner-restarted", closed[0]!);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).toHaveBeenCalledExactlyOnceWith("run1", {
        status: "failed",
        error: `WT-12 is Done. A ${kind.name} run needs an open issue.`,
        closeQuestions: "WT-12 is Done in Linear. No run reads this answer.",
      });
      expect(fake.questions.list).not.toHaveBeenCalled();
    });

    // The poll gives both answers to one resume. The update comes before the first ack.
    it("fails the run, then acks each answer of a refused batch", async () => {
      const { fake, runner, calls } = resumeSetup(kind, "question-answered", closed[0]!);
      const batch = [wakeup({ id: "w1", refId: "q1" }), wakeup({ id: "w2", refId: "q2" })];
      fake.wakeups.pending.mockReset();
      fake.wakeups.pending.mockResolvedValue(batch);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).toHaveBeenCalledExactlyOnceWith("run1", expect.objectContaining({ status: "failed" }));
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1"], ["w2"]]);
      expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    });

    // A run that is running with no read of an earlier try: a turn of another wakeup, or a first turn that the claim
    // started. The resume does not fail the live run and does not ack the wakeup: the agent gets it after the turn,
    // or a later resume refuses it.
    it.each(["chat-reply", "question-answered", "review-answered", "review-disputed"])(
      "writes nothing and acks nothing for a %s wakeup on a closed issue while the run is running",
      async (reason) => {
        const { fake, runner, calls, logs } = resumeSetup(kind, reason, closed[0]!);
        fake.runs.get.mockResolvedValue(stored({ kind: kind.kind, status: "running", ...kind.over }));
        await runner.poll();
        await runner.idle();
        expect(calls).toHaveLength(0);
        expect(fake.runs.update).not.toHaveBeenCalled();
        expect(fake.wakeups.ack).not.toHaveBeenCalled();
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        expect(logs).toContain(
          `${reason} ${refOf(reason)}: WT-12 is Done, and run run1 is running. The runner reads the issue again when it stops running.`,
        );
      },
    );

    it.each(["chat-reply", ...answerReasons])("keeps a %s wakeup with no turn and no ack when the read of Linear fails", async (reason) => {
      const { fake, runner, calls, linear, logs, clock } = resumeSetup(kind, reason, closed[0]!);
      linear.getIssue.mockRejectedValue(new Error("Linear is down"));
      const again = () => fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: reason as never, refId: refOf(reason) })]);
      // Two tries whose read fails, with a skipped poll between them, log one line for the wakeup.
      for (let i = 0; i < 2; i++) {
        if (i > 0) {
          again();
          await skipPoll(runner, () => (clock.now += POLL_MS));
          again();
        }
        await runner.poll();
        await runner.idle();
      }
      expect(linear.getIssue).toHaveBeenCalledTimes(2);
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.includes("resume run1: read WT-12 in Linear: Linear is down."))).toHaveLength(1);
      // The poll after the skip tries the wakeup again, and Linear answers.
      linear.getIssue.mockResolvedValue(issue(open));
      again();
      await skipPoll(runner, () => (clock.now += POLL_MS));
      again();
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(1);
    });

    // The log line goes on after the message of the error, so the line drops the sentence mark at its end.
    it("logs a failed read of the issue with no period at the end of the message", async () => {
      const { runner, linear, logs } = resumeSetup(kind, "chat-reply", open);
      linear.getIssue.mockRejectedValue(new Error("Linear could not get WT-12: Service unavailable."));
      await runner.poll();
      await runner.idle();
      expect(logs).toContain(
        "resume run1: read WT-12 in Linear: Linear could not get WT-12: Service unavailable. A later poll tries chat-reply m1 again.",
      );
      expect(logs.filter((l) => l.includes(".."))).toHaveLength(0);
    });

    // A bad token or a usage limit is a fault of the whole runner, not of the issue. After a restart of the runner, the
    // wakeup waits for a new token or a new plan, and the run does not fail (WT-702).
    it.each([
      ["a bad token", "Linear could not get WT-12: Authentication required, not authenticated"],
      ["a usage limit", "Linear could not get WT-12: Usage limit exceeded"],
    ])("keeps a runner-restarted wakeup with no turn and no ack on %s", async (_name, text) => {
      const { fake, runner, calls, linear, logs, clock } = resumeSetup(kind, "runner-restarted", open);
      linear.getIssue.mockRejectedValue(new LinearWorkspaceError(text));
      const again = () => fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      for (let i = 0; i < 2; i++) {
        if (i > 0) {
          again();
          await skipPoll(runner, () => (clock.now += POLL_MS));
          again();
        }
        await runner.poll();
        await runner.idle();
      }
      expect(linear.getIssue).toHaveBeenCalledTimes(2);
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.includes(`resume run1: read WT-12 in Linear: ${text}.`))).toHaveLength(1);
    });

    // Linear purged the issue from the trash, moved it to a private team, or the token cannot read it any more. A retry
    // does not fix the read, so the runner refuses the wakeup, as for a closed issue (WT-702).
    const gone = "Linear could not get WT-12: Entity not found: Issue";

    it.each(["chat-reply", "question-answered", "review-answered", "review-disputed"])(
      "writes nothing and acks nothing for a %s wakeup on an issue that the runner cannot read while the run is running",
      async (reason) => {
        const { fake, runner, calls, linear, logs } = resumeSetup(kind, reason, open);
        linear.getIssue.mockRejectedValue(new LinearLastingError(gone));
        fake.runs.get.mockResolvedValue(stored({ kind: kind.kind, status: "running", ...kind.over }));
        await runner.poll();
        await runner.idle();
        expect(calls).toHaveLength(0);
        expect(fake.runs.update).not.toHaveBeenCalled();
        expect(fake.wakeups.ack).not.toHaveBeenCalled();
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        expect(logs).toContain(
          `${reason} ${refOf(reason)}: ${gone}, and run run1 is running. The runner reads the issue again when it stops running.`,
        );
      },
    );

    // The log line goes on after the message of the error, so the line drops the period at its end.
    it("logs the message of the error with no period at its end while the run is running", async () => {
      const { fake, runner, linear, logs } = resumeSetup(kind, "chat-reply", open);
      linear.getIssue.mockRejectedValue(new LinearLastingError(`${gone} - Could not find referenced Issue.`));
      fake.runs.get.mockResolvedValue(stored({ kind: kind.kind, status: "running", ...kind.over }));
      await runner.poll();
      await runner.idle();
      expect(logs).toContain(
        `chat-reply ${refOf("chat-reply")}: ${gone} - Could not find referenced Issue, and run run1 is running. The runner reads the issue again when it stops running.`,
      );
      expect(logs.filter((l) => l.includes(".,"))).toHaveLength(0);
    });

    // No run starts on an issue that the runner cannot read, so the ack is refused, as on a closed issue (WT-701).
    it("gives no turn to a chat-reply wakeup on an issue that the runner cannot read, keeps the run, acks it as refused and notes", async () => {
      const { fake, runner, calls, linear } = resumeSetup(kind, "chat-reply", open);
      linear.getIssue.mockRejectedValue(new LinearLastingError(gone));
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      expect(fake.runs.addMessage).toHaveBeenCalledWith(
        "run1",
        { text: `Your message did not reach the agent: ${gone}`, note: true },
        { timeoutMs: POST_TIMEOUT_MS },
      );
      expect(fake.drafts.complete).not.toHaveBeenCalled();
    });

    // The message of the error ends the sentence with a period when it has none.
    it.each(
      answerReasons.flatMap((reason) => [
        [reason, gone, `${gone}.`] as const,
        [reason, `${gone} - Could not find referenced Issue.`, `${gone} - Could not find referenced Issue.`] as const,
      ]),
    )("gives no turn to a %s wakeup on an issue that the runner cannot read (%s), fails the run, then acks", async (reason, text, sentence) => {
      const { fake, runner, calls, linear } = resumeSetup(kind, reason, open);
      linear.getIssue.mockRejectedValue(new LinearLastingError(text));
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update.mock.calls).toEqual([
        [
          "run1",
          {
            status: "failed",
            error: `${sentence} A ${kind.name} run needs an issue that the runner can read.`,
            closeQuestions: `${sentence} No run reads this answer.`,
          },
        ],
      ]);
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
      expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
      expect(fake.runs.addMessage).not.toHaveBeenCalled();
      expect(fake.drafts.complete).not.toHaveBeenCalled();
    });

    it("fails the run, then acks each answer of a batch on an issue that the runner cannot read", async () => {
      const { fake, runner, calls, linear } = resumeSetup(kind, "question-answered", open);
      linear.getIssue.mockRejectedValue(new LinearLastingError(gone));
      fake.wakeups.pending.mockReset();
      fake.wakeups.pending.mockResolvedValue([wakeup({ id: "w1", refId: "q1" }), wakeup({ id: "w2", refId: "q2" })]);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).toHaveBeenCalledExactlyOnceWith("run1", expect.objectContaining({ status: "failed" }));
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1"], ["w2"]]);
      expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    });

    // A read that succeeds ends the log mark of the wakeup, and so does a poll that has no such wakeup.
    it("logs a failed read of the issue again after a read that succeeds", async () => {
      const { fake, runner, calls, linear, logs, clock } = resumeSetup(kind, "chat-reply", open);
      const read = (l: string) => l.includes("resume run1: read WT-12 in Linear: Linear is down.");
      const poll = async (pending: ReturnType<typeof wakeup>[]) => {
        fake.wakeups.pending.mockResolvedValueOnce(pending);
        await runner.poll();
        await runner.idle();
      };
      // The read succeeds, and the 409 keeps the wakeup pending.
      fake.runs.update.mockRejectedValue(new ApiRequestError(409, { error: RUN_IS_RUNNING }));
      linear.getIssue
        .mockRejectedValueOnce(new Error("Linear is down"))
        .mockResolvedValueOnce(issue(open))
        .mockRejectedValueOnce(new Error("Linear is down"))
        .mockRejectedValueOnce(new Error("Linear is down"));
      await runner.poll();
      await runner.idle();
      expect(logs.filter(read)).toHaveLength(1);
      // Each try starts no turn, so the poll after it skips the wakeup.
      const skipped = () => {
        fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
        return skipPoll(runner, () => (clock.now += POLL_MS));
      };
      await skipped();
      await poll([wakeup({ reason: "chat-reply", refId: "m1" })]);
      expect(fake.runs.update).toHaveBeenCalledTimes(1);
      expect(logs.filter(read)).toHaveLength(1);
      await skipped();
      await poll([wakeup({ reason: "chat-reply", refId: "m1" })]);
      expect(logs.filter(read)).toHaveLength(2);
      // The wakeup is not pending for one poll, then comes back.
      await poll([]);
      await poll([wakeup({ reason: "chat-reply", refId: "m1" })]);
      expect(linear.getIssue).toHaveBeenCalledTimes(4);
      expect(logs.filter(read)).toHaveLength(3);
      expect(calls).toHaveLength(0);
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
    });
  });

  // A handoff, merge or answer run reads the live issue at each resume too (WT-717). Its error names its kind.
  const prKinds = [
    { kind: "handoff" as const, over: { branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" } },
    { kind: "merge" as const, over: { branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" } },
    { kind: "answer" as const, over: { branch: "greg/wt-12-store-the-runs", worktree: "/wt/WT-12" } },
  ];

  it.each(prKinds.flatMap((k) => closed.map((found) => [k.kind, found.status, k, found] as const)))(
    "gives no turn to an interrupted %s run on a %s issue, fails the run, then acks",
    async (kind, status, k, found) => {
      const { fake, runner, calls, linear } = setup(async function* () {
        yield init("sdk-1");
        yield result();
      });
      linear.getIssue.mockResolvedValue(issue(found));
      fake.runs.get.mockResolvedValue(stored({ kind: k.kind, status: "interrupted", ...k.over }));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
      expect(calls).toHaveLength(0);
      expect(fake.runs.update.mock.calls).toEqual([
        [
          "run1",
          {
            status: "failed",
            error: `WT-12 is ${status}. A ${kind} run needs an open issue.`,
            closeQuestions: `WT-12 is ${status} in Linear. No run reads this answer.`,
          },
        ],
      ]);
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
      expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
      expect(fake.runs.addMessage).not.toHaveBeenCalled();
    },
  );

  // The ack has refused true, and the api decides where the message goes (WT-701).
  it.each(prKinds.flatMap((k) => closed.map((found) => [k.kind, found.status, k, found] as const)))(
    "gives no turn to a chat-reply wakeup on a waiting %s run on a %s issue, keeps the run, acks it as refused and notes",
    async (_kind, status, k, found) => {
      const { fake, runner, calls, linear } = setup(async function* () {
        yield init("sdk-1");
        yield result();
      });
      linear.getIssue.mockResolvedValue(issue(found));
      fake.runs.get.mockResolvedValue(stored({ kind: k.kind, status: "waiting", ...k.over }));
      fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      expect(fake.runs.addMessage).toHaveBeenCalledWith(
        "run1",
        { text: `Your message did not reach the agent: WT-12 is ${status} in Linear.`, note: true },
        { timeoutMs: POST_TIMEOUT_MS },
      );
    },
  );

  // A lasting error of the read refuses the wakeup of a handoff, merge or answer run as for a closed issue (WT-702).
  it.each(prKinds)(
    "gives no turn to an interrupted $kind run on an issue that the runner cannot read, fails the run, then acks",
    async (k) => {
      const { fake, runner, calls, linear } = setup(async function* () {
        yield init("sdk-1");
        yield result();
      });
      const gone = "Linear could not get WT-12: Entity not found: Issue";
      linear.getIssue.mockRejectedValue(new LinearLastingError(gone));
      fake.runs.get.mockResolvedValue(stored({ kind: k.kind, status: "interrupted", ...k.over }));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
      expect(calls).toHaveLength(0);
      expect(fake.runs.update.mock.calls).toEqual([
        [
          "run1",
          {
            status: "failed",
            error: `${gone}. A ${k.kind} run needs an issue that the runner can read.`,
            closeQuestions: `${gone}. No run reads this answer.`,
          },
        ],
      ]);
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
      expect(fake.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    },
  );

  // Another error of the read keeps the wakeup of a handoff, merge or answer run: a later poll tries it again.
  it.each(prKinds)("keeps a runner-restarted wakeup of an interrupted $kind run with no turn and no ack when the read fails", async (k) => {
    const { fake, runner, calls, linear } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    linear.getIssue.mockRejectedValue(new Error("Linear could not get WT-12: Service unavailable"));
    fake.runs.get.mockResolvedValue(stored({ kind: k.kind, status: "interrupted", ...k.over }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(calls).toHaveLength(0);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
  });

  // The change to running shows that the check let the run pass. A handoff, merge or answer run needs more fakes
  // for its turn.
  it.each(prKinds)("reads the open issue of a $kind run and resumes it", async (k) => {
    const { fake, runner, linear } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    linear.getIssue.mockResolvedValue(issue(open));
    fake.runs.get.mockResolvedValue(stored({ kind: k.kind, status: "done", ...k.over }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
  });

  it.each([
    ["a check run", { kind: "check" as const }],
    ["a chat run", { kind: "chat" as const }],
  ])("does not read the issue for %s", async (_name, over) => {
    const { fake, runner, linear, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    linear.getIssue.mockResolvedValue(issue({ status: "Done", closedAt }));
    fake.runs.get.mockResolvedValue(stored({ ...over, status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.chats.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
    expect(calls).toHaveLength(1);
    expect(linear.getIssue).not.toHaveBeenCalled();
  });
});
