import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ApiTimeoutError,
  type Client,
  DRAIN_MS,
  drainedError,
  Run,
  RUN_IS_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { LinearLastingError } from "../../src/linear.ts";
import { DRAINED_NOTE_LOST, DRAINED_PROMPT, drainedPrompt, drainRequest, RESTART_PROMPT, USAGE_LIMIT_PROMPT } from "../../src/prompts.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import {
  askInput,
  calling,
  deferred,
  draft,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  init,
  issue,
  message,
  question,
  result,
  run,
  wakeup,
  type Script,
  shortPostWaits,
} from "../fakes.ts";
import { stored, openQuestion, STOPPED, store, runner } from "../runner-harness.ts";

describe("restarts", () => {
  // The API is the lock of a turn, so it holds across runner processes.
  describe("one turn for each run", () => {
    it("starts one turn for two resumes of one answer in two runners", async () => {
      const { client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const gate = deferred();
      const script: Script = async function* () {
        yield init("sdk-1");
        await gate.promise;
        yield result();
      };
      const a = runner(client, script);
      const b = runner(client, script);

      // Both read the run as waiting, then both send the change to running.
      await Promise.all([a.runner.poll(), b.runner.poll()]);
      await vi.waitFor(() => expect(a.calls.length + b.calls.length).toBe(1));
      // A resume that reads the run as running sends the change too, and gets 409.
      if (pending.length === 0) pending.push(wakeup());
      await Promise.all([a.runner.poll(), b.runner.poll()]);
      gate.resolve();
      await Promise.all([a.runner.idle(), b.runner.idle()]);
      expect(a.calls.length + b.calls.length).toBe(1);
      expect([...a.logs, ...b.logs].filter((l) => l.includes(RUN_IS_RUNNING))).toHaveLength(1);
      expect(current().status).toBe("done");
    });

    // The run of a question stays running until its turn ends. An answer that comes while the turn of runner A
    // is live must not give runner B a second turn on the session. packages/api/test/questions.test.ts pins the
    // API half: the 409 on the change to running while the turn is live.
    it("starts no turn for an answer while the turn of the question is live in another runner", async () => {
      const { client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const gate = deferred();
      let turns = 0;
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        if (turns++ === 0) {
          await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
          await gate.promise;
        }
        yield result();
      };
      const a = runner(client, script);
      const b = runner(client, script);

      await a.runner.poll();
      await vi.waitFor(() => expect(a.calls).toHaveLength(1));
      // The answer comes while the turn is live. The change to running of B gets 409, and the wakeup stays.
      pending.push(wakeup({ id: "w2", refId: "q2" }));
      await b.runner.poll();
      await b.runner.idle();
      expect(b.calls).toHaveLength(0);
      expect(current().status).toBe("running");
      expect(pending.map((w) => w.id)).toEqual(["w2"]);
      expect(b.logs.filter((l) => l.includes(RUN_IS_RUNNING))).toHaveLength(1);

      // The turn ends, and A sets the run waiting. The next polls start one answer turn.
      gate.resolve();
      await a.runner.idle();
      expect(current().status).toBe("waiting");
      await Promise.all([a.runner.poll(), b.runner.poll()]);
      await Promise.all([a.runner.idle(), b.runner.idle()]);
      expect(a.calls.length + b.calls.length).toBe(2);
      expect(pending).toEqual([]);
      expect(current().status).toBe("done");
    });

    // The beats of runner A stop while its turn is live, and the heartbeat check of runner B interrupts the run.
    // The late change to waiting of A gets 409, so the run stays interrupted, and the restart wakeup of B
    // resumes it with the open question.
    it("keeps an interrupted run interrupted when the turn of its question ends late", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const gate = deferred();
      let turns = 0;
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        if (turns++ === 0) {
          await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
          openQuestion(fake);
          await gate.promise;
        }
        yield result();
      };
      const a = runner(client, script);
      const b = runner(client, script);

      await a.runner.poll();
      await vi.waitFor(() => expect(fake.questions.create).toHaveBeenCalled());
      await client.runs.interrupt("run1", "No heartbeat.");
      gate.resolve();
      await a.runner.idle();
      expect(current().status).toBe("interrupted");
      expect(a.logs).toContain(`end run run1: ApiRequestError: ${RUN_TURN_OF_OTHER_RUNNER}`);

      await b.runner.poll();
      await b.runner.idle();
      expect(b.calls).toHaveLength(1);
      expect(b.calls[0]!.prompt).toContain("Your question to the user is still open.");
      expect(pending).toEqual([]);
      expect(current().status).toBe("waiting");
      expect(fake.questions.create).toHaveBeenCalledTimes(1);
    });

    // The change to waiting after the question fails, so the run stays running with no beats. The answer of the
    // user then waits, and the heartbeat check interrupts the run. The restart turn goes first, so it gets the
    // answer: a restart turn without it continues the work with no answer.
    it("gives the pending answer to the restart turn of a run whose change to waiting failed", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const update = fake.runs.update.getMockImplementation()!;
      let down = true;
      fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
        if ((input as { status?: string }).status === "waiting" && down) {
          down = false;
          throw new Error("down");
        }
        return update(id, input);
      });
      fake.questions.get.mockImplementation(async (id: string) =>
        question({ id, question: "Which port?", answer: { ...question().answer!, optionKey: "b", text: "Use 8080." } }),
      );
      const clock = { now: Date.now() };
      let turns = 0;
      const { runner: r, calls, logs } = runner(
        client,
        async function* ({ call }) {
          yield init("sdk-1");
          if (turns++ === 0) {
            await call("ask_question", askInput("Which port?", "3000", "8080"));
          }
          yield result();
        },
        { heartbeatMs: 1_000, now: () => clock.now },
      );

      await r.poll();
      await r.idle();
      expect(logs).toContain("end run run1: Error: down");
      expect(current().status).toBe("running");

      // The user answers. The heartbeat check of the next poll interrupts the run.
      pending.push(wakeup({ id: "w2", refId: "q2" }));
      clock.now += 60_000;
      await r.poll();
      await r.idle();
      expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", expect.any(String));
      expect(calls).toHaveLength(2);
      expect(calls[1]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
      expect(calls[1]!.prompt).toContain("Your question has an answer.");
      expect(calls[1]!.prompt).toContain("Answer text: Use 8080.");
      // The change to running of the cut turn carries the answer in its batch, after the restart wakeup.
      expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "wr", wakeupIds: ["wr", "w2"] }));
      expect(fake.wakeups.ack).toHaveBeenCalledWith("wr");
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w2");
      expect(pending).toEqual([]);

      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(2);
      expect(current().status).toBe("done");
    });

    // The answer of the other question comes in the answer turn of the open question, with all the answers.
    it("keeps a pending answer pending in the restart turn of a run with another open question", async () => {
      const { fake, client, pending } = store(stored({ status: "interrupted" }), [
        wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" }),
        wakeup({ id: "w2", refId: "q2" }),
      ]);
      openQuestion(fake);
      const { runner: r, calls } = runner(client, async function* () {
        yield init("sdk-1");
        yield result();
      });

      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.prompt).toContain("Your question to the user is still open.");
      expect(calls[0]!.prompt).not.toContain("has an answer");
      expect(pending.map((w) => w.id)).toEqual(["w2"]);
    });

    // Both runners read the run as done. The change to running of runner A takes the message into its turn, so
    // the 409 of runner B is no news for the user.
    it("posts no note for a message that the turn of another runner took", async () => {
      const { fake, client } = store(stored({ status: "done" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      const gate = deferred();
      const script: Script = async function* () {
        yield init("sdk-1");
        await gate.promise;
        yield result();
      };
      const a = runner(client, script);
      const b = runner(client, script);
      await Promise.all([a.runner.poll(), b.runner.poll()]);
      await vi.waitFor(() => expect(a.calls.length + b.calls.length).toBe(1));
      gate.resolve();
      await Promise.all([a.runner.idle(), b.runner.idle()]);
      expect(a.calls.length + b.calls.length).toBe(1);
      expect([...a.logs, ...b.logs].filter((l) => l.includes(RUN_IS_RUNNING))).toHaveLength(1);
      expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /waits/.test(m.text))).toEqual([]);
    });

    // The first change to running won, and its response was lost. The retry is no block for the user.
    it("posts no note for a message whose change to running won on a try whose response was lost", async () => {
      const { fake, client } = store(stored({ status: "done" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      const a = runner(client, oneResult);
      for (let i = 0; i < 2; i++) {
        await a.runner.poll();
        await a.runner.idle();
        await a.nextPoll();
      }
      expect(a.calls).toHaveLength(1);
      expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /waits/.test(m.text))).toEqual([]);
    });

    // The lock of the turn is on the wakeup. Runner B reads the pending answer, then runner A runs the whole
    // turn of it: the run is done and the wakeup acked. B then reads the run as done, and its change to running
    // gets 409: the wakeup is not pending.
    it("starts one turn when the turn of another runner ends between the read of the wakeup and the change", async () => {
      const { client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const script = calling();
      const read = deferred();
      const reads = vi.fn();
      // The first read of B is the read of the kind of the run in the poll. The read of the resume waits.
      let kindRead = false;
      const clientB: Client = {
        ...client,
        runs: {
          ...client.runs,
          get: async (id: string) => {
            if (!kindRead) {
              kindRead = true;
              return client.runs.get(id);
            }
            reads();
            await read.promise;
            return client.runs.get(id);
          },
        },
      };
      const a = runner(client, script);
      const b = runner(clientB, script);

      await b.runner.poll();
      await vi.waitFor(() => expect(reads).toHaveBeenCalled());
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(current().status).toBe("done");
      expect(pending).toEqual([]);

      read.resolve();
      await b.runner.idle();
      expect(a.calls.length + b.calls.length).toBe(1);
      expect(current().status).toBe("done");
      expect(b.logs).toEqual([`question-answered q1: ${WAKEUP_NOT_PENDING}. Run run1 does not resume for it.`]);
    });

    // The change to running commits, and its response is lost. The retry of the poll after the skip carries the
    // same wakeup: the API gives the run as it is, and the turn starts. Without the retry case, the retry gets 409,
    // no turn starts, and the heartbeat check interrupts the run.
    it("starts the turn on a retry of a change to running whose response was lost", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
      const apply = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementationOnce(async (id, input) => {
        await apply(id, input);
        throw new TypeError("fetch failed");
      });
      const script = calling();
      const a = runner(client, script);

      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(a.calls[0]!.prompt).toMatch(/^Your question has an answer\./);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
      expect(pending).toEqual([]);
      expect(current().status).toBe("done");
    });

    // The first change to running applies and its response is lost. The poll after the skip reads the run as
    // running. The retry uses the read of the first try: a lost response does not change the turn or how the run
    // ends.
    function loseFirstResponse(fake: ReturnType<typeof fakeClient>["fake"]) {
      const apply = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementationOnce(async (id, input) => {
        await apply(id, input);
        throw new TypeError("fetch failed");
      });
    }
    const oneResult = calling();

    it.each([
      ["runner-restarted", RESTART_PROMPT],
      ["usage-limit", USAGE_LIMIT_PROMPT],
    ] as const)("starts the %s turn of an interrupted run on a retry whose response was lost", async (reason, prompt) => {
      const cut = wakeup({ reason, refId: "run1" });
      const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: STOPPED }), [cut]);
      loseFirstResponse(fake);
      const a = runner(client, oneResult);

      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(a.calls[0]!.prompt).toBe(prompt);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
      expect(pending).toEqual([]);
      expect(current().status).toBe("done");
    });

    // The drained wakeup of drain_stop (WT-847): the run resumes on the same session with the note, after the drain.
    describe("a drained wakeup", () => {
      const NOTE = "Step 3 of the handoff: the fixes are committed. Next: re-grill the fix commits.";
      const LEASE = { runner: randomUUID(), pid: 4243 };
      const drainRecord = () => ({ opsRunId: null, runner: LEASE.runner, since: new Date().toISOString(), until: new Date(Date.now() + DRAIN_MS).toISOString(), stopAt: null });
      // The additionalContext of each PostToolUse hook with no matcher for one tool result of the main agent.
      async function contextOf(options: { hooks?: Partial<Record<string, { matcher?: string; hooks: HookCallback[] }[]>> }): Promise<string[]> {
        const input = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: "", tool_use_id: "toolu_1" } as never;
        const outputs = [];
        for (const m of options.hooks!.PostToolUse!.filter((m) => m.matcher === undefined)) {
          for (const hook of m.hooks) outputs.push(await hook(input, "toolu_1", { signal: new AbortController().signal }));
        }
        return outputs.flatMap((o) => {
          const context = (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
          return context === undefined ? [] : [context];
        });
      }

      it("resumes the same session first, before a chat message of the run, with the drained prompt and the note", async () => {
        const drained = wakeup({ id: "w2", reason: "drained", refId: "run1" });
        const chat = wakeup({ id: "w1", reason: "chat-reply", refId: "m1" });
        const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: drainedError(NOTE) }), [chat, drained]);
        fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "How is it going?" })]);
        const a = runner(client, oneResult, { lease: LEASE });

        await a.runner.poll();
        await a.runner.idle();
        expect(a.calls).toHaveLength(1);
        expect(a.calls[0]!.prompt).toBe(drainedPrompt(drainedError(NOTE)));
        expect(a.calls[0]!.prompt).toBe([DRAINED_PROMPT, "", "Note:", "", NOTE].join("\n"));
        expect(a.calls[0]!.options.resume).toBe("sdk-1");
        expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w2" }));
        expect(pending.map((w) => w.id)).toEqual(["w1"]);
        expect(current().status).toBe("done");
      });

      it("does not resume while the drain record names the runner, and resumes after the record goes with no restart", async () => {
        const { client, pending, drain, run: current } = store(stored({ status: "interrupted", error: drainedError(NOTE) }), [
          wakeup({ reason: "drained", refId: "run1" }),
        ]);
        drain.record = drainRecord();
        const a = runner(client, oneResult, { lease: LEASE });

        await a.runner.poll();
        await a.runner.idle();
        expect(a.calls).toHaveLength(0);
        expect(current().status).toBe("interrupted");
        expect(pending).toHaveLength(1);

        // The drain ends with no restart, for example a stop of the follow-up: the same runner resumes the run.
        drain.record = null;
        await a.nextPoll();
        await a.runner.poll();
        await a.runner.idle();
        expect(a.calls).toHaveLength(1);
        expect(a.calls[0]!.prompt.startsWith(DRAINED_PROMPT)).toBe(true);
        expect(a.calls[0]!.options.resume).toBe("sdk-1");
        expect(pending).toEqual([]);
      });

      it("resumes in a new runner after the restart", async () => {
        const { client, pending, drain } = store(stored({ status: "interrupted", error: drainedError(NOTE) }), [
          wakeup({ reason: "drained", refId: "run1" }),
        ]);
        // The record names the runner before the restart, not the new one.
        drain.record = drainRecord();
        const b = runner(client, oneResult);

        await b.runner.poll();
        await b.runner.idle();
        expect(b.calls).toHaveLength(1);
        expect(b.calls[0]!.prompt).toBe([DRAINED_PROMPT, "", "Note:", "", NOTE].join("\n"));
        expect(b.calls[0]!.options.resume).toBe("sdk-1");
        expect(pending).toEqual([]);
      });

      // Another write replaced the error of the run before the resume turn, for example the heartbeat check after a crash
      // of the runner. The drained wakeup still goes first: the prompt does not give that error as the note.
      it("names the drain_stop call of the session when the error of the run does not keep the note", async () => {
        const { client, pending } = store(stored({ status: "interrupted", error: STOPPED }), [
          wakeup({ id: "w1", reason: "drained", refId: "run1" }),
          wakeup({ id: "w2", reason: "runner-restarted", refId: "run1" }),
        ]);
        const b = runner(client, oneResult);

        await b.runner.poll();
        await b.runner.idle();
        expect(b.calls).toHaveLength(1);
        expect(b.calls[0]!.prompt).toBe([DRAINED_PROMPT, "", "Note:", "", DRAINED_NOTE_LOST].join("\n"));
        expect(b.calls[0]!.prompt).not.toContain(STOPPED);
        expect(b.calls[0]!.prompt).toContain("Find it in your last drain_stop call in this session.");
        expect(pending.map((w) => w.id)).not.toContain("w1");
      });

      it("ends the drained wakeup of a run that is not interrupted, as a runner-restarted wakeup", async () => {
        const { fake, client, pending } = store(stored({ status: "waiting" }), [wakeup({ reason: "drained", refId: "run1" })]);
        const a = runner(client, oneResult);
        await a.runner.poll();
        await a.runner.idle();
        expect(a.calls).toHaveLength(0);
        expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
        expect(pending).toEqual([]);
      });

      it("a drain_stop turn interrupts the run with a drained wakeup, and the next runner resumes it with the note", async () => {
        const { fake, client, pending, drain, run: current } = store(stored({ status: "waiting" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
        fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
        fake.questions.list.mockResolvedValue([]);
        // The draft of the run is not published.
        fake.drafts.get.mockResolvedValue(draft());
        const a = runner(
          client,
          async function* ({ call }) {
            yield init("sdk-1");
            // The drain starts during the turn. The poll reads the record.
            drain.record = drainRecord();
            await a.runner.poll();
            await call("drain_stop", { note: NOTE });
            yield result();
          },
          { lease: LEASE },
        );
        await a.runner.poll();
        await a.runner.idle();
        expect(fake.runs.interrupt).toHaveBeenCalledWith(
          "run1",
          drainedError(NOTE),
          { drained: true, runner: LEASE.runner, commits: null },
          { timeoutMs: POST_TIMEOUT_MS },
        );
        expect(current()).toMatchObject({ status: "interrupted", error: drainedError(NOTE) });
        expect(pending).toEqual([expect.objectContaining({ reason: "drained", refId: "run1" })]);

        const b = runner(client, oneResult);
        await b.runner.poll();
        await b.runner.idle();
        expect(b.calls[0]!.prompt).toBe(drainedPrompt(drainedError(NOTE)));
        expect(b.calls[0]!.options.resume).toBe("sdk-1");
        // The drained turn completes the chat turn on the waiting run: it publishes the draft, and the run waits
        // for the publish.
        expect(fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
        expect(current().status).toBe("waiting");
      });

      // The api did not answer the first try: the runner tries the drained interrupt again, so the heartbeat check
      // does not interrupt the run later as runner-restarted, without the note.
      it("tries the drained interrupt again when the api does not answer", async () => {
        shortPostWaits();
        const { fake, client, pending, drain, run: current } = store(stored({ status: "waiting" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
        fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
        fake.questions.list.mockResolvedValue([]);
        fake.runs.interrupt.mockImplementationOnce(async () => {
          throw new ApiTimeoutError(POST_TIMEOUT_MS);
        });
        const a = runner(
          client,
          async function* ({ call }) {
            yield init("sdk-1");
            drain.record = drainRecord();
            await a.runner.poll();
            await call("drain_stop", { note: NOTE });
            yield result();
          },
          { lease: LEASE },
        );
        await a.runner.poll();
        await a.runner.idle();
        const sent = ["run1", drainedError(NOTE), { drained: true, commits: null, runner: LEASE.runner }, { timeoutMs: POST_TIMEOUT_MS }];
        expect(fake.runs.interrupt.mock.calls).toEqual([sent, sent]);
        expect(current()).toMatchObject({ status: "interrupted", error: drainedError(NOTE) });
        expect(pending).toEqual([expect.objectContaining({ reason: "drained", refId: "run1" })]);
      });

      // The request comes once in each turn: the hook of a new turn sends it again.
      it("gives the drain request again in the turn after the resume", async () => {
        const { fake, client, pending, drain, run: current } = store(stored({ status: "waiting" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
        fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
        fake.questions.list.mockResolvedValue([]);
        const contexts: string[][] = [];
        const a = runner(
          client,
          async function* ({ options, call }) {
            yield init("sdk-1");
            drain.record = drainRecord();
            await a.runner.poll();
            contexts.push(await contextOf(options));
            contexts.push(await contextOf(options));
            if (contexts.length === 2) await call("drain_stop", { note: NOTE });
            yield result();
          },
          { lease: LEASE },
        );
        await a.runner.poll();
        await a.runner.idle();
        expect(current().status).toBe("interrupted");
        drain.record = null;
        await a.nextPoll();
        await a.runner.poll();
        await a.runner.idle();
        expect(a.calls).toHaveLength(2);
        expect(a.calls[1]!.prompt.startsWith(DRAINED_PROMPT)).toBe(true);
        expect(contexts).toEqual([[drainRequest("scoping")], [], [drainRequest("scoping")], []]);
        expect(pending).toEqual([]);
      });
    });

    it("leaves a waiting run with no open question waiting after a chat turn on a retry whose response was lost", async () => {
      const { fake, client, run: current } = store(stored({ status: "waiting" }), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "How is it going?" })]);
      // The draft of the run is not published: the run waits for the publish.
      fake.drafts.get.mockResolvedValue(draft());
      loseFirstResponse(fake);
      const a = runner(client, oneResult);

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(current().status).toBe("waiting");
    });

    it("leaves a failed dev run failed with its error after a chat turn on a retry whose response was lost", async () => {
      const failedRun = stored({ kind: "dev", status: "failed", error: "boom", branch: "b", worktree: "/wt" });
      const { fake, client, run: current } = store(failedRun, [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Try again." })]);
      loseFirstResponse(fake);
      const a = runner(client, oneResult);

      await a.runner.poll();
      await a.runner.idle();
      expect(current()).toMatchObject({ status: "running", error: null });
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(1);
      expect(current()).toMatchObject({ status: "failed", error: "boom" });
    });

    // The change to running of the first try applies, and its response is lost. Then the issue closes in Linear, or the
    // retry cannot read it: Linear purged it, or the token lost its access. The retry gives no turn, and the run gets
    // back the status and the error of the read of the first try (WT-674, WT-702). PATCH cannot set interrupted, so
    // the put back interrupts an interrupted run again, with putBack: the api drops the exchange that the change to
    // running opened. The api decides where the refused message goes (WT-701).
    const purged = new LinearLastingError("Linear could not get WT-12: Entity not found: Issue");
    type PutBack = { fake: ReturnType<typeof store>["fake"]; pending: ReturnType<typeof wakeup>[]; id: string };
    it.each<[string, Partial<Run>, Error | null, (s: PutBack) => void]>([
      [
        "puts a done run back to done when the issue closes before a retry of a chat turn whose response was lost",
        { status: "done", error: null },
        null,
        ({ fake, pending }) => {
          expect(pending).toEqual([]);
          expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /did not reach the agent/.test(m.text))).toHaveLength(1);
        },
      ],
      [
        "puts a done run back to done when the retry of a chat turn whose response was lost cannot read the issue",
        { status: "done", error: null },
        purged,
        ({ fake, pending, id }) => {
          expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null, runner: id, putBack: true });
          expect(pending).toEqual([]);
          expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /did not reach the agent: Linear could not get WT-12/.test(m.text))).toHaveLength(1);
        },
      ],
      [
        "interrupts an interrupted run again when the retry of a chat turn whose response was lost cannot read the issue",
        { status: "interrupted", error: STOPPED },
        purged,
        ({ fake, pending, id }) => {
          expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", STOPPED, { runner: id, putBack: true });
          // The interrupt gives the run a runner-restarted wakeup, as at a stop before the turn.
          expect(pending.map((w) => w.reason)).toEqual(["runner-restarted"]);
        },
      ],
    ])("%s", async (_name, before, readError, then) => {
      const { fake, client, pending, run: current } = store(stored(before), [wakeup({ reason: "chat-reply", refId: "m1" })]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      const linear = fakeLinear();
      linear.getIssue.mockResolvedValueOnce(issue({ status: "In Progress" }));
      if (readError) linear.getIssue.mockRejectedValue(readError);
      else linear.getIssue.mockResolvedValue(issue({ status: "Done", closedAt: "2026-11-01T09:00:00.000Z" }));
      const a = runner(client, oneResult, { linear });

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current()).toMatchObject(before);
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      then({ fake, pending, id: a.id });
    });

    // The put back fails once. The poll after the skip still has the read of the first try, and puts the run back.
    it("puts the run back on the poll after the skip when the put back after a lost response fails", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "done", error: null }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      fake.runs.update.mockRejectedValueOnce(new TypeError("fetch failed"));
      const linear = fakeLinear();
      linear.getIssue.mockResolvedValueOnce(issue({ status: "In Progress" }));
      linear.getIssue.mockResolvedValue(issue({ status: "Done", closedAt: "2026-11-01T09:00:00.000Z" }));
      const a = runner(client, oneResult, { linear });

      for (let i = 0; i < 2; i++) {
        if (i > 0) await a.nextPoll();
        await a.runner.poll();
        await a.runner.idle();
      }
      expect(current().status).toBe("running");
      expect(fake.wakeups.ack).not.toHaveBeenCalled();
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current()).toMatchObject({ status: "done", error: null });
      expect(pending).toEqual([]);
    });

    // The change to running of the first try applies, and its response is lost. Then the heartbeat check of
    // another runner interrupts the run, and that runner resumes it for its own wakeup. The retry of the first
    // wakeup gets 409: the run is running. That turn completes the cut turn, so the runner acks the wakeup.
    it("acks a runner-restarted wakeup whose retry finds the run running with the turn of another wakeup", async () => {
      const cut = wakeup({ reason: "runner-restarted", refId: "run1" });
      const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: STOPPED }), [cut]);
      loseFirstResponse(fake);
      const a = runner(client, oneResult);

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      // The other runner: the interrupt, then the change to running for its wakeup wr and the ack of wr.
      await client.runs.interrupt("run1", STOPPED);
      await client.runs.update("run1", { status: "running", error: null, wakeupId: "wr", wakeupIds: ["wr"], runner: randomUUID() });
      await client.wakeups.ack("wr");
      expect(pending.map((w) => w.id)).toEqual(["w1"]);

      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", expect.objectContaining({ wakeupId: "w1" }));
      await expect(fake.runs.update.mock.results.at(-1)!.value).rejects.toThrow(RUN_IS_RUNNING);
      expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
      expect(pending).toEqual([]);
      expect(current().status).toBe("running");
    });

    // A waiting run keeps the heartbeat of its last turn. The turn of runner A sends its first heartbeat only
    // after the PR check of a handoff run. Until then, the heartbeat check of runner B must not find the run
    // stale: an interrupt gives B a runner-restarted wakeup and a second turn on the session.
    it("does not interrupt a run between its change to running and its first heartbeat", async () => {
      const { fake, client } = store(
        stored({ kind: "handoff", status: "waiting", branch: "wt-12", lastHeartbeatAt: new Date(0).toISOString() }),
        [wakeup()],
      );
      const script = calling();
      const pr = deferred();
      const githubA = fakeGitHub();
      const open = githubA.findOpenPr.getMockImplementation()!;
      githubA.findOpenPr.mockImplementation(async (input) => {
        await pr.promise;
        return open(input);
      });
      const a = runner(client, script, { github: githubA });
      const b = runner(client, script, { heartbeatMs: 1_000 });

      await a.runner.poll();
      await vi.waitFor(() => expect(githubA.findOpenPr).toHaveBeenCalled());
      await b.runner.poll();
      await b.runner.idle();
      pr.resolve();
      await a.runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(a.calls.length + b.calls.length).toBe(1);
      expect(b.calls).toHaveLength(0);
    });

    // The PR check of a handoff resume has no time limit. The beats start at the change to running, so the
    // heartbeat check of runner B does not find the run stale while the check holds it past the limit.
    it("beats from the change to running while the PR check of a resume holds the run", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      try {
        const { fake, client } = store(
          stored({ kind: "handoff", status: "waiting", branch: "wt-12", lastHeartbeatAt: new Date(0).toISOString() }),
          [wakeup()],
        );
        const script = calling();
        const pr = deferred();
        const githubA = fakeGitHub();
        const open = githubA.findOpenPr.getMockImplementation()!;
        githubA.findOpenPr.mockImplementation(async (input) => {
          await pr.promise;
          return open(input);
        });
        const a = runner(client, script, { github: githubA, heartbeatMs: 1_000 });
        const b = runner(client, script, { heartbeatMs: 1_000 });

        await a.runner.poll();
        await vi.waitFor(() => expect(githubA.findOpenPr).toHaveBeenCalled());
        // Longer than three missed heartbeats.
        await vi.advanceTimersByTimeAsync(10_000);
        await b.runner.poll();
        await b.runner.idle();
        pr.resolve();
        await a.runner.idle();
        expect(fake.runs.interrupt).not.toHaveBeenCalled();
        expect(a.calls.length + b.calls.length).toBe(1);
        expect(b.calls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    // A chat message to a scoping run whose draft has changed issues reads Linear before the turn starts,
    // with no time limit.
    it("beats from the change to running while a chat resume reads the changed issues in Linear", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      try {
        const { fake, client } = store(stored({ lastHeartbeatAt: new Date(0).toISOString() }), [
          wakeup({ reason: "chat-reply", refId: "m1" }),
        ]);
        const failure = { step: "check" as const, ref: null, error: "WT-12 changed.", changed: ["WT-12"] };
        fake.drafts.get.mockResolvedValue(draft({ publishFailure: failure }));
        fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
        const script = calling();
        const read = deferred();
        const linearA = fakeLinear();
        const get = linearA.getIssue.getMockImplementation()!;
        // The first read is the check of the issue before the change to running (WT-674). The second is the read of
        // the changed issues.
        let reads = 0;
        linearA.getIssue.mockImplementation(async (key) => {
          if (++reads > 1) await read.promise;
          return get(key);
        });
        const a = runner(client, script, { linear: linearA, heartbeatMs: 1_000 });
        const b = runner(client, script, { heartbeatMs: 1_000 });

        await a.runner.poll();
        await vi.waitFor(() => expect(linearA.getIssue).toHaveBeenCalledTimes(2));
        // Longer than three missed heartbeats.
        await vi.advanceTimersByTimeAsync(10_000);
        await b.runner.poll();
        await b.runner.idle();
        read.resolve();
        await a.runner.idle();
        expect(fake.runs.interrupt).not.toHaveBeenCalled();
        expect(a.calls).toHaveLength(1);
        expect(a.calls[0]!.prompt).toContain("WT-12");
        expect(b.calls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops the beats when a resume fails after the change to running", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      try {
        const { fake, client, run: current } = store(stored({ status: "waiting" }), [wakeup()]);
        const toolset = () => {
          throw new Error("no toolset");
        };
        const a = runner(
          client,
          async function* () {
            yield result();
          },
          { heartbeatMs: 1_000, toolset },
        );

        await a.runner.poll();
        await a.runner.idle();
        expect(a.logs).toEqual(["resume run1: Error: no toolset"]);
        expect(current().status).toBe("running");
        const beats = fake.runs.heartbeat.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.runs.heartbeat).toHaveBeenCalledTimes(beats);
      } finally {
        vi.useRealTimers();
      }
    });

    // A runner that crashed after the claim and before the first heartbeat of startRun left the run running
    // with no heartbeat and no Agent SDK session.
    it("interrupts a run that crashed before its first heartbeat, and its resume puts it back in the queue", async () => {
      const at = new Date(0).toISOString();
      const { client, pending, run: current } = store(
        stored({ status: "running", sdkSessionId: null, lastHeartbeatAt: null, claimedAt: at }),
        [],
      );
      const clock = { now: 60_000 };
      const { runner: r, calls } = runner(
        client,
        calling(),
        { heartbeatMs: 1_000, now: () => clock.now },
      );

      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(0);
      expect(pending).toEqual([]);
      expect(current()).toMatchObject({ status: "queued", error: null });
    });

    // A restart cuts the run after the claim and before its agent started. After the restart, the run keeps its ID,
    // and its claim starts the first turn with the prompt of the claim.
    it("gives a run that a restart cut before its Agent SDK session its first turn again after the restart", async () => {
      const { fake, client, pending, run: current } = store(
        stored({ status: "running", sdkSessionId: null, worktree: null, lastHeartbeatAt: new Date().toISOString() }),
        [],
      );
      fake.runs.claim.mockImplementation(async () => {
        if (current().status !== "queued") return null;
        await fake.runs.update("run1", { status: "running" });
        return current();
      });
      const script = calling();
      const before = runner(client, script);
      // The restart: the stop of the runner interrupts the run before its turn.
      await client.runs.interrupt("run1", "The runner restarted.");
      expect(pending.map((w) => w.reason)).toEqual(["runner-restarted"]);

      const after = runner(client, script);
      await after.runner.poll();
      await after.runner.idle();
      expect(current()).toMatchObject({ id: "run1", status: "queued", error: null });
      expect(pending).toEqual([]);
      await after.runner.claim();
      await after.runner.idle();

      expect(before.calls).toHaveLength(0);
      expect(after.calls).toHaveLength(1);
      expect(after.calls[0]!.options.resume).toBeUndefined();
      expect(after.calls[0]!.prompt).toContain("WT-12");
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
      expect(current()).toMatchObject({ id: "run1", sdkSessionId: "sdk-1" });
      expect(current().status).not.toBe("failed");
    });

    // work() has no time limit before startRun sends the first heartbeat. Runner A beats from the claim, so
    // the heartbeat check of runner B does not find the run stale.
    it("beats from the claim while the work of runner A is slow, so runner B does not interrupt the run", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      try {
        const { fake, client, run: current } = store(
          run({ kind: "scoping", status: "running", lastHeartbeatAt: null, claimedAt: new Date().toISOString() }),
          [],
        );
        fake.runs.claim.mockResolvedValueOnce(current());
        const script = calling();
        const slow = deferred();
        const linearA = fakeLinear();
        linearA.getIssue.mockImplementation(async () => {
          await slow.promise;
          throw new Error("Linear could not get WT-12: timeout");
        });
        const a = runner(client, script, { linear: linearA, heartbeatMs: 1_000 });
        const b = runner(client, script, { heartbeatMs: 1_000 });

        await a.runner.claim();
        await vi.waitFor(() => expect(linearA.getIssue).toHaveBeenCalled());
        // Longer than three missed heartbeats.
        await vi.advanceTimersByTimeAsync(10_000);
        await b.runner.poll();
        await b.runner.idle();
        expect(fake.runs.interrupt).not.toHaveBeenCalled();
        slow.resolve();
        await a.runner.idle();
        expect(current()).toMatchObject({ status: "failed", error: "Linear could not get WT-12: timeout" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts no turn on a running run with a pending answer until its runner-restarted wakeup", async () => {
      // The runner stopped after the change to running and before the ack: the run is running, with no turn
      // and an old heartbeat.
      const beat = new Date(0).toISOString();
      const { client, pending } = store(stored({ status: "running", lastHeartbeatAt: beat }), [wakeup({ id: "wa" })]);
      const clock = { now: 0 };
      const { runner: r, calls, logs } = runner(
        client,
        calling(),
        { heartbeatMs: 1_000, now: () => clock.now },
      );

      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(0);
      expect(pending.map((w) => w.id)).toEqual(["wa"]);
      expect(logs).toEqual([`question-answered q1: ${RUN_IS_RUNNING}. Run run1 resumes when it stops running.`]);

      // The heartbeat check interrupts the run, and the same poll resumes it with the restart turn. The
      // restart turn also gets the answer, and a later poll starts no turn.
      clock.now = 60_000;
      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(1);
      expect(pending).toEqual([]);
      expect(calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
      expect(calls[0]!.prompt).toContain("Your question has an answer.");
      await r.poll();
      await r.idle();
      expect(calls).toHaveLength(1);
    });
  });
});
