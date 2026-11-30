import type { HookCallback, McpSdkServerConfigWithInstance, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { ACTIVITY_FLUSH_MS, createRunner } from "../../src/runner.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import {
  assistant,
  askInput,
  deferred,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  fakeQuery,
  init,
  result,
  run,
  RUNNER_ID,
  TEST_LEASE,
  type Script,
  memoryBundleFs,
  fakeProcesses,
} from "../fakes.ts";
import { claimed, start, setup, untilAborted, STOPPED } from "../runner-harness.ts";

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
      await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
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
      await call("ask_question", askInput("Q?", "A", "B"));
      yield result();
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("records a stop activity when the query throws after ask_question", async () => {
    const { fake, runner } = setup(async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", askInput("Q?", "A", "B"));
      throw new Error("Claude Code process exited with code 1");
    });
    expect(await runner.startRun(claimed, start)).toBe("waiting");
    expect(fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["run1", "stop", null]]);
  });

  it("records one stop activity when the Stop hook fires after ask_question", async () => {
    const { fake, runner } = setup(async function* ({ options, call }) {
      yield init("sdk-1");
      await call("ask_question", askInput("Q?", "A", "B"));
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
      await call("ask_question", askInput("Q?", "A", "B"));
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
      await call("ask_question", askInput("Q?", "A", "B"));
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
