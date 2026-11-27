import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import type { UpdateRun, Wakeup } from "@watchtower/contract";
import type { DiskPort } from "../src/disk.ts";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import { createRunner, USAGE_LIMIT_DELAY_MS } from "../src/runner.ts";
import { assistant,
  draft,
  extraction,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  message,
  question,
  result,
  run,
  RUNNER_ID,
  TEST_LEASE,
  wakeup,
  type Script,
  claimReport,
  WT,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

const PROMPT =
  "The work stopped at a Claude usage limit, and the limit is reset. Check the state of the worktree, then continue the work.";
const QUESTION_OPEN = "Your question to the user is still open. Do not ask it again. Its answer comes in a later turn.";

// The clock of the runner at the start of each test, and the reset of the limit one hour later.
const T0 = Date.parse("2026-10-28T10:00:00.000Z");
const RESET = T0 + 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const claimed = run({ kind: "scoping", sdkSessionId: null });
const start = { kind: "scoping" as const, prompt: "Scope it.", cwd: "/repo", branch: null, worktree: null };

// The SDK rejects a request at the limit, and the query then ends with an error.
function rejected(over: Record<string, unknown> = {}): SDKMessage {
  return {
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", resetsAt: RESET / 1000, rateLimitType: "five_hour", ...over },
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: "sdk-1",
  } as SDKMessage;
}
const limitError = () =>
  ({ ...assistant([{ type: "text", text: "API Error: usage limit" }]), error: "rate_limit" }) as SDKMessage;
const failed = () => result({ is_error: true, result: "Claude AI usage limit reached" });

// A query that hits the limit in each turn: a rejected event, the API error, and a failed result.
const hitsLimit: Script = async function* () {
  yield init("sdk-1");
  yield rejected();
  yield limitError();
  yield failed();
};

// A runner on one store: the runs and the wakeups that the API keeps. The interrupt adds the wakeup as the API
// does: usage-limit with resumeAt, else runner-restarted.
function setup(script: Script, store = createStore(), disk?: DiskPort) {
  const { fake, client } = fakeClient();
  wire(fake, store);
  const q = fakeQuery(script);
  const logs: string[] = [];
  const clock = store.clock;
  const github = fakeGitHub();
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(),
    github,
    worktrees: fakeWorktrees(),
    heartbeatMs: 60_000,
    disk,
    diskReportMs: 60_000,
    log: (line) => logs.push(line),
    now: () => clock.now,
  });
  return { fake, runner, calls: q.calls, logs, store, github };
}

function createStore() {
  return {
    clock: { now: T0 },
    current: run({ kind: "scoping", status: "running", worktree: "/repo", sdkSessionId: null }),
    pending: [] as Wakeup[],
    seq: 0,
  };
}
type Store = ReturnType<typeof createStore>;

function wire(fake: ReturnType<typeof fakeClient>["fake"], store: Store) {
  // The draft of WT-12 is published, so a turn of the scoping run ends it done.
  fake.drafts.get.mockResolvedValue(draft({ completedAt: iso(T0) }));
  fake.runs.get.mockImplementation(async () => store.current);
  // As the API does: a change to running sets chatBefore, null when the input has none.
  fake.runs.update.mockImplementation(async (_id: string, raw: unknown) => {
    const input = raw as UpdateRun;
    const turn = input.status === "running" ? { chatBefore: input.chatBefore ?? null } : {};
    return (store.current = { ...store.current, ...input, ...turn });
  });
  fake.runs.interrupt.mockImplementation(async (id: string, reason: string, more = {}) => {
    const { resumeAt } = more;
    store.pending.push(
      wakeup({
        id: `wk${++store.seq}`,
        runId: id,
        reason: resumeAt ? "usage-limit" : "runner-restarted",
        refId: id,
        dueAt: resumeAt ?? null,
        createdAt: iso(store.clock.now),
      }),
    );
    return (store.current = { ...store.current, status: "interrupted", error: reason });
  });
  fake.wakeups.pending.mockImplementation(async () => [...store.pending]);
  fake.wakeups.ack.mockImplementation(async (id: string) => {
    const i = store.pending.findIndex((w) => w.id === id);
    return i === -1 ? wakeup({ id }) : store.pending.splice(i, 1)[0]!;
  });
}

