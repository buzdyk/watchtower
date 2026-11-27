import { isAbsolute, relative } from "node:path";
import type { HookCallback, HookInput, Options } from "@anthropic-ai/claude-agent-sdk";
import type { Client, Question } from "@watchtower/contract";
import { pushGate } from "./gate.ts";
import { testCommand } from "./test-command.ts";
import { runServer, runToolNames, SERVER } from "./mcp-servers.ts";
import { retryPost } from "./post.ts";
import { answersPrompt, resolverPrompt } from "./prompts.ts";
import type { QueryFn } from "./runner.ts";
import { sessionEnv } from "./run-env.ts";
import { ASK_QUESTION, askQuestionTool } from "./tools.ts";

// The resolver session of op_resolve (ADR 0041): an agent session in the scratch worktree of a release with a conflict.
// It merges origin/main into HEAD of main, resolves the conflict, runs the tests and commits the merge. It has the tools
// of a merge run (ADR 0013) with no push_branch, and asks the user on the ops run.

// The most time of one turn of the resolver session. With the steps after it and the drain, op_resolve stays within
// the MCP timeout of an ops tool (TOOL_TIMEOUT_MS).
export const RESOLVER_TIMEOUT_MS = 20 * 60_000;

// The built-in tools of the session, as a merge run has them.
export const RESOLVER_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];

// A test command of the session and its exit code. exitCode is null when the exit of the Bash call is not the exit of
// the test: the line has a pipe, a chain or a background part, or the call runs in the background. dir: the working
// directory of the Bash call relative to the scratch worktree, an absolute path outside it, none for the scratch
// worktree. The working directory of Bash carries over from one call to the next, so the same line can run two tests.
export type TestRun = { command: string; exitCode: number | null; dir?: string };

export type ResolveSessionInput = {
  // The ops run: the session asks its questions on it, and posts its text to it.
  runId: string;
  // The scratch worktree.
  cwd: string;
  prompt: ResolvePrompt;
  // The session to resume after an answer, null for a new session.
  resume: string | null;
  // Aborts the session: a stop of the supervisor.
  signal: AbortSignal;
};

// sessionId: the session, for a resume after an answer. question: the ID of the question that the session asked, null
// when it asked none. error: the error of the session, null when it ended with success. tests: each test command of
// this turn of the session, in order.
export type ResolveSessionEnd = { sessionId: string | null; question: string | null; error: string | null; tests: TestRun[] };

// The first message of the session: the merge to resolve, or the answer to the question of the session.
export type ResolvePrompt = { head: string; origin: string; files: string[]; branch: string } | { answer: Question };

export type ResolveSession = (input: ResolveSessionInput) => Promise<ResolveSessionEnd>;

// The test run of a Bash call of the session, or null when the call ran no test command. A Bash call that exits with a
// code other than 0 is a failed tool call: its error has "Exit code <n>". An interrupted call gives 130. The exit code
// is null when the line is not one test command alone (testCommand), or when the call runs in the background. root:
// the scratch worktree. cwd: the working directory of the call, from the PreToolUse input of the call: the cwd of a
// PostToolUse input can be the directory after a cd of the line.
export function testRun(input: HookInput, root: string, cwd: string = input.cwd): TestRun | null {
  if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return null;
  if (input.tool_name !== "Bash") return null;
  const toolInput = input.tool_input as { command?: unknown; run_in_background?: unknown } | null;
  const command = toolInput?.command;
  if (typeof command !== "string") return null;
  const test = testCommand(command);
  if (!test) return null;
  const dir = callDir(root, cwd);
  const run = (exitCode: number | null): TestRun => ({ command, exitCode, ...(dir ? { dir } : {}) });
  if (input.hook_event_name === "PostToolUse") {
    const response = input.tool_response as { backgroundTaskId?: string; interrupted?: boolean } | null;
    if (response?.backgroundTaskId || toolInput?.run_in_background === true) return run(null);
    if (response?.interrupted) return run(130);
    return run(test.known ? 0 : null);
  }
  if (!test.known) return run(null);
  const code = /Exit code (\d+)/.exec(input.error)?.[1];
  return run(code ? Number(code) : 1);
}

// The directory cwd relative to root: "" for root, the absolute path cwd outside root.
function callDir(root: string, cwd: string): string {
  const rel = relative(root, cwd);
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? cwd : rel;
}

