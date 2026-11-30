import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, RUN_IS_RUNNING } from "@watchtower/contract";
import { STOP_ACK_TIMEOUT_MS, STOP_JOBS_TIMEOUT_MS } from "../../src/runner.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import { deferred, draft, init, message, question, result, settled, wakeup, type Script } from "../fakes.ts";
import { claimed, stored, setup } from "../runner-harness.ts";

// The agent asked more than one question in one turn. A fake API holds the questions and the
// wakeups of run1. The answers wait until the run has no open question, and then go to one turn.
describe("answers to more than one question", () => {
  const asked = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      question({
        id: `q${i + 1}`,
        question: `Question ${i + 1}?`,
        status: "open",
        answer: null,
        createdAt: `2026-10-23T10:00:0${i}.000Z`,
      }),
    );

  function api(
    over: Parameters<typeof stored>[0] = {},
    questions = asked(3),
    script: Script = async function* () {
      yield init("sdk-1");
      yield result();
    },
  ) {
    const t = setup(script);
    const { fake } = t;
    const runs = new Map([["run1", stored(over)]]);
    const current = (id: string) => runs.get(id) ?? stored({ id });
    const pending: ReturnType<typeof wakeup>[] = [];
    fake.runs.get.mockImplementation(async (id: string) => current(id));
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      const change = input as Partial<ReturnType<typeof stored>>;
      if (change.status === "running" && current(id).status === "running") {
        throw new ApiRequestError(409, { error: RUN_IS_RUNNING });
      }
      const next = { ...current(id), ...change };
      runs.set(id, next);
      return next;
    });
    // The order of the API: new first, and the later write first when the times are the same.
    fake.questions.list.mockImplementation(async (params) =>
      questions.filter((q) => q.runId === params?.runId && (!params?.status || q.status === params.status)).reverse(),
    );
    fake.questions.get.mockImplementation(async (id: string) => questions.find((q) => q.id === id)!);
    fake.wakeups.pending.mockImplementation(async () => [...pending]);
    // The API ignores the ack of a wakeup that is not pending.
    fake.wakeups.ack.mockImplementation(async (id: string) => {
      const i = pending.findIndex((w) => w.id === id);
      return i >= 0 ? pending.splice(i, 1)[0]! : wakeup({ id });
    });
    // The user answers a question: the API closes it and makes its wakeup.
    const answer = (id: string, optionKey = "a", text = "") => {
      const i = questions.findIndex((q) => q.id === id);
      questions[i] = { ...questions[i]!, status: "answered", answer: { optionKey, text, answeredBy: "greg", answeredAt: claimed.createdAt, via: null } };
      pending.push(wakeup({ id: `w-${id}`, runId: questions[i]!.runId, refId: id }));
    };
    const poll = async () => {
      await t.runner.poll();
      await t.runner.idle();
    };
    return { ...t, pending, answer, poll, run: () => current("run1"), questions };
  }

  it("starts no turn on an answer while the run has another open question, and logs it once", async () => {
    const { calls, pending, answer, poll, logs, fake } = api();
    answer("q1");
    await poll();
    await poll();
    expect(calls).toHaveLength(0);
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(logs).toEqual(["question-answered q1: run run1 has an open question. It resumes with all the answers."]);
  });

  it("starts no turn on an answer when the read of the open questions fails", async () => {
    const { calls, pending, answer, poll, logs, fake } = api({}, asked(1));
    answer("q1");
    fake.questions.list.mockRejectedValueOnce(new Error("api is down"));
    await poll();
    expect(calls).toHaveLength(0);
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
    expect(logs).toEqual(["read the open questions of run run1: Error: api is down"]);
    await poll();
    expect(calls).toHaveLength(1);
  });

  it("starts one turn with each pending answer when the run has no open question, and acks and logs each", async () => {
    const { calls, pending, answer, poll, linear, fake } = api({}, asked(2));
    // The user answers the second question first.
    answer("q2", "b", "Scale later.");
    answer("q1", "a");
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
    expect(calls[0]!.prompt).toBe(
      [
        "Your questions have answers. Continue the work.",
        "",
        "Question: Question 1?",
        "Chosen option: a (SQLite)",
        "",
        "Question: Question 2?",
        "Chosen option: b (Postgres)",
        "Answer text: Scale later.",
      ].join("\n"),
    );
    expect(pending).toEqual([]);
    // The change to running carries the batch of the turn, for the input of the exchange.
    expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w-q2", wakeupIds: ["w-q2", "w-q1"] }));
    expect(fake.wakeups.ack.mock.calls.map(([id]) => id).sort()).toEqual(["w-q1", "w-q2"]);
    expect(linear.comment.mock.calls.map(([, body]) => body.split("\n")[0]).sort()).toEqual([
      "**Answered:** Question 1?",
      "**Answered:** Question 2?",
    ]);
    await poll();
    expect(calls).toHaveLength(1);
    expect(linear.comment).toHaveBeenCalledTimes(2);
  });

  it("starts one turn after the third of three answers", async () => {
    const { calls, answer, poll, run } = api();
    answer("q1");
    await poll();
    answer("q2");
    await poll();
    expect(calls).toHaveLength(0);
    answer("q3");
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt.match(/^Question: /gm)).toHaveLength(3);
    expect(run().status).toBe("done");
  });

  it("resumes a pending runner-restarted wakeup first, and tells the agent that a question is open", async () => {
    const { calls, pending, answer, poll } = api({ status: "interrupted" });
    answer("q1");
    pending.unshift(wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" }));
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
    expect(calls[0]!.prompt).toContain("Your question to the user is still open.");
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
  });

  it("gives a chat reply a chat turn while a question is open, and the run stays waiting", async () => {
    const { calls, pending, answer, poll, fake, run } = api();
    answer("q1");
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why do you wait?" })]);
    pending.push(wakeup({ id: "wm", reason: "chat-reply", refId: "m1" }));
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("Why do you wait?");
    expect(calls[0]!.prompt).toContain("Your question to the user is still open.");
    expect(run().status).toBe("waiting");
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
  });

  it("starts no turn when the change to running of the batch gets 409, and keeps each wakeup pending", async () => {
    const { calls, pending, answer, poll, logs, fake } = api({ status: "running" }, asked(2));
    answer("q1");
    answer("q2");
    await poll();
    await poll();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    expect(pending.map((w) => w.id)).toEqual(["w-q1", "w-q2"]);
    expect(logs).toEqual([
      `question-answered q1: ${RUN_IS_RUNNING}. Run run1 resumes when it stops running.`,
      `question-answered q2: ${RUN_IS_RUNNING}. Run run1 resumes when it stops running.`,
    ]);
  });

  it("starts one turn with each answer when the ack of one wakeup fails, and a later poll acks it with no turn", async () => {
    const { calls, pending, answer, poll, fake, run, logs } = api({}, asked(2));
    const ack = fake.wakeups.ack.getMockImplementation()!;
    let failed = false;
    fake.wakeups.ack.mockImplementation(async (id: string, ...rest) => {
      if (id === "w-q2" && !failed) {
        failed = true;
        throw new Error("api is down");
      }
      return ack(id, ...rest);
    });
    answer("q1");
    answer("q2");
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("Question: Question 1?");
    expect(calls[0]!.prompt).toContain("Question: Question 2?");
    expect(run().status).toBe("done");
    expect(pending.map((w) => w.id)).toEqual(["w-q2"]);
    expect(logs).toEqual(["ack question-answered q2: Error: api is down. A later poll or the stop acks it."]);
    await poll();
    expect(calls).toHaveLength(1);
    expect(pending).toEqual([]);
  });

  it("acks at the stop a delivered answer whose ack failed at the start of its turn, before the exit", async () => {
    const { calls, pending, answer, poll, fake, runner } = api({}, asked(1));
    const ack = fake.wakeups.ack.getMockImplementation()!;
    fake.wakeups.ack.mockImplementationOnce(async () => {
      throw new Error("api is down");
    });
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
    fake.wakeups.ack.mockImplementation(ack);
    await runner.stop();
    expect(fake.wakeups.ack).toHaveBeenLastCalledWith("w-q1", undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
    expect(pending).toEqual([]);
  });

  it("logs a delivered answer whose ack fails again at the stop, and exits", async () => {
    const { calls, pending, answer, poll, fake, runner, logs } = api({}, asked(1));
    fake.wakeups.ack.mockRejectedValue(new Error("api is down"));
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    await runner.stop();
    expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
    expect(logs).toEqual([
      "ack question-answered q1: Error: api is down. A later poll or the stop acks it.",
      "ack question-answered q1: Error: api is down",
    ]);
  });

  it("acks a delivered answer once and logs it once when stop runs twice", async () => {
    const { calls, pending, answer, poll, fake, runner, logs } = api({}, asked(1));
    fake.wakeups.ack.mockRejectedValue(new Error("api is down"));
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    // A SIGTERM runs stop() from the signal handler and from serveUntilStop.
    await runner.stop();
    await runner.stop();
    // A poll after the stop leaves the ack to the stop.
    await runner.poll();
    expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
    expect(pending.map((w) => w.id)).toEqual(["w-q1"]);
    expect(logs).toEqual([
      "ack question-answered q1: Error: api is down. A later poll or the stop acks it.",
      "ack question-answered q1: Error: api is down",
    ]);
  });

  it.each([
    ["fails", ["ack question-answered q1: Error: api is down"], ["w-q1"]],
    ["ends", [], []],
  ])(
    "sends no second ack at the stop for a delivered answer whose ack of a poll is in flight, and the ack %s",
    async (end, ackLogs, left) => {
      const { calls, pending, answer, poll, fake, runner, logs } = api({}, asked(1));
      const ack = fake.wakeups.ack.getMockImplementation()!;
      fake.wakeups.ack.mockImplementationOnce(async () => {
        throw new Error("api is down");
      });
      answer("q1");
      await poll();
      expect(calls).toHaveLength(1);
      const gate = deferred();
      fake.wakeups.ack.mockImplementationOnce(async (id: string, ...rest) => {
        await gate.promise;
        if (end === "fails") throw new Error("api is down");
        return ack(id, ...rest);
      });
      fake.wakeups.ack.mockRejectedValue(new Error("a second ack"));
      const polled = runner.poll();
      await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledTimes(2));
      // The stop starts while the ack of the poll waits.
      const stopped = runner.stop();
      gate.resolve();
      await Promise.all([polled, stopped]);
      expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
      expect(pending.map((w) => w.id)).toEqual(left);
      expect(logs).toEqual(["ack question-answered q1: Error: api is down. A later poll or the stop acks it.", ...ackLogs]);
    },
  );

  it("waits for the ack of the stop past the bound of the background jobs, and the jobs do not wait more", async () => {
    const { calls, answer, poll, fake, runner, logs } = api({}, asked(1));
    fake.wakeups.ack.mockImplementationOnce(async () => {
      throw new Error("api is down");
    });
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    // The merged check of the pr flow hangs on the api.
    fake.inProgress.list.mockImplementation(() => new Promise(() => {}));
    void runner.checkMergedPrs();
    await vi.waitFor(() => expect(fake.inProgress.list).toHaveBeenCalled());
    const acked = deferred();
    fake.wakeups.ack.mockImplementation(async (id: string) => {
      await acked.promise;
      return wakeup({ id });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ended = false;
      const stopped = runner.stop().then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(STOP_JOBS_TIMEOUT_MS);
      expect(logs).toContain(`stop: jobs still running after 5000 ms: pr flow`);
      expect(ended).toBe(false);
      acked.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await stopped;
      expect(fake.wakeups.ack).toHaveBeenLastCalledWith("w-q1", undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits STOP_ACK_TIMEOUT_MS at most at the stop for the ack of a poll that does not answer", async () => {
    const { calls, answer, poll, fake, runner } = api({}, asked(1));
    fake.wakeups.ack.mockImplementationOnce(async () => {
      throw new Error("api is down");
    });
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The api does not answer: only the timeout of the client ends the ack.
      fake.wakeups.ack.mockImplementation(
        (_id: string, _input?: unknown, options?: { timeoutMs: number }) =>
          new Promise((_, reject) => {
            if (options) setTimeout(() => reject(new ApiTimeoutError(options.timeoutMs)), options.timeoutMs);
          }),
      );
      void runner.poll();
      // vi.waitFor moves the fake clock. The clock stays at the start of the ack until the stop.
      for (let i = 0; i < 20 && fake.wakeups.ack.mock.calls.length < 2; i++) await settled();
      expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
      expect(fake.wakeups.ack).toHaveBeenLastCalledWith("w-q1", undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
      let ended = false;
      const stopped = runner.stop().then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(STOP_ACK_TIMEOUT_MS - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stopped;
      // The stop joined the ack of the poll and sent no second ack.
      expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts no turn when the stop comes while the poll reads the open questions", async () => {
    const { calls, answer, fake, runner } = api({}, asked(1));
    answer("q1");
    const gate = deferred();
    const list = fake.questions.list.getMockImplementation()!;
    fake.questions.list.mockImplementationOnce((params) => gate.promise.then(() => list(params)));
    const polled = runner.poll();
    await vi.waitFor(() => expect(fake.questions.list).toHaveBeenCalled());
    await runner.stop();
    // The run has no open question now, so only the stop holds the turn.
    gate.resolve();
    await polled;
    await settled();
    expect(calls).toHaveLength(0);
    expect(fake.runs.get).not.toHaveBeenCalled();
  });

  it("sends no replies when the stop comes while the poll acks a delivered wakeup", async () => {
    const { calls, answer, poll, pending, fake, runner } = api({}, asked(1));
    fake.wakeups.ack.mockImplementationOnce(async () => {
      throw new Error("api is down");
    });
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    // The ack of the next poll waits. The send-replies wakeup comes after it in the loop.
    const gate = deferred();
    const ack = fake.wakeups.ack.getMockImplementation()!;
    fake.wakeups.ack.mockImplementationOnce((...args) => gate.promise.then(() => ack(...args)));
    pending.push(wakeup({ id: "w-replies", reason: "send-replies", runId: "run2", refId: "rr1" }));
    const polled = runner.poll();
    await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledTimes(2));
    // The stop joins the ack in flight, so it ends after the ack.
    const stopping = runner.stop();
    gate.resolve();
    await Promise.all([stopping, polled]);
    await settled();
    expect(fake.runs.get.mock.calls.filter(([id]) => id === "run2")).toEqual([]);
    expect(fake.watches.replyRounds).not.toHaveBeenCalled();
  });

  it("acks after the turns end an answer whose ack fails while the stop cuts its turn", async () => {
    const { pending, answer, fake, runner } = api({}, asked(1));
    const ack = fake.wakeups.ack.getMockImplementation()!;
    const gate = deferred();
    fake.wakeups.ack.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error("api is down");
    });
    answer("q1");
    await runner.poll();
    await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledTimes(1));
    fake.wakeups.ack.mockImplementation(ack);
    // The stop starts while the ack of the turn waits: delivered is empty at the first acks of the stop.
    const stopped = runner.stop();
    gate.resolve();
    await stopped;
    expect(fake.wakeups.ack).toHaveBeenCalledTimes(2);
    expect(fake.wakeups.ack).toHaveBeenLastCalledWith("w-q1", undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
    expect(pending).toEqual([]);
  });

  it("gives the turn of a later answer no answer of an earlier turn whose ack fails again, and logs that answer once", async () => {
    const { calls, pending, answer, poll, fake, linear, questions } = api({}, asked(2));
    const ack = fake.wakeups.ack.getMockImplementation()!;
    // The ack of w-q2 fails in the turn of the answers, and again in the next poll.
    let fails = 2;
    fake.wakeups.ack.mockImplementation(async (id: string, ...rest) => {
      if (id === "w-q2" && fails > 0) {
        fails--;
        throw new Error("api is down");
      }
      return ack(id, ...rest);
    });
    answer("q1");
    answer("q2");
    await poll();
    expect(calls).toHaveLength(1);
    // The agent asks a third question, and the user answers it.
    questions.push(
      question({ id: "q3", question: "Question 3?", status: "open", answer: null, createdAt: "2026-10-23T10:00:05.000Z" }),
    );
    answer("q3");
    await poll();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Question: Question 3?");
    expect(calls[1]!.prompt).not.toContain("Question 2?");
    const q2Logs = linear.comment.mock.calls.filter(([, body]) => body.startsWith("**Answered:** Question 2?"));
    expect(q2Logs).toHaveLength(1);
    expect(pending.map((w) => w.id)).toEqual(["w-q2"]);
  });

  it("does not tell the user that a delivered answer resumes the run when a chat turn of a draft run fails", async () => {
    let turns = 0;
    const { calls, pending, answer, poll, fake } = api({}, asked(2), async function* () {
      if (++turns > 1) throw new Error("overloaded");
      yield init("sdk-1");
      yield result();
    });
    const ack = fake.wakeups.ack.getMockImplementation()!;
    fake.wakeups.ack.mockImplementation(async (id: string, ...rest) => {
      if (id === "w-q2") throw new Error("api is down");
      return ack(id, ...rest);
    });
    answer("q1");
    answer("q2");
    await poll();
    expect(calls).toHaveLength(1);
    // The run waits for the publish of its draft. The answer of q2 is in the first turn, and its wakeup is
    // still pending.
    fake.drafts.get.mockResolvedValue(draft());
    await fake.runs.update("run1", { status: "waiting" });
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Split WT-13." })]);
    pending.push(wakeup({ id: "wm", reason: "chat-reply", refId: "m1" }));
    await poll();
    expect(calls).toHaveLength(2);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The agent could not reply: Error: overloaded. The draft waits for Scoping complete.",
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(pending.map((w) => w.id)).toEqual(["w-q2"]);
  });

  it("publishes the draft after the turn of the answers when the ack of one wakeup fails", async () => {
    const { answer, poll, fake } = api({}, asked(2));
    fake.drafts.get.mockResolvedValue(draft());
    const ack = fake.wakeups.ack.getMockImplementation()!;
    fake.wakeups.ack.mockImplementation(async (id: string, ...rest) => {
      if (id === "w-q2") throw new Error("api is down");
      return ack(id, ...rest);
    });
    answer("q1");
    answer("q2");
    await poll();
    expect(fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
  });

  it("gives the answers in the order of the questions when two questions have the same time", async () => {
    const same = asked(2).map((q) => ({ ...q, createdAt: "2026-10-23T10:00:00.000Z" }));
    const { calls, answer, poll } = api({}, same);
    answer("q2");
    answer("q1");
    await poll();
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!.prompt;
    expect(prompt.indexOf("Question 1?")).toBeGreaterThan(-1);
    expect(prompt.indexOf("Question 1?")).toBeLessThan(prompt.indexOf("Question 2?"));
  });

  it("gives the turn of a run only the answers of that run", async () => {
    const questions = [...asked(2), question({ id: "q9", runId: "run2", question: "Question 9?", status: "open", answer: null })];
    const { calls, answer, poll, fake } = api({}, questions);
    answer("q1");
    answer("q9");
    answer("q2");
    await poll();
    const own = calls.find((c) => c.prompt.includes("Question 1?"))!;
    expect(own.prompt).toContain("Question 2?");
    expect(own.prompt).not.toContain("Question 9?");
    expect(fake.wakeups.ack.mock.calls.map(([id]) => id).sort()).toEqual(["w-q1", "w-q2", "w-q9"]);
  });

  it("gives the turn of the answers no review wakeup of the run", async () => {
    const { calls, pending, answer, poll, fake } = api({}, asked(2));
    answer("q1");
    answer("q2");
    pending.push(wakeup({ id: "wr", reason: "review-answered", refId: "r1" }));
    await poll();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toMatch(/^Your questions have answers\./);
    expect(fake.wakeups.ack).not.toHaveBeenCalledWith("wr");
    expect(pending.map((w) => w.id)).toEqual(["wr"]);
  });

  it("acks each answer of the batch and starts no turn when the watch is done", async () => {
    const { calls, pending, answer, poll, fake } = api({}, asked(2));
    fake.runs.update.mockRejectedValueOnce(new ApiRequestError(409, { error: "The watch is done." }));
    fake.watches.get.mockResolvedValue({ ...(await fake.watches.get("w1")), doneAt: claimed.createdAt });
    answer("q1");
    answer("q2");
    await poll();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["w-q1", "w-q2"]);
    expect(pending).toEqual([]);
  });

  it("acks each answer of the batch and fails the run when the run has no SDK session ID", async () => {
    const { calls, pending, answer, poll, fake, run } = api({ sdkSessionId: null }, asked(2));
    answer("q1");
    answer("q2");
    await poll();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["w-q1", "w-q2"]);
    expect(pending).toEqual([]);
    expect(run().status).toBe("failed");
  });

  it("starts one turn when a second poll ends its check of the open questions after the first poll", async () => {
    const { calls, answer, fake, runner, logs } = api({}, asked(2));
    answer("q1");
    answer("q2");
    const list = fake.questions.list.getMockImplementation()!;
    const gate = deferred();
    fake.questions.list.mockImplementation(async (params) => {
      if (params?.status === "open") await gate.promise;
      return list(params);
    });
    const polls = Promise.all([runner.poll(), runner.poll()]);
    gate.resolve();
    await polls;
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(logs).toEqual([]);
  });
});
