import { z } from "zod";
import { Id, IssueKey, Team, TeamFilter, Timestamp, Via } from "./base.ts";
import { Sha } from "./activity.ts";
import { Suggestion } from "./suggestions.ts";
import { Search } from "./searches.ts";
import { Actor, MergeDecision, Watch } from "./watches.ts";
import { ExchangeCommit } from "./exchanges.ts";
import { HandoffOutcome, HandoffShape, OpsFollowUp } from "./handoff.ts";
import { ChatBefore, HandBack, HeldByPaths, Run, RunKind, RunStatus, SetWatchPr } from "./runs.ts";

// --- Chats -------------------------------------------------------------------

// A chat (ADR 0038): a person leads it in the primary checkout of the runner (ADR 0011). It has runs of kind chat,
// messages, extractions, searches and suggestions. It has no issue, no PR and no handoff. It starts watches: the Start
// of a suggestion card, and Scope and Dev of an extraction.
export const Chat = z.object({
  id: Id,
  // The team of the chat (ADR 0033): the team that the user picked, WT without one. Only the runner of the team
  // claims the runs of the chat.
  team: Team,
  // Who started the chat. Null for a chat that moved from a watch with no startedBy.
  startedBy: Actor.nullable(),
  // overseer when the overseer sent the start (WRITER_HEADERS). Null for each other start.
  startedVia: Via.default(null),
  createdAt: Timestamp,
  // When the user or the overseer closed the chat. Null while it is open.
  closedAt: Timestamp.nullable(),
  // The extraction or the ask whose Chat started the chat. At most one of the two is set.
  extractionId: Id.nullable(),
  askId: Id.nullable(),
});

// The title facts of a chat. title: the summary title, else the first line of the prompt of the first run,
// else "No prompt". titleSource: "summary" when the chat has a summary title, else "prompt". titleRefreshing: a
// refresh request of the user waits for its title. extractions: filed counts the filed and the fixed ones, total all but
// the dropped ones.
const ChatTitleFacts = {
  title: z.string(),
  titleSource: z.enum(["summary", "prompt"]),
  titleRefreshing: z.boolean(),
  extractions: z.object({ filed: z.number().int().min(0), total: z.number().int().min(0) }),
};

// One item of GET /chats: the title facts, and latestRun: the status, the stop and the error of the newest run, null
// with no run. isCanceled takes latestRun.
export const ChatListItem = Chat.extend({
  ...ChatTitleFacts,
  latestRun: z.object({ status: RunStatus, stoppedAt: Timestamp.nullable(), error: z.string().nullable() }).nullable(),
});

// The query of GET /chats: the closed chats, or the open ones. Without it: the open ones.
export const ChatListQuery = z.object({
  closed: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ...TeamFilter.shape,
});

export const ChatWithRuns = Chat.extend({
  ...ChatTitleFacts,
  // Oldest first.
  runs: z.array(Run),
  // The issue lists of the agent. Oldest first.
  suggestions: z.array(Suggestion),
  // The searches of the web of the runs of the chat. Oldest first.
  searches: z.array(Search),
  // True while a user message waits for the agent: no agent read it yet.
  messageWaits: z.boolean(),
  // True when the latest run ended before its agent started, or the user stopped it. See WatchWithRuns.
  latestRunUnstarted: z.boolean(),
});

// The body of POST /chats: the first message, and the team. Without a team: WT.
export const CreateChat = z.object({
  prompt: z.string().trim().min(1),
  team: Team.optional(),
  // Who starts the chat. Without it: the user. The overseer is not a value: the headers name it (ADR 0040).
  startedBy: Actor.exclude(["overseer"]).default("user"),
});

export const StartedChat = z.object({ chat: Chat, run: Run });

// The answer of Chat on an extraction or an ask (POST /extractions/:id/chat, POST /asks/:id/chat). 201 with a new
// chat and its first run, or 200 with the chat that the item has, and no run. An item has one chat at most.
export const ChatOfItem = z.object({ chat: Chat, run: Run.nullable() });

// A summary title: trimmed, 1 to 120 characters, one line.
export const MAX_CHAT_TITLE = 120;
export const ChatTitleText = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CHAT_TITLE)
  .refine((t) => !/[\r\n]/.test(t), "one line");

