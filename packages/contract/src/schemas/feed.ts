import { z } from "zod";
import { Id, IssueKey, TeamFilter, Timestamp, Via } from "./base.ts";
import { Actor } from "./watches.ts";

// --- Feed --------------------------------------------------------------------

// The kinds of the events of GET /feed. Each source table gives some of them.
export const FeedEventKind = z.enum([
  "run-started",
  "run-done",
  "run-failed",
  "watch-started",
  "pr-opened",
  "watch-done",
  "chat-started",
  "chat-closed",
  "question-asked",
  "question-decided",
  "question-answered",
  "extraction-filed",
  "extraction-dropped",
  "extraction-fixed",
  "message",
  "release-done",
  "release-failed",
]);

// One event of the feed. The api makes it from the rows of the source tables: the feed has no table of its own.
export const FeedEvent = z.object({
  // A stable key: the source, the ID of its row and the event, for example `run:${runId}-done`. The source keeps the
  // keys unique when a watch and a run have the same ID.
  id: z.string().min(1),
  at: Timestamp,
  // Null only for the start of a watch from before Watch.startedBy, the start of a chat that moved from such a watch,
  // and an extraction from before its decidedBy.
  actor: Actor.nullable(),
  // overseer when the overseer sent the write: with the actor overseer, or with the actor user on behalf of the user
  // (WRITER_HEADERS). Null for each other event, and for an event of a row from before the via columns.
  via: Via.default(null),
  kind: FeedEventKind,
  watchId: Id.nullable(),
  // The chat of the event (ADR 0038). At most one of watchId and chatId is set.
  chatId: Id.nullable(),
  // The title of the issue, the ops action, "Release check", the first line of the prompt of the first run, the
  // issue key, or "No prompt". An event with no watch gets "".
  watchTitle: z.string(),
  issue: IssueKey.nullable(),
  text: z.string(),
  // The summary or the error of a run, the answer of a question, or the failed step or else the prsError of a release.
  detail: z.string().nullable(),
  prUrl: z.string().url().nullable(),
  // True only for an event that asks a question that waits for the user: the question is open, its run is not
  // stopped and its watch is not done. The feed puts these events first.
  waiting: z.boolean(),
});

// The most events in one page of GET /feed, and the size of a page without limit.
export const FEED_PAGE_MAX = 200;
export const FEED_PAGE_DEFAULT = 50;

// The query of GET /feed. before: the next of the page before. actor: only the events of this actor.
// team: the events of the watches and of the chats of the team. An event with no watch and no chat is in each team.
export const FeedQuery = z.object({
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(FEED_PAGE_MAX).default(FEED_PAGE_DEFAULT),
  actor: Actor.optional(),
  ...TeamFilter.shape,
});

// The open questions first, then the other events, newest first. next: the cursor of the last event of the page
// when more events come after it. Else null.
// The feed is live, so a walk over its pages can give an event two times. For example, an open question gets an
// answer between two pages: it is on the first page and again on a later page. The client removes the duplicates
// by id. A question that opens after the client read the first page does not show on a later page. It shows when
// the client reads the first page again.
export const FeedPage = z.object({ events: z.array(FeedEvent), next: z.string().nullable() });

export type FeedEventKind = z.infer<typeof FeedEventKind>;
export type FeedEvent = z.infer<typeof FeedEvent>;
export type FeedQuery = z.input<typeof FeedQuery>;
export type FeedPage = z.infer<typeof FeedPage>;
