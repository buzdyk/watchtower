import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, type Client, type Question, type Team } from "@watchtower/contract";
import { teamAgentsOf } from "./bundle.ts";
import { message as errorMessage } from "./errors.ts";
import { pushGate } from "./gate.ts";
import { runServer, runToolNames, SERVER } from "./mcp-servers.ts";
import { retryPost } from "./post.ts";
import { answersPrompt, resolverPrompt } from "./prompts.ts";
import type { QueryFn } from "./runner.ts";
import { sessionEnv } from "./run-env.ts";
import { teamAgentsLines } from "./team-agents.ts";
import { ASK_QUESTION, askQuestionTool } from "./tools.ts";

// The resolver session of op_resolve (ADR 0041): an agent session in the scratch worktree of a release with a conflict.
// It merges origin/main into HEAD of main, resolves the conflict, runs the tests and commits the merge. It has the tools
// of a merge run (ADR 0013) with no push_branch, and asks the user on the ops run. The supervisor then runs the tests
// itself: only its runs count.

// The most time of one turn of the resolver session. With the test phase, the steps after it and the drain, op_resolve
// stays within the MCP timeout of an ops tool (TOOL_TIMEOUT_MS).
export const RESOLVER_TIMEOUT_MS = 20 * 60_000;

// The built-in tools of the session, as a merge run has them.
export const RESOLVER_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];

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
// when it asked none. error: the error of the session, null when it ended with success.
export type ResolveSessionEnd = { sessionId: string | null; question: string | null; error: string | null };

// The first message of the session: the merge to resolve, or the answer to the question of the session.
export type ResolvePrompt = { head: string; origin: string; files: string[]; branch: string } | { answer: Question };

export type ResolveSession = (input: ResolveSessionInput) => Promise<ResolveSessionEnd>;

const SYSTEM_APPEND = [
  "You are the resolver session of a release of Watch Tower. You work in a scratch worktree of the checkout of the stack.",
  "You resolve the conflict of one merge, run its tests and commit it. The supervisor checks the commit, runs the tests of the conflicted packages and the type check, moves the checkout to it and pushes main.",
  "You have no GitHub token. Do not fetch and do not push.",
].join("\n");

export function createResolveSession({
  query,
  client,
  team,
  env = process.env,
  mask = (text) => text,
  log = console.error,
  timeoutMs = RESOLVER_TIMEOUT_MS,
}: {
  query: QueryFn;
  client: Client;
  // The team of the supervisor: the system prompt ends with the AGENTS.md of the current version of its bundle.
  team: Team;
  env?: NodeJS.ProcessEnv;
  mask?: (text: string) => string;
  log?: (line: string) => void;
  timeoutMs?: number;
}): ResolveSession {
  return async ({ runId, cwd, prompt, resume, signal }) => {
    let question: string | null = null;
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
    // The session loads no plugin, so it needs no bundle: with no bundle, or a failed read, it runs with no section.
    const agents = await client.teams.bundle(team).then(
      (version) => teamAgentsOf(version.files),
      (err) => {
        log(err instanceof ApiRequestError && err.status === 404 ? `resolver: team ${team} has no bundle` : `resolver: the read of the bundle of team ${team} failed: ${errorMessage(err)}`);
        return null;
      },
    );
    const stopAfter: HookCallback = async () => (question ? { continue: false, stopReason: "Waiting for an answer in Watch Tower." } : {});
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
      systemPrompt: { type: "preset", preset: "claude_code", append: [SYSTEM_APPEND, ...teamAgentsLines(agents)].join("\n") },
      hooks: {
        // The gate of an agent run: no push, no write outside the scratch worktree, no change of .git. Its deny reasons
        // name the work of the resolver session, not open_pr.
        PreToolUse: [{ hooks: [pushGate(cwd, { resolver: true })] }],
        PostToolUse: [{ matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfter] }],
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
    return { sessionId, question, error };
  };
}
