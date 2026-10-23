import {
  createSdkMcpServer,
  type HookCallback,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Client, Session, SessionKind, Wakeup } from "@watchtower/contract";
import { resumePrompt, SYSTEM_APPEND } from "./prompts.ts";
import { ASK_QUESTION, createToolset } from "./tools.ts";

export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export type RunnerDeps = {
  client: Client;
  query: QueryFn;
  toolset?: typeof createToolset;
  heartbeatMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
};

export type StartInput = {
  issue: string;
  kind: SessionKind;
  prompt: string;
  cwd: string;
};

export type Outcome = "done" | "waiting" | "failed";

const SERVER = "watchtower";
const BASE_TOOLS = ["Read", "Glob", "Grep"];

export function createRunner({
  client,
  query,
  toolset = createToolset,
  heartbeatMs = 30_000,
  pollMs = 5_000,
  log = console.error,
}: RunnerDeps) {
  const active = new Map<string, Promise<Outcome>>();
  const controllers = new Set<AbortController>();

  async function startSession({ issue, kind, prompt, cwd }: StartInput): Promise<Outcome> {
    const session = await client.sessions.create({ issue, kind, worktree: cwd });
    return exclusive(session.id, () => run(session, prompt, cwd));
  }

  async function resume(wakeup: Wakeup): Promise<Outcome> {
    const session = await client.sessions.get(wakeup.sessionId);
    if (!session.sdkSessionId) {
      await client.wakeups.ack(wakeup.id);
      await client.sessions.update(session.id, {
        status: "failed",
        summary: "No Agent SDK session to resume.",
      });
      return "failed";
    }
    const prompt = await resumePrompt(client, wakeup);
    await client.sessions.update(session.id, { status: "running" });
    const cwd = session.worktree ?? process.cwd();
    return run(session, prompt, cwd, session.sdkSessionId, () => client.wakeups.ack(wakeup.id));
  }

  async function run(
    session: Session,
    prompt: string,
    cwd: string,
    resumeId?: string,
    onStart?: () => Promise<unknown>,
  ): Promise<Outcome> {
    const tools = toolset({ client, sessionId: session.id, issue: session.issue });
    const abortController = new AbortController();
    controllers.add(abortController);
    const stopAfterQuestion: HookCallback = async () =>
      tools.asked() ? { continue: false, stopReason: "Waiting for an answer in Watch Tower." } : {};

    const options: Options = {
      cwd,
      abortController,
      mcpServers: { [SERVER]: createSdkMcpServer({ name: SERVER, tools: tools.tools }) },
      allowedTools: [...BASE_TOOLS, ...tools.tools.map((t) => `mcp__${SERVER}__${t.name}`)],
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_APPEND },
      hooks: {
        PostToolUse: [{ matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfterQuestion] }],
      },
      ...(resumeId ? { resume: resumeId } : {}),
    };

    const beat = setInterval(() => {
      client.sessions.heartbeat(session.id).catch((err) => log(`heartbeat ${session.id}: ${err}`));
    }, heartbeatMs);

    let sdkSessionId = session.sdkSessionId;
    let error: string | null = null;
    try {
      const messages = query({ prompt, options });
      await onStart?.();
      for await (const message of messages) {
        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== sdkSessionId) {
            sdkSessionId = message.session_id;
            await client.sessions.update(session.id, { sdkSessionId });
          }
        } else if (message.type === "result") {
          error = resultError(message);
        }
      }
    } catch (err) {
      error = abortController.signal.aborted ? "The runner stopped before the run ended." : String(err);
    } finally {
      clearInterval(beat);
      controllers.delete(abortController);
    }

    if (tools.asked() && !abortController.signal.aborted) return "waiting";
    if (error) {
      await client.sessions.update(session.id, { status: "failed", summary: error });
      return "failed";
    }
    await client.sessions.update(session.id, { status: "done" });
    return "done";
  }

  function exclusive(sessionId: string, task: () => Promise<Outcome>): Promise<Outcome> {
    const running = task().finally(() => active.delete(sessionId));
    active.set(sessionId, running);
    return running;
  }

  async function poll(): Promise<void> {
    for (const wakeup of await client.wakeups.pending()) {
      if (active.has(wakeup.sessionId)) continue;
      exclusive(wakeup.sessionId, () => resume(wakeup)).catch((err) =>
        log(`resume ${wakeup.sessionId}: ${err}`),
      );
    }
  }

  async function serve(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await poll().catch((err) => log(`poll: ${err}`));
      await sleep(pollMs, signal);
    }
  }

  async function idle(): Promise<void> {
    await Promise.allSettled(active.values());
  }

  async function stop(): Promise<void> {
    for (const controller of controllers) controller.abort();
    await idle();
  }

  return { startSession, poll, serve, idle, stop };
}

function resultError(message: Extract<SDKMessage, { type: "result" }>): string | null {
  if (message.subtype === "success") return message.is_error ? message.result || "error" : null;
  return message.subtype;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
