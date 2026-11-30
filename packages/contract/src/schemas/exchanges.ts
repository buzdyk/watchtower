import { z } from "zod";
import { Id, Timestamp } from "./base.ts";
import { Sha } from "./activity.ts";

// --- Exchanges ---------------------------------------------------------------

// An exchange is one user input to a run and the turn of the agent that answers it. The API records it when
// the turn ends, with the facts of the turn. An exchange stays after the retention of the activity.

// start: the first turn of the run, on Run.prompt. message: a chat-reply turn. answer: a question-answered turn.
export const ExchangeInput = z.enum(["start", "message", "answer"]);
// question: a question of the turn is open at the end. done, failed: the turn ended the run. reply: each other end.
export const ExchangeEnd = z.enum(["reply", "question", "done", "failed"]);

// A commit of an exchange: a first-parent commit of the worktree of the run. A merge of the base is one commit.
export const ExchangeCommit = z.object({
  sha: Sha,
  subject: z.string(),
  // The paths that the commit changes, against its first parent.
  files: z.array(z.string()),
  added: z.number().int(),
  removed: z.number().int(),
});

// The most lines of ExchangeFacts.trail: the first TRAIL_HEAD and the last TRAIL_TAIL lines, with one line
// "… N more …" between them.
export const TRAIL_HEAD = 20;
export const TRAIL_TAIL = 80;
// The most characters of a line of ExchangeFacts.trail. A longer line ends in "…" at this length.
export const TRAIL_LINE = 200;

export const ExchangeFacts = z.object({
  // The tool activity of the turn, of the main agent and of its subagents.
  toolCalls: z.number().int(),
  toolErrors: z.number().int(),
  denied: z.number().int(),
  // The paths of the Edit, MultiEdit, Write and NotebookEdit calls that ran with no error, each once, in order.
  filesEdited: z.array(z.string()),
  // The subagent-start activity of the turn.
  subagents: z.number().int(),
  // The running time of the parts of the turn: a cut turn has a part before each cut and a part after it.
  durationMs: z.number().int(),
  // One line for each tool activity of the turn, in order, to the trail limit: "[<subagent type>] " for a subagent,
  // the tool, " ✗" for an error or a denied call, then the summary, to TRAIL_LINE characters. For example
  // "Bash ✗ git push" or "[Explore] Read src/a.ts".
  trail: z.array(z.string()),
  // Oldest first. null: not known, for example git failed at the end of the turn, or a stop closed the exchange and
  // the runner of the turn did not send them (PutExchangeCommits). [] is no commits.
  commits: z.array(ExchangeCommit).nullable(),
  // true: the activity flush at the end of a turn of the exchange timed out (UpdateRun.activityPartial), so the facts
  // above can miss activity. false for an exchange that closed before the flag.
  partial: z.boolean(),
});

export const Exchange = z.object({
  id: Id,
  runId: Id,
  // Exactly one of the two is set, as on Run (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  // 1 for the first exchange of the run.
  seq: z.number().int(),
  input: ExchangeInput,
  // The user text of the input: Run.prompt for start, the user message for message, and each question of the turn
  // with its answer, in order, for answer.
  inputText: z.string(),
  // The messages of the main agent in the turn, in order.
  replyText: z.string(),
  facts: ExchangeFacts,
  end: ExchangeEnd,
  startedAt: Timestamp,
  endedAt: Timestamp,
});

// --- Exchange labels ---------------------------------------------------------

// A label says what happened after an exchange. mark: the user marked the agent turn in the Messages tab of a
// watch. finding: the author fixed a review finding on a file that a commit of the exchange changed.
export const LabelSource = z.enum(["mark", "finding"]);
// right: the turn did the right thing. missed: the turn missed something.
export const LabelValue = z.enum(["right", "missed"]);

// One mark for each exchange, and one label for each finding. A new mark replaces the value and the createdAt of the
// old mark. The labels stay after the retention of the activity, as the exchanges do. A drop of the exchange drops its
// labels.
export const ExchangeLabel = z.object({
  id: Id,
  exchangeId: Id,
  // The run of the exchange.
  runId: Id,
  source: LabelSource,
  value: LabelValue,
  // The finding of a finding label. Null for a mark.
  findingId: Id.nullable(),
  createdAt: Timestamp,
});

// The mark of the user on a closed exchange. It replaces the mark of the exchange.
export const PutMark = z.object({ value: LabelValue });

export type ExchangeInput = z.infer<typeof ExchangeInput>;
export type ExchangeEnd = z.infer<typeof ExchangeEnd>;
export type ExchangeCommit = z.infer<typeof ExchangeCommit>;
export type ExchangeFacts = z.infer<typeof ExchangeFacts>;
export type Exchange = z.infer<typeof Exchange>;
export type LabelSource = z.infer<typeof LabelSource>;
export type LabelValue = z.infer<typeof LabelValue>;
export type ExchangeLabel = z.infer<typeof ExchangeLabel>;
export type PutMark = z.infer<typeof PutMark>;