// The body of POST /chats/:id/title: the runner gives the summary title of the chat and the model that wrote it.
// requestedAt: the titleRequestedAt of the pending item, null for the first title. The api stores the title only when
// requestedAt matches the chat (PendingChatTitle), else 409.
export const SetChatTitle = z.object({
  title: ChatTitleText,
  model: z.string().trim().min(1),
  requestedAt: Timestamp.nullable(),
});

// The query of GET /runner/chat-titles/pending.
export const MAX_PENDING_CHAT_TITLES = 50;
export const PendingChatTitlesQuery = z.object({
  team: Team,
  limit: z.coerce.number().int().min(1).max(MAX_PENDING_CHAT_TITLES).default(10),
});

// The text of a pending chat title: the prompt and the replies have at most this many characters in all.
export const MAX_PENDING_CHAT_TITLE_TEXT = 4000;

// A chat that waits for a summary title (GET /runner/chat-titles/pending). runId: the latest run of the chat, for the
// usage of the title query. requestedAt: the refresh request of the user, null for the first title. prompt: the prompt of
// the first run. replies: at most the first 3 messages of the main agent, oldest first. The prompt and the replies have at
// most MAX_PENDING_CHAT_TITLE_TEXT characters in all: a reply with no room left is not in the list.
export const PendingChatTitle = z.object({
  chatId: Id,
  runId: Id,
  requestedAt: Timestamp.nullable(),
  prompt: z.string(),
  replies: z.array(z.string()),
});

// The body of POST /chats/:id/runs: a new chat run in the chat. The prompt is the first message to the agent.
export const StartChatRun = z.object({ prompt: z.string().trim().min(1) });

// The body of POST /watches/:id/merged: the runner saw the merge of the PR at prUrl, the PR of the watch in
// the list that the runner read.
export const MergedWatch = z.object({ prUrl: SetWatchPr.shape.prUrl, mergedAt: Timestamp });

// A PR of a watch in its PR log: one row for each PR that the watch had, with the time that it opened, merged and
// closed with no merge. closedAt is the close time of GitHub. A closedAt that a runner before WT-1056 wrote is the
// time of its check. closedAt goes back to null when the PR opens again. The runner checks only the PR of the watch: a
// null mergedAt or closedAt of a PR that a later PR replaced is not known.
// The runner reports the close or merge of a done watch while the watch has waiting release checks, and once at each
// start of the runner for its current PR (UnsettledPr): a null mergedAt or closedAt of a done watch with no waiting
// release checks is known only as of the last start of the runner.
export const WatchPr = z.object({
  url: SetWatchPr.shape.prUrl,
  openedAt: Timestamp,
  mergedAt: Timestamp.nullable(),
  closedAt: Timestamp.nullable(),
});

// An item of GET /watches/unsettled-prs: a done watch whose current PR (prUrl) has a row in the PR log with no
// mergedAt and no closedAt.
export const UnsettledPr = z.object({ watchId: Id, prUrl: SetWatchPr.shape.prUrl });

// A time that an issue, a PR or a run of the Path of a watch spent in one state. state: the Linear name of an issue
// status, or the name of the state in processMap.json for a PR or a run (PrOpen, Queued, ...). endedAt: null for the
// current state.
export const PathSpan = z.object({ state: z.string().min(1), startedAt: Timestamp, endedAt: Timestamp.nullable() });

// The response of GET /watches/:id/path, each lane oldest first. from, to: the createdAt and doneAt of the watch.
// issue: null with no issue; its spans end after from and start before to, null while the sync did not read them.
// prs: the PR log in the order of openedAt. A replaced PR with no merge and no close is Unknown from the openedAt of the
// next PR when it is later, else from its own openedAt. runs: in the order of createdAt. partial: a claimed run with no
// turn log (a run from before WT-953), so its lane has only its current status.
export const WatchPath = z.object({
  from: Timestamp,
  to: Timestamp.nullable(),
  issue: z.object({ key: IssueKey, spans: z.array(PathSpan).nullable() }).nullable(),
  prs: z.array(z.object({ url: SetWatchPr.shape.prUrl, spans: z.array(PathSpan) })),
  runs: z.array(z.object({ id: Id, kind: RunKind.nullable(), spans: z.array(PathSpan), partial: z.boolean() })),
});

