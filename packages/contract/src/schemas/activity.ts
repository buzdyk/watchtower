import { z } from "zod";
import { Id, INT4_MAX, Timestamp } from "./base.ts";

// --- Activity ----------------------------------------------------------------

// What the agent of a run does between its messages: each tool call, each end of a turn, and the
// start and end of each subagent. The record makes no judgment.
export const ActivityKind = z.enum(["tool", "stop", "subagent-start", "subagent-stop"]);

// The result of a tool call. denied: the push gate of the runner denied the call, so the tool did not run.
export const ActivityStatus = z.enum(["ok", "error", "denied"]);

// The maximum length of a tool name, a tool use ID, an agent ID and an agent type in an activity. The
// runner cuts a longer value.
export const ACTIVITY_NAME_MAX = 200;

// The subagent that did the activity: the agent_id and agent_type of the Agent SDK hook.
export const ActivityAgent = z.object({
  id: z.string().min(1).max(ACTIVITY_NAME_MAX),
  type: z.string().max(ACTIVITY_NAME_MAX),
});

// The maximum length of the summary of an activity. The runner cuts a longer summary.
export const ACTIVITY_SUMMARY_MAX = 200;

// A full git commit hash.
export const Sha = z.string().regex(/^[0-9a-f]{40}$/, "a full git commit hash");

// A SHA-256 hash in hex.
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex");

const activityShape = {
  kind: ActivityKind,
  // The tool of a tool call. Null for the other kinds.
  tool: z.string().min(1).max(ACTIVITY_NAME_MAX).nullable().default(null),
  // A short summary of the input with the secrets masked: the command, the file path or the pattern.
  // Never the contents of a file or the output of the tool.
  summary: z.string().max(ACTIVITY_SUMMARY_MAX).default(""),
  // The result of a tool call. Null for the other kinds.
  status: ActivityStatus.nullable().default(null),
  // The time that the tool ran, from the Agent SDK. Null when the SDK did not give it.
  durationMs: z.number().int().nonnegative().max(INT4_MAX).nullable().default(null),
  // The hash of the masked input and of the masked output or error. Two calls with the same input or
  // output have the same hash, without the store keeping the text.
  inputHash: Sha256.nullable().default(null),
  outputHash: Sha256.nullable().default(null),
  toolUseId: z.string().min(1).max(ACTIVITY_NAME_MAX).nullable().default(null),
  // Null for the main agent.
  agent: ActivityAgent.nullable().default(null),
  // The time of the event in the runner.
  at: Timestamp,
};

export const CreateActivity = z
  .object(activityShape)
  .refine((a) => (a.kind === "tool" ? a.tool !== null && a.status !== null : a.tool === null && a.status === null), {
    message: "a tool activity has a tool and a status, and only a tool activity has them",
    path: ["tool"],
  })
  .refine((a) => !a.kind.startsWith("subagent-") || a.agent !== null, {
    message: "a subagent activity has its agent",
    path: ["agent"],
  });

export const Activity = z.object({
  ...activityShape,
  id: Id,
  runId: Id,
  // The time that the API stored the activity. The retention limit uses it.
  createdAt: Timestamp,
});

// The newest activity first. limit: ACTIVITY_LIST_LIMIT when not set.
export const ACTIVITY_LIST_LIMIT = 200;
export const ActivityListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(ACTIVITY_LIST_LIMIT),
});

export type ActivityKind = z.infer<typeof ActivityKind>;
export type ActivityStatus = z.infer<typeof ActivityStatus>;
export type ActivityAgent = z.infer<typeof ActivityAgent>;
export type Activity = z.infer<typeof Activity>;
export type CreateActivity = z.input<typeof CreateActivity>;
