import { createHash } from "node:crypto";
import type { HookCallback, HookCallbackMatcher, HookInput } from "@anthropic-ai/claude-agent-sdk";
import {
  ACTIVITY_NAME_MAX,
  ACTIVITY_SUMMARY_MAX,
  type ActivityAgent,
  type Client,
  type CreateActivity,
  type CreateUsage,
  type UsageSource,
} from "@watchtower/contract";
import { retryPost } from "./post.ts";
import { type QueryUsage, usageBody } from "./usage.ts";

// The activity of a run: each tool call, each end of a turn, and the start and end of each subagent. The
// hooks of the Agent SDK give it. A turn that ends with no Stop or StopFailure hook (a hook that ends it, an abort,
// or an error) gets its stop from the runner or the supervisor.

// The input fields that the summary of a tool call shows. A tool that is not here gets no summary: the
// input hash still tells two calls apart. The summary never holds the contents of a file. The summary of
// a command is its first line, before a heredoc. A URL loses its credentials, its query and its fragment.
const SUMMARY_FIELDS: Record<string, string[]> = {
  Bash: ["command"],
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Glob: ["pattern", "path"],
  Grep: ["pattern", "path"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  Agent: ["description", "subagent_type"],
  Task: ["description", "subagent_type"],
  Skill: ["skill"],
};

type Mask = (text: string) => string;

// The summary of the input of a tool call: the string values of its summary fields on one line, masked,
// then cut to ACTIVITY_SUMMARY_MAX. The mask comes before each cut, so that a cut does not leave a part of a secret.
export function toolSummary(tool: string, input: unknown, mask: Mask): string {
  const fields = SUMMARY_FIELDS[tool];
  if (!fields || input === null || typeof input !== "object") return "";
  const values = fields
    .map((f) => (input as Record<string, unknown>)[f])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => {
      const text = mask(v);
      if (tool === "Bash") return firstLine(text);
      if (tool === "WebFetch") return bareUrl(text);
      return text;
    })
    .filter((v) => v !== "");
  const line = values.join(" · ").replace(/\s+/g, " ").trim();
  if (line.length <= ACTIVITY_SUMMARY_MAX) return line;
  // The cut drops a high surrogate at its end, so that it does not keep half of a character.
  return `${line.slice(0, ACTIVITY_SUMMARY_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// The scan reads at most this number of characters of a command. A command is input from the agent, so this
// sets a limit on the work of the scan.
const SCAN_MAX = 8192;

// The first line of a command, before a heredoc. The lines after it can hold the contents of a file. The scan
// reads only the first SCAN_MAX characters. If no cut comes in them, the line stops at SCAN_MAX with "…", and
// the text after it does not show. The cut drops a high surrogate at its end.
function firstLine(command: string): string {
  const text = command.trimStart();
  const scanned = text.slice(0, SCAN_MAX);
  const end = heredocOrNewline(scanned);
  if (end !== -1) return text.slice(0, end).trimEnd();
  if (text.length <= SCAN_MAX) return text.trimEnd();
  return `${scanned.replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// A heredoc marker at the index. The regex is sticky: the test starts at the index and does not copy the text.
const HEREDOC = /<<-?\s*['"]?\w+/y;
function heredocAt(text: string, i: number): boolean {
  HEREDOC.lastIndex = i;
  return HEREDOC.test(text);
}

// A context of the scan: the command (the bottom of the stack), $(…), a backtick, "…", '…', $'…', ${…} or
// arithmetic. The depth counts the plain brackets in $(…), ${…} and arithmetic. An arithmetic context has
// its closing bracket: ) for $((…)) and ((…)), ] for $[…]. A ((…)) or $((…)) has its start and the cut
// before it too.
interface Context {
  kind: "command" | "sub" | "backtick" | "double" | "single" | "ansi" | "brace" | "arith";
  depth: number;
  close?: ")" | "]";
  start?: number;
  cut?: number;
}

// The index of the first newline, or of the first heredoc marker in a context where it cuts, whichever comes
// first. The scan keeps a stack of contexts:
// - The command, $(…) and a backtick open '…', "…", $'…', $(…), a backtick, ${…}, $((…)), ((…)) and $[…].
//   A << marker in them cuts. $(…) closes at the ) that matches, with plain (…) counted.
// - A backtick closes at the next backtick that is not escaped, also in a context above it, '…' and $'…'
//   too. That backtick closes each context above it. So a backtick opens only when no backtick is open.
// - "…" opens $(…), a backtick, ${…}, $((…)) and $[…]. A << in it does not cut.
// - '…' and $'…' open nothing. In '…', a backslash does not escape, but in a backtick it escapes a backtick
//   or a backslash. In $'…', it escapes.
// - ${…} opens '…', "…", $'…', $(…), a backtick, ${…}, $((…)) and $[…], and closes at the } that matches.
//   A << in it is a part of a pattern.
// - Arithmetic opens '…', "…", $(…), a backtick, ${…}, $((…)) and $[…], and closes at the )) or ] that
//   matches. A << in it is a shift.
// As in bash, ((…)) and $((…)) are arithmetic only when the ) that closes the inner ( comes right before
// the ) that closes the outer one. If not, the scan goes back to its start: (( is two subshells and $(( is
// a $( with a subshell in it. A cut in a ((…)) or $((…)) waits until the scan knows that it is arithmetic.
// If a newline or the end of the text comes first, the scan does not use that cut. The end of the text is also
// the end of the part that firstLine gives to the scan. A $$ is the process ID.
// A <<< is not a heredoc marker. A backslash outside single quotes escapes the next character. A newline
// cuts in each context, also when a context is still open. The scan knows only these parts of the shell
// syntax.
function heredocOrNewline(text: string): number {
  const stack: Context[] = [{ kind: "command", depth: 0 }];
  // The starts of the ((…)) and $((…)) that are not arithmetic.
  const notArith = new Set<number>();
  // The ((…)) and $((…)) on the stack, and the first cut in them.
  let open = 0;
  let cut = -1;
  // A backtick context is on the stack.
  let tick = false;
  // A cut that waits in a ((…)) or $((…)) that is still open is not a cut.
  const end = (i: number) => (open > 0 || cut === -1 ? i : cut);
  // Close the backtick context and each context above it. A ((…)) or $((…)) above it is not arithmetic: its
  // )) did not come. Then the scan drops the first of them and the contexts above it, puts back the cut
  // from before it, and goes back to its start. The function gives the index where the scan goes on.
  const closeTick = (i: number): number => {
    const at = stack.findLastIndex((context) => context.kind === "backtick");
    const arith = stack.findIndex((context, index) => index > at && context.start !== undefined);
    if (arith !== -1) {
      const context = stack[arith]!;
      open -= stack.slice(arith).filter((above) => above.start !== undefined).length;
      stack.length = arith;
      cut = context.cut!;
      notArith.add(context.start!);
      return context.start! - 1;
    }
    stack.length = at;
    tick = false;
    return i;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const top = stack[stack.length - 1]!;
    const kind = top.kind;
    if (c === "\n") return end(i);
    // An escaped backtick does not come here: the backslash skips it, also in '…' in a backtick.
    if (c === "`" && tick) {
      i = closeTick(i);
      continue;
    }
    if (kind === "single") {
      // In a backtick, a backslash escapes a backtick or a backslash, also in '…'.
      if (tick && c === "\\" && (text[i + 1] === "`" || text[i + 1] === "\\")) i++;
      else if (c === "'") stack.pop();
      continue;
    }
    if (c === "\\") {
      i++;
      if (text[i] === "\n") return end(i);
      continue;
    }
    if (kind === "ansi") {
      if (c === "'") stack.pop();
      continue;
    }
    if (kind === "double" && c === '"') {
      stack.pop();
      continue;
    }
    if ((kind === "sub" && c === ")") || (kind === "brace" && c === "}") || (kind === "arith" && c === top.close)) {
      if (top.depth > 0) {
        top.depth--;
      } else if (kind !== "arith" || top.close === "]") {
        stack.pop();
      } else if (text[i + 1] === ")") {
        stack.pop();
        i++;
        if (--open === 0 && cut !== -1) return cut;
      } else {
        // Not arithmetic. The contexts below it did not change while it was on the stack, so the scan
        // drops it, puts back the cut from before it, and goes back to its start.
        stack.pop();
        open--;
        cut = top.cut!;
        notArith.add(top.start!);
        i = top.start! - 1;
      }
      continue;
    }
    const command = kind === "command" || kind === "sub" || kind === "backtick";
    if (text.startsWith("$$", i)) {
      // $$ is the process ID: a ' after it opens a single quote, not a $'…'.
      i++;
    } else if (text.startsWith("$'", i) && (command || kind === "brace")) {
      stack.push({ kind: "ansi", depth: 0 });
      i++;
    } else if (text.startsWith("$((", i) && !notArith.has(i)) {
      stack.push({ kind: "arith", depth: 0, close: ")", start: i, cut });
      open++;
      i += 2;
    } else if (text.startsWith("$(", i)) {
      stack.push({ kind: "sub", depth: 0 });
      i++;
    } else if (text.startsWith("$[", i)) {
      stack.push({ kind: "arith", depth: 0, close: "]" });
      i++;
    } else if (text.startsWith("${", i)) {
      stack.push({ kind: "brace", depth: 0 });
      i++;
    } else if (command && text.startsWith("((", i) && !notArith.has(i)) {
      stack.push({ kind: "arith", depth: 0, close: ")", start: i, cut });
      open++;
      i++;
    } else if (c === "'" && kind !== "double") {
      stack.push({ kind: "single", depth: 0 });
    } else if (c === '"') {
      stack.push({ kind: "double", depth: 0 });
    } else if (c === "`") {
      stack.push({ kind: "backtick", depth: 0 });
      tick = true;
    } else if (
      (kind === "sub" && c === "(") ||
      (kind === "brace" && c === "{") ||
      (kind === "arith" && c === (top.close === ")" ? "(" : "["))
    ) {
      top.depth++;
    } else if (command && text.startsWith("<<<", i)) {
      i += 2;
    } else if (command && heredocAt(text, i)) {
      if (open === 0) return i;
      if (cut === -1) cut = i;
    }
  }
  return end(-1);
}

// The URL without its credentials, its query and its fragment. They can hold a token. A data: URL shows
// only its scheme: the rest is its payload.
function bareUrl(url: string): string {
  // The parser removes the C0 controls and spaces at the ends, and each tab and newline. The text below
  // does the same, so that the cut of a URL that does not parse finds the same scheme and authority.
  const text = url.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
  if (/^data:/i.test(text)) return "data:";
  try {
    const u = new URL(text);
    if (u.host) return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    // The text below cuts a URL that does not parse.
  }
  // A URL that does not parse, or has no host: drop the credentials up to the last @ before the first /,
  // then cut at the query or the fragment. A ? or a # can be in a password, so the cut comes after. The
  // parser accepts one or more / or \ after a scheme, so the scheme part takes each of them.
  const scheme = text.match(/^([A-Za-z][A-Za-z0-9+.-]*:)?[/\\]+/)?.[0] ?? "";
  const rest = text.slice(scheme.length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const tail = `${authority.slice(authority.lastIndexOf("@") + 1)}${slash === -1 ? "" : rest.slice(slash)}`;
  return `${scheme}${tail.split(/[?#]/, 1)[0]!}`;
}

// The SHA-256 of the masked JSON of the value. The store keeps the hash, not the text.
export function maskedHash(value: unknown, mask: Mask): string {
  const json = typeof value === "string" ? value : (JSON.stringify(value ?? null) ?? "null");
  return createHash("sha256").update(mask(json)).digest("hex");
}

// A name from the Agent SDK, cut to ACTIVITY_NAME_MAX. The API rejects a longer one. The SDK gives short
// names. The cut makes sure that a long name does not lose the whole row.
function cutName(value: string | undefined): string {
  return (value ?? "").slice(0, ACTIVITY_NAME_MAX);
}

// The subagent of a hook input. The agent fields are there only when the hook fires in a subagent.
function agentOf(input: HookInput): ActivityAgent | null {
  return input.agent_id ? { id: cutName(input.agent_id), type: cutName(input.agent_type) } : null;
}

// The activity of a tool call that a PreToolUse hook denied. The tool did not run, so the activity has no
// output and no duration.
export function deniedActivity(input: HookInput, mask: Mask, at: string): CreateActivity | null {
  if (input.hook_event_name !== "PreToolUse") return null;
  return {
    kind: "tool",
    tool: cutName(input.tool_name),
    summary: toolSummary(input.tool_name, input.tool_input, mask),
    status: "denied",
    durationMs: null,
    inputHash: maskedHash(input.tool_input, mask),
    outputHash: null,
    toolUseId: cutName(input.tool_use_id) || null,
    agent: agentOf(input),
    at,
  };
}

// The activity of a hook input, or null for an event that the record does not keep.
export function toActivity(input: HookInput, mask: Mask, at: string): CreateActivity | null {
  const agent = agentOf(input);
  switch (input.hook_event_name) {
    case "PostToolUse":
    case "PostToolUseFailure": {
      const failed = input.hook_event_name === "PostToolUseFailure";
      return {
        kind: "tool",
        tool: cutName(input.tool_name),
        summary: toolSummary(input.tool_name, input.tool_input, mask),
        status: failed ? "error" : "ok",
        durationMs: typeof input.duration_ms === "number" ? Math.max(0, Math.round(input.duration_ms)) : null,
        inputHash: maskedHash(input.tool_input, mask),
        outputHash: maskedHash(failed ? input.error : input.tool_response, mask),
        toolUseId: cutName(input.tool_use_id) || null,
        agent,
        at,
      };
    }
    // A turn that an API error ends, for example a usage limit, fires StopFailure, not Stop.
    case "Stop":
    case "StopFailure":
      return { kind: "stop", agent, at };
    case "SubagentStart":
    case "SubagentStop":
      return {
        kind: input.hook_event_name === "SubagentStart" ? "subagent-start" : "subagent-stop",
        agent: { id: cutName(input.agent_id), type: cutName(input.agent_type) },
        at,
      };
    default:
      return null;
  }
}

export type ActivityLog = {
  // The hooks that record the activity, by event. Each returns at once: the post does not hold the agent.
  hooks: Record<
    "PostToolUse" | "PostToolUseFailure" | "Stop" | "StopFailure" | "SubagentStart" | "SubagentStop",
    HookCallbackMatcher[]
  >;
  // Wraps a PreToolUse hook. When the hook denies a tool call, the record keeps the call with the status
  // denied. The SDK fires no PostToolUse hook for a denied call.
  gate: (hook: HookCallback) => HookCallback;
  // Posts the stop of a turn that ends with no Stop or StopFailure hook (a hook that ends it, an abort, or an
  // error). When the last activity of the run is already a stop of the agent, it posts nothing.
  stop: () => void;
  // Posts the modelUsage of the result message of one query, with a new key and the SDK session of the query. An
  // empty modelUsage posts nothing. The post is in the queue, so the flush before the status of the run waits for it.
  usage: (source: UsageSource, modelUsage: QueryUsage, sessionId: string) => void;
  // Resolves when each post that started has ended.
  flush: () => Promise<void>;
  // The number of posts that have not ended.
  pending: () => number;
};

// Posts the activity of the run in the order of the events, and the usage of each query of the run, one post at a
// time. A post that the api does not answer is tried again (retryPost), and the next post waits. A failed post is
// logged, and the next post goes on.
export function activityLog({
  client,
  runId,
  mask,
  log,
  now = () => new Date(),
}: {
  client: Pick<Client, "runs">;
  runId: string;
  mask: Mask;
  log: (line: string) => void;
  now?: () => Date;
}): ActivityLog {
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  // True when the last activity of the run is a stop of the agent. Each post sets it again, so that the activity
  // of a subagent after a stop clears it.
  let stopped = false;
  const send = (call: Parameters<typeof retryPost>[0], what: string) => {
    pending += 1;
    queue = queue.then(() =>
      retryPost(call).then(
        () => {
          pending -= 1;
        },
        (err) => {
          pending -= 1;
          log(`${what} ${runId}: ${err}`);
        },
      ),
    );
  };
  const post = (activity: CreateActivity) => {
    stopped = !activity.agent && activity.kind === "stop";
    send((o) => client.runs.addActivity(runId, activity, o), "activity");
  };
  // The usage is not an activity: it does not change stopped. Each try of retryPost sends the same key. The post never
  // changes what the run does: a modelUsage that it cannot read is logged.
  const usage = (source: UsageSource, modelUsage: QueryUsage, sessionId: string) => {
    let body: CreateUsage | null;
    try {
      body = usageBody(source, modelUsage, sessionId, now().toISOString());
    } catch (err) {
      log(`usage ${runId}: ${err}`);
      return;
    }
    if (body) send((o) => client.runs.addUsage(runId, body, o), "usage");
  };
  // The record never changes what the agent does: an input that it cannot read is logged, and the hook
  // returns no output.
  const record: HookCallback = async (input) => {
    let activity: CreateActivity | null;
    try {
      activity = toActivity(input, mask, now().toISOString());
    } catch (err) {
      log(`activity ${runId}: ${err}`);
      return {};
    }
    if (activity) post(activity);
    return {};
  };
  // The output of the wrapped hook goes back to the SDK as it is.
  const gate =
    (hook: HookCallback): HookCallback =>
    async (input, toolUseId, options) => {
      const output = await hook(input, toolUseId, options);
      const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
      if (specific?.hookEventName === "PreToolUse" && specific.permissionDecision === "deny") {
        try {
          const activity = deniedActivity(input, mask, now().toISOString());
          if (activity) post(activity);
        } catch (err) {
          log(`activity ${runId}: ${err}`);
        }
      }
      return output;
    };
  const stop = () => {
    if (!stopped) post({ kind: "stop", agent: null, at: now().toISOString() });
  };
  const matchers = [{ hooks: [record] }];
  return {
    hooks: {
      PostToolUse: matchers,
      PostToolUseFailure: matchers,
      Stop: matchers,
      StopFailure: matchers,
      SubagentStart: matchers,
      SubagentStop: matchers,
    },
    gate,
    stop,
    usage,
    flush: () => queue,
    pending: () => pending,
  };
}
