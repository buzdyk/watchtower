import type { HookCallback, McpSdkServerConfigWithInstance, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, type Client, DRAIN_MS, drainedError, Run, RUN_IS_NOT_RUNNING, RUN_IS_RUNNING, RUN_TURN_OF_OTHER_RUNNER, UnreadableRunError, WAKEUP_NOT_PENDING } from "@watchtower/contract";
import { fixedSettings } from "../src/config.ts";
import { LinearLastingError, LinearWorkspaceError } from "../src/linear.ts";
import { SETUP_RUNNER_STOP } from "../src/claim.ts";
import { DRAINED_NOTE_LOST, DRAINED_PROMPT, drainedPrompt, drainRequest, RESTART_PROMPT, USAGE_LIMIT_PROMPT } from "../src/prompts.ts";
import { ACTIVITY_FLUSH_MS, createRunner, type RunnerDeps, STOP_ACK_TIMEOUT_MS, STOP_JOBS_TIMEOUT_MS } from "../src/runner.ts";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import { createWorktrees, type ExecFn } from "../src/worktree.ts";
import {
  assistant,
  deferred,
  draft,
  extraction,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  fakeQuery,
  init,
  issue,
  message,
  question,
  result,
  review,
  run,
  RUNNER_ID,
  serveRuns,
  settled,
  STACK_TARGETS,
  TEST_LEASE,
  wakeup,
  watchWithRuns,
  type Script,
  memoryBundleFs,
  fakeProcesses,
  shortPostWaits,
} from "./fakes.ts";

// A claimed scoping run, and how the runner starts its agent.
const claimed = run({ kind: "scoping" });
const start = { kind: "scoping" as const, prompt: "Scope it.", cwd: "/repo", branch: null, worktree: null };
// The default pollMs of createRunner.
const POLL_MS = 5_000;

// A poll skips a wakeup whose resume started no turn or threw: the next poll, and each poll less than pollMs after
// the end of the resume. Runs the poll that skips the wakeup, then moves the clock of the runner by pollMs, so that
// the next poll tries the wakeup again.
async function skipPoll(runner: { poll(): Promise<void>; idle(): Promise<void> }, pass: () => void): Promise<void> {
  await runner.poll();
  await runner.idle();
  pass();
}

// A run that the API gives back on a resume. By default it waits for the answer to its question.
const stored = (over: Parameters<typeof run>[0] = {}) =>
  run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1", worktree: "/repo", lastHeartbeatAt: claimed.createdAt, ...over });

// The run run1 has an open question.
function openQuestion(fake: ReturnType<typeof fakeClient>["fake"]) {
  fake.questions.list.mockImplementation(async (params) =>
    params?.status === "open" && params.runId === "run1" ? [question({ status: "open", answer: null })] : [],
  );
}

function setup(script: Script, heartbeatMs = 60_000, env: NodeJS.ProcessEnv = {}, over: Partial<RunnerDeps> = {}) {
  const { fake, client } = fakeClient();
  // The draft of WT-12 is published, so a turn of the scoping run ends it done. The tests of the draft
  // publish give a draft that is not published.
  fake.drafts.get.mockResolvedValue(draft({ completedAt: claimed.createdAt }));
  const q = fakeQuery(script);
  const linear = fakeLinear();
  const worktrees = fakeWorktrees();
  const github = fakeGitHub();
  const logs: string[] = [];
  // The time for the runner. A test moves it.
  const clock = { now: 0 };
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    linear,
    github,
    worktrees,
    toolset: q.toolset,
    heartbeatMs,
    env,
    log: (line) => logs.push(line),
    now: () => clock.now,
    ...over,
  });
  fake.runs.get.mockImplementation(async (id: string) => stored({ id }));
  return { fake, runner, calls: q.calls, linear, worktrees, github, logs, clock };
}