// The body of POST /watches/:id/pr-state: the runner saw the PR at prUrl closed with no merge, or open again after a
// close. at: for a close, the close time of GitHub; for an open, the time of the check. The API keeps the first close.
export const PrStateKind = z.enum(["closed", "open"]);
export const SetWatchPrState = z.object({ prUrl: SetWatchPr.shape.prUrl, state: PrStateKind, at: Timestamp });

// The response of POST /watches/:id/merged. blocked: the Mark done check that keeps the watch open, with the
// text of the 409 of Mark done. Null when the merge marked the watch done, or had nothing to do.
export const MergedWatchResult = z.object({ watch: Watch, blocked: z.string().nullable() });

// The body of PUT /watches/:id/merge-verdict: the runner stores the verdict of its merge check. The API sets at.
// prUrl: the PR that the check read. The API writes the verdict only while it is the PR of the watch (samePr).
export const PutMergeVerdict = z.object({
  prUrl: SetWatchPr.shape.prUrl,
  decision: MergeDecision,
  reasons: z.array(z.string().min(1)),
  headSha: Sha,
});

// The text of the 409 of Mark done when the watch has n unfiled extractions. The API checks them last, so this
// block tells the runner that the other checks of Mark done passed, and the runner files the leftover
// extractions (ADR 0016).
export const unfiledBlock = (n: number) => `the watch has ${n} unfiled ${n === 1 ? "extraction" : "extractions"}`;
export const isUnfiledBlock = (blocked: string) => /^the watch has \d+ unfiled extractions?$/.test(blocked);

