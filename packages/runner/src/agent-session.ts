import type { HookCallback, HookCallbackMatcher, Options, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Client, UsageSource } from "@watchtower/contract";
import { message as errorMessage } from "./errors.ts";
import { SERVER } from "./mcp-servers.ts";
import { retryPost } from "./post.ts";
import type { ActivityLog } from "./tool-activity.ts";
import { addSubagents, assistantText, resultError, subagentOf } from "./turn-messages.ts";

// One Agent SDK session of a turn: the hooks of the activity log merged with the hooks of the kind, the query, and its
// messages. The agent turn of the runner and the ops turn of the supervisor both use it. The caller holds the
// controller of the turn, its beats, its tools and the end of its run.

// The longest time that the end of a turn waits for the activity posts. An API that does not answer does
// not hold the status of the run.
export const ACTIVITY_FLUSH_MS = 30_000;

// The options of the kind. The session adds the hooks and the controller.
export type SessionOptions = Omit<Options, "hooks" | "abortController">;

export type SessionQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

// The hooks of the kind of the run. The session wraps each PreToolUse hook in the gate of the activity log, so that
// the record keeps each tool call that a hook denies. The hooks also run for each tool call of a subagent.
export type SessionHooks = {
  PreToolUse: HookCallbackMatcher[];
  // After the stopAfter hooks, before the activity hooks.
  PostToolUse?: HookCallbackMatcher[];
  // After the activity hooks.
  PostToolUseFailure?: HookCallbackMatcher[];
};

// The tools of the run server after which the query ends (continue: false), for example ask_question. reason: the stop
// reason after a call of one of them, or null when the query goes on.
export type StopAfter = { tools: readonly string[]; reason: () => string | null };

// A Claude usage limit at the end of the query. resetsAt: the reset time of the SDK in epoch seconds, when it gave one.
// limit: the rateLimitType of the SDK.
export type RateLimit = { resetsAt: number | undefined; limit: string | null };

export type SessionEnd = {
  // The error of the result, masked, or of a query that threw when no abort came. Null after a stop.
  error: string | null;
  // True when the query threw after the abort of the turn, or the abort came before the query.
  stopped: boolean;
  // The SDK session of the query, or the session that the caller gave when the query sent no init.
  sdkSessionId: string | null;
  // True from the call of query(). A turn with no query gets no stop activity.
  queried: boolean;
  // True when the messages of the watch have text of the main agent from this query.
  replied: boolean;
  // The usage limit that stopped the query, else null. It counts only when the query ended with an error.
  rateLimit: RateLimit | null;
};

