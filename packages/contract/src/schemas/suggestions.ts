import { z } from "zod";
import { Id, IssueKey, Timestamp } from "./base.ts";

// --- Suggestions -------------------------------------------------------------

// The input of the watchtower tool suggest_issues.
export const SuggestIssues = z.object({
  items: z
    .array(
      z.object({
        issue: IssueKey,
        // Why the issue fits the ask of the user. One or two sentences.
        summary: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(50),
});

// A stored list, in the timeline of the watch at its createdAt.
export const Suggestion = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  runId: Id,
  items: SuggestIssues.shape.items,
  createdAt: Timestamp,
});

// The body of POST /chats/:id/suggestions. The run must be a run of the chat.
export const CreateSuggestion = SuggestIssues.extend({
  runId: Id,
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
});

export type SuggestIssues = z.input<typeof SuggestIssues>;
export type Suggestion = z.infer<typeof Suggestion>;
export type SuggestionItem = Suggestion["items"][number];
export type CreateSuggestion = z.input<typeof CreateSuggestion>;
