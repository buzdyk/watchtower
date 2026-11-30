import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { DRAIN_MS, drainedError, Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { linearNote } from "../../src/runner.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import { chatReplyPrompt, drainRequest } from "../../src/prompts.ts";
import {
  assistant,
  fakeCheckout,
  fakeClient,
  init,
  message,
  result,
  run,
  RUNNER_ID,
  wakeup,
  type Script,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

// A chat: a person leads it in the primary checkout of the runner, which it only reads (ADR 0011, ADR 0019).
describe("chats", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const chat = (over: Partial<Run> = {}) => run({ issue: null, kind: "chat", prompt: "  /adr Chats in the checkout  ", ...over });
  const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", WATCHTOWER_TOKEN: "wt-secret", PATH: "/bin" };
  const connected = [{ name: "linear", status: "connected" }];
  const chatDone: Script = async function* () {
    yield init("sdk-1", connected);
    yield result();
  };
  const notes = (fake: ReturnType<typeof setup>["fake"]) =>
    fake.runs.addMessage.mock.calls
      .filter(([, m]) => m.text.startsWith("The linear MCP server"));

  it("updates the checkout first, then works in the repo root on the message as it is, with no branch and no worktree", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup({ queue: [chat()], checkout, env, script: chatDone });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(calls[0]!.prompt).toBe("/adr Chats in the checkout");
    expect(runUpdates()).toEqual([
      ["run1", { worktree: null, branch: null, cwd: "/repo" }],
      ["run1", { sdkSessionId: "sdk-1" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("gives the session the settings of a normal Claude Code session and only the read tools, with only the watchtower server and no Linear proxy", async () => {
    const listTools = vi.fn(async () => []);
    const linearMcp = () => ({ listTools, instructions: async () => undefined, callTool: vi.fn() });
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone, linearToken: "lin", linearMcp });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    // The linear server of .mcp.json applies as it is.
    expect(Object.keys(options.mcpServers!)).toEqual(["watchtower"]);
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    // The proxy lists the tools of the remote server. A chat starts no proxy.
    expect(listTools).not.toHaveBeenCalled();
    expect(append(options)).toContain("The chat is read-only");
    expect(append(options)).not.toMatch(/Commit on main|push main/);
    expect(append(options)).not.toContain("Linear is read-only for you.");
  });

  // ADR 0019: a person leads a chat and uses the MCP servers of their own settings. A watch keeps strictMcpConfig.
  it("loads the MCP servers of the settings, of plugins and of the claude.ai connectors, with no strictMcpConfig", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.strictMcpConfig).toBeUndefined();
  });

  it.each(["failed", "needs-auth"])("tells in the Linear note for %s to set LINEAR_TOKEN and rebuild the container", (status) => {
    // The linear server of .mcp.json sends LINEAR_TOKEN in a header. The devcontainer has no OAuth login for Linear.
    const note = linearNote(status)!;
    expect(note).toContain("set a Linear API key as LINEAR_TOKEN in .devcontainer/.env, then rebuild the container.");
    expect(note).not.toMatch(/log in|authenticate|--mcp-config/);
  });

  it.each([null, "disabled"])("tells in the Linear note for %s neither a login nor a token", (status) => {
    const note = linearNote(status)!;
    expect(note).toContain("so this chat cannot read or write Linear.");
    expect(note).not.toMatch(/LINEAR_TOKEN|log in|authenticate|--mcp-config/);
  });

  it("tells in the Linear note for disabled that the settings of Claude Code disable the server", () => {
    expect(linearNote("disabled")).toContain("The settings of Claude Code disable the server.");
  });

  it("gives the session the activity hooks, the skill gate and the stop after ask_question, and no push gate", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const hooks = calls[0]!.options.hooks!;
    expect(hooks.PreToolUse!.map((h) => h.matcher)).toEqual(["Skill"]);
    expect(hooks.PostToolUse![0]!.matcher).toBe("mcp__watchtower__ask_question");
    for (const event of ["Stop", "SubagentStart", "SubagentStop"] as const) expect(hooks[event]).toHaveLength(1);
    // The activity record, then the drain request.
    expect(hooks.PostToolUseFailure).toHaveLength(2);
  });

  // The chat options have their own hooks: the drain request on a tool result and on a failed tool call, and the
  // end of the turn after drain_stop.
  it("gives a chat the drain request, ends its turn after drain_stop, and interrupts the run with a drained wakeup", async () => {
    const NOTE = "The reply is half written. Next: finish the reply.";
    const shared = fakeClient();
    const signal = new AbortController().signal;
    const contexts: string[][] = [];
    let stopOutput: unknown;
    async function contextOf(options: Options, event: "PostToolUse" | "PostToolUseFailure"): Promise<string[]> {
      const input = { hook_event_name: event, tool_name: "Read", tool_input: {}, tool_response: "", error: "no file", tool_use_id: "toolu_1" } as never;
      const outputs = [];
      for (const m of options.hooks![event]!.filter((m) => m.matcher === undefined)) {
        for (const hook of m.hooks) outputs.push(await hook(input, "toolu_1", { signal }));
      }
      return outputs.flatMap((o) => {
        const context = (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
        return context === undefined ? [] : [context];
      });
    }
    const { runner, fake, runUpdates } = setup({
      shared,
      queue: [chat()],
      env,
      script: async function* ({ options, call }) {
        yield init("sdk-1", connected);
        contexts.push(await contextOf(options, "PostToolUse"));
        shared.drain.record = {
          opsRunId: null,
          runner: RUNNER_ID,
          stopAt: null,
          since: new Date().toISOString(),
          until: new Date(Date.now() + DRAIN_MS).toISOString(),
        };
        await runner.poll();
        contexts.push(await contextOf(options, "PostToolUse"));
        contexts.push(await contextOf(options, "PostToolUseFailure"));
        await call("drain_stop", { note: NOTE });
        const matcher = options.hooks!.PostToolUse!.find((m) => m.matcher === "mcp__watchtower__drain_stop")!;
        stopOutput = await matcher.hooks[0]!({} as never, "t1", { signal });
        yield result({ subtype: "error_during_execution" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(contexts).toEqual([[], [drainRequest("chat")], []]);
    expect(stopOutput).toMatchObject({ continue: false, stopReason: "Stopped for a drain of the runner." });
    expect(fake.runs.addMessage).toHaveBeenCalledWith(
      "run1",
      { text: `The agent stopped at a safe point for a drain of the runner. Note: ${NOTE}`, note: true },
      { timeoutMs: POST_TIMEOUT_MS },
    );
    expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(
      "run1",
      drainedError(NOTE),
      { drained: true, runner: RUNNER_ID, commits: null },
      { timeoutMs: POST_TIMEOUT_MS },
    );
    expect(runUpdates().some(([, u]) => ["done", "failed"].includes((u as { status?: string }).status ?? ""))).toBe(false);
  });

  it("gives a chat the drain request on a failed tool call of the main agent", async () => {
    const shared = fakeClient();
    let context: unknown;
    const { runner } = setup({
      shared,
      queue: [chat()],
      env,
      script: async function* ({ options }) {
        yield init("sdk-1", connected);
        shared.drain.record = {
          opsRunId: null,
          runner: RUNNER_ID,
          stopAt: null,
          since: new Date().toISOString(),
          until: new Date(Date.now() + DRAIN_MS).toISOString(),
        };
        await runner.poll();
        const input = { hook_event_name: "PostToolUseFailure", tool_name: "Read", tool_input: {}, error: "no file", tool_use_id: "toolu_1" } as never;
        const hooks = options.hooks!.PostToolUseFailure!.filter((m) => m.matcher === undefined).flatMap((m) => m.hooks);
        const outputs = await Promise.all(hooks.map((hook) => hook(input, "toolu_1", { signal: new AbortController().signal })));
        context = outputs.map((o) => (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext).filter(Boolean);
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(context).toEqual([drainRequest("chat")]);
  });

  // The person is in the chat, so the agent asks in its reply (ADR 0038).
  it("gives a chat only search_web, record_extraction, suggest_issues and drain_stop of the watchtower tools", async () => {
    const webSearch = { ask: vi.fn(async () => "fence") };
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone, webSearch });
    await runner.claim();
    await runner.idle();
    const watchtower = calls[0]!.options.allowedTools!.filter((t) => t.startsWith("mcp__watchtower__")).toSorted();
    expect(watchtower).toEqual([
      "mcp__watchtower__drain_stop",
      "mcp__watchtower__record_extraction",
      "mcp__watchtower__search_web",
      "mcp__watchtower__suggest_issues",
    ]);
  });

  it("works a chat run of a chat in the repo root after the checkout update, and posts suggest_issues to the chat", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({
      queue: [chat({ watchId: null, chatId: "c1" })],
      checkout,
      env,
      script: async function* ({ call }) {
        yield init("sdk-1", connected);
        await call("suggest_issues", { items: [{ issue: "WT-7", summary: "It fits." }] });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.chats.suggest).toHaveBeenCalledWith("c1", expect.objectContaining({ runId: "run1", items: [{ issue: "WT-7", summary: "It fits." }] }));
  });

  it("resumes a chat run of a chat on a chat-reply wakeup with the message of the chat", async () => {
    const s = setup({ queue: [chat({ watchId: null, chatId: "c1" })], env, script: chatDone });
    await s.runner.claim();
    await s.runner.idle();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = s.stored({ status: "done", issue: null, kind: "chat", watchId: null, chatId: "c1" });
    s.fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    s.fake.chats.messages.mockResolvedValue([message({ id: "m1", watchId: null, chatId: "c1", text: "Go on." })]);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await s.runner.poll();
    await s.runner.idle();
    expect(s.fake.chats.messages).toHaveBeenCalledWith("c1");
    expect(s.fake.watches.messages).not.toHaveBeenCalled();
    expect(s.calls[1]!.prompt).toBe(chatReplyPrompt("Go on.", false, "chat"));
    expect(s.calls[1]!.prompt).toContain("The user wrote in the messages of the chat.");
    expect(s.calls[1]!.options.cwd).toBe("/repo");
  });

  it("gives the session LINEAR_TOKEN of the runner env, no other secret, and WATCHTOWER_RUN", async () => {
    const { runner, calls } = setup({ queue: [chat()], env: { ...env, GITHUB_TOKEN: "ghp", WATCHTOWER_RUN: "0" }, script: chatDone });
    await runner.claim();
    await runner.idle();
    const sessionEnv = calls[0]!.options.env!;
    // The linear server of .mcp.json sends LINEAR_TOKEN in a header (ADR 0011).
    expect(sessionEnv.LINEAR_TOKEN).toBe("lin-secret");
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "WATCHTOWER_TOKEN"]) expect(sessionEnv).not.toHaveProperty(key);
    expect(sessionEnv.WATCHTOWER_RUN).toBe("1");
  });

  it.each([
    ["scoping", run({ kind: "scoping", prompt: "Look" })],
    ["dev", run({ kind: "dev" })],
  ] as const)("gives the session of a %s run no secret", async (_kind, queued) => {
    const { runner, calls } = setup({ queue: [queued], env });
    await runner.claim();
    await runner.idle();
    for (const key of ["GH_TOKEN", "LINEAR_TOKEN", "WATCHTOWER_TOKEN"]) expect(calls[0]!.options.env).not.toHaveProperty(key);
  });

  it("masks the value of GH_TOKEN in the text of the chat", async () => {
    const { fake, runner } = setup({
      queue: [chat()],
      env,
      script: async function* () {
        yield init("sdk-1", connected);
        yield assistant([{ type: "text", text: "The token is gh-secret-123." }]);
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The token is [redacted].", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("gives a chat suggest_issues and record_extraction, and no question tools and no draft tools", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const allowed = calls[0]!.options.allowedTools!;
    for (const name of ["record_extraction", "suggest_issues"]) {
      expect(allowed).toContain(`mcp__watchtower__${name}`);
    }
    for (const name of ["ask_question", "record_decision", "record_ask", "link_adr", "open_review", "save_draft", "drop_draft", "get_draft", "open_pr", "hand_back"]) {
      expect(allowed).not.toContain(`mcp__watchtower__${name}`);
    }
  });

  it("posts no note when the runner env has no GH_TOKEN and the linear server is connected", async () => {
    const { fake, runner } = setup({ queue: [chat()], env: { LINEAR_TOKEN: "lin-secret", PATH: "/bin" }, script: chatDone });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
  });

  it.each([
    ["needs-auth", [{ name: "linear", status: "needs-auth" }], "needs-auth"],
    ["failed", [{ name: "linear", status: "failed" }], "failed"],
    ["missing", [], null],
    ["disabled", [{ name: "linear", status: "disabled" }], "disabled"],
  ] as const)("posts the Linear note once for each run when the linear server is %s", async (_case, servers, status) => {
    const script: Script = async function* () {
      yield init("sdk-1", [...servers]);
      yield result();
    };
    const { fake, runner, stored } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote(status), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: "done", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([
      message({ id: "m0", author: "agent", runId: "run1", text: linearNote(status)! }),
      message({ id: "m1", text: "Go on." }),
    ]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(notes(fake)).toHaveLength(1);
  });

  it("posts no Linear note when the linear server is pending at the init", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "pending" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
  });

  it("posts at most one Linear note for each run, also when the status of the linear server changes between turns", async () => {
    const statuses = ["needs-auth", "failed"];
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: statuses.shift()! }]);
      yield result();
    };
    const { fake, runner, stored } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("needs-auth"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: "done", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([
      message({ id: "m0", author: "agent", runId: "run1", text: linearNote("needs-auth")! }),
      message({ id: "m1", text: "Go on." }),
    ]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(statuses).toEqual([]);
    expect(notes(fake)).toHaveLength(1);
  });

  it("posts the Linear note when an agent reply of the run starts as a Linear note", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "failed" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    // Only the runner notes stop a note. The agent replies of the run have the same author.
    fake.chats.messages.mockResolvedValue([message({ id: "m0", author: "agent", runId: "run1", text: "The linear MCP server is up." })]);
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("failed"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
  });

  it("posts the Linear note when a message of the person in the run has the text of the note", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "failed" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    // Only a message of the agent author is a note of the runner.
    fake.chats.messages.mockResolvedValue([message({ id: "m0", author: "user", runId: "run1", text: linearNote("failed")! })]);
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("failed"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
  });

  it("ends a chat turn done when the read of the messages for a note fails", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", []);
      yield result();
    };
    const { fake, runner, runUpdates } = setup({ queue: [chat()], env: { PATH: "/bin" }, script });
    fake.chats.messages.mockRejectedValue(new Error("api down"));
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: [] }]);
  });

  it.each(["chat-reply", "question-answered"] as const)("resumes a chat run on a %s in the repo root with the chat options", async (reason) => {
    const { fake, runner, calls, stored } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: reason === "chat-reply" ? "done" : "waiting", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([message({ id: "m1", text: "Commit it." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason, refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    const options = calls[1]!.options;
    expect(options.cwd).toBe("/repo");
    expect(options.resume).toBe("sdk-1");
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.env).not.toHaveProperty("GH_TOKEN");
  });
});
