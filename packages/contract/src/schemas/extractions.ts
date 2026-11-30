import { z } from "zod";
import { Id, IssueKey, Team, TeamFilter, Timestamp, Via } from "./base.ts";
import { MessageAuthor } from "./messages.ts";
import { Sha } from "./activity.ts";
import { ExtractionStatus } from "./reviews.ts";
import { FileThen } from "./wakeups.ts";
import { DEV_CUTOFF } from "./sightings.ts";

// --- Extractions -------------------------------------------------------------

// Work without a ticket that an agent found during a run. The user files it to Linear, drops it, or fixes it here.
// Scope and Dev file it, then start a watch on the new issue.
// Fixing: the agent of the latest run fixes it on the branch of the watch. Fixed: the agent pushed the fix.
// When the fix does not come, the user sets a fixing extraction back to unfiled. ExtractionStatus is in reviews.ts.

// Who took the last action of an extraction: the user, the overseer (ADR 0040), the API on the answer of the Jev
// hint (WATCHTOWER_EXTRACTION_AUTO), or the runner when the PR of the watch merged (ADR 0016). Only the actions of
// the user are labels of the extraction question.
export const ExtractionDecider = z.enum(["user", "jev", "watchtower", "overseer"]);

// --- Extraction hints --------------------------------------------------------

// Jev reads an unfiled extraction and gives a probability for each action of the user: File, Drop, Fix here,
// Scope and Dev. The hint is advice for the user. With WATCHTOWER_EXTRACTION_AUTO=1, the API does the action of
// the answer File, Drop or Fix here when it stores the hint. Each hint stays, so the hints and the actions of the
// user are the data to calibrate the question.
export const ExtractionAction = z.enum(["file", "drop", "fix", "scope", "dev"]);

// The question of the current hints: the decision and the variant of packages/runner/src/jev-extraction.json.
// A new variant makes each unfiled extraction pending again. The old hints stay.
export const EXTRACTION_QUESTION = "extraction@v1";

export const ExtractionHint = z.object({
  extractionId: Id,
  // The question that Jev answered, for example "extraction@v1".
  question: z.string(),
  // The Jev version, for example "jev-latest@1.14.0".
  model: z.string(),
  probabilities: z.record(ExtractionAction, z.number().min(0).max(1)),
  // The most probable action when its probability is DEV_CUTOFF or more, else null. The API sets it.
  answer: ExtractionAction.nullable(),
  createdAt: Timestamp,
});

// The API sets the answer from the probabilities.
export const CreateExtractionHint = z.object({
  question: z.string().min(1),
  model: z.string().min(1),
  probabilities: z.record(ExtractionAction, z.number().min(0).max(1)),
});

// The answer is an action only when Jev gives it a probability of DEV_CUTOFF or more (WT-22).
export function extractionHintAnswer(probabilities: Record<ExtractionAction, number>): ExtractionAction | null {
  const [action, p] = Object.entries(probabilities).reduce((a, b) => (b[1] > a[1] ? b : a));
  return p >= DEV_CUTOFF ? (action as ExtractionAction) : null;
}

// The dialog before an extraction: the last DIALOG_MESSAGES messages, to DIALOG_CHARS characters.
export const DIALOG_MESSAGES = 20;
export const DIALOG_CHARS = 8_000;

export const DialogMessage = z.object({ author: MessageAuthor, text: z.string() });

// The dialog that Jev reads, from the messages of the user and the main agent before the extraction, oldest
// first. The newest messages stay. The oldest message that stays can lose the start of its text, so the runner
// cuts the dialog only after the secret filter (WT-441).
export function extractionDialog(messages: DialogMessage[]): DialogMessage[] {
  const out: DialogMessage[] = [];
  let left = DIALOG_CHARS;
  for (const message of messages.slice(-DIALOG_MESSAGES).reverse()) {
    if (left <= 0) break;
    out.push(message.text.length <= left ? message : { ...message, text: message.text.slice(-left) });
    left -= message.text.length;
  }
  return out.reverse();
}

// An unfiled extraction that is not filing, on a watch that is not done, with no hint for the question, with
// the text that Jev reads.
export const PendingExtractionHint = z.object({
  extractionId: Id,
  // The issue of the watch. Null in a watch without an issue. An extraction on a watch that names an issue
  // with no row in the store is not pending until it is ISSUE_WAIT_MS old (packages/api). Then the issue has
  // the key only: its title and description are null.
  issue: z.object({ key: IssueKey, title: z.string().nullable(), description: z.string().nullable() }).nullable(),
  title: z.string(),
  body: z.string(),
  team: Team,
  // The last DIALOG_MESSAGES messages of the watch before the extraction, whole. The runner filters the secrets
  // out of each message, then cuts the dialog with extractionDialog.
  dialog: z.array(DialogMessage),
  // The worktree of the latest run of the watch. The runner reads the branch files from it. Null when the latest
  // run has no worktree, is an answer run or is stopped: Fix here refuses them.
  worktree: z.string().nullable(),
});

