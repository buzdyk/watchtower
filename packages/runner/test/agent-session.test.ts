import type { HookCallback, HookInput, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_FLUSH_MS, endSession, runSession } from "../src/agent-session.ts";
import { SERVER } from "../src/mcp-servers.ts";
import { activityLog } from "../src/tool-activity.ts";
import { assistant, init, result } from "./fakes.ts";

// The fake of the runs api of a session: each call resolves at once.
function fakeRuns() {
  return {
    update: vi.fn(async () => ({})),
    addMessage: vi.fn(async () => ({})),
    addActivity: vi.fn(async () => ({})),
    addUsage: vi.fn(async () => ({})),
  };
}

const mask = (text: string) => text.replaceAll("s3cret", "***");
const text = (t: string, parent: string | null = null) => assistant([{ type: "text", text: t }], parent);
const rateEvent = (info: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: info, session_id: "sdk-1" }) as unknown as SDKMessage;
const limited = (parent: string | null = null) =>
  ({ type: "assistant", message: { content: [] }, parent_tool_use_id: parent, error: "rate_limit", session_id: "sdk-1" }) as unknown as SDKMessage;
const failedResult = result({ is_error: true, result: "API Error: s3cret" });

// One session on a query that yields the messages, or that runs the script. Returns the end, the runs api and the
// options that the query got.
async function session(
  messages: SDKMessage[] | ((options: Options) => AsyncGenerator<SDKMessage>),
  over: Partial<Parameters<typeof runSession>[0]> = {},
) {
  const runs = fakeRuns();
  const client = { runs } as unknown as Parameters<typeof runSession>[0]["client"];
  const log = vi.fn();
  const activity = activityLog({ client, runId: "run1", mask, log });
  const calls: Options[] = [];
  const query = (params: { prompt: string; options: Options }) => {
    calls.push(params.options);
    if (typeof messages === "function") return messages(params.options);
    return (async function* () {
      yield* messages;
    })();
  };
  const end = await runSession({
    client,
    query,
    log,
    mask,
    runId: "run1",
    prompt: "go",
    options: { cwd: "/repo" },
    abortController: new AbortController(),
    activity,
    hooks: { PreToolUse: [] },
    stopAfter: { tools: [], reason: () => null },
    usage: "turn",
    sdkSessionId: null,
    ...over,
  });
  return { end, runs, options: calls[0], activity, log };
}

