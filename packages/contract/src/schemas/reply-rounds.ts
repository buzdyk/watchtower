import { z } from "zod";
import { Id, Timestamp } from "./base.ts";
import { Sha } from "./activity.ts";
import { Review, Triage } from "./reviews.ts";

// --- Reply rounds ------------------------------------------------------------

// The draft replies of an answer run: one for each GitHub review thread that the run worked. The user reads,
// edits and sends them from the web app. A new round of the watch supersedes its round in draft or failed.
// sending: a send-replies wakeup waits for the runner, or the runner posts the replies. A send that fails
// behind a newer round of the watch makes the round superseded, not failed.
export const ReplyRoundStatus = z.enum(["draft", "sending", "sent", "failed", "superseded"]);

export const Reply = z.object({
  id: Id,
  roundId: Id,
  // The node ID of the GitHub review thread (PRRT_…).
  threadId: z.string().regex(/^PRRT_/, "the node ID of a GitHub review thread, PRRT_…"),
  // The PR of the thread: this PR, its base PR or another open PR.
  pr: Review.shape.pr,
  path: z.string().min(1).nullable(),
  // The label of the reviewer, for example "B1".
  label: z.string().min(1).nullable(),
  triage: Triage,
  // "" only when resolve is true: a bundled nit.
  body: z.string(),
  resolve: z.boolean(),
  dropped: z.boolean(),
  postedAt: Timestamp.nullable(),
});

export const ReplyRound = z.object({
  id: Id,
  watchId: Id,
  runId: Id,
  repo: Review.shape.repo,
  pr: Review.shape.pr,
  // The pinned PR head at the pull of the round. CreateReplyRound takes a full sha only. A row from before that
  // check can have a short sha: its send fails, as the PR head is not the same.
  headSha: Review.shape.headSha,
  // The HEAD of the worktree when the run saved the drafts.
  pushSha: Sha,
  status: ReplyRoundStatus,
  error: z.string().nullable(),
  replies: z.array(Reply),
  createdAt: Timestamp,
});

export const CreateReply = z
  .object({
    threadId: Reply.shape.threadId,
    pr: Reply.shape.pr,
    path: Reply.shape.path.default(null),
    label: Reply.shape.label.default(null),
    triage: Triage,
    body: z.string().trim(),
    resolve: z.boolean().default(false),
  })
  .refine((r) => r.body !== "" || r.resolve, { message: "a reply needs a body, or resolve", path: ["body"] });

export const CreateReplyRound = z.object({
  repo: ReplyRound.shape.repo,
  pr: ReplyRound.shape.pr,
  // A full sha: the send compares it with the headRefOid of the PR.
  headSha: Sha,
  pushSha: ReplyRound.shape.pushSha,
  // One reply for each thread.
  replies: z
    .array(CreateReply)
    .min(1)
    .refine((replies) => new Set(replies.map((r) => r.threadId)).size === replies.length, "one reply for each thread"),
});

// The user edits a reply of a round in draft or failed that is not posted.
export const UpdateReply = z
  .object({ body: z.string().trim().optional(), dropped: z.boolean().optional() })
  .refine((r) => r.body !== undefined || r.dropped !== undefined, "a change needs body or dropped");

// The runner ends the send of a round in sending, and acks wakeupId, the send-replies wakeup of the send.
// posted: the replies that it posted. A sent round has each reply posted or dropped. A failed round needs an
// error and keeps its replies, so a later send posts only the replies that are not posted.
export const FinishReplyRound = z
  .object({
    wakeupId: Id,
    status: z.enum(["sent", "failed"]),
    error: z.string().trim().min(1).optional(),
    posted: z.array(Id).default([]),
  })
  .refine((f) => f.status !== "failed" || f.error !== undefined, { message: "a failed round needs an error", path: ["error"] });

// The runner tells that it posted replyId, a reply of a round in sending, in the send of wakeupId. The API sets
// the postedAt of the reply, so a runner that stops before the end of the send does not post the reply again.
export const PostedReply = z.object({ wakeupId: Id, replyId: Id });

export type ReplyRoundStatus = z.infer<typeof ReplyRoundStatus>;
export type Reply = z.infer<typeof Reply>;
export type ReplyRound = z.infer<typeof ReplyRound>;
export type CreateReply = z.input<typeof CreateReply>;
export type CreateReplyRound = z.input<typeof CreateReplyRound>;
export type UpdateReply = z.input<typeof UpdateReply>;
export type FinishReplyRound = z.input<typeof FinishReplyRound>;
export type PostedReply = z.input<typeof PostedReply>;