describe("startRun", () => {
  it("starts the agent with a heartbeat on the run, stores the SDK session ID on the run and ends done", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.update).toHaveBeenNthCalledWith(1, "run1", { worktree: null, branch: null, cwd: "/repo" });
    expect(fake.runs.heartbeat).toHaveBeenCalledWith("run1");
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" });
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: [] });
    const options = calls[0]!.options;
    expect(options.cwd).toBe("/repo");
    expect(options.resume).toBeUndefined();
    expect(options.mcpServers).toHaveProperty("watchtower");
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
  });

  it("asks the SDK for the text of each subagent", async () => {
    const { runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(calls[0]!.options.forwardSubagentText).toBe(true);
  });

  it("posts the text of each assistant message and skips messages without text", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield assistant([
        { type: "text", text: "Reading the spec." },
        { type: "tool_use", id: "t1", name: "Read", input: {} },
        { type: "text", text: "Found the route." },
      ]);
      yield assistant([{ type: "tool_use", id: "t2", name: "Edit", input: {} }]);
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "Reading the spec.\n\nFound the route.",
      subagent: null,
    }, { timeoutMs: POST_TIMEOUT_MS });
  });

  describe("a message post that the api does not answer", () => {
    const script = async function* () {
      yield init("sdk-1");
      yield assistant([{ type: "text", text: "Found the route." }]);
      yield result();
    };
    const posted = ["run1", { text: "Found the route.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }];

    async function startWith(fake: ReturnType<typeof setup>["fake"], runner: ReturnType<typeof setup>["runner"], ms: number) {
      vi.useFakeTimers();
      try {
        const started = runner.startRun(claimed, start);
        await vi.waitFor(() => expect(fake.runs.addMessage).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(ms);
        return await started;
      } finally {
        vi.useRealTimers();
      }
    }

    it("is tried again after 1 s, and the message is posted", async () => {
      const { fake, runner, logs } = setup(script);
      fake.runs.addMessage.mockRejectedValueOnce(new TypeError("fetch failed"));
      expect(await startWith(fake, runner, 1_000)).toBe("done");
      expect(fake.runs.addMessage.mock.calls).toEqual([posted, posted]);
      expect(logs.filter((l) => l.startsWith("message "))).toEqual([]);
    });

    it("is logged and dropped after the 3rd try, and the run goes on", async () => {
      const { fake, runner, logs } = setup(script);
      fake.runs.addMessage.mockRejectedValue(new ApiRequestError(504, null));
      expect(await startWith(fake, runner, 3_000)).toBe("done");
      expect(fake.runs.addMessage).toHaveBeenCalledTimes(3);
      expect(logs.filter((l) => l.startsWith("message "))).toHaveLength(1);
    });

    it("is logged and dropped at once, with no retry, when the api answers with an error", async () => {
      const { fake, runner, logs } = setup(script);
      fake.runs.addMessage.mockRejectedValueOnce(new ApiRequestError(400, null));
      expect(await startWith(fake, runner, 0)).toBe("done");
      expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
      expect(logs.filter((l) => l.startsWith("message "))).toHaveLength(1);
    });
  });

  it("records each tool call, end of a turn and subagent of the run, masked, before the run ends", async () => {
    const signal = new AbortController().signal;
    const fire = (hook: HookCallback | undefined, input: Record<string, unknown>) =>
      hook!({ session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", ...input } as never, undefined, { signal });
    const { fake, runner } = setup(
      async function* ({ options }) {
        yield init("sdk-1");
        const hooks = options.hooks!;
        // The recorder is the last PostToolUse matcher, with no matcher string: it sees each tool.
        const post = hooks.PostToolUse!.at(-1)!;
        expect(post.matcher).toBeUndefined();
        await fire(post.hooks[0], {
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: "echo gh-secret-123" },
          tool_response: { stdout: "gh-secret-123" },
          tool_use_id: "toolu_1",
          duration_ms: 40,
        });
        const agent = { agent_id: "agent-1", agent_type: "Explore" };
        await fire(hooks.SubagentStart![0]!.hooks[0], { hook_event_name: "SubagentStart", ...agent });
        await fire(hooks.PostToolUseFailure![0]!.hooks[0], {
          hook_event_name: "PostToolUseFailure",
          tool_name: "Read",
          tool_input: { file_path: "/repo/missing.ts" },
          tool_use_id: "toolu_2",
          error: "ENOENT",
          ...agent,
        });
        await fire(hooks.SubagentStop![0]!.hooks[0], { hook_event_name: "SubagentStop", stop_hook_active: false, agent_transcript_path: "/t2", ...agent });
        await fire(hooks.Stop![0]!.hooks[0], { hook_event_name: "Stop", stop_hook_active: false });
        yield result();
      },
      60_000,
      { GH_TOKEN: "gh-secret-123" },
    );
    // Each post ends after a delay, so a status that does not wait for the posts sees fewer than 5.
    const addActivity = fake.runs.addActivity.getMockImplementation()!;
    let finished = 0;
    fake.runs.addActivity.mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const stored = await addActivity(...args);
      finished += 1;
      return stored;
    });
    let postedBeforeEnd = 0;
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status) postedBeforeEnd = finished;
      return run({ id });
    });

    expect(await runner.startRun(claimed, start)).toBe("done");
    const posted = fake.runs.addActivity.mock.calls;
    expect(posted.map(([runId, a]) => [runId, a.kind, a.tool ?? null, a.status ?? null])).toEqual([
      ["run1", "tool", "Bash", "ok"],
      ["run1", "subagent-start", null, null],
      ["run1", "tool", "Read", "error"],
      ["run1", "subagent-stop", null, null],
      ["run1", "stop", null, null],
    ]);
    expect(posted[0]![1]).toMatchObject({ summary: "echo [redacted]", durationMs: 40, agent: null });
    expect(posted[2]![1]).toMatchObject({ summary: "/repo/missing.ts", agent: { id: "agent-1", type: "Explore" } });
    expect(JSON.stringify(posted)).not.toContain("gh-secret-123");
    expect(postedBeforeEnd).toBe(5);
  });

  it("gives the run its status after ACTIVITY_FLUSH_MS when an activity post does not end", async () => {
    const signal = new AbortController().signal;
    const { fake, runner, logs } = setup(async function* ({ options }) {
      yield init("sdk-1");
      const record = options.hooks!.Stop![0]!.hooks[0]!;
      await record({ session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false } as never, undefined, { signal });
      yield result();
    });
    // The API never answers the post.
    fake.runs.addActivity.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      let outcome: string | undefined;
      const started = runner.startRun(claimed, start).then((o) => (outcome = o));
      await vi.advanceTimersByTimeAsync(ACTIVITY_FLUSH_MS - 1);
      expect(outcome).toBeUndefined();
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID });
      await vi.advanceTimersByTimeAsync(1);
      await started;
      expect(outcome).toBe("done");
      expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, activityPartial: true, commits: [] });
      expect(logs).toContain(`activity run1: 1 posts not sent after ${ACTIVITY_FLUSH_MS} ms. The run gets its status.`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no activityPartial when the activity posts end before ACTIVITY_FLUSH_MS", async () => {
    const signal = new AbortController().signal;
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      const record = options.hooks!.Stop![0]!.hooks[0]!;
      await record({ session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false } as never, undefined, { signal });
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.addActivity).toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: [] });
  });

  it("sends activityPartial on the interrupt of a stopped turn when an activity post does not end", async () => {
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      await untilAborted(options);
    });
    // The API never answers the post of the stop activity of the aborted turn.
    fake.runs.addActivity.mockImplementation(() => new Promise(() => {}));
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
    vi.useFakeTimers();
    try {
      const stopped = runner.stop();
      await vi.advanceTimersByTimeAsync(ACTIVITY_FLUSH_MS);
      expect(await run).toBe("interrupted");
      await vi.runAllTimersAsync();
      await stopped;
      expect(fake.runs.interrupt).toHaveBeenCalledWith("run1", STOPPED, { runner: RUNNER_ID, commits: [], activityPartial: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the beats at the end of the turn, before the wait for the activity posts", async () => {
    const signal = new AbortController().signal;
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      const record = options.hooks!.Stop![0]!.hooks[0]!;
      await record({ session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false } as never, undefined, { signal });
      yield result();
    }, 1_000);
    // The API never answers the post, so the end of the turn waits ACTIVITY_FLUSH_MS.
    let posted = false;
    fake.runs.addActivity.mockImplementation(() => {
      posted = true;
      return new Promise(() => {});
    });
    vi.useFakeTimers();
    try {
      const started = runner.startRun(claimed, start);
      await vi.waitFor(() => expect(posted).toBe(true));
      await vi.advanceTimersByTimeAsync(0);
      const beats = fake.runs.heartbeat.mock.calls.length;
      await vi.advanceTimersByTimeAsync(ACTIVITY_FLUSH_MS);
      await started;
      expect(fake.runs.heartbeat).toHaveBeenCalledTimes(beats);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a tool call that the push gate denies, and the gate still denies it", async () => {
    const signal = new AbortController().signal;
    let output: unknown;
    const { fake, runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      const gate = options.hooks!.PreToolUse![0]!.hooks[0]!;
      const pre = { session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "PreToolUse" };
      output = await gate(
        { ...pre, tool_name: "Bash", tool_input: { command: "git push origin main" }, tool_use_id: "toolu_9" } as never,
        "toolu_9",
        { signal },
      );
      // The gate allows a read, and the record keeps no row for it: its PostToolUse hook records it.
      await gate({ ...pre, tool_name: "Read", tool_input: { file_path: "/repo/a.ts" }, tool_use_id: "toolu_10" } as never, "toolu_10", { signal });
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(fake.runs.addActivity.mock.calls).toEqual([
      [
        "run1",
        expect.objectContaining({
          kind: "tool",
          tool: "Bash",
          summary: "git push origin main",
          status: "denied",
          durationMs: null,
          inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          toolUseId: "toolu_9",
          agent: null,
        }),
        { timeoutMs: POST_TIMEOUT_MS },
      ],
      // The fake query fires no Stop hook, so the runner posts the stop.
      ["run1", { kind: "stop", agent: null, at: expect.any(String) }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  it("does not post an API error from the SDK as an agent message", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield { ...assistant([{ type: "text", text: "API Error: overloaded" }]), error: "overloaded" } as SDKMessage;
      yield result({ is_error: true, result: "overloaded" });
    });
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
  });

  it("posts the text before a cut at the output token limit, not the API error after it", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield assistant([{ type: "text", text: "The plan has three" }]);
      // The SDK sends this message after the text when the response hits the token limit.
      const cut = "API Error: Claude's response exceeded the 32000 output token maximum.";
      yield { ...assistant([{ type: "text", text: cut }]), error: "max_output_tokens" } as SDKMessage;
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The plan has three", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("starts the agent without the secrets, the API URL and the make state of the runner, with the run marker", async () => {
    const env = {
      LINEAR_TOKEN: "lin_api_secret",
      WATCHTOWER_API_URL: "http://localhost:8100",
      WORKTREE_RUNNER: "1",
      MAKEFLAGS: " -- WORKTREE_RUNNER=1 DATA=/tmp/x",
      MFLAGS: "-s",
      MAKELEVEL: "1",
      HOME: "/home/agent",
      WATCHTOWER_RUN: "",
    };
    const { runner, calls } = setup(async function* () {
      yield init("sdk-1");
      yield result();
    }, 60_000, env);
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(calls[0]!.options.env).toEqual({ HOME: "/home/agent", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", WATCHTOWER_RUN_ID: claimed.id, VITEST_MAX_WORKERS: "2" });
  });

  it("masks the runner secrets in the error when the query throws", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret" };
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      throw new Error("x lin_api_secret");
    }, 60_000, env);
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "failed", error: "Error: x [redacted]", runner: RUNNER_ID, commits: [] });
  });

  it("masks the runner secrets in the agent text", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret", HOME: "/home/agent" };
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield assistant([{ type: "text", text: "The .env has LINEAR_TOKEN=lin_api_secret in /home/agent." }]);
      yield result({ is_error: true, result: "Failed with lin_api_secret" });
    }, 60_000, env);
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: "The .env has LINEAR_TOKEN=[redacted] in /home/agent.",
      subagent: null,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "Failed with [redacted]", runner: RUNNER_ID, commits: [] });
  });

  it("masks the runner secrets in the text of a watchtower tool call", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret" };
    const { fake, runner } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("record_extraction", { title: "Rotate lin_api_secret", body: "", team: "WT" });
      yield result();
    }, 60_000, env);
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.extractions.record).toHaveBeenCalledWith(expect.objectContaining({ title: "Rotate [redacted]" }));
  });

  it("masks the runner secrets in the arguments of a Linear call", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret" };
    const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    const listTools = async () => [{ name: "get_issue", inputSchema: { type: "object" as const } }];
    const linearMcp = () => ({ listTools, instructions: async () => undefined, callTool });
    const { runner } = setup(async function* ({ options }) {
      yield init("sdk-1");
      // Connects to the Linear proxy, as Claude Code does through the Agent SDK.
      const server = options.mcpServers!.linear as McpSdkServerConfigWithInstance;
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(serverSide);
      const linear = new McpClient({ name: "test", version: "1.0.0" });
      await linear.connect(clientSide);
      await linear.callTool({ name: "get_issue", arguments: { id: "x lin_api_secret" } });
      yield result();
    }, 60_000, env, { linearToken: "lin", linearMcp });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(callTool).toHaveBeenCalledWith("get_issue", { id: "x [redacted]" }, expect.any(AbortSignal));
  });

  it("tags the text of a subagent with the ID and the label of its Agent call", async () => {
    const env = { LINEAR_TOKEN: "lin_api_secret" };
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield assistant([
        { type: "text", text: "I start the grills." },
        { type: "tool_use", id: "a1", name: "Agent", input: { description: "Grill: State", prompt: "x" } },
      ]);
      // A call per message, as the SDK streams one block per message.
      yield assistant([
        { type: "tool_use", id: "a2", name: "Agent", input: { description: " ", subagent_type: "reviewer", prompt: "x" } },
      ]);
      yield assistant([{ type: "tool_use", id: "a3", name: "Agent", input: { prompt: "x" } }]);
      yield assistant([{ type: "tool_use", id: "a4", name: "Agent", input: { description: "Grill lin_api_secret" } }]);
      // The parallel subagents interleave.
      // The SDK sends the thinking of each agent too. The messages of the watch do not show it.
      yield assistant([{ type: "thinking", thinking: "Main thinking.", signature: "s1" }]);
      yield assistant([
        { type: "thinking", thinking: "State thinking.", signature: "s2" },
        { type: "text", text: "State 1." },
      ], "a1");
      yield assistant([{ type: "thinking", thinking: "Review thinking.", signature: "s3" }], "a2");
      yield assistant([{ type: "text", text: "Review 1." }], "a2");
      yield assistant([{ type: "text", text: "State 2." }], "a1");
      yield assistant([{ type: "text", text: "Plain." }], "a3");
      yield assistant([{ type: "text", text: "Masked lin_api_secret." }], "a4");
      // A subagent whose Agent call the runner did not see, for example after a resume.
      yield assistant([{ type: "text", text: "Unknown." }], "a9");
      // The Agent call of a subagent labels the nested subagent.
      yield assistant([{ type: "tool_use", id: "a5", name: "Agent", input: { description: "Nested" } }], "a1");
      yield assistant([{ type: "text", text: "Nested 1." }], "a5");
      yield assistant([{ type: "text", text: "All grills are done." }]);
      yield result();
    }, 60_000, env);
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: "I start the grills.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "State 1.", subagent: { id: "a1", label: "Grill: State" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "Review 1.", subagent: { id: "a2", label: "reviewer" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "State 2.", subagent: { id: "a1", label: "Grill: State" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "Plain.", subagent: { id: "a3", label: "Subagent" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "Masked [redacted].", subagent: { id: "a4", label: "Grill [redacted]" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "Unknown.", subagent: { id: "a9", label: "Subagent" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "Nested 1.", subagent: { id: "a5", label: "Nested" } }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "All grills are done.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(JSON.stringify(fake.runs.addMessage.mock.calls)).not.toContain("thinking");
  });

  // A runner with a Linear MCP server. listTools fails when `up` is false, so the run has no Linear tools.
  function withLinear(script: Script, up = true) {
    const { fake, client } = fakeClient();
    const { query, toolset, calls } = fakeQuery(script);
    const listTools = async () => {
      if (!up) throw new Error("Linear is down");
      return [{ name: "get_issue", inputSchema: { type: "object" as const } }];
    };
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query,
      toolset,
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      linearToken: "lin",
      linearMcp: () => ({ listTools, instructions: async () => undefined, callTool: vi.fn() }),
      log: () => {},
    });
    return { fake, runner, calls };
  }

  // Only a chat run gets suggest_issues (ADR 0038). A run of an ops or a check watch has no issue, and gets none, also
  // with the Linear tools.
  it("gives no suggest_issues to a run in a watch without an issue, with or without the Linear tools", async () => {
    const script: Script = async function* ({ tools }) {
      expect(tools.tools.map((t) => t.name)).not.toContain("suggest_issues");
      yield init("sdk-1");
      yield result();
    };
    const loose = run({ id: "run7", watchId: "w7", issue: null });
    for (const { runner, calls } of [setup(script), withLinear(script, false), withLinear(script)]) {
      expect(await runner.startRun(loose, { ...start, prompt: "Which issues next?" })).toBe("done");
      const options = calls[0]!.options;
      expect(options.allowedTools).not.toContain("mcp__watchtower__suggest_issues");
      expect(options.systemPrompt).toMatchObject({ append: expect.not.stringContaining("suggest_issues") });
    }
  });

  it("goes on when a message cannot be posted", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield assistant([{ type: "text", text: "Hello." }]);
      yield result();
    });
    fake.runs.addMessage.mockRejectedValueOnce(new Error("down"));
    expect(await runner.startRun(claimed, start)).toBe("done");
  });

  it("ends failed with an error when the query throws", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      throw new Error("boom");
    });
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", {
      status: "failed",
      error: expect.stringContaining("boom"),
      runner: RUNNER_ID, commits: [],
    });
  });

  // The SDK fires no Stop hook for a query that throws.
  it("records a stop activity when the query throws", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      throw new Error("Claude Code process exited with code 1");
    });
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("ends failed when the result is an error", async () => {
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      yield result({ subtype: "error_max_turns" });
    });
    expect(await runner.startRun(claimed, start)).toBe("failed");
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", {
      status: "failed",
      error: "error_max_turns",
      runner: RUNNER_ID, commits: [],
    });
  });

  it("stops the turn after ask_question and sets the run waiting after the turn", async () => {
    let hookOutput: unknown;
    const { fake, runner } = setup(async function* ({ options, call }) {
      yield init("sdk-1");
      await call("ask_question", {
        question: "SQLite or Postgres?",
        options: [
          { key: "a", label: "SQLite" },
          { key: "b", label: "Postgres" },
        ],
        recommendation: "a",
      });
      const matcher = options.hooks!.PostToolUse![0]!;
      expect(matcher.matcher).toBe("mcp__watchtower__ask_question");
      const hook = matcher.hooks[0] as HookCallback;
      hookOutput = await hook({} as never, "tu1", { signal: new AbortController().signal });
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(hookOutput).toMatchObject({ continue: false });
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1" }));
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: RUNNER_ID, commits: [] });
  });

  // The SDK fires no Stop hook after continue: false.
  it("records a stop activity at the end of a turn that ask_question ends", async () => {
    const { fake, runner } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", {
        question: "Q?",
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
        ],
        recommendation: "a",
      });
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("records a stop activity when the query throws after ask_question", async () => {
    const { fake, runner } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", {
        question: "Q?",
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
        ],
        recommendation: "a",
      });
      throw new Error("Claude Code process exited with code 1");
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("records one stop activity when the Stop hook fires after ask_question", async () => {
    const { fake, runner } = setup(async function* ({ options, call }) {
      yield init("sdk-1");
      await call("ask_question", {
        question: "Q?",
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
        ],
        recommendation: "a",
      });
      await options.hooks!.Stop![0]!.hooks[0]!(
        { session_id: "sdk-1", transcript_path: "/t", cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false } as never,
        undefined,
        { signal: new AbortController().signal },
      );
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.kind)).toEqual(["stop"]);
  });

  // The run stays running with no beats, and the heartbeat check of a runner interrupts it.
  it("logs a failed update to waiting after ask_question, as it logs a failed end of a run", async () => {
    const { fake, runner, logs } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", {
        question: "Q?",
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
        ],
        recommendation: "a",
      });
      yield result();
    });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "waiting") throw new Error("down");
      return run({ id });
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(logs).toContain("end run run1: Error: down");
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
  });

  it("does not stop the turn when ask_question failed", async () => {
    let hookOutput: unknown;
    const { fake, runner } = setup(async function* ({ options, call }) {
      fake.questions.create.mockRejectedValueOnce(new Error("down"));
      await call("ask_question", {
        question: "Q?",
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
        ],
        recommendation: "a",
      });
      const hook = options.hooks!.PostToolUse![0]!.hooks[0] as HookCallback;
      hookOutput = await hook({} as never, "tu1", { signal: new AbortController().signal });
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("done");
    expect(hookOutput).toEqual({});
  });

  it("sends heartbeats while the query runs", async () => {
    const gate = deferred();
    const { fake, runner } = setup(async function* () {
      yield init("sdk-1");
      await gate.promise;
      yield result();
    }, 5);
    const run = runner.startRun(claimed, start);
    // The first heartbeat starts the agent. The next ones come while the query runs.
    await vi.waitFor(() => expect(fake.runs.heartbeat.mock.calls.length).toBeGreaterThan(1));
    expect(fake.runs.heartbeat).toHaveBeenCalledWith("run1");
    gate.resolve();
    await run;
    const beats = fake.runs.heartbeat.mock.calls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.runs.heartbeat.mock.calls.length).toBe(beats);
  });

  it("sends heartbeats while it waits for the Linear MCP server", async () => {
    const linearUp = deferred();
    const listTools = vi.fn(async () => {
      await linearUp.promise;
      return [{ name: "get_issue", inputSchema: { type: "object" as const } }];
    });
    const linearMcp = () => ({ listTools, instructions: async () => undefined, callTool: vi.fn() });
    const { fake, client } = fakeClient();
    const { query, toolset, calls } = fakeQuery(async function* () {
      yield init("sdk-1");
      yield result();
    });
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query,
      toolset,
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      linearToken: "lin",
      linearMcp,
      heartbeatMs: 5,
      log: () => {},
    });
    const run = runner.startRun(claimed, start);
    await vi.waitFor(() => expect(fake.runs.heartbeat.mock.calls.length).toBeGreaterThan(1));
    expect(calls).toHaveLength(0);
    linearUp.resolve();
    // The draft of the scoping run is not published.
    expect(await run).toBe("waiting");
    expect(calls[0]!.options.mcpServers).toHaveProperty("linear");
  });
});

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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
    linear.comment.mockRejectedValueOnce(new Error("Linear is down"));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("runs a failed run again on an answer: the same run, not a new one", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "review-answered", refId: "r1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("builds the review prompt with findings and answers", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
      const { fake, runner, calls } = setup(async function* () {
        yield result();
      });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
    // The poll reads the run for its kind, and the resume reads it again.
    fake.runs.get.mockResolvedValue(stored({ sdkSessionId: null }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "No Agent SDK session to resume." });
  });

  it("gives back a chat reply to a run that has no SDK session ID, and keeps its error", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, worktrees } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, worktrees } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, worktrees, github, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, worktrees, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, worktrees } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.watches.get.mockImplementationOnce(async (id: string) => ({
      id,
      issue: "WT-12",
      team: "WT",
      createdAt: "2026-10-23T10:00:00.000Z",
      doneAt: "2026-10-23T11:00:00.000Z",
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      startedVia: null,
      fullHandoff: false,
      testPr: false,
      runs: [],
      messageWaits: false,
      answerWaits: false,
      latestRunUnstarted: false, draftWaitRunId: null,
      issueStatus: null,
      suggestions: [],
      searches: [],
      usage: null,
    }));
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
    const { fake, runner, calls, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "done" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
    fake.watches.get.mockImplementationOnce(async (id: string) => ({
      id,
      issue: "WT-12",
      team: "WT",
      createdAt: "2026-10-23T10:00:00.000Z",
      doneAt: null,
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      startedVia: null,
      fullHandoff: false,
      testPr: false,
      runs: [run({ id: "run1", status: "done", sdkSessionId: "sdk-1" }), run({ id: "run2", status: "queued" })],
      messageWaits: true,
      answerWaits: false,
      latestRunUnstarted: false, draftWaitRunId: null,
      issueStatus: null,
      suggestions: [],
      searches: [],
      usage: null,
    }));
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
    const { fake, runner, calls, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
    fake.runs.get.mockResolvedValue(stored({ status: "waiting" }));
    fake.watches.get.mockImplementationOnce(async (id: string) => ({
      id,
      issue: "WT-12",
      team: "WT",
      createdAt: "2026-10-23T10:00:00.000Z",
      doneAt: "2026-10-23T11:00:00.000Z",
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      startedVia: null,
      fullHandoff: false,
      testPr: false,
      runs: [],
      suggestions: [],
      searches: [],
      usage: null,
      messageWaits: false,
      answerWaits: false,
      latestRunUnstarted: false, draftWaitRunId: null,
      issueStatus: null,
    }));
    fake.runs.update.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch is done" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
  });

  it("keeps the chat-reply wakeup when the run cannot run again, so a later poll tries again", async () => {
    const { fake, runner, calls } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, calls, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
    fake.extractions.get.mockResolvedValueOnce(extraction({ status: "filed", issue: "WT-200" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).not.toHaveBeenCalled();
    expect(fake.extractions.link).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  it("does not ack the wakeup when Linear fails, so the next poll tries again", async () => {
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, logs, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
    linear.createIssue.mockRejectedValue(new LinearLastingError(text));
    fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.extractions.fail).toHaveBeenCalledWith("e1", { wakeupId: "wk1", error: reported });
  });

  it("tries the filing and the report again when the report fails", async () => {
    const { fake, runner, linear, logs } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear, clock } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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
    const { fake, runner, linear } = setup(async function* () {
      yield result();
    });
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

// The query of a script that waits until stop() aborts it.
const untilAborted = (options: { abortController?: AbortController }) =>
  new Promise((_, reject) =>
    options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
  );

const STOPPED = "The runner stopped before the turn ended.";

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
      await call("ask_question", {
        question: "SQLite or Postgres?",
        options: [
          { key: "a", label: "SQLite" },
          { key: "b", label: "Postgres" },
        ],
        recommendation: "a",
      });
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
      const { fake, runner, calls } = setup(async function* () {
        yield result();
      });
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
    const { fake, runner, logs, clock } = setup(async function* () {
      yield result();
    });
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
      const { fake, runner, calls } = setup(async function* () {
        yield result();
      });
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
      async function* () {
        yield init("sdk-1");
        yield result();
      },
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
      async function* () {
        yield init("sdk-1");
        yield result();
      },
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
    const { fake, runner, clock } = setup(async function* () {
      yield result();
    }, 1_000);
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
    const { fake, runner, clock } = setup(async function* () {
      yield result();
    }, 1_000);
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
      const { fake, runner, clock, logs } = setup(async function* () {
        yield result();
      }, 1_000);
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
      const { fake, runner, calls, logs } = setup(async function* () {
        yield result();
      });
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
      const { fake, runner, clock, logs } = setup(async function* () {
        yield result();
      }, 1_000);
      serveRuns(fake, [{ ...run({ id: "newer", kind: "ops", lastHeartbeatAt: at, claimedAt: at, status: "running" }), opsAction: "reboot" }]);
      clock.now = 60_000;
      await runner.poll();
      expect(logs.filter((l) => l.includes("does not parse"))).toEqual([]);
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
    });

    it("does not say that a newer runner can read a claimed run that it fails later", async () => {
      const { fake, runner, logs } = setup(async function* () {
        yield result();
      });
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

    it("serves the rows as the api does: a 404 for a run that is not there, a strict list, and the issue filter", async () => {
      const { fake } = fakeClient();
      serveRuns(fake, [rows[0]]);
      const gone = await fake.runs.get("gone").catch((err: unknown) => err);
      expect(gone).toBeInstanceOf(ApiRequestError);
      expect((gone as ApiRequestError).status).toBe(404);
      await expect(fake.runs.list({ status: "running" })).rejects.toThrow();
      expect(await fake.runs.listReadable({ issue: "WT-99" })).toEqual({ runs: [], unreadable: [] });
    });

    it("keys the log of a resume on the run ID of the wakeup, not on the ID of the error", async () => {
      const { fake, runner, calls, logs } = setup(async function* () {
        yield result();
      });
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

  // One store for the runners: the run and the wakeups that the API keeps. The change to running is a
  // compare-and-set on the wakeup and the runner of the turn, and sets the heartbeat, as in the API. The change
  // to waiting needs a running run, and leaves a waiting run as it is, as in the API.
  function store(initial: ReturnType<typeof stored>, wakeups: ReturnType<typeof wakeup>[]) {
    const { fake, client, drain } = fakeClient();
    let current = initial;
    let turn: { wakeupId: string; runner?: string } | null = null;
    const pending = [...wakeups];
    fake.drafts.get.mockResolvedValue(draft({ completedAt: claimed.createdAt }));
    fake.runs.get.mockImplementation(async () => current);
    fake.runs.list.mockImplementation(async (params) => (params?.status === current.status ? [current] : []));
    fake.watches.get.mockImplementation(async (id: string) => ({
      ...(await fakeClient().client.watches.get(id)),
      runs: [current],
    }));
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const { wakeupId, runner, ...change } = input as Partial<ReturnType<typeof stored>> & { wakeupId?: string; runner?: string };
      if (wakeupId !== undefined && !pending.some((w) => w.id === wakeupId)) {
        throw new ApiRequestError(409, { error: WAKEUP_NOT_PENDING });
      }
      const beat = change.status === "running" ? { lastHeartbeatAt: new Date().toISOString() } : {};
      if (change.status === "running" && current.status === "running") {
        const retry = wakeupId !== undefined && runner !== undefined && turn?.wakeupId === wakeupId && turn.runner === runner;
        if (retry) return (current = { ...current, ...beat });
        throw new ApiRequestError(409, { error: RUN_IS_RUNNING });
      }
      // As the api: an end of a turn with a runner on an interrupted run gets 409 (WT-589).
      const end = change.status === "waiting" || change.status === "done" || change.status === "failed";
      if (end && runner !== undefined && current.status === "interrupted") {
        throw new ApiRequestError(409, { error: RUN_TURN_OF_OTHER_RUNNER });
      }
      if (change.status === "waiting" && current.status === "waiting") return current;
      if (change.status === "waiting" && current.status !== "running") {
        throw new ApiRequestError(409, { error: RUN_IS_NOT_RUNNING });
      }
      if (change.status) turn = change.status === "running" && wakeupId ? { wakeupId, runner } : null;
      return (current = { ...current, ...change, ...beat });
    });
    fake.runs.heartbeat.mockImplementation(async () => (current = { ...current, lastHeartbeatAt: new Date().toISOString() }));
    fake.runs.interrupt.mockImplementation(async (id: string, reason: string, more?: { drained?: true }) => {
      pending.push(wakeup({ id: "wr", reason: more?.drained ? "drained" : "runner-restarted", refId: id }));
      return (current = { ...current, status: "interrupted", error: reason });
    });
    fake.wakeups.pending.mockImplementation(async () => [...pending]);
    fake.wakeups.ack.mockImplementation(async (id: string) => {
      const i = pending.findIndex((w) => w.id === id);
      return pending.splice(i, 1)[0]!;
    });
    return { fake, client, pending, drain, run: () => current };
  }

  // A runner process with its own lease. id: the runner of its lease.
  function runner(client: Client, script: Script, over: Partial<RunnerDeps> = {}) {
    const q = fakeQuery(script);
    const logs: string[] = [];
    const lease = over.lease ?? { runner: randomUUID(), pid: 4243 };
    // The time that nextPoll adds to the clock of the runner.
    let shift = 0;
    const r = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease,
      client,
      query: q.query,
      toolset: q.toolset,
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      log: (line) => logs.push(line),
      now: () => Date.now() + shift,
      ...over,
    });
    const nextPoll = () =>
      skipPoll(r, () => {
        shift += POLL_MS;
      });
    return { runner: r, calls: q.calls, logs, id: lease.runner, nextPoll };
  }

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
          await call("ask_question", {
            question: "SQLite or Postgres?",
            options: [
              { key: "a", label: "SQLite" },
              { key: "b", label: "Postgres" },
            ],
            recommendation: "a",
          });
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
          await call("ask_question", {
            question: "SQLite or Postgres?",
            options: [
              { key: "a", label: "SQLite" },
              { key: "b", label: "Postgres" },
            ],
            recommendation: "a",
          });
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
            await call("ask_question", {
              question: "Which port?",
              options: [
                { key: "a", label: "3000" },
                { key: "b", label: "8080" },
              ],
              recommendation: "a",
            });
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
      const script: Script = async function* () {
        yield init("sdk-1");
        yield result();
      };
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
      const script: Script = async function* () {
        yield init("sdk-1");
        yield result();
      };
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
    const oneResult: Script = async function* () {
      yield init("sdk-1");
      yield result();
    };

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

    // The change to running of the first try applies, and its response is lost. Then the issue closes in Linear. The
    // retry gives no turn, and the run gets back the status and the error of the read of the first try (WT-674).
    it("puts a done run back to done when the issue closes before a retry of a chat turn whose response was lost", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "done", error: null }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      const linear = fakeLinear();
      linear.getIssue.mockResolvedValueOnce(issue({ status: "In Progress" }));
      linear.getIssue.mockResolvedValue(issue({ status: "Done", closedAt: "2026-11-01T09:00:00.000Z" }));
      const a = runner(client, oneResult, { linear });

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current()).toMatchObject({ status: "done", error: null });
      // The api decides where the refused message goes (WT-701).
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      expect(pending).toEqual([]);
      expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /did not reach the agent/.test(m.text))).toHaveLength(1);
    });

    // As above, but the retry cannot read the issue: Linear purged it, or the token lost its access (WT-702).
    it("puts a done run back to done when the retry of a chat turn whose response was lost cannot read the issue", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "done", error: null }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      const linear = fakeLinear();
      linear.getIssue.mockResolvedValueOnce(issue({ status: "In Progress" }));
      linear.getIssue.mockRejectedValue(new LinearLastingError("Linear could not get WT-12: Entity not found: Issue"));
      const a = runner(client, oneResult, { linear });

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current()).toMatchObject({ status: "done", error: null });
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null, runner: a.id, putBack: true });
      // The api decides where the refused message goes (WT-701).
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      expect(pending).toEqual([]);
      expect(fake.runs.addMessage.mock.calls.filter(([, m]) => /did not reach the agent: Linear could not get WT-12/.test(m.text))).toHaveLength(1);
    });

    // As above, on an interrupted run. PATCH cannot set interrupted, so the put back interrupts the run again, with
    // putBack: the api drops the exchange that the change to running opened.
    it("interrupts an interrupted run again when the retry of a chat turn whose response was lost cannot read the issue", async () => {
      const { fake, client, pending, run: current } = store(stored({ status: "interrupted", error: STOPPED }), [
        wakeup({ reason: "chat-reply", refId: "m1" }),
      ]);
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "One more thing." })]);
      loseFirstResponse(fake);
      const linear = fakeLinear();
      linear.getIssue.mockResolvedValueOnce(issue({ status: "In Progress" }));
      linear.getIssue.mockRejectedValue(new LinearLastingError("Linear could not get WT-12: Entity not found: Issue"));
      const a = runner(client, oneResult, { linear });

      await a.runner.poll();
      await a.runner.idle();
      expect(current().status).toBe("running");
      await a.nextPoll();
      await a.runner.poll();
      await a.runner.idle();
      expect(a.calls).toHaveLength(0);
      expect(current()).toMatchObject({ status: "interrupted", error: STOPPED });
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", STOPPED, { runner: a.id, putBack: true });
      expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false, refused: true }]]);
      // The interrupt gives the run a runner-restarted wakeup, as at a stop before the turn.
      expect(pending.map((w) => w.reason)).toEqual(["runner-restarted"]);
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
      const script: Script = async function* () {
        yield init("sdk-1");
        yield result();
      };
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
        const script: Script = async function* () {
          yield init("sdk-1");
          yield result();
        };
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
        const script: Script = async function* () {
          yield init("sdk-1");
          yield result();
        };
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
        async function* () {
          yield init("sdk-1");
          yield result();
        },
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
      const script: Script = async function* () {
        yield init("sdk-1");
        yield result();
      };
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
        const script: Script = async function* () {
          yield init("sdk-1");
          yield result();
        };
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
        async function* () {
          yield init("sdk-1");
          yield result();
        },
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
