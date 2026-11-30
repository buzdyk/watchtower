import { z } from "zod";
import { Id, IssueKey, Team, TeamFilter, Timestamp, Via } from "./base.ts";
import { HttpUrl } from "./internal.ts";

// --- Questions ---------------------------------------------------------------

export const QuestionOption = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  description: z.string().nullable().default(null),
});

export const Answer = z.object({
  // The chosen option, or null for a free-text answer.
  optionKey: z.string().nullable(),
  text: z.string().nullable(),
  answeredBy: z.string(),
  answeredAt: Timestamp,
  // The overseer sent the answer on behalf of the user: answeredBy stays user. Null for each other answer.
  via: Via.default(null),
});

export const QuestionStatus = z.enum(["open", "answered"]);

// Who answers the question. overseer: the overseer answers it, or escalates it to the user. user: only a person
// settles it, and the overseer does not answer it. Not the same as waits: waits says if a run waits on the question.
export const QuestionOwner = z.enum(["overseer", "user"]);

// Why the user owns the question, in a short text: for example "the options are evenly balanced".
export const OwnerReason = z.string().trim().min(1).max(500);

// The ADR that records a decision: the ADR file on GitHub or the PR that adds it. A URL works across
// repos and when ADRs move.
export const AdrUrl = HttpUrl;

export const Question = z.object({
  id: Id,
  runId: Id,
  // The watch or the chat of the run: exactly one of the two is set. A question of a chat is a record from before
  // ADR 0038: a chat run asks no question.
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  // The issue of the watch of the run. Null in a watch without an issue and in a chat (ADR 0037).
  issue: IssueKey.nullable(),
  // The team of the watch or the chat of the run.
  team: Team,
  question: z.string(),
  options: z.array(QuestionOption),
  // Key of the recommended option.
  recommendation: z.string(),
  context: z.string(),
  status: QuestionStatus,
  // True while the question waits for an answer: it is open, its run is not stopped and its watch is not done.
  // Derived: status stays open. An answer to an open question that does not wait is stored, and resumes no run.
  waits: z.boolean(),
  // The defaults read the response of an api from before the owner.
  owner: QuestionOwner.default("overseer"),
  // The reason when the owner is user. Null when the owner is overseer.
  ownerReason: z.string().nullable().default(null),
  answer: Answer.nullable(),
  adr: AdrUrl.nullable(),
  createdAt: Timestamp,
});

export const CreateQuestion = z
  .object({
    // A question without a run has no messages to answer it in, so the run is required.
    runId: Id,
    // No issue: the API takes the issue of the watch of the run. It drops an issue that an old client sends.
    question: z.string().min(1),
    options: z.array(QuestionOption).min(2),
    recommendation: z.string().min(1),
    context: z.string().default(""),
    // user: only a person can settle the question, so the overseer does not answer it. ownerReason gives the reason,
    // and only with the owner user.
    owner: QuestionOwner.default("overseer"),
    ownerReason: OwnerReason.optional(),
    // The ID of the agent tool call that sent this. A second call with the same ID returns the
    // stored row, so a call that the agent sends again after a lost response makes no second row.
    toolCallId: z.string().min(1).optional(),
  })
  .refine((q) => q.options.some((o) => o.key === q.recommendation), {
    message: "recommendation must be the key of one of the options",
    path: ["recommendation"],
  })
  .refine((q) => (q.owner === "user") === (q.ownerReason !== undefined), {
    message: "give ownerReason with the owner user, and only then",
    path: ["ownerReason"],
  })
  .refine((q) => new Set(q.options.map((o) => o.key)).size === q.options.length, {
    message: "option keys must be unique",
    path: ["options"],
  });

// A decision the agent took without asking. Stored as an answered question.
export const RecordDecision = z
  .object({
    runId: Id,
    // As in CreateQuestion: no issue.
    question: z.string().min(1),
    options: z.array(QuestionOption).min(2),
    // Key of the option the agent took.
    pick: z.string().min(1),
    reason: z.string().min(1),
    context: z.string().default(""),
    // As in CreateQuestion.
    toolCallId: z.string().min(1).optional(),
  })
  .refine((d) => d.options.some((o) => o.key === d.pick), {
    message: "pick must be the key of one of the options",
    path: ["pick"],
  })
  .refine((d) => new Set(d.options.map((o) => o.key)).size === d.options.length, {
    message: "option keys must be unique",
    path: ["options"],
  });

export const AnswerQuestion = z
  .object({
    optionKey: z.string().nullable().default(null),
    text: z.string().nullable().default(null),
  })
  .refine((a) => a.optionKey !== null || (a.text !== null && a.text.trim() !== ""), {
    message: "give an option or a text",
  });

// Sets the ADR of a question. Null clears it. The status and the answer stay the same.
export const UpdateQuestion = z.object({
  adr: AdrUrl.nullable(),
});

// The overseer escalates an open question to the user: the owner becomes user, with the reason. The status, the
// answer and the run stay the same.
export const EscalateQuestion = z.object({
  reason: OwnerReason,
});

// The query of GET /questions. waits=true: only the questions that wait (Question.waits). A question that waits is
// open, so the filter needs no status.
// owner: only the questions of that owner.
export const QuestionsQuery = z
  .object({ status: QuestionStatus, issue: IssueKey, runId: Id, owner: QuestionOwner })
  .partial()
  .extend({ waits: z.literal("true").optional(), ...TeamFilter.shape });

export type QuestionOption = z.infer<typeof QuestionOption>;
export type Answer = z.infer<typeof Answer>;
export type Question = z.infer<typeof Question>;
export type QuestionStatus = z.infer<typeof QuestionStatus>;
export type CreateQuestion = z.input<typeof CreateQuestion>;
export type AnswerQuestion = z.input<typeof AnswerQuestion>;
export type RecordDecision = z.input<typeof RecordDecision>;
export type UpdateQuestion = z.input<typeof UpdateQuestion>;
export type QuestionOwner = z.infer<typeof QuestionOwner>;
export type EscalateQuestion = z.input<typeof EscalateQuestion>;
