import { z } from "zod";
import { Id, Timestamp } from "./base.ts";

// --- Messages ----------------------------------------------------------------

// The messages of a watch: the text of the user and the text of the agent in each run of the watch.
export const MessageAuthor = z.enum(["agent", "user"]);

// The subagent of an agent message: the session started it with the `Agent` tool.
export const MessageSubagent = z.object({
  // The ID of the Agent tool call that started the subagent (parent_tool_use_id).
  id: z.string().min(1),
  // The description of the Agent tool call, else its subagent_type, else "Subagent".
  label: z.string().min(1),
});

export const Message = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  author: MessageAuthor,
  // The run of an agent message. Null for a user message.
  runId: Id.nullable(),
  text: z.string(),
  // Null for a user message and for the main agent.
  subagent: MessageSubagent.nullable(),
  // A line of the runner in an agent message, not a reply of the agent. False for a user message.
  note: z.boolean(),
  createdAt: Timestamp,
  // When Back to unfiled withdrew the Fix here message before an agent got it. Null for each other message.
  withdrawnAt: Timestamp.nullable(),
});

export const CreateMessage = z.object({
  text: z.string().trim().min(1),
});

// The text of the agent in a run. A subagent message has its subagent. note: a line of the runner, not a reply of the
// agent. The reply of an exchange leaves it out.
export const CreateAgentMessage = CreateMessage.extend({
  subagent: MessageSubagent.nullable().default(null),
  note: z.boolean().default(false),
});

export type MessageAuthor = z.infer<typeof MessageAuthor>;
export type MessageSubagent = z.infer<typeof MessageSubagent>;
export type Message = z.infer<typeof Message>;
export type CreateMessage = z.input<typeof CreateMessage>;
export type CreateAgentMessage = z.input<typeof CreateAgentMessage>;
