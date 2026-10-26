import { createHash } from "node:crypto";
import type { HookCallback, HookCallbackMatcher, HookInput } from "@anthropic-ai/claude-agent-sdk";
import { ACTIVITY_SUMMARY_MAX, type ActivityAgent, type Client, type CreateActivity } from "@watchtower/contract";

// The activity of a run: each tool call, each end of a turn, and the start and end of each subagent. The
// hooks of the Agent SDK give it.

// The input fields that the summary of a tool call shows. A tool that is not here gets no summary: the
// input hash still tells two calls apart. The summary never holds the contents of a file.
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
// then cut to ACTIVITY_SUMMARY_MAX. The mask comes before the cut, so that a cut does not leave a part of a secret.
export function toolSummary(tool: string, input: unknown, mask: Mask): string {
  const fields = SUMMARY_FIELDS[tool];
  if (!fields || input === null || typeof input !== "object") return "";
  const values = fields
    .map((f) => (input as Record<string, unknown>)[f])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const line = mask(values.join(" · ")).replace(/\s+/g, " ").trim();
  if (line.length <= ACTIVITY_SUMMARY_MAX) return line;
  // The cut drops a high surrogate at its end, so that it does not keep half of a character.
  return `${line.slice(0, ACTIVITY_SUMMARY_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// The SHA-256 of the masked JSON of the value. The store keeps the hash, not the text.
export function maskedHash(value: unknown, mask: Mask): string {
  const json = typeof value === "string" ? value : (JSON.stringify(value ?? null) ?? "null");
  return createHash("sha256").update(mask(json)).digest("hex");
}

// The activity of a hook input, or null for an event that the record does not keep.
export function toActivity(input: HookInput, mask: Mask, at: string): CreateActivity | null {
  // The agent fields are there only when the hook fires in a subagent.
  const agent: ActivityAgent | null = input.agent_id ? { id: input.agent_id, type: input.agent_type ?? "" } : null;
  switch (input.hook_event_name) {
    case "PostToolUse":
    case "PostToolUseFailure": {
      const failed = input.hook_event_name === "PostToolUseFailure";
      return {
        kind: "tool",
        tool: input.tool_name,
        summary: toolSummary(input.tool_name, input.tool_input, mask),
        status: failed ? "error" : "ok",
        durationMs: typeof input.duration_ms === "number" ? Math.max(0, Math.round(input.duration_ms)) : null,
        inputHash: maskedHash(input.tool_input, mask),
        outputHash: maskedHash(failed ? input.error : input.tool_response, mask),
        toolUseId: input.tool_use_id || null,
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
        agent: { id: input.agent_id, type: input.agent_type },
        at,
      };
    default:
      return null;
  }
}

export type ActivityLog = {
  // The hooks that record the activity, by event. Each returns at once: the post does not hold the agent.
  hooks: Record<"PostToolUse" | "PostToolUseFailure" | "Stop" | "SubagentStart" | "SubagentStop", HookCallbackMatcher[]>;
  // Resolves when each post that started has ended.
  flush: () => Promise<void>;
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
    if (activity) {
      queue = queue.then(() =>
        client.runs.addActivity(runId, activity).then(
          () => {},
          (err) => log(`activity ${runId}: ${err}`),
        ),
      );
    }
    return {};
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
    flush: () => queue,
  };
}