describe("runSession", () => {
  it("merges the hooks of the kind with the activity hooks, gates PreToolUse, and stops after the stop tools", async () => {
    const deny: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
    const kindPost = { hooks: [async () => ({})] };
    const kindFailure = { hooks: [async () => ({})] };
    let reason: string | null = null;
    const { options, runs, activity } = await session([], {
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [deny] }], PostToolUse: [kindPost], PostToolUseFailure: [kindFailure] },
      stopAfter: { tools: ["ask_question", "op_finish"], reason: () => reason },
    });
    const hooks = options!.hooks!;
    expect(hooks.PostToolUse!.map((m) => m.matcher)).toEqual([`mcp__${SERVER}__ask_question`, `mcp__${SERVER}__op_finish`, undefined, undefined]);
    expect(hooks.PostToolUse![2]).toBe(kindPost);
    expect(hooks.PostToolUse![3]).toBe(activity.hooks.PostToolUse[0]);
    expect(hooks.PostToolUseFailure).toEqual([...activity.hooks.PostToolUseFailure, kindFailure]);
    expect(hooks.Stop).toBe(activity.hooks.Stop);
    expect(options!.abortController).toBeInstanceOf(AbortController);
    const signal = new AbortController().signal;
    const stop = hooks.PostToolUse![0]!.hooks[0]!;
    expect(await stop({} as HookInput, undefined, { signal })).toEqual({});
    reason = "Waiting for an answer in Watch Tower.";
    expect(await stop({} as HookInput, undefined, { signal })).toEqual({ continue: false, stopReason: reason });
    // The gate of the activity log records the denied call.
    const pre = hooks.PreToolUse![0]!;
    expect(pre.matcher).toBe("Bash");
    const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "/repo" };
    await pre.hooks[0]!(input as HookInput, "t1", { signal });
    await activity.flush();
    expect(runs.addActivity).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "denied" }), expect.anything());
  });

  it("updates the run with a new SDK session, and calls onStart and onInit", async () => {
    const order: string[] = [];
    const onStart = vi.fn(async () => void order.push("start"));
    const onInit = vi.fn(async () => void order.push("init"));
    const { end, runs } = await session([init("sdk-2"), init("sdk-2"), result()], { sdkSessionId: "sdk-1", onStart, onInit });
    expect(runs.update).toHaveBeenCalledTimes(1);
    expect(runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-2" });
    expect(order).toEqual(["start", "init", "init"]);
    expect(end).toEqual({ error: null, stopped: false, sdkSessionId: "sdk-2", queried: true, replied: false, rateLimit: null });
  });

  it("posts the masked text of the agents, and replied counts only the main agent", async () => {
    const agentCall = assistant([{ type: "tool_use", id: "a1", name: "Agent", input: { description: "Review" } }]);
    const sub = await session([agentCall, text("sub s3cret", "a1"), result()]);
    expect(sub.runs.addMessage).toHaveBeenCalledWith("run1", { text: "sub ***", subagent: { id: "a1", label: "Review" } }, expect.anything());
    expect(sub.end.replied).toBe(false);
    const main = await session([text("hi s3cret"), result()]);
    expect(main.runs.addMessage).toHaveBeenCalledWith("run1", { text: "hi ***", subagent: null }, expect.anything());
    expect(main.end.replied).toBe(true);
  });

  it("gives the masked error of the result, and posts its usage with the source", async () => {
    const usage = { "claude-x": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.01, contextWindow: 1, maxOutputTokens: 1 } };
    const { end, runs, activity } = await session([result({ is_error: true, result: "boom s3cret", modelUsage: usage })], { usage: "ops" });
    expect(end.error).toBe("boom ***");
    await activity.flush();
    expect(runs.addUsage).toHaveBeenCalledWith("run1", expect.objectContaining({ source: "ops" }), expect.anything());
  });

  it.each<[string, SDKMessage[], { resetsAt: number | undefined; limit: string | null } | null]>([
    ["no event", [failedResult], null],
    ["a rejected event", [rateEvent({ status: "rejected", resetsAt: 1000, rateLimitType: "five_hour" }), failedResult], { resetsAt: 1000, limit: "five_hour" }],
    ["a rejected event, then a success result", [rateEvent({ status: "rejected", resetsAt: 1000, rateLimitType: "five_hour" }), result()], { resetsAt: 1000, limit: "five_hour" }],
    ["a rejected event on overage", [rateEvent({ status: "rejected", isUsingOverage: true }), failedResult], null],
    ["a rejected event with the overage rejected", [rateEvent({ status: "rejected", isUsingOverage: true, overageStatus: "rejected" }), failedResult], { resetsAt: undefined, limit: null }],
    ["a rejected event, then one that allows", [rateEvent({ status: "rejected" }), rateEvent({ status: "allowed" }), failedResult], null],
    ["a rejected event, then a message of the agent", [rateEvent({ status: "rejected" }), text("go on"), failedResult], null],
    ["the rate_limit error of the agent", [limited(), failedResult], { resetsAt: undefined, limit: null }],
    ["the rate_limit error of the agent, then a message of the agent", [limited(), text("go on"), failedResult], null],
    ["the rate_limit error of a subagent", [limited("a1"), failedResult], null],
  ])("rateLimit after %s", async (_name, messages, want) => {
    expect((await session(messages)).end.rateLimit).toEqual(want);
  });

  it("gives the masked message of a query that throws, and stopped after the abort", async () => {
    const thrown = await session(async function* () {
      yield init("sdk-1");
      throw new Error("exited s3cret");
    });
    expect(thrown.end).toMatchObject({ error: "exited ***", stopped: false, queried: true });
    const named = await session(async function* () {
      throw new Error("exited");
    }, { errorText: String });
    expect(named.end.error).toBe("Error: exited");
    const abortController = new AbortController();
    const aborted = await session(
      async function* () {
        yield result({ is_error: true, result: "cut" });
        abortController.abort();
        throw new Error("aborted");
      },
      { abortController },
    );
    expect(aborted.end).toMatchObject({ error: null, stopped: true, queried: true });
  });

  it("runs no query after an abort before the session", async () => {
    const abortController = new AbortController();
    abortController.abort();
    const onStart = vi.fn(async () => {});
    const { end, options } = await session([result()], { abortController, onStart });
    expect(options).toBeUndefined();
    expect(onStart).not.toHaveBeenCalled();
    expect(end).toMatchObject({ stopped: true, queried: false });
  });
});

describe("endSession", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["one", true, 1],
    ["no", false, 0],
  ])("posts %s stop of the agent when queried is %s", async (_count, queried, posts) => {
    const runs = fakeRuns();
    const log = vi.fn();
    const activity = activityLog({ client: { runs } as never, runId: "run1", mask, log });
    expect(await endSession({ activity, queried, runId: "run1", log })).toBe(true);
    expect(runs.addActivity).toHaveBeenCalledTimes(posts);
  });

  it("gives false and logs after ACTIVITY_FLUSH_MS when the posts do not end", async () => {
    vi.useFakeTimers();
    const runs = { ...fakeRuns(), addActivity: vi.fn(() => new Promise(() => {})) };
    const log = vi.fn();
    const activity = activityLog({ client: { runs } as never, runId: "run1", mask, log });
    const ended = endSession({ activity, queried: true, runId: "run1", log });
    await vi.advanceTimersByTimeAsync(ACTIVITY_FLUSH_MS);
    expect(await ended).toBe(false);
    expect(log).toHaveBeenCalledWith(`activity run1: 1 posts not sent after ${ACTIVITY_FLUSH_MS} ms. The run gets its status.`);
  });
});
