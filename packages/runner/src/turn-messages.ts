import type { MessageSubagent } from "@watchtower/contract";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

// The messages of the SDK in a turn: the text of the agent, the subagent of a message, the error of the result,
// and the note of a chat whose linear server does not work.

// The notes of a chat run when the linear server of the chat does not work. Each run gets each note at most once.
// The linear server of a chat is the server of .mcp.json. It sends LINEAR_TOKEN in a header (ADR 0011).
const LINEAR_TOKEN_FIX =
  "The server sends LINEAR_TOKEN of the devcontainer in a header. When the token is missing or not valid, set a Linear API key as LINEAR_TOKEN in .devcontainer/.env, then rebuild the container.";
// What to do for each status of the linear server that gets the Linear note. A pending server can
// still connect, so it gets no note.
const LINEAR_FIXES = new Map<string | null, string>([
  [
    null,
    "The chat takes the server from .mcp.json in the primary checkout of the runner. Make sure that .mcp.json has the linear server, and that the settings of Claude Code allow it.",
  ],
  ["failed", LINEAR_TOKEN_FIX],
  ["needs-auth", LINEAR_TOKEN_FIX],
  [
    "disabled",
    "The settings of Claude Code disable the server. Enable it in the settings, or with /mcp in claude in the primary checkout of the runner.",
  ],
]);
// The Linear note for the status of the linear server, or null when the status gets no note.
export function linearNote(status: string | null): string | null {
  const fix = LINEAR_FIXES.get(status);
  if (fix === undefined) return null;
  const state = status === null ? "is not in the setup of the chat" : `has the status ${status}`;
  return `The linear MCP server ${state}, so this chat cannot read or write Linear. ${fix}`;
}
// Each Linear note: a run gets at most one Linear note, also when the status changes between turns.
export const LINEAR_NOTES = [...LINEAR_FIXES.keys()].map((status) => linearNote(status)!);

export function resultError(message: Extract<SDKMessage, { type: "result" }>): string | null {
  if (message.subtype === "success") return message.is_error ? message.result || "error" : null;
  return message.subtype;
}

// The text blocks of an assistant message, joined. Tool calls and thinking are left out.
// A message with an error is an API error from the SDK, not agent text. The result of the run reports it.
// The SDK sends the text before a cut at max_output_tokens as messages without an error.
export function assistantText(message: Extract<SDKMessage, { type: "assistant" }>): string {
  if (message.error) return "";
  return message.message.content
    .flatMap((block) => (block.type === "text" ? [block.text.trim()] : []))
    .filter((text) => text !== "")
    .join("\n\n");
}

const AGENT_TOOL = "Agent";
const SUBAGENT = "Subagent";

// Keeps the label of each Agent call of a message: its description, else its
// subagent_type, else "Subagent". The label goes into the messages, so it is masked as the text is.
export function addSubagents(
  subagents: Map<string, string>,
  message: Extract<SDKMessage, { type: "assistant" }>,
  mask: (text: string) => string,
) {
  for (const block of message.message.content) {
    if (block.type !== "tool_use" || block.name !== AGENT_TOOL) continue;
    const input = (block.input ?? {}) as { description?: unknown; subagent_type?: unknown };
    const label = [input.description, input.subagent_type]
      .map((value) => (typeof value === "string" ? mask(value).trim() : ""))
      .find((value) => value !== "");
    subagents.set(block.id, label ?? SUBAGENT);
  }
}

// The subagent of a message, or null for the main agent. The runner does not see the Agent call of a
// subagent that started before a resume, so that subagent gets the label "Subagent".
export function subagentOf(
  subagents: Map<string, string>,
  message: Extract<SDKMessage, { type: "assistant" }>,
): MessageSubagent | null {
  const id = message.parent_tool_use_id;
  return id ? { id, label: subagents.get(id) ?? SUBAGENT } : null;
}