// Runs the query, with the hooks merged, to its end. It does not throw: a query that throws gives the error, or stopped
// after the abort of the turn.
export async function runSession({
  client,
  query,
  log,
  mask,
  runId,
  prompt,
  options,
  abortController,
  activity,
  hooks,
  stopAfter,
  usage,
  sdkSessionId: resumed,
  onStart,
  onInit,
  errorText = errorMessage,
}: {
  client: Pick<Client, "runs">;
  query: SessionQuery;
  log: (line: string) => void;
  mask: (text: string) => string;
  runId: string;
  prompt: string;
  options: SessionOptions;
  abortController: AbortController;
  activity: ActivityLog;
  hooks: SessionHooks;
  stopAfter: StopAfter;
  // The source of the usage of the result.
  usage: UsageSource;
  // The SDK session that the run has: an init with another session ID updates the run.
  sdkSessionId: string | null;
  // Runs after the call of query(), before the first message.
  onStart?: () => Promise<unknown>;
  // Runs for the init message, after the update of the session ID.
  onInit?: (message: Extract<SDKMessage, { type: "system"; subtype: "init" }>) => Promise<void>;
  // The text of a query that throws, before the mask. Default: the message of the error.
  errorText?: (err: unknown) => string;
}): Promise<SessionEnd> {
  const stop: HookCallback = async () => {
    const reason = stopAfter.reason();
    return reason === null ? {} : { continue: false, stopReason: reason };
  };
  const gated = hooks.PreToolUse.map((m) => ({ ...m, hooks: m.hooks.map(activity.gate) }));
  const merged: Options["hooks"] = {
    ...activity.hooks,
    PreToolUse: gated,
    PostToolUse: [
      ...stopAfter.tools.map((tool) => ({ matcher: `mcp__${SERVER}__${tool}`, hooks: [stop] })),
      ...(hooks.PostToolUse ?? []),
      ...activity.hooks.PostToolUse,
    ],
    PostToolUseFailure: [...activity.hooks.PostToolUseFailure, ...(hooks.PostToolUseFailure ?? [])],
  };
  let sdkSessionId = resumed;
  let error: string | null = null;
  let queried = false;
  let replied = false;
  // The last rate_limit_event of the query when it rejected a request, and whether the last assistant message
  // of the agent had the rate_limit error. With an error at the end, the turn stopped at a usage limit. A later
  // event that does not reject clears the rejected event. A later message of the agent with no error clears
  // both: the API accepted a request after the event. A rejected event on overage does not stop the query,
  // so it is not a hit, but it is a hit when the overage is also rejected. The rate_limit error of a
  // subagent message does not stop the agent, so it is not a hit.
  let rejected: SDKRateLimitInfo | null = null;
  let rateLimited = false;
  const end = (stopped: boolean): SessionEnd => ({
    error: stopped ? null : error,
    stopped,
    sdkSessionId,
    queried,
    replied,
    rateLimit: rejected || rateLimited ? { resetsAt: rejected?.resetsAt, limit: rejected?.rateLimitType ?? null } : null,
  });
  // A stop before the query: no query.
  if (abortController.signal.aborted) return end(true);
  try {
    const messages = query({ prompt, options: { ...options, abortController, hooks: merged } });
    queried = true;
    await onStart?.();
    // The label of each subagent that an agent started in this query, by the ID of its Agent call. A
    // subagent can start a subagent, so the session keeps the Agent calls of each thread.
    const subagents = new Map<string, string>();
    for await (const message of messages) {
      if (message.type === "system" && message.subtype === "init") {
        if (message.session_id !== sdkSessionId) {
          sdkSessionId = message.session_id;
          await client.runs.update(runId, { sdkSessionId });
        }
        await onInit?.(message);
      } else if (message.type === "rate_limit_event") {
        const info = message.rate_limit_info;
        const hit = info.isUsingOverage !== true || info.overageStatus === "rejected";
        rejected = info.status === "rejected" && hit ? info : null;
      } else if (message.type === "assistant") {
        if (message.parent_tool_use_id === null) {
          rateLimited = message.error === "rate_limit";
          if (!message.error) rejected = null;
        }
        addSubagents(subagents, message, mask);
        const text = mask(assistantText(message));
        const subagent = subagentOf(subagents, message);
        // The text goes into the messages of the watch of the run.
        if (text) {
          await retryPost((o) => client.runs.addMessage(runId, { text, subagent }, o)).then(
            () => (replied ||= message.parent_tool_use_id === null),
            (err) => log(`message ${runId}: ${err}`),
          );
        }
      } else if (message.type === "result") {
        // A result with success or with an error: the tokens of the query are spent.
        activity.usage(usage, message.modelUsage, message.session_id);
        const failed = resultError(message);
        error = failed === null ? null : mask(failed);
      }
    }
  } catch (err) {
    if (abortController.signal.aborted) return end(true);
    error = mask(errorText(err));
  }
  return end(false);
}

// The end of the activity of a turn. The SDK fires no Stop or StopFailure hook for a turn that a PostToolUse hook ends
// with continue: false (StopAfter), for an aborted query, or for a query that throws, so the session posts the stop of
// a turn whose query started. stop() posts nothing when the last activity of the run is a stop of the agent. Then the
// wait for the activity posts, so that the last activity of the turn is in the store before the run gets its status.
// The wait ends after ACTIVITY_FLUSH_MS. False when it timed out. The caller removes the controller of the turn first,
// so that a stop during the wait does not abort the ended turn.
export async function endSession({
  activity,
  queried,
  runId,
  log,
}: {
  activity: ActivityLog;
  queried: boolean;
  runId: string;
  log: (line: string) => void;
}): Promise<boolean> {
  if (queried) activity.stop();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flushed = await Promise.race([
    activity.flush().then(() => true),
    new Promise<false>((resolve) => {
      flushTimer = setTimeout(() => resolve(false), ACTIVITY_FLUSH_MS);
    }),
  ]);
  clearTimeout(flushTimer);
  if (!flushed) log(`activity ${runId}: ${activity.pending()} posts not sent after ${ACTIVITY_FLUSH_MS} ms. The run gets its status.`);
  return flushed;
}