const SYSTEM_APPEND = [
  "You are the resolver session of a release of Watch Tower. You work in a scratch worktree of the checkout of the stack.",
  "You resolve the conflict of one merge, run its tests and commit it. The supervisor checks the commit, moves the checkout to it and pushes main.",
  "You have no GitHub token. Do not fetch and do not push.",
].join("\n");

export function createResolveSession({
  query,
  client,
  env = process.env,
  mask = (text) => text,
  log = console.error,
  timeoutMs = RESOLVER_TIMEOUT_MS,
}: {
  query: QueryFn;
  client: Client;
  env?: NodeJS.ProcessEnv;
  mask?: (text: string) => string;
  log?: (line: string) => void;
  timeoutMs?: number;
}): ResolveSession {
  return async ({ runId, cwd, prompt, resume, signal }) => {
    let question: string | null = null;
    const tests: TestRun[] = [];
    // ask_question of the ops run: the API stores the question on the watch of the ops run, and the run waits.
    const asking = {
      questions: {
        create: async (input: Parameters<Client["questions"]["create"]>[0]) => {
          const q = await client.questions.create(input);
          question = q.id;
          return q;
        },
      },
    } as unknown as Client;
    const tools = [askQuestionTool(asking, runId, () => {})];
    const abortController = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = () => abortController.abort();
    signal.addEventListener("abort", stop, { once: true });
    timeout.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const stopAfter: HookCallback = async () => (question ? { continue: false, stopReason: "Waiting for an answer in Watch Tower." } : {});
    // The working directory of each Bash call before it runs, by its tool use ID.
    const callDirs = new Map<string, string>();
    const before: HookCallback = async (input) => {
      if (input.hook_event_name === "PreToolUse") callDirs.set(input.tool_use_id, input.cwd);
      return {};
    };
    const record: HookCallback = async (input) => {
      const id = "tool_use_id" in input ? input.tool_use_id : "";
      const test = testRun(input, cwd, callDirs.get(id) ?? input.cwd);
      callDirs.delete(id);
      if (test) tests.push(test);
      return {};
    };
    const options: Options = {
      cwd,
      abortController,
      // A merge run gets no token (ADR 0013): the session neither fetches nor pushes.
      env: sessionEnv(env, "merge"),
      tools: RESOLVER_TOOLS,
      allowedTools: [...RESOLVER_TOOLS, ...runToolNames(tools)],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      mcpServers: { [SERVER]: runServer(tools) },
      strictMcpConfig: true,
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_APPEND },
      hooks: {
        // The gate of an agent run: no push, no write outside the scratch worktree, no change of .git. Its deny reasons
        // name the work of the resolver session, not open_pr.
        PreToolUse: [{ hooks: [pushGate(cwd, { resolver: true })] }, { matcher: "Bash", hooks: [before] }],
        PostToolUse: [
          { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfter] },
          { matcher: "Bash", hooks: [record] },
        ],
        PostToolUseFailure: [{ matcher: "Bash", hooks: [record] }],
      },
      ...(resume ? { resume } : {}),
    };
    let sessionId = resume;
    let error: string | null = null;
    try {
      abortController.signal.throwIfAborted();
      const text = "answer" in prompt ? answersPrompt([prompt.answer]) : resolverPrompt(prompt);
      for await (const message of query({ prompt: text, options })) {
        if (message.type === "system" && message.subtype === "init") sessionId = message.session_id;
        else if (message.type === "assistant" && message.parent_tool_use_id === null && !message.error) {
          const text = mask(
            message.message.content
              .flatMap((b) => (b.type === "text" ? [b.text.trim()] : []))
              .filter((t) => t !== "")
              .join("\n\n"),
          );
          if (text) await retryPost((o) => client.runs.addMessage(runId, { text: `Resolver session: ${text}` }, o)).catch((err) => log(`message ${runId}: ${err}`));
        } else if (message.type === "result") {
          error = message.subtype === "success" ? (message.is_error ? message.result || "error" : null) : message.subtype;
        }
      }
    } catch (err) {
      error = timeout.aborted
        ? `The resolver session ran longer than ${timeoutMs / 60_000} minutes, so the supervisor stopped it.`
        : signal.aborted
          ? "The supervisor stopped, so it stopped the resolver session."
          : mask(err instanceof Error ? err.message : String(err));
    } finally {
      signal.removeEventListener("abort", stop);
      timeout.removeEventListener("abort", stop);
    }
    return { sessionId, question, error, tests };
  };
}
