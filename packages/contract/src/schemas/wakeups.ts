import { z } from "zod";
import { Id, Timestamp } from "./base.ts";

// --- Wakeups -----------------------------------------------------------------

// The one resume signal (ADR 0004): an answered question, a review round where every
// finding has an answer, or a user message of the watch (chat-reply). The runner reads
// pending wakeups and resumes the run.
// review-disputed: the reviewer disputed the answer to a finding, so the finding is open again. Its refId is the
// finding ID, and its runId is the author run of the last answer to the finding.
// A file-extraction wakeup resumes no run: the runner files the extraction to Linear.
// runner-restarted: the runner stopped before the turn of the run ended. Its refId is the run ID.
// usage-limit: the turn of the run ended at a Claude usage limit. Its refId is the run ID, and it is due at
// the reset of the limit. Until then, the runner starts no agent turn.
// A scoping-complete wakeup resumes no agent: the runner publishes the draft to Linear. Its refId is
// the root of the draft, and its runId is the run of the draft.
// A send-replies wakeup resumes no run: the runner posts the replies of the round to GitHub. Its refId is
// the reply round, and its runId is the run of the round.
// run-stopped: the user stopped the run (POST /runs/:id/stop). Its runId and its refId are the run. The runner
// stops the turn of the run, and starts no turn of it.
// drained: the agent stopped its turn at a safe point for a drain of its runner (drain_stop, WT-847). Its refId is
// the run ID. The runner resumes the session with the note of the stop, as it does a runner-restarted wakeup.
export const WakeupReason = z.enum([
  "question-answered",
  "review-answered",
  "review-disputed",
  "file-extraction",
  "chat-reply",
  "runner-restarted",
  "scoping-complete",
  "usage-limit",
  "send-replies",
  "run-stopped",
  "drained",
]);

// What starts after the filing of an extraction. scope: the new issue is in Scoping, and the link starts
// a watch with a scoping run. dev: the new issue is in SCOPED_STATUS, and the link starts a watch with a
// dev run.
export const FileThen = z.enum(["scope", "dev"]);

export const Wakeup = z.object({
  id: Id,
  // file-extraction: the run that recorded the extraction.
  runId: Id,
  reason: WakeupReason,
  // The answered question, the answered review, the disputed finding, the extraction to file, the user message,
  // the run, the root of the draft or the reply round.
  refId: Id,
  // file-extraction: what starts after the filing (FileExtraction). Null for a plain File and for the
  // other reasons.
  then: FileThen.nullable(),
  // When the runner can resume the run. Null: due at once. Only a usage-limit wakeup sets it.
  dueAt: Timestamp.nullable(),
  createdAt: Timestamp,
});

// delivered: false when the runner did not give the user message to the agent: the run has no Agent SDK
// session, its watch is done, a later run of the watch exists, or the runner refused the turn. The message then
// waits for a run again. refused: true when the runner refused the turn because the issue of the run is closed or
// the runner cannot read it (WT-701). Then the api gives the message back only when a later run of the watch can
// still read it. Else the api withdraws the message, and the extraction of a Fix here message is unfiled again.
// refused has no effect with delivered true.
export const AckWakeup = z.object({ delivered: z.boolean().default(true), refused: z.boolean().default(false) });

export type Wakeup = z.infer<typeof Wakeup>;
export type AckWakeup = z.input<typeof AckWakeup>;
export type WakeupReason = z.infer<typeof WakeupReason>;
export type FileThen = z.infer<typeof FileThen>;
