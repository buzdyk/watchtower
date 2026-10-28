import { createHash } from "node:crypto";
import type { HookCallback, HookCallbackMatcher, HookInput } from "@anthropic-ai/claude-agent-sdk";
import { ACTIVITY_NAME_MAX, ACTIVITY_SUMMARY_MAX, type ActivityAgent, type Client, type CreateActivity } from "@watchtower/contract";

// The activity of a run: each tool call, each end of a turn, and the start and end of each subagent. The
// hooks of the Agent SDK give it.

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

// The first line of a command, before a heredoc. The lines after it can hold the contents of a file.
function firstLine(command: string): string {
  const text = command.trimStart();
  const end = heredocOrNewline(text);
  return (end === -1 ? text : text.slice(0, end)).trimEnd();
}

const HEREDOC = /^<<-?\s*['"]?\w+/;

// The index of the first newline, or of the first heredoc marker outside single quotes, double quotes,
// $'…', $((…)), ((…)), $[…] and ${…}, whichever comes first. In arithmetic, << is a shift. In ${…}, << is a
// part of a pattern. A <<< is not a heredoc marker. A backslash outside single quotes escapes the next
// character, also in $'…'. The scan knows only these parts of the shell syntax.
function heredocOrNewline(text: string): number {
  let quote: "'" | '"' | "$'" | null = null;
  // The depth of the arithmetic or of the ${…}, and its brackets: ( and ) for $((…)) and ((…)), [ and ] for
  // $[…], { and } for ${…}.
  let depth = 0;
  let open = "(";
  let close = ")";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") return i;
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "\\") {
      i++;
      if (text[i] === "\n") return i;
    } else if (quote === "$'") {
      if (c === "'") quote = null;
    } else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (depth > 0) {
      if (c === open) depth++;
      else if (c === close) depth--;
    } else if (text.startsWith("$$", i)) {
      // $$ is the process ID: a ' after it opens a single quote, not a $'…'.
      i += 1;
    } else if (text.startsWith("$'", i)) {
      quote = "$'";
      i += 1;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (text.startsWith("$((", i) || text.startsWith("((", i)) {
      [depth, open, close] = [2, "(", ")"];
      i += c === "$" ? 2 : 1;
    } else if (text.startsWith("$[", i)) {
      [depth, open, close] = [1, "[", "]"];
      i += 1;
    } else if (text.startsWith("${", i)) {
      [depth, open, close] = [1, "{", "}"];
      i += 1;
    } else if (text.startsWith("<<<", i)) {
      i += 2;
    } else if (HEREDOC.test(text.slice(i))) {
      return i;
    }
  }
  return -1;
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
    case "Stop":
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
  hooks: Record<"PostToolUse" | "PostToolUseFailure" | "Stop" | "SubagentStart" | "SubagentStop", HookCallbackMatcher[]>;
  // Wraps a PreToolUse hook. When the hook denies a tool call, the record keeps the call with the status
  // denied. The SDK fires no PostToolUse hook for a denied call.
  gate: (hook: HookCallback) => HookCallback;
  // Resolves when each post that started has ended.
  flush: () => Promise<void>;
  // The number of posts that have not ended.
  pending: () => number;
};

// Posts the activity of the run in the order of the events, one post at a time. A failed post is logged,
// and the next post goes on.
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
  const post = (activity: CreateActivity) => {
    pending += 1;
    queue = queue.then(() =>
      client.runs.addActivity(runId, activity).then(
        () => {
          pending -= 1;
        },
        (err) => {
          pending -= 1;
          log(`activity ${runId}: ${err}`);
        },
      ),
    );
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
  const matchers = [{ hooks: [record] }];
  return {
    hooks: {
      PostToolUse: matchers,
      PostToolUseFailure: matchers,
      Stop: matchers,
      SubagentStart: matchers,
      SubagentStop: matchers,
    },
    gate,
    flush: () => queue,
    pending: () => pending,
  };
}