export const Extraction = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  runId: Id,
  title: z.string(),
  body: z.string(),
  team: Team,
  status: ExtractionStatus,
  // The Linear issue of a filed extraction.
  issue: IssueKey.nullable(),
  createdAt: Timestamp,
  // True when the user filed the extraction and the runner has not linked the Linear issue yet.
  // The API gets it from the file-extraction wakeups. The status stays "unfiled".
  filing: z.boolean(),
  // Why the last filing failed for good. The extraction is then unfiled and not filing, so the user can
  // file it again or drop it. Null when no filing failed, or after File, Drop, Fix here, Back to unfiled
  // or the link.
  error: z.string().nullable(),
  // The commit of a fixed extraction. Null for the other statuses.
  sha: Sha.nullable(),
  // The watch that the link started on the new issue, after Scope or Dev. Null for a plain File.
  startedWatchId: Id.nullable(),
  // The chat that Chat started about the extraction. Null before the first Chat.
  startedChatId: Id.nullable(),
  // The hint for EXTRACTION_QUESTION. Null until Jev answers.
  hint: ExtractionHint.nullable(),
  // Who took the last action: File, Drop or Fix here. Null while unfiled and not filing.
  decidedBy: ExtractionDecider.nullable(),
  // overseer when the overseer sent File, Drop or Fix here (WRITER_HEADERS). Null for each other decision.
  decidedVia: Via.default(null),
  // When Drop, the link or fix_extraction decided the extraction. Null while it is unfiled or fixing.
  decidedAt: Timestamp.nullable(),
});

// The most rows in one page of GET /extractions.
export const EXTRACTION_PAGE_MAX = 50;

// The order of GET /extractions: unfiled, then fixing, then the filed, dropped and fixed ones. Newest first in
// each: by createdAt for unfiled and fixing, by decidedAt for the others. Then the newest seq first.
// status: a comma list, for example "unfiled,fixing". No status gives all statuses. No limit gives all the rows
// after the cursor. cursor: the next of the previous page.
export const ExtractionListQuery = z.object({
  status: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(ExtractionStatus).min(1))
    .optional(),
  limit: z.coerce.number().int().min(1).max(EXTRACTION_PAGE_MAX).optional(),
  cursor: z.string().min(1).optional(),
  ...TeamFilter.shape,
});

// next: the cursor of the last row of the page when more rows come after it. Else null.
export const ExtractionPage = z.object({ items: z.array(Extraction), next: z.string().nullable() });

// The API finds the watch from the run.
export const RecordExtraction = z.object({
  runId: Id,
  title: z.string().trim().min(1),
  body: z.string().default(""),
  // A team with a runner report (ADR 0033).
  team: Team,
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
});

// The user can change the title, the body and the team before the runner files the extraction.
// Without then, the issue is in Backlog and no watch starts.
export const FileExtraction = z
  .object({
    title: z.string().trim().min(1),
    body: z.string(),
    team: Team,
    then: FileThen,
    // Only Watch Tower sends it: the runner for a leftover extraction after the merge of the PR (ADR 0016), and the
    // supervisor for a test file that failed in the test phase of op_resolve (ADR 0041). The API then files only an
    // unfiled extraction that is not filing, and records the action as "watchtower".
    // Without it, File also undoes a drop, and the action is of the user.
    leftover: z.literal(true),
  })
  .partial();

// The Linear issue that was created for the extraction.
export const LinkExtraction = z.object({ issue: IssueKey });

// The runner stopped the filing: the error does not go away, or the filing failed for too long.
// wakeupId: the file-extraction wakeup of the filing that failed.
export const FailExtraction = z.object({ wakeupId: Id, error: z.string().trim().min(1) });

// The agent pushed the fix of a fixing extraction. runId: the run of the agent, a run of the watch of
// the extraction. sha: the pushed commit of the fix.
export const FixedExtraction = z.object({ runId: Id, sha: Sha });

export type Extraction = z.infer<typeof Extraction>;
export type ExtractionPage = z.infer<typeof ExtractionPage>;
export type ExtractionDecider = z.infer<typeof ExtractionDecider>;
export type RecordExtraction = z.input<typeof RecordExtraction>;
export type FileExtraction = z.input<typeof FileExtraction>;
export type LinkExtraction = z.input<typeof LinkExtraction>;
export type FailExtraction = z.input<typeof FailExtraction>;
export type FixedExtraction = z.input<typeof FixedExtraction>;
export type ExtractionAction = z.infer<typeof ExtractionAction>;
export type ExtractionHint = z.infer<typeof ExtractionHint>;
export type CreateExtractionHint = z.input<typeof CreateExtractionHint>;
export type DialogMessage = z.infer<typeof DialogMessage>;
export type PendingExtractionHint = z.infer<typeof PendingExtractionHint>;