// No interrupted: only POST /runs/:id/interrupt sets it, with the runner-restarted, usage-limit or drained wakeup that
// resumes the run.
export const UpdateRun = z
  .object({
    status: RunStatus.exclude(["interrupted"]),
    worktree: z.string().nullable(),
    branch: z.string().nullable(),
    prUrl: z.string().url().nullable(),
    baseSha: Sha.nullable(),
    base: z.string().min(1).nullable(),
    error: z.string().nullable(),
    sdkSessionId: z.string().nullable(),
    cwd: z.string().min(1).nullable(),
    // Only with the change to running. A change to running without it sets it null.
    chatBefore: ChatBefore.nullable(),
    // The runner sets it on a held run and clears it when the run is not held. A change to a status other
    // than queued clears it.
    heldBy: z.array(IssueKey),
    // As heldBy, for a hold for an overlap of paths.
    heldByPaths: z.array(HeldByPaths),
    // Only on an ops run. The API drops them on the other kinds.
    summary: z.string().min(1).nullable(),
    opsFollowUp: OpsFollowUp.nullable(),
    // Only on a running handoff run, and only once: the runner sets it with runner at the start of the run
    // (ADR 0031). runs.update in client.ts gives the 409 answers.
    handoffShape: HandoffShape,
    // Only on a running handoff run with a shape, from the runner of the turn (ADR 0031). A second write replaces
    // it. runs.update in client.ts gives the 400 and 409 answers.
    handoffOutcome: HandoffOutcome,
    // Only on a handoff run, with runner (ADR 0039). hand_back sets it alone on the running run, and the end of the
    // turn sends it again with the status.
    handedBack: z.literal(true),
    // The hand_back of the run (Run.handBack), with runner. A second write replaces it.
    handBack: HandBack,
    // The pending wakeup that starts the turn. Only with the change to running. The API refuses a wakeup
    // that is not pending. A retry with the wakeup and the runner of the turn of the run gets the run as it is.
    wakeupId: Id,
    // The wakeups that the turn delivers, wakeupId first. Only with wakeupId. The API builds the input of the exchange
    // and the queue time of the turn from these wakeups only, and ignores an ID that is not a pending wakeup of the
    // run. Without it, the batch is [wakeupId].
    wakeupIds: z.array(Id).min(1),
    // The bundle version that the turn loaded (ADR 0034). With the change to running: a change to running
    // without it sets it null. Without a status, with runner: only on a running run, from the runner of its
    // turn, for the turn that a claim started. The API refuses a version that does not exist.
    bundleVersionId: Id.nullable(),
    // The settings version that the turn loaded (ADR 0036), with the same rules as bundleVersionId: a change to running
    // without it sets it null. The API refuses a version that does not exist.
    settingsVersionId: Id.nullable(),
    // The process that sends the change: the runner of its lease, or the ID of the supervisor. A change to
    // running with it makes the turn of the run the turn of this process. A second runner that read the same
    // wakeup is not a retry: it gets 409 RUN_IS_RUNNING. A change to waiting, done or failed with it gets 409
    // RUN_TURN_OF_OTHER_RUNNER when the turn of the run is of another process, or when the run is interrupted.
    // That change keeps the runner of the turn. Without it: no check of the turn, and a change to done of a dev run
    // with no PR after the write, or a clear of the PR of a done dev run, gets 409 DEV_RUN_DONE_NEEDS_PR.
    runner: z.uuid(),
    // Only with status failed. Each open question of the run gets this answer, from watchtower, with no wakeup, in the
    // write that fails the run: no run reads the answer, and the open question does not block Mark done (WT-704).
    // The API trims the text and refuses a blank text.
    closeQuestions: z.string().trim().min(1),
    // The HEAD of the worktree of the run, for the start of a new exchange (Run.exchangeHead). With the change to
    // running, or with no status on a running run after a claim. The API keeps the HEAD of an exchange that the turn
    // continues, for example a cut turn.
    head: Sha.nullable(),
    // The first-parent commits of the worktree from Run.exchangeHead to HEAD, oldest first, for the exchange that the
    // turn closes (ExchangeCommit). Only with the change to waiting, done or failed. null or no key: not known.
    commits: z.array(ExchangeCommit).nullable(),
    // The runner puts back a run that it set running for a turn whose agent did not start. Only with the change to
    // waiting, done or failed. The API drops the exchange that the change to running opened: the input waits for a
    // later turn, and that turn opens it again. The exchange that the change to running closed opens again, and
    // Run.exchangeHead gets the HEAD at its start.
    putBack: z.literal(true),
    // The wait for the activity posts at the end of the turn timed out (ACTIVITY_FLUSH_MS of the runner): the exchange
    // that the turn closes gets ExchangeFacts.partial. Only with the change to waiting, done or failed. The API ignores
    // it with putBack, or with no open exchange.
    activityPartial: z.literal(true),
  })
  .partial()
  .refine((input) => input.closeQuestions === undefined || input.status === "failed", {
    message: "closeQuestions needs status failed",
    path: ["closeQuestions"],
  })
  .refine((input) => input.head === undefined || input.status === undefined || input.status === "running", {
    message: "head needs status running, or no status",
    path: ["head"],
  })
  .refine((input) => input.commits === undefined || input.status === "waiting" || input.status === "done" || input.status === "failed", {
    message: "commits needs status waiting, done or failed",
    path: ["commits"],
  })
  .refine((input) => input.putBack === undefined || input.status === "waiting" || input.status === "done" || input.status === "failed", {
    message: "putBack needs status waiting, done or failed",
    path: ["putBack"],
  })
  .refine((input) => input.activityPartial === undefined || input.status === "waiting" || input.status === "done" || input.status === "failed", {
    message: "activityPartial needs status waiting, done or failed",
    path: ["activityPartial"],
  })
  .refine((input) => input.wakeupId === undefined || input.status === "running", {
    message: "wakeupId needs status running",
    path: ["wakeupId"],
  })
  .refine((input) => input.wakeupIds === undefined || input.wakeupIds[0] === input.wakeupId, {
    message: "wakeupIds needs wakeupId, and wakeupId first",
    path: ["wakeupIds"],
  })
  .refine(
    (input) =>
      input.bundleVersionId === undefined || input.status === "running" || (input.status === undefined && input.runner !== undefined),
    { message: "bundleVersionId needs status running, or no status and a runner", path: ["bundleVersionId"] },
  )
  .refine(
    (input) =>
      input.settingsVersionId === undefined || input.status === "running" || (input.status === undefined && input.runner !== undefined),
    { message: "settingsVersionId needs status running, or no status and a runner", path: ["settingsVersionId"] },
  );

