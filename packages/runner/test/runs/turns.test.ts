import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import type { QueryUsage } from "../../src/usage.ts";
import {
  check as checkOf,
  deferred,
  draft,
  init,
  issue,
  message,
  result,
  run,
  RUNNER_ID,
  settled,
  wakeup,
  watchWithRuns,
  type Script,
  modelUsage,
} from "../fakes.ts";
import { setup, fakeLinearMcp } from "../runs-harness.ts";

describe("the usage of the queries of a turn", () => {
  const usage = { "claude-opus-5-5": modelUsage({ costUSD: 0.5, costBasis: undefined }) };
  // The done script, with the usage on its result.
  const doneWith = (over: Record<string, unknown>): Script =>
    async function* ({ call }) {
      yield init("sdk-1");
      await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      yield result(over);
    };
  const opus = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400, costUsd: 0.5, costBasis: "list" };

  it("posts the modelUsage of the result with the session of the result and the source turn", async () => {
    const { fake, runner, runUpdates } = setup({
      script: doneWith({ modelUsage: usage, session_id: "sdk-result" }),
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage.mock.calls).toEqual([
      ["run1", { key: expect.any(String), sessionId: "sdk-result", source: "turn", models: { "claude-opus-5-5": opus }, at: expect.any(String) }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("posts the modelUsage of an error result, and the run fails as before", async () => {
    const { fake, runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_max_turns", modelUsage: usage });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addUsage.mock.calls[0]![1]).toMatchObject({ source: "turn" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "error_max_turns", runner: RUNNER_ID, commits: null }]);
  });

  it("posts nothing for a query that ends with no result message", async () => {
    const { fake, runner } = setup({
      script: async function* () {
        yield init("sdk-1");
        throw new Error("the Claude Code process exited");
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("posts nothing for an empty modelUsage", async () => {
    const { fake, runner } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ modelUsage: {} });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("logs a failed post, and the run gets its status as before", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates } = setup({
      log: (l) => lines.push(l),
      script: doneWith({ modelUsage: usage }),
    });
    fake.runs.addUsage.mockRejectedValueOnce(new ApiRequestError(400, null));
    await runner.claim();
    await runner.idle();
    expect(lines.filter((l) => l.startsWith("usage run1: "))).toHaveLength(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("gives the run its status after the usage post", async () => {
    const posted = deferred();
    const { fake, runner } = setup({
      script: doneWith({ modelUsage: usage }),
    });
    fake.runs.addUsage.mockImplementationOnce(async () => {
      await posted.promise;
      return { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400, costUsd: 0.5, queries: 1 };
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.addUsage).toHaveBeenCalled());
    await settled();
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "done" }));
    posted.resolve();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });
});

describe("watches", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  // The next turn of a scoping run on WT-7, after the loads of the draft of WT-7 give this answer.
  async function nextTurn(answer: (get: ReturnType<typeof setup>["fake"]["drafts"]["get"]) => void) {
    const t = setup({ found: issue({ key: "WT-7", status: "Scoping" }), queue: [run({ issue: "WT-7", kind: "scoping" })] });
    await t.runner.claim();
    await t.runner.idle();
    // The first turn completes its own draft. The checks below are of the next turn.
    t.fake.drafts.complete.mockClear();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = t.stored({ issue: "WT-7", kind: "scoping", status: "done", worktree: null });
    t.fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    answer(t.fake.drafts.get);
    t.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Look again." })]);
    t.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await t.runner.poll();
    await t.runner.idle();
    return t;
  }

  it("give a run on an issue the question tools and no draft tools when the issue has no draft", async () => {
    const { fake, calls } = await nextTurn((get) => get.mockRejectedValue(new ApiRequestError(404, { error: "draft not found" })));
    const options = calls[1]!.options;
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).toContain("mcp__watchtower__record_decision");
    for (const name of ["save_draft", "drop_draft", "get_draft"]) {
      expect(options.allowedTools).not.toContain(`mcp__watchtower__${name}`);
    }
    expect(fake.drafts.get).toHaveBeenCalledWith("WT-7");
    expect(fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("give a run no draft tools when another run holds the draft of the issue", async () => {
    const { fake, calls } = await nextTurn((get) => get.mockResolvedValue(draft({ root: "WT-7", runId: "run9" })));
    expect(calls[1]!.options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(calls[1]!.options.allowedTools).not.toContain("mcp__watchtower__save_draft");
    expect(fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("give a run the draft tools when the draft does not load for a reason other than a 404", async () => {
    const { calls } = await nextTurn((get) =>
      get.mockRejectedValue(new ApiRequestError(500, { error: "database is locked" })),
    );
    expect(calls[1]!.options.allowedTools).toContain("mcp__watchtower__save_draft");
  });

  it.each(["scoping", "dev"] as const)("fail the %s run of a watch without an issue", async (kind) => {
    const { fake, linear, runner, runUpdates, calls } = setup({ queue: [run({ issue: null, kind })] });
    await runner.claim();
    await runner.idle();
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: `The ${kind} run has no issue.`, runner: RUNNER_ID }]]);
  });

  it.each([
    ["scoping", issue({ status: "Scoping" })],
    ["dev", issue()],
  ] as const)("put the prompt of a %s run on an issue after the issue prompt, as the user message", async (kind, found) => {
    const { runner, calls } = setup({ found, queue: [run({ kind, prompt: "  Keep it small.  " })] });
    await runner.claim();
    await runner.idle();
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Issue: WT-12 Store the runs");
    expect(prompt.endsWith("\n\nMessage from the user:\n\nKeep it small.")).toBe(true);
  });

  it("start a run on an issue without a prompt as a run starts now, with no user message", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run({ kind: "scoping" })] });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).not.toContain("Message from the user");
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__save_draft");
  });
});

describe("Linear access", () => {
  const read = async (options: Options, tool: string) =>
    options.hooks!.PreToolUse![0]!.hooks[0]!(
      { hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} } as never,
      "t1",
      { signal: new AbortController().signal },
    );
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  it.each([
    ["scoping", { found: issue({ status: "Scoping" }), queue: [run()] }],
    ["dev", {}],
  ])("gives each %s run the Linear proxy in the runner process, without the token", async (_kind, over) => {
    const { linearMcp, tokens } = fakeLinearMcp();
    const { runner, calls } = setup({
      ...over,
      linearToken: "lin-secret",
      linearMcp,
      env: { LINEAR_TOKEN: "lin-secret", PATH: "/bin" },
    });
    await runner.claim();
    await runner.idle();
    expect(tokens).toEqual(["lin-secret"]);
    const options = calls[0]!.options;
    expect(options.mcpServers!.linear).toMatchObject({ type: "sdk", name: "linear", instance: expect.anything() });
    // The Agent SDK sends the servers without an instance to Claude Code as a CLI argument.
    const { mcpServers, ...rest } = options;
    const sent = Object.fromEntries(Object.entries(mcpServers!).filter(([, c]) => !("instance" in c)));
    expect(JSON.stringify({ ...rest, mcpServers: sent })).not.toContain("lin-secret");
    expect(options.allowedTools).toContain("mcp__linear");
    expect(options.env).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", WATCHTOWER_RUN_ID: "run1", VITEST_MAX_WORKERS: "2" });
    expect(append(options)).toContain("Linear is read-only for you.");
    expect(await read(options, "mcp__linear__get_issue")).toEqual({});
    expect(await read(options, "mcp__linear__save_issue")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("connects to Linear once for all the runs", async () => {
    const { linearMcp, listTools } = fakeLinearMcp();
    const { runner } = setup({ linearToken: "lin", linearMcp, queue: [run(), run({ id: "run2", issue: "WT-13" })] });
    await runner.claim();
    await runner.idle();
    expect(linearMcp).toHaveBeenCalledTimes(1);
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it("loads only the MCP servers of the runner", async () => {
    const { runner, calls } = setup();
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.strictMcpConfig).toBe(true);
  });

  it.each([
    ["without a token", undefined],
    ["with an empty token", ""],
  ])("gives no Linear server %s", async (_case, linearToken) => {
    const { linearMcp } = fakeLinearMcp();
    const { runner, calls } = setup({ linearToken, linearMcp });
    await runner.claim();
    await runner.idle();
    expect(linearMcp).not.toHaveBeenCalled();
    const options = calls[0]!.options;
    expect(options.mcpServers).not.toHaveProperty("linear");
    expect(options.allowedTools).not.toContain("mcp__linear");
    expect(append(options)).not.toContain("mcp__linear__");
  });

  it("runs the agent without Linear when the Linear MCP server fails, and logs it", async () => {
    const { linearMcp } = fakeLinearMcp(vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED"))));
    const log = vi.fn();
    const { runner, calls, runUpdates } = setup({ linearToken: "lin", linearMcp, log });
    await runner.claim();
    await runner.idle();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("connect ECONNREFUSED"));
    const options = calls[0]!.options;
    expect(options.mcpServers).not.toHaveProperty("linear");
    expect(options.allowedTools).not.toContain("mcp__linear");
    expect(append(options)).not.toContain("mcp__linear__");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });
});

// search_web: a scoping run and a chat search the web through a search session; no other run has it (ADR 0030).
describe("search_web", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const FENCE = '<untrusted-web-data search="s1">\nfindings\n</untrusted-web-data>';
  const fakeSearch = () => ({
    ask: vi.fn(async (_run: { id: string; watchId: string | null; chatId: string | null }, _question: string, _signal?: AbortSignal, _usage?: (modelUsage: QueryUsage, sessionId: string) => void) => FENCE),
  });
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const signal = { signal: new AbortController().signal };
  const gateReason = async (options: Options, tool_name: string) => {
    const gate = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const out = (await gate({ hook_event_name: "PreToolUse", tool_name, tool_input: {} } as never, "t1", signal)) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return out.hookSpecificOutput;
  };
  let answer: unknown;
  const searchOnce: Script = async function* ({ call }) {
    yield init("sdk-1", [{ name: "linear", status: "connected" }]);
    answer = await call("search_web", { question: "What is the rate limit of the Linear API?" });
    yield result();
  };

  it("a scoping run that holds the draft has search_web, the search lines, and gets the fence", async () => {
    const webSearch = fakeSearch();
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    await runner.claim();
    await runner.idle();
    const { options, prompt } = calls[0]!;
    expect(options.allowedTools).toEqual(expect.arrayContaining(["mcp__watchtower__search_web", "mcp__watchtower__save_draft"]));
    expect(webSearch.ask).toHaveBeenCalledWith({ id: "run1", watchId: "w1", chatId: null }, "What is the rate limit of the Linear API?", expect.any(AbortSignal), expect.any(Function));
    expect(answer).toEqual({ content: [{ type: "text", text: FENCE }] });
    expect(append(options)).toContain("Call search_web with a question");
    expect(append(options)).toContain("cite the URL of its source");
    expect(prompt).toContain("cite the URLs of its sources in the spec");
    expect(await gateReason(options, "WebSearch")).toMatchObject({ permissionDecision: "deny" });
  });

  it("posts the usage of the search session with the source search, in the queue of the turn", async () => {
    const webSearch = fakeSearch();
    webSearch.ask.mockImplementationOnce(async (_run, _question, _signal, usage) => {
      usage?.({ "claude-haiku-5-5": modelUsage() }, "sdk-search");
      return FENCE;
    });
    const posted = deferred();
    const { fake, runner } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    fake.runs.addUsage.mockImplementationOnce(async () => {
      await posted.promise;
      return { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400, costUsd: 0.5, queries: 1 };
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.addUsage).toHaveBeenCalled());
    await settled();
    // The flush before the status of the run waits for the search usage post. A scoping run ends as waiting.
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.any(String) }));
    posted.resolve();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", expect.objectContaining({ status: "waiting" }));
    expect(fake.runs.addUsage.mock.calls.map(([runId, body]) => [runId, body.sessionId, body.source, Object.keys(body.models)])).toEqual([["run1", "sdk-search", "search", ["claude-haiku-5-5"]]]);
  });

  it("a scoping run without the draft tools has search_web too", async () => {
    const webSearch = fakeSearch();
    const { fake, runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    fake.drafts.get.mockResolvedValue(draft({ runId: "another-run" }));
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).not.toContain("mcp__watchtower__save_draft");
    expect(options.allowedTools).toContain("mcp__watchtower__search_web");
    expect(webSearch.ask).toHaveBeenCalledTimes(1);
  });

  it("a chat has search_web and the search lines, and disallows WebSearch and WebFetch", async () => {
    const webSearch = fakeSearch();
    const chat = run({ issue: null, kind: "chat", prompt: "What changed in the SDK?" });
    const { runner, calls } = setup({ queue: [chat], webSearch, script: searchOnce });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).toContain("mcp__watchtower__search_web");
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(append(options)).toContain("Call search_web with a question");
    expect(webSearch.ask).toHaveBeenCalledWith({ id: "run1", watchId: null, chatId: "c1" }, "What is the rate limit of the Linear API?", expect.any(AbortSignal), expect.any(Function));
  });

  it("a dev run with Bash has no search_web and no search lines, and the gate denies WebSearch and WebFetch", async () => {
    const webSearch = fakeSearch();
    const { runner, calls } = setup({ queue: [run()], webSearch });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toContain("Bash");
    expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
    expect(options.allowedTools).not.toContain("WebSearch");
    expect(append(options)).not.toContain("search_web");
    for (const name of ["WebSearch", "WebFetch"]) {
      expect(await gateReason(options, name)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("search_web"),
      });
    }
    expect(webSearch.ask).not.toHaveBeenCalled();
  });

  for (const kind of ["handoff", "answer", "merge"] as const) {
    it(`a ${kind} run has no search_web, and the gate denies WebSearch and WebFetch`, async () => {
      const { fake, runner, calls } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }), webSearch: fakeSearch() });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
      for (const name of ["WebSearch", "WebFetch"]) expect(await gateReason(options, name)).toMatchObject({ permissionDecision: "deny" });
    });
  }

  it("a check run has no search_web, disallows WebSearch and WebFetch, and the gate denies them", async () => {
    const checkRun = run({ id: "cr1", watchId: "wc1", issue: null, kind: "check", prompt: "" });
    const { fake, runner, calls } = setup({ queue: [checkRun], webSearch: fakeSearch() });
    fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "cr1" })]);
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    for (const name of ["WebSearch", "WebFetch"]) expect(await gateReason(options, name)).toMatchObject({ permissionDecision: "deny" });
  });
});

// The runner gives the rule of no load to each run with Bash, by the tools of the run (WT-922).
describe("the rule of no load in a turn", () => {
  const RULE = "Do not prove or reproduce a flaky test by load";
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  it("gives the rule to a dev run, which has Bash", async () => {
    const { runner, calls } = setup({ queue: [run({ kind: "dev" })], found: issue({ status: "In Progress" }) });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).toContain("Bash");
    expect(append(calls[0]!.options)).toContain(RULE);
  });

  it("gives no rule to a scoping run, which has no Bash", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()] });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).not.toContain("Bash");
    expect(append(calls[0]!.options)).not.toContain(RULE);
  });
});