// A pending usage-limit wakeup of run1, due at the reset.
const limitWakeup = (over: Partial<Wakeup> = {}) =>
  wakeup({ id: "wl", reason: "usage-limit", refId: "run1", dueAt: iso(RESET), createdAt: iso(T0), ...over });

describe("a usage limit", () => {
  it("interrupts the run with resumeAt at the resetsAt of the last rejected event, and pauses the runner", async () => {
    const { fake, runner, logs } = setup(async function* () {
      yield init("sdk-1");
      yield rejected({ resetsAt: (RESET - 60_000) / 1000 });
      yield rejected();
      yield failed();
    });
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    const reason = `The turn stopped at a Claude usage limit: Claude AI usage limit reached. The run resumes at ${iso(RESET)}.`;
    expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", reason, { resumeAt: iso(RESET), runner: RUNNER_ID, commits: null });
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.anything() }));
    await runner.claim();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(RESET), limit: "five_hour" },
    }), WT);
    expect(logs).toContain(`usage limit (five_hour): the runner claims no run and resumes no run until ${iso(RESET)}.`);
  });

  it("is also an assistant message with the rate_limit error and no rejected event, with the default delay", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield limitError();
      yield failed();
    });
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", expect.any(String), { resumeAt: iso(T0 + USAGE_LIMIT_DELAY_MS), runner: RUNNER_ID, commits: null });
  });

  it.each([
    ["no resetsAt", { resetsAt: undefined }],
    ["a resetsAt less than 1 minute ahead", { resetsAt: (T0 + 59_000) / 1000 }],
    ["a resetsAt in the past", { resetsAt: (T0 - 60_000) / 1000 }],
  ])("resumes after the default delay of 15 minutes with %s", async (_case, info) => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield rejected(info);
      yield failed();
    });
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    expect(USAGE_LIMIT_DELAY_MS).toBe(15 * 60_000);
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", expect.any(String), { resumeAt: iso(T0 + 15 * 60_000), runner: RUNNER_ID, commits: null });
  });

  it("keeps a rejected event on overage when the overage is also rejected", async () => {
    const resetsAt = T0 + 2 * 60 * 60_000;
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield rejected({ isUsingOverage: true, overageStatus: "rejected", resetsAt: resetsAt / 1000, rateLimitType: "five_hour" });
      yield failed();
    });
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", expect.any(String), { resumeAt: iso(resetsAt), runner: RUNNER_ID, commits: null });
    await runner.claim();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(resetsAt), limit: "five_hour" },
    }), WT);
  });

  it("keeps a resetsAt that is 1 minute ahead", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield rejected({ resetsAt: (T0 + 60_000) / 1000 });
      yield failed();
    });
    await runner.startRun(claimed, start);
    expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", expect.any(String), { resumeAt: iso(T0 + 60_000), runner: RUNNER_ID, commits: null });
  });

  it.each([
    ["a rejected event, for example on overage", rejected],
    ["an assistant message with the rate_limit error", limitError],
  ])("does not pause when the query ends with no error after %s", async (_case, hit) => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield hit();
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
  });

  // A query that ends with error_max_turns after the messages.
  const endsWithError = (...messages: SDKMessage[]): Script =>
    async function* () {
      yield init("sdk-1");
      yield* messages;
      yield result({ subtype: "error_max_turns", is_error: true, result: "max turns" });
    };

  it.each([
    ["a rejected event on overage", () => [rejected({ isUsingOverage: true })]],
    ["a rejected event, then an allowed event", () => [rejected(), rejected({ status: "allowed" })]],
    ["a subagent message with the rate_limit error", () => [{ ...limitError(), parent_tool_use_id: "tool-1" } as SDKMessage]],
    [
      "an assistant message with the rate_limit error, then a reply of the agent",
      () => [limitError(), assistant([{ type: "text", text: "Done with the step." }])],
    ],
    ["a rejected event, then a reply of the agent", () => [rejected(), assistant([{ type: "text", text: "Done with the step." }])]],
  ])("fails the run on a later error after %s", async (_case, messages) => {
    const { fake, runner } = setup(endsWithError(...messages()));
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: "error_max_turns", runner: RUNNER_ID, commits: [] });
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
  });

  it("fails the run on any other error", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield { ...assistant([{ type: "text", text: "API Error: overloaded" }]), error: "overloaded" } as SDKMessage;
      yield result({ is_error: true, result: "overloaded" });
    });
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: "overloaded", runner: RUNNER_ID, commits: [] });
  });

  it("holds the claims, the resumes, the answers and the chat messages while a wakeup is not due; publishes and filings go on", async () => {
    const { fake, runner, calls, store } = setup(hitsLimit);
    fake.extractions.get.mockResolvedValue(extraction());
    fake.drafts.get.mockResolvedValue(draft());
    store.pending.push(
      limitWakeup(),
      wakeup({ id: "wq", runId: "run2", reason: "question-answered", refId: "q1" }),
      wakeup({ id: "wc", runId: "run3", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "wf", runId: "run4", reason: "file-extraction", refId: "e1" }),
      wakeup({ id: "wp", runId: "run5", reason: "scoping-complete", refId: "WT-12" }),
    );
    store.clock.now = RESET - 1;
    await runner.poll();
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(store.pending.map((w) => w.id)).toEqual(["wl", "wq", "wc", "wp"]);
    // The filing acked its wakeup, and the publish ran.
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wf");
    expect(fake.drafts.get).toHaveBeenCalledWith("WT-12");
    // The runner does not know the rateLimitType of a pause that it read from the store.
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(RESET), limit: null },
    }), WT);
  });

  it.each(["poll", "claim"] as const)("checks and reports the disks in each %s while a wakeup is not due", async (tick) => {
    const disks = [{ path: "/", free: 50 * 2 ** 30, size: 100 * 2 ** 30, error: null }];
    const disk = { minFree: 5 * 2 ** 30, check: vi.fn(async () => disks) };
    const { fake, runner, store } = setup(hitsLimit, createStore(), disk);
    store.pending.push(limitWakeup());
    for (const at of [T0, T0 + 60_000, T0 + 120_000]) {
      store.clock.now = at;
      await runner[tick]();
    }
    expect(disk.check).toHaveBeenCalled();
    expect(fake.disk.report).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: 5 * 2 ** 30, disks, held: false }, WT);
    expect(fake.runs.claim).not.toHaveBeenCalled();
  });

  it("pauses until the latest dueAt of the wakeups that are not due", async () => {
    const { fake, runner, store } = setup(hitsLimit);
    const later = RESET + 30 * 60_000;
    store.pending.push(limitWakeup(), limitWakeup({ id: "wl2", runId: "run2", refId: "run2", dueAt: iso(later) }));
    store.clock.now = RESET;
    await runner.claim();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(later), limit: null },
    }), WT);
  });

  it("keeps the pause in memory until resumeAt when the interrupt fails", async () => {
    const { fake, runner, store, logs, calls } = setup(async function* (ctx) {
      if (calls.length === 1) yield* hitsLimit(ctx);
      else {
        yield init("sdk-1");
        yield result();
      }
    });
    fake.runs.interrupt.mockRejectedValueOnce(new Error("API down"));
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    expect(store.pending).toEqual([]);
    expect(logs).toContain("interrupt run run1: Error: API down");
    store.clock.now = RESET - 1;
    await runner.poll();
    await runner.claim();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(RESET), limit: "five_hour" },
    }), WT);
    // The heartbeat check interrupts the run that stays running, and its wakeup waits for the end of the pause.
    fake.runs.list.mockResolvedValue([run({ id: "run1", lastHeartbeatAt: iso(T0) })]);
    await runner.poll();
    await runner.idle();
    expect(store.pending).toEqual([expect.objectContaining({ reason: "runner-restarted", dueAt: null })]);
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
    store.clock.now = RESET;
    fake.runs.list.mockResolvedValue([]);
    await runner.poll();
    await runner.idle();
    await runner.claim();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: expect.any(String) });
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
    expect(logs).toContain("usage limit: the limit is reset. Runs start again.");
  });

  it("resumes the same SDK session with the usage-limit prompt in a new runner, not before dueAt", async () => {
    const store = createStore();
    const first = setup(async function* () {
      yield init("sdk-7");
      yield rejected();
      yield failed();
    }, store);
    expect(await first.runner.startRun(claimed, start)).toBe("interrupted");
    await first.runner.stop();
    expect(store.current).toMatchObject({ status: "interrupted", sdkSessionId: "sdk-7" });
    expect(store.pending).toEqual([expect.objectContaining({ reason: "usage-limit", dueAt: iso(RESET) })]);

    // A new runner: it reads the pause from the pending wakeups.
    const second = setup(async function* () {
      yield init("sdk-7");
      yield result();
    }, store);
    store.clock.now = RESET - 1;
    await second.runner.claim();
    await second.runner.poll();
    await second.runner.idle();
    expect(second.calls).toHaveLength(0);
    expect(second.fake.runs.claim).not.toHaveBeenCalled();
    expect(second.fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0), resetsAt: iso(RESET), limit: null },
    }), WT);

    store.clock.now = RESET;
    await second.runner.poll();
    await second.runner.idle();
    await second.runner.claim();
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.options.resume).toBe("sdk-7");
    expect(second.calls[0]!.prompt).toBe(PROMPT);
    expect(store.pending).toEqual([]);
    expect(store.current).toMatchObject({ status: "done", error: null });
    expect(second.fake.runs.claim).toHaveBeenCalled();
    expect(second.fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
  });

  // The API lists the pending wakeups oldest first. The runner does not sort them by createdAt.
  it("resumes the due usage-limit wakeup of a run before its chat message that the API lists first", async () => {
    const { fake, runner, calls, store } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    store.current = run({ kind: "scoping", status: "interrupted", worktree: "/repo", sdkSessionId: "sdk-1" });
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Use SQLite." })]);
    store.pending.push(wakeup({ id: "wc", reason: "chat-reply", refId: "m1" }), limitWakeup());
    store.clock.now = RESET;
    await runner.poll();
    await runner.idle();
    await runner.poll();
    await runner.idle();
    expect(calls.map((c) => c.prompt.split("\n")[0])).toEqual([
      PROMPT,
      "The user wrote in the messages of the watch. Answer the message. Then stop and wait for the next message.",
    ]);
    expect(store.pending).toEqual([]);
  });

  it("acks a usage-limit wakeup of a run that is not interrupted, with no turn", async () => {
    const { runner, calls, store } = setup(hitsLimit);
    store.current = run({ kind: "scoping", status: "done", sdkSessionId: "sdk-1" });
    store.pending.push(limitWakeup());
    store.clock.now = RESET;
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(store.pending).toEqual([]);
  });

  it("interrupts a chat turn on a waiting run, and the turn after the reset leaves the run waiting", async () => {
    let limit = true;
    const { fake, runner, calls, store } = setup(async function* () {
      yield init("sdk-1");
      if (limit) {
        yield rejected();
        yield failed();
      } else yield result();
    });
    store.current = run({ kind: "scoping", status: "waiting", worktree: "/repo", sdkSessionId: "sdk-1" });
    fake.questions.list.mockImplementation(async (params) =>
      params?.status === "open" ? [question({ status: "open", answer: null })] : [],
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Use SQLite." })]);
    store.pending.push(wakeup({ id: "wc", reason: "chat-reply", refId: "m1" }));
    await runner.poll();
    await runner.idle();
    expect(store.current.status).toBe("interrupted");
    expect(store.pending).toEqual([expect.objectContaining({ reason: "usage-limit", dueAt: iso(RESET) })]);

    limit = false;
    store.clock.now = RESET;
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toBe([PROMPT, QUESTION_OPEN].join("\n"));
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
    expect(store.current.status).toBe("waiting");
  });

  it("interrupts a review turn on a waiting run with no open question, and the turn after the reset leaves the run waiting", async () => {
    let limit = true;
    const { fake, runner, calls, store } = setup(async function* () {
      yield init("sdk-1");
      if (limit) {
        yield rejected();
        yield failed();
      } else yield result();
    });
    // A scoping run on an issue waits for the publish of its draft. The draft of the run is not published: the
    // turn after the reset publishes it, and the run waits for the publish.
    store.current = run({ kind: "scoping", status: "waiting", worktree: "/repo", sdkSessionId: "sdk-1" });
    fake.drafts.get.mockResolvedValue(draft());
    store.pending.push(wakeup({ id: "wr", reason: "review-answered", refId: "r1" }));
    await runner.poll();
    await runner.idle();
    expect(store.current.status).toBe("interrupted");
    expect(store.current.chatBefore).toEqual({ status: "waiting", error: null });

    limit = false;
    store.clock.now = RESET;
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toBe(PROMPT);
    expect(fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
    expect(store.current.status).toBe("waiting");
  });

  describe("in a chat turn on a failed dev run", () => {
    const EARLIER = "push_branch failed: the gate found a secret.";
    // The failed run, the chat message to it, and a resume turn that opens a PR when openPr is set.
    function failedRun(first: Script, openPr = false) {
      const ctx = setup(async function* (args) {
        if (ctx.calls.length === 1) yield* first(args);
        else {
          yield init("sdk-1");
          if (openPr) await args.call("open_pr", { title: "Store the runs", body: "Adds a table." });
          yield result();
        }
      });
      const { fake, store } = ctx;
      store.current = run({
        kind: "dev",
        status: "failed",
        error: EARLIER,
        branch: "greg/wt-12-store-the-runs",
        worktree: "/wt",
        sdkSessionId: "sdk-1",
      });
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
      store.pending.push(wakeup({ id: "wc", reason: "chat-reply", refId: "m1" }));
      return ctx;
    }

    it("keeps the earlier error on the run at the chat turn, and the turn after the reset leaves the run failed with it", async () => {
      const { fake, runner, calls, store } = failedRun(hitsLimit);
      await runner.poll();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", {
        status: "running",
        error: null,
        wakeupId: "wc",
        wakeupIds: ["wc"],
        runner: expect.any(String),
        chatBefore: { status: "failed", error: EARLIER },
      });
      expect(store.current).toMatchObject({ status: "interrupted", chatBefore: { status: "failed", error: EARLIER } });
      expect(store.pending).toEqual([expect.objectContaining({ reason: "usage-limit" })]);

      store.clock.now = RESET;
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.prompt).toBe(PROMPT);
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: EARLIER, runner: RUNNER_ID, commits: null });
      expect(store.current).toMatchObject({ status: "failed", error: EARLIER });
    });

    it("ends the run done when the turn after the reset opens a PR", async () => {
      const { runner, store } = failedRun(hitsLimit, true);
      await runner.poll();
      await runner.idle();
      store.clock.now = RESET;
      await runner.poll();
      await runner.idle();
      expect(store.current).toMatchObject({ status: "done", error: null });
    });

    it("leaves the run failed with the earlier error after a stop in the chat turn and a restart", async () => {
      const first = failedRun(async function* ({ options }) {
        yield init("sdk-1");
        await new Promise((_, reject) =>
          options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      });
      await first.runner.poll();
      await vi.waitFor(() => expect(first.calls).toHaveLength(1));
      await first.runner.stop();
      expect(first.fake.runs.interrupt).toHaveBeenCalledWith("run1", "The runner stopped before the turn ended.", { runner: RUNNER_ID, commits: null });
      expect(first.store.pending).toEqual([expect.objectContaining({ reason: "runner-restarted" })]);

      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
      expect(first.store.current).toMatchObject({ status: "failed", error: EARLIER });
    });

    it("leaves the run failed with the earlier error after a crash in the chat turn and the heartbeat check", async () => {
      // The first runner crashes in the chat turn: its turn never ends, and it sends no more heartbeats.
      const first = failedRun(async function* () {
        yield init("sdk-1");
        await new Promise(() => {});
      });
      await first.runner.poll();
      await vi.waitFor(() => expect(first.calls).toHaveLength(1));
      expect(first.store.current).toMatchObject({ status: "running", error: null, chatBefore: { status: "failed", error: EARLIER } });

      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      first.store.clock.now = T0 + 4 * 60_000;
      first.store.current = { ...first.store.current, lastHeartbeatAt: iso(T0) };
      second.fake.runs.list.mockImplementation(async () =>
        first.store.current.status === "running" ? [first.store.current] : [],
      );
      await second.runner.poll();
      expect(second.fake.runs.interrupt).toHaveBeenCalledWith(
        "run1",
        "No heartbeat. The runner stopped without a clean shutdown.",
      );
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toMatch(/^The runner restarted before your last turn ended\./);
      expect(first.store.current).toMatchObject({ status: "failed", error: EARLIER });
    });

    it("sets chatBefore again on the next chat turn, and clears it on the change to running of a turn that is not a chat turn", async () => {
      const { fake, runner, store } = failedRun(async function* () {
        yield init("sdk-1");
        yield result();
      });
      await runner.poll();
      await runner.idle();
      expect(store.current).toMatchObject({ status: "failed", chatBefore: { status: "failed", error: EARLIER } });
      // A later chat turn on the run, after an answer that made it waiting again: no earlier error.
      store.current = { ...store.current, status: "waiting", error: null };
      store.pending.push(wakeup({ id: "wc2", reason: "chat-reply", refId: "m1" }));
      await runner.poll();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", {
        status: "running",
        error: null,
        wakeupId: "wc2",
        wakeupIds: ["wc2"],
        runner: expect.any(String),
        chatBefore: { status: "waiting", error: null },
      });
      expect(store.current.chatBefore).toEqual({ status: "waiting", error: null });
      // The turn of an answer is not a chat turn and not a restart: its change to running has no chatBefore,
      // and the API clears the chatBefore of the chat turn.
      store.current = { ...store.current, status: "waiting" };
      store.pending.push(wakeup({ id: "wa", reason: "question-answered", refId: "q1" }));
      await runner.poll();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "wa", wakeupIds: ["wa"], runner: expect.any(String) });
      expect(store.current.chatBefore).toBeNull();
    });
  });

  // A restart or usage-limit turn after a cut chat turn ends as the chat turn would have ended.
  describe("in a chat turn that a stop cuts", () => {
    const RESTART = /^The runner restarted before your last turn ended\./;
    const impl = (over: Parameters<typeof run>[0] = {}) =>
      run({ kind: "dev", branch: "greg/wt-12-store-the-runs", worktree: "/wt", sdkSessionId: "sdk-1", ...over });
    // A first turn that runs until the stop of the runner.
    const untilStop: Script = async function* ({ options }) {
      yield init("sdk-1");
      await new Promise((_, reject) =>
        options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    };
    // The first runner starts the turn of the wakeup on the run, and stops in it.
    async function cut(current: ReturnType<typeof run>, first: Wakeup) {
      const ctx = setup(untilStop);
      ctx.store.current = current;
      ctx.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
      ctx.store.pending.push(first);
      await ctx.runner.poll();
      await vi.waitFor(() => expect(ctx.calls).toHaveLength(1));
      await ctx.runner.stop();
      expect(ctx.store.current.status).toBe("interrupted");
      expect(ctx.store.pending).toEqual([expect.objectContaining({ reason: "runner-restarted" })]);
      return ctx;
    }
    const chatReply = wakeup({ id: "wc", reason: "chat-reply", refId: "m1" });
    const answered = wakeup({ id: "wa", reason: "question-answered", refId: "q1" });

    it("leaves a done dev run with no PR done after a restart", async () => {
      const first = await cut(impl({ status: "done" }), chatReply);
      expect(first.store.current.chatBefore).toEqual({ status: "done", error: null });
      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toMatch(RESTART);
      expect(second.fake.runs.update.mock.calls).toEqual([
        ["run1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: expect.any(String), chatBefore: { status: "done", error: null } }],
        ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
      ]);
      expect(first.store.current).toMatchObject({ status: "done", error: null });
    });

    it("leaves a done dev run with no PR done after a usage limit in the chat turn", async () => {
      let limit = true;
      const { runner, calls, store, fake } = setup(async function* () {
        yield init("sdk-1");
        if (limit) {
          yield rejected();
          yield failed();
        } else yield result();
      });
      store.current = impl({ status: "done" });
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
      store.pending.push(chatReply);
      await runner.poll();
      await runner.idle();
      expect(store.current).toMatchObject({ status: "interrupted", chatBefore: { status: "done", error: null } });

      limit = false;
      store.clock.now = RESET;
      await runner.poll();
      await runner.idle();
      expect(calls[1]!.prompt).toBe(PROMPT);
      expect(fake.runs.update).toHaveBeenCalledWith("run1", {
        status: "running",
        error: null,
        wakeupId: "wk1",
        wakeupIds: ["wk1"],
        runner: expect.any(String),
        chatBefore: { status: "done", error: null },
      });
      expect(store.current).toMatchObject({ status: "done", error: null });
    });

    it("leaves a waiting run waiting after a restart, when the answer came while it was interrupted, and the answer then resumes it", async () => {
      let open = true;
      const first = await cut(impl({ status: "waiting" }), chatReply);
      expect(first.store.current.chatBefore).toEqual({ status: "waiting", error: null });
      // The user answers the question while the run is interrupted.
      open = false;
      first.store.pending.push(wakeup({ id: "wa", reason: "question-answered", refId: "q1" }));

      const second = setup(async function* ({ call }) {
        yield init("sdk-1");
        if (second.calls.length === 2) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      }, first.store);
      second.fake.questions.list.mockImplementation(async (params) =>
        params?.status === "open" ? (open ? [question({ status: "open", answer: null })] : []) : [question()],
      );
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toMatch(RESTART);
      expect(second.fake.runs.update.mock.calls).toEqual([
        ["run1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: expect.any(String), chatBefore: { status: "waiting", error: null } }],
        ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
      ]);
      expect(first.store.current.status).toBe("waiting");

      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls).toHaveLength(2);
      expect(second.calls[1]!.prompt).toContain("Keep it local.");
      expect(second.fake.runs.update).toHaveBeenNthCalledWith(3, "run1", { status: "running", error: null, wakeupId: "wa", wakeupIds: ["wa"], runner: expect.any(String) });
      expect(first.store.current).toMatchObject({ status: "done", error: null, chatBefore: null });
      expect(first.store.pending).toEqual([]);
    });

    it("does not say that the run still waits for the answer when the restart turn fails after the answer came while the run was interrupted", async () => {
      const first = await cut(impl({ status: "waiting" }), chatReply);
      // The user answers the question while the run is interrupted: no question is open.
      first.store.pending.push(answered);
      const second = setup(async function* () {
        throw new Error("overloaded");
      }, first.store);
      second.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [question()]));
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toMatch(RESTART);
      expect(second.fake.runs.addMessage).toHaveBeenCalledWith("run1", {
        text: "The agent could not reply: Error: overloaded. Your answer resumes it.",
        note: true,
      }, { timeoutMs: POST_TIMEOUT_MS });
      expect(second.fake.runs.addMessage).not.toHaveBeenCalledWith("run1", {
        text: expect.stringContaining("still waits for your answer"),
        note: true,
      }, { timeoutMs: POST_TIMEOUT_MS });
      expect(second.fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: null });
      expect(first.store.current.status).toBe("waiting");
    });

    it("leaves a done handoff run done after a restart when its PR merged while the run was interrupted, and tells the user in the messages", async () => {
      const handoff = run({ kind: "handoff", status: "done", branch: "greg/wt-12", worktree: "/wt", sdkSessionId: "sdk-1" });
      const first = await cut(handoff, chatReply);
      expect(first.store.current.chatBefore).toEqual({ status: "done", error: null });
      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      second.github.findOpenPr.mockResolvedValue(null);
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls).toHaveLength(0);
      expect(second.fake.runs.addMessage).toHaveBeenCalledWith("run1", {
        text: "The agent could not reply: greg/wt-12 has no open PR.",
        note: true,
      }, { timeoutMs: POST_TIMEOUT_MS });
      expect(second.fake.runs.update.mock.calls.at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(first.store.current).toMatchObject({ status: "done", error: null });
    });

    it("runs a restart turn with no chatBefore as a turn that is not a chat turn: a dev run with no PR fails", async () => {
      // The turn of an answer is not a chat turn: its change to running has no chatBefore.
      const first = await cut(impl({ status: "waiting" }), answered);
      expect(first.store.current.chatBefore).toBeNull();
      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      await second.runner.poll();
      await second.runner.idle();
      expect(second.fake.runs.update.mock.calls).toEqual([
        ["run1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: expect.any(String) }],
        ["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }],
      ]);
    });

    it("leaves a restart turn with no chatBefore waiting only when a question is open", async () => {
      const first = await cut(impl({ status: "waiting" }), answered);
      // The agent asked again in the cut turn.
      const second = setup(async function* () {
        yield init("sdk-1");
        yield result();
      }, first.store);
      second.fake.questions.list.mockImplementation(async (params) =>
        params?.status === "open" ? [question({ status: "open", answer: null })] : [],
      );
      await second.runner.poll();
      await second.runner.idle();
      expect(second.calls[0]!.prompt).toBe(
        `The runner restarted before your last turn ended. Check the state of the worktree, then continue the work.\n${QUESTION_OPEN}`,
      );
      expect(second.fake.runs.update.mock.calls).toEqual([
        ["run1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: expect.any(String) }],
        ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
      ]);
    });
  });

  it("pauses again with the new reset time when a turn hits the limit again after a resume", async () => {
    const { fake, runner, calls, store } = setup(async function* () {
      yield init("sdk-1");
      yield rejected({ resetsAt: (calls.length === 1 ? RESET : RESET + 5 * 60 * 60_000) / 1000 });
      yield failed();
    });
    expect(await runner.startRun(claimed, start)).toBe("interrupted");
    store.clock.now = RESET;
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toBe(PROMPT);
    const next = RESET + 5 * 60 * 60_000;
    expect(fake.runs.interrupt).toHaveBeenLastCalledWith("run1", expect.any(String), { resumeAt: iso(next), runner: RUNNER_ID, commits: null });
    expect(store.current.status).toBe("interrupted");
    await runner.claim();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(RESET), resetsAt: iso(next), limit: "five_hour" },
    }), WT);
  });

  it("claims and resumes when no usage-limit wakeup is pending", async () => {
    const { fake, runner, calls, store } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    store.current = run({ kind: "scoping", status: "interrupted", worktree: "/repo", sdkSessionId: "sdk-1" });
    store.pending.push(wakeup({ id: "wr", reason: "runner-restarted", refId: "run1" }));
    await runner.poll();
    await runner.idle();
    await runner.claim();
    expect(calls).toHaveLength(1);
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
  });
});