// The runner stopped before the turn of a running run ended. reason: why, for the error of the run.
// resumeAt: the turn ended at a Claude usage limit. The wakeup is usage-limit, due at resumeAt. It is not
// counted in the INTERRUPT_LIMIT count, and it does not reset that count. runner: the process of the turn
// that ends, as in UpdateRun. 409 RUN_TURN_OF_OTHER_RUNNER when the turn of the run is of another process.
// The heartbeat check sends none: it interrupts a turn of another process.
// drained: the agent stopped the turn at a safe point with drain_stop. The wakeup is drained, and reason is
// the drainedError of the note. It is not counted in the INTERRUPT_LIMIT count, and it does not reset that count.
// commits: the commits of the open exchange, as in UpdateRun: null or no key is not known. The API reads them only
// when the interrupt fails the run.
// putBack: as in UpdateRun. Not with resumeAt or drained.
// activityPartial: as in UpdateRun. The open exchange keeps the mark, and the turn that closes it gives it
// ExchangeFacts.partial. The API ignores it with putBack, or with no open exchange.
export const InterruptRun = z
  .object({
    reason: z.string().trim().min(1),
    resumeAt: Timestamp.optional(),
    runner: z.uuid().optional(),
    drained: z.literal(true).optional(),
    commits: z.array(ExchangeCommit).nullable().optional(),
    putBack: z.literal(true).optional(),
    activityPartial: z.literal(true).optional(),
  })
  .refine((input) => !(input.drained && input.resumeAt), { message: "a drained interrupt has no resumeAt", path: ["drained"] })
  .refine((input) => !(input.putBack && (input.drained || input.resumeAt)), {
    message: "a put back has no resumeAt and is not drained",
    path: ["putBack"],
  });

// The commits of the exchange that the stop of the run closed (stopRun), from the runner of the stopped turn: it reads
// them after the stop. Only on that exchange while its commits are null. runner: the process of the stopped turn, as in
// UpdateRun.
export const PutExchangeCommits = z.object({ runner: z.uuid(), commits: z.array(ExchangeCommit) });

// The input of the watchtower tool drain_stop. note: where the work stopped and the next step.
export const DrainStop = z.object({ note: z.string().trim().min(1) });

// The error of a run that the agent stopped for a drain: the note of drain_stop after this prefix. The drained resume
// prompt gives the note back to the agent.
export const DRAINED = "Stopped at a safe point for a drain of the runner. Note: ";
export const drainedError = (note: string) => `${DRAINED}${note.trim()}`;
// The note of a drainedError. Null for an error without the prefix: another write replaced the error, for example the
// heartbeat check after a crash of the runner.
export const drainedNote = (error: string | null): string | null =>
  error?.startsWith(DRAINED) ? error.slice(DRAINED.length) : null;

// The most runner-restarted wakeups in a row for one run. The next interrupt without resumeAt or drained fails the
// run. A usage-limit or a drained wakeup is not counted.
export const INTERRUPT_LIMIT = 3;

// The error of the 409 of a change to running on a run that is running.
export const RUN_IS_RUNNING = "the run is running";

// The error of the 409 of a change to waiting on a run that is not running. An ended or interrupted run does
// not become waiting. A waiting run stays waiting, with no 409.
export const RUN_IS_NOT_RUNNING = "the run is not running";
// The prefix of the error of the 409 of PUT /runs/:id/release on a release that is not running: the release has
// its report already. releaseIs("not running") is the 409 of the race of the WHERE of the write.
export const RELEASE_IS = "the release is ";
export const releaseIs = (status: string) => `${RELEASE_IS}${status}`;
// The error of the 409 of a change to running whose wakeupId is not a pending wakeup of the run.
export const WAKEUP_NOT_PENDING = "the wakeup is not pending";
// The error of the 409 of an interrupt or a change to waiting, done or failed whose runner is not the runner
// of the turn of the run, and of such a change of an interrupted run. The turn of the caller ended, for example
// when it lost the api, and another runner resumed the run.
export const RUN_TURN_OF_OTHER_RUNNER = "the turn of the run is of another runner";
// The error of the 409 of a write that can make a stopped run active again or change its stop: a PATCH with a
// status or an error, a heartbeat, a publish of the draft of the run, a question of the run, or a finding of a
// review of the run.
export const RUN_IS_STOPPED = "the run is stopped";
// The error of the 409 of a PATCH with no runner to done of a dev run with no PR, or that clears the PR of a done dev
// run. The end of the runner checks for a hand back or a document with no branch work (ADR 0028).
export const DEV_RUN_DONE_NEEDS_PR = "only the runner ends a dev run with no PR done";
// The error of the 409 of a PATCH with handoffShape or handedBack on a run that is not a handoff run.
export const NOT_A_HANDOFF_RUN = "the run is not a handoff run";
// The error of the 409 of a PATCH with handoffShape on a run that has another shape and an Agent SDK session: the
// agent ran on the stored shape.
export const HANDOFF_SHAPE_IS_SET = "the run has a handoff shape";
// The error of the 409 of a PATCH with handoffOutcome on a handoff run with no shape: the shape gives the counts
// that the outcome has.
export const HANDOFF_SHAPE_NOT_SET = "the run has no handoff shape";
// The error of a run that the user stopped, also through the overseer on behalf of the user (ADR 0040).
export const STOPPED_BY_USER = "Stopped by the user.";
// The error of a run that the overseer stopped for itself (ADR 0040).
export const STOPPED_BY_OVERSEER = "Stopped by the overseer.";
// The error of the first run of the watch of the test PR (ADR 0027): the runner starts the watch with stopFirstRun, so
// that the run only holds the branch of the watch.
export const TEST_WATCH_FIRST_RUN = "The runner started the watch of the test PR of the release checks. This run only holds the branch of the watch.";
// The error of a queued run that the user canceled (POST /runs/:id/cancel), also through the overseer on behalf of the
// user (ADR 0040). A canceled run is a stopped run that never had a turn.
export const CANCELED_BY_USER = "Canceled by the user.";
// The error of a queued run that the overseer canceled for itself (ADR 0040).
export const CANCELED_BY_OVERSEER = "Canceled by the overseer.";
// True for a run that the user or the overseer canceled while it was queued: it is failed, stopped, and has a cancel
// error.
export const isCanceled = (run: { stoppedAt: string | null; error: string | null }) =>
  run.stoppedAt !== null && (run.error === CANCELED_BY_USER || run.error === CANCELED_BY_OVERSEER);
// The error of the active run of a watch whose issue left its team (ADR 0033): the issue moved to another team, or
// Linear deleted it. The run stops as in a stop of the user, and the watch ends.
export const ISSUE_LEFT_TEAM = "The issue left the team of the watch.";
// The error of the publish failure of a draft whose publish waited for the runner when the issue of its watch left its
// team (ADR 0033). The runner of the old team cannot write the issue, so the publish ends with this error.
export const PUBLISH_ISSUE_LEFT_TEAM = "the issue left its team";
// The error of each active run of a team that a person deleted (ADR 0033): the delete stops the run, and ends its watch
// or closes its chat.
export const TEAM_DELETED = "The team of the run was deleted.";
// The error of the publish failure of a draft whose publish waited for the runner when a person deleted its team.
export const PUBLISH_TEAM_DELETED = "the team was deleted";

export type Chat = z.infer<typeof Chat>;
export type ChatListItem = z.infer<typeof ChatListItem>;
export type ChatListQuery = z.input<typeof ChatListQuery>;
export type ChatWithRuns = z.infer<typeof ChatWithRuns>;
export type CreateChat = z.input<typeof CreateChat>;
export type StartedChat = z.infer<typeof StartedChat>;
export type SetChatTitle = z.input<typeof SetChatTitle>;
export type PendingChatTitlesQuery = z.input<typeof PendingChatTitlesQuery>;
export type PendingChatTitle = z.infer<typeof PendingChatTitle>;
export type ChatOfItem = z.infer<typeof ChatOfItem>;
export type StartChatRun = z.input<typeof StartChatRun>;
export type PutMergeVerdict = z.input<typeof PutMergeVerdict>;
export type MergedWatch = z.input<typeof MergedWatch>;
export type WatchPr = z.infer<typeof WatchPr>;
export type UnsettledPr = z.infer<typeof UnsettledPr>;
export type PathSpan = z.infer<typeof PathSpan>;
export type WatchPath = z.infer<typeof WatchPath>;
export type PrStateKind = z.infer<typeof PrStateKind>;
export type SetWatchPrState = z.input<typeof SetWatchPrState>;
export type MergedWatchResult = z.infer<typeof MergedWatchResult>;
export type UpdateRun = z.input<typeof UpdateRun>;
export type InterruptRun = z.input<typeof InterruptRun>;
export type PutExchangeCommits = z.infer<typeof PutExchangeCommits>;
