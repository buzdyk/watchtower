import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  Actor,
  Via,
  ActivityKind,
  ChatBefore,
  ActivityStatus,
  CostBasis,
  ExchangeEnd,
  ExchangeFacts,
  ExchangeInput,
  LabelSource,
  LabelValue,
  HandBack,
  HandoffOutcome,
  HandoffShape,
  FileThen,
  MessageAuthor,
  OpsAction,
  OpsFollowUp,
  QuestionOption,
  QuestionOwner,
  QuestionStatus,
  RunDocumentAction,
  RunKind,
  RunStackService,
  RunStatus,
  UsageSource,
  TurnEndStatus,
  WakeupReason,
} from "@watchtower/contract";
import { timestamptz, seq, oneOwner } from "./columns.ts";
import { findings } from "./reviews.ts";
import { watches } from "./watches.ts";
import { chats } from "./chats.ts";
import { bundleVersions } from "./bundles.ts";
import { teamSettingsVersions } from "./teams.ts";

// ChatBefore as the api stores it. Only the api sets and reads the two times. A Run and the input of a change to
// running have only status and error. statusAt: the statusAt of the run before the chat turn. turnAt: the time of
// the change to running of the turn. A row from before the two times has neither.
export type StoredChatBefore = ChatBefore & { statusAt?: string; turnAt?: string };

// The statuses of an active run. A waiting run is active: the answer to its question resumes it. An
// interrupted run is active: its runner-restarted, usage-limit or drained wakeup resumes it. The routes check them, and the two
// unique indexes of runs back the checks: one for the issue, one for the watch and one for the chat.
export const activeRunStatuses: RunStatus[] = ["queued", "running", "waiting", "interrupted"];

// The name of the worktree of a run: the last segment of runs.worktree. Two strings can name one directory, for example
// through a symlink, so runs match by the name (ADR 0010). Unlike the runner, the api does not check that the path is
// in .worktrees/: it cannot read the paths of the host. The index and the query must use this same expression, else
// Postgres does not use the index.
export const worktreeName = (worktree: AnyPgColumn) => sql`regexp_replace(${worktree}, '^.*/', '')`;

// The predicate of the indexes. The hand-written migrations give it as SQL with the statuses as literals, and the drift
// test compares them with this predicate.
const isActive = (status: AnyPgColumn) => sql`${status} in (${sql.raw(activeRunStatuses.map((s) => `'${s}'`).join(", "))})`;

// Run.handBack with the time of its write, for the hand-back item of the digest. Run does not show at.
export type StoredHandBack = HandBack & { at: string };

export const runs = pgTable(
  "runs",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    // The issue of the watch, copied. Null in a watch without an issue.
    issue: text("issue"),
    kind: text("kind").$type<RunKind>(),
    prompt: text("prompt").notNull().default(""),
    status: text("status").$type<RunStatus>().notNull(),
    worktree: text("worktree"),
    branch: text("branch"),
    // The PR that open_pr of the run opened. The watch holds the PR that the pages show.
    prUrl: text("pr_url"),
    // In a merge run: the commit of origin/<base> that the agent merges. The runner sets it when it queues
    // the run, and again when the run starts.
    baseSha: text("base_sha"),
    // The action of an ops run (ADR 0017). Null for the other kinds.
    opsAction: text("ops_action").$type<OpsAction>(),
    // In a dev run: the branch on origin that its worktree started from, and that its PR goes into.
    base: text("base"),
    error: text("error"),
    // The status and the error of the run before a chat turn on it, and the times of StoredChatBefore. Only a change
    // to running sets it.
    chatBefore: jsonb("chat_before").$type<StoredChatBefore>(),
    // The report of an ops run (ADR 0017). Only an ops run sets it.
    summary: text("summary"),
    // The follow-up action of an ops run. Null for no follow-up and for the other kinds.
    opsFollowUp: text("ops_follow_up").$type<OpsFollowUp>(),
    sdkSessionId: text("sdk_session_id"),
    // The directory of the session of the run (Run.cwd). Null before the first turn.
    cwd: text("cwd"),
    // Null until the runner starts the agent.
    lastHeartbeatAt: timestamptz("last_heartbeat_at"),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
    // The time of the last change of status (Run.statusAt). Each write that changes the status sets it.
    statusAt: timestamptz("status_at").notNull(),
    claimedAt: timestamptz("claimed_at"),
    // The open blockers that hold a queued dev run. Empty when the run is not held.
    heldBy: jsonb("held_by").$type<string[]>().notNull().default([]),
    // The open work that holds a queued dev run for an overlap of paths (Run.heldByPaths). Empty when the run is not held.
    heldByPaths: jsonb("held_by_paths").$type<{ issue: string; paths: string[] }[]>().notNull().default([]),
    // True only for the dev run that Dev on a sighting starts (Run.fromSighting).
    fromSighting: boolean("from_sighting").notNull().default(false),
    // The wakeup that started the last turn, and the runner that sent its change to running. Each change of status
    // of PATCH sets them, null without a wakeup. An interrupt or a question keeps them. Only the change to running
    // of a running run reads them: a retry with this wakeup and this runner gets the run as it is.
    // Run does not show them.
    turnWakeupId: text("turn_wakeup_id"),
    turnRunner: text("turn_runner"),
    // When the user, the overseer or Watch Tower stopped the run. The lock of the stop: no later change of status,
    // heartbeat or wakeup makes the run active again.
    stoppedAt: timestamptz("stopped_at"),
    // Who stopped the run, and the via of the stop: the user or the overseer (POST /runs/:id/stop), or watchtower when
    // the issue of the watch left its team (endWatchesOf). Null for a run from before the columns: the feed gives such
    // a stop the actor user. Run does not show them.
    stoppedBy: text("stopped_by").$type<Actor>(),
    stoppedVia: text("stopped_via").$type<Via>(),
    // The bundle version that the turn loaded (ADR 0034). The claim sets it null. The change to running of a
    // turn sets it, or a write of the runner of the turn on the running run after a claim.
    bundleVersionId: text("bundle_version_id").references((): AnyPgColumn => bundleVersions.id),
    // The settings version that the turn loaded (ADR 0036), with the same writes as bundleVersionId. Null: the turn
    // used the defaults of its team, the run is from before the column, or the delete of its team removed the version
    // (ADR 0036).
    settingsVersionId: text("settings_version_id").references((): AnyPgColumn => teamSettingsVersions.id),
    // The shape of a handoff run (Run.handoffShape). The runner sets it, and replaces it only on a run with no Agent
    // SDK session (ADR 0031). Null for the other kinds, and for a run from before the column.
    handoffShape: jsonb("handoff_shape").$type<HandoffShape>(),
    // What the review and the proof of a handoff run found (Run.handoffOutcome). The main agent records it in step 6,
    // and a second record replaces it. Null for the other kinds, and for a run from before the column.
    handoffOutcome: jsonb("handoff_outcome").$type<HandoffOutcome>(),
    // True after the handoff run handed back (Run.handedBack). Only a handoff run sets it.
    handedBack: boolean("handed_back").notNull().default(false),
    // The hand_back of the run (Run.handBack), with the time of the write. Null when the run did not hand back.
    handBack: jsonb("hand_back").$type<StoredHandBack>(),
    // When the user pressed Start now on the queued run (Run.forcedAt). The end of the run (done or failed) clears it.
    forcedAt: timestamptz("forced_at"),
    // The HEAD of the worktree at the start of the open exchange (Run.exchangeHead). The writes of exchanges.ts set
    // it. Null with no open exchange, or with no worktree.
    exchangeHead: text("exchange_head"),
  },
  (t) => [
    index("runs_status_idx").on(t.status),
    index("runs_watch_idx").on(t.watchId),
    index("runs_chat_idx").on(t.chatId),
    // The newest run of a worktree name (Run.stack): the highest createdAt, then seq. created_at and seq are sql
    // too: drizzle-kit reads each column of an index with an expression as an expression, so plain columns fail the
    // drift test.
    index("runs_worktree_name_newest_idx").on(worktreeName(t.worktree), sql`${t.createdAt}`, sql`${t.seq}`),
    oneOwner("runs_one_owner", t),
    // At most one queued, running, waiting or interrupted run for an issue.
    uniqueIndex("runs_active_issue_unique").on(t.issue).where(isActive(t.status)),
    // At most one queued, running, waiting or interrupted run in a watch, and in a chat.
    uniqueIndex("runs_active_watch_unique").on(t.watchId).where(isActive(t.status)),
    uniqueIndex("runs_active_chat_unique").on(t.chatId).where(isActive(t.status)),
  ],
);

// The last stack report of each run (ADR 0010). A new report replaces the row.
export const runStacks = pgTable("run_stacks", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id),
  project: text("project").notNull(),
  // Null when the runner could not read the stack.
  services: jsonb("services").$type<RunStackService[]>(),
  worktreeRunnerPid: integer("worktree_runner_pid"),
  error: text("error"),
  reportedAt: timestamptz("reported_at").notNull(),
});

// The token usage and the estimated cost of each Agent SDK query of a run: one row for each query key and model.
// Each row has the difference to the newest body of the same SDK session, or the body as is after a reset, or zeros
// for a late body. So a sum gives the total.
// No retention limit: the totals of a run, a watch and a merged PR read all the rows.
export const runUsage = pgTable(
  "run_usage",
  {
    seq,
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    key: text("key").notNull(),
    sessionId: text("session_id").notNull(),
    model: text("model").notNull(),
    source: text("source").$type<UsageSource>().notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
    cacheCreationTokens: bigint("cache_creation_tokens", { mode: "number" }).notNull(),
    costUsd: doublePrecision("cost_usd").notNull(),
    costBasis: text("cost_basis").$type<CostBasis>().notNull(),
    at: timestamptz("at").notNull(),
    // The totals of the session in the body, so the next body of the session gets its difference.
    sessionInputTokens: bigint("session_input_tokens", { mode: "number" }).notNull(),
    sessionOutputTokens: bigint("session_output_tokens", { mode: "number" }).notNull(),
    sessionCacheReadTokens: bigint("session_cache_read_tokens", { mode: "number" }).notNull(),
    sessionCacheCreationTokens: bigint("session_cache_creation_tokens", { mode: "number" }).notNull(),
    sessionCostUsd: doublePrecision("session_cost_usd").notNull(),
    // True for a late body: the row has zeros, and the next body of the session does not take it as its baseline.
    late: boolean("late").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.runId, t.key, t.model] })],
);

// The turns of each run: one row for each claim and each change to running of the run that starts a turn (turns.ts),
// not a chat turn. The next change of status ends the turn: endedAt and endStatus. The write of the change of status
// writes the row in the same transaction. A run from before the table has no rows.
export const runTurns = pgTable(
  "run_turns",
  {
    seq,
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    // 1 for the first turn of the run.
    n: integer("n").notNull(),
    // When the turn could start, not before the end of the turn before it. Turn 1: the createdAt of the run. A turn of a
    // wakeup, also the claim of a run that a cut sent back to the queue: the createdAt of the wakeup, or its dueAt when
    // later; for a turn of answers, of the latest answer. Else: the statusAt of the run before the turn.
    queuedAt: timestamptz("queued_at").notNull(),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at"),
    endStatus: text("end_status").$type<TurnEndStatus>(),
    // The reason of the wakeup that started the turn. Null for turn 1, and for a turn with no wakeup.
    wakeupReason: text("wakeup_reason").$type<WakeupReason>(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.n] }),
    // At most one open turn for a run.
    uniqueIndex("run_turns_open_unique").on(t.runId).where(sql`${t.endedAt} is null`),
  ],
);

// The exchanges of each run: one user input and the turn of the agent that answers it. The writes of the
// turns open, drop and close the row (exchanges.ts). An open row has no endedAt: the close writes replyText, facts,
// end and endedAt. No retention limit: the row keeps the facts after the API deletes the activity of the turn.
export const exchanges = pgTable(
  "exchanges",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    // Exchange.seq: 1 for the first exchange of the run.
    n: integer("n").notNull(),
    input: text("input").$type<ExchangeInput>().notNull(),
    inputText: text("input_text").notNull(),
    // The highest seq of the activity, of the messages and of the questions of the run at the open, or 0. The close
    // reads the rows after them.
    activitySeq: bigint("activity_seq", { mode: "number" }).notNull(),
    messageSeq: bigint("message_seq", { mode: "number" }).notNull(),
    questionSeq: bigint("question_seq", { mode: "number" }).notNull(),
    // The running time of the parts of the turn that ended. partStartedAt: the start of the part that runs, null
    // while a cut keeps the exchange open.
    durationMs: bigint("duration_ms", { mode: "number" }).notNull(),
    partStartedAt: timestamptz("part_started_at"),
    // The HEAD of the worktree at the start of the exchange: the Run.exchangeHead that the open gave, or that a later
    // write gave the open exchange. A put back that reopens the exchange gives it back to the run. Null when not known.
    head: text("head"),
    // The activity flush of a turn of the open exchange timed out (InterruptRun.activityPartial): the close sets
    // ExchangeFacts.partial.
    partial: boolean("partial").notNull().default(false),
    replyText: text("reply_text"),
    facts: jsonb("facts").$type<ExchangeFacts>(),
    end: text("end").$type<ExchangeEnd>(),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at"),
  },
  (t) => [
    unique("exchanges_run_n_unique").on(t.runId, t.n),
    // At most one open exchange for a run.
    uniqueIndex("exchanges_open_unique").on(t.runId).where(sql`${t.endedAt} is null`),
    // The finding label reads the closed exchanges of a watch by endedAt.
    index("exchanges_watch_idx").on(t.watchId, t.endedAt),
    oneOwner("exchanges_one_owner", t),
  ],
);

// The labels of the exchanges (ExchangeLabel): what happened after the turn. A drop of the exchange drops its
// labels. A put back that reopens the exchange keeps them. No retention limit, as for the exchanges.
export const exchangeLabels = pgTable(
  "exchange_labels",
  {
    seq,
    id: text("id").primaryKey(),
    exchangeId: text("exchange_id")
      .notNull()
      .references(() => exchanges.id, { onDelete: "cascade" }),
    // The run of the exchange.
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    source: text("source").$type<LabelSource>().notNull(),
    value: text("value").$type<LabelValue>().notNull(),
    // Set for a finding label only.
    findingId: text("finding_id").references(() => findings.id),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    index("exchange_labels_run_idx").on(t.runId),
    // The cascade of a drop of the exchange, and the mark routes.
    index("exchange_labels_exchange_idx").on(t.exchangeId),
    // One mark for each exchange.
    uniqueIndex("exchange_labels_mark_unique").on(t.exchangeId).where(sql`${t.source} = 'mark'`),
    // One label for each finding.
    unique("exchange_labels_finding_unique").on(t.findingId),
    check("exchange_labels_finding_source", sql`(${t.source} = 'finding') = (${t.findingId} is not null)`),
  ],
);

// A Linear document that a run created or updated. One row for each run and document. action is the action of the
// first save.
export const runDocuments = pgTable(
  "run_documents",
  {
    seq,
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    issue: text("issue").notNull(),
    documentId: text("document_id").notNull(),
    url: text("url").notNull(),
    title: text("title").notNull(),
    action: text("action").$type<RunDocumentAction>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.documentId] }), index("run_documents_watch_idx").on(t.watchId)],
);

// The messages of a watch: the text of the user and the text of the agent in each run of the watch.
export const messages = pgTable(
  "messages",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    author: text("author").$type<MessageAuthor>().notNull(),
    // Null for a user message.
    runId: text("run_id").references(() => runs.id),
    text: text("text").notNull(),
    // The subagent of an agent message: the ID of the Agent tool call and its label. Null for a user
    // message and for the main agent.
    subagentId: text("subagent_id"),
    subagentLabel: text("subagent_label"),
    // True for a line of the runner in an agent message, not a reply of the agent.
    note: boolean("note").notNull().default(false),
    createdAt: timestamptz("created_at").notNull(),
    // When Back to unfiled withdrew the Fix here message before an agent got it. No run gets a withdrawn
    // message.
    withdrawnAt: timestamptz("withdrawn_at"),
    // Who wrote a user message: the user, the overseer, or Watch Tower for a Fix here of Jev. author stays user.
    // Null for an agent message and for a message from before the columns. Message does not show them.
    actor: text("actor").$type<Actor>(),
    via: text("via").$type<Via>(),
  },
  (t) => [index("messages_watch_idx").on(t.watchId), index("messages_chat_idx").on(t.chatId), oneOwner("messages_one_owner", t)],
);

// The activity of a run: each tool call, each end of a turn, and the start and end of each subagent.
// The API deletes a row when it is older than the retention limit.
export const activity = pgTable(
  "activity",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    kind: text("kind").$type<ActivityKind>().notNull(),
    tool: text("tool"),
    summary: text("summary").notNull(),
    status: text("status").$type<ActivityStatus>(),
    durationMs: integer("duration_ms"),
    inputHash: text("input_hash"),
    outputHash: text("output_hash"),
    toolUseId: text("tool_use_id"),
    // The subagent of the activity. Null for the main agent.
    agentId: text("agent_id"),
    agentType: text("agent_type"),
    at: timestamptz("at").notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("activity_run_idx").on(t.runId), index("activity_created_idx").on(t.createdAt)],
);

export const wakeups = pgTable(
  "wakeups",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    reason: text("reason").$type<WakeupReason>().notNull(),
    refId: text("ref_id").notNull(),
    createdAt: timestamptz("created_at").notNull(),
    ackedAt: timestamptz("acked_at"),
    // False when the runner acked a chat-reply wakeup and did not give the message to the agent. The
    // message then waits for a run again.
    delivered: boolean("delivered").notNull().default(true),
    // file-extraction: what starts after the filing. THEN is a keyword of SQL, so the column has another name.
    then: text("then_start").$type<FileThen>(),
    // When the runner can resume the run. Null: due at once. Only a usage-limit wakeup sets it.
    dueAt: timestamptz("due_at"),
    // review-answered: the highest finding_answers.seq of the review when the wakeup went. Null for the
    // other reasons.
    answerSeq: bigint("answer_seq", { mode: "number" }),
  },
  (t) => [index("wakeups_acked_idx").on(t.ackedAt), index("wakeups_ref_reason_idx").on(t.refId, t.reason)],
);

export const questions = pgTable(
  "questions",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    // The issue of the watch. Null in a watch without an issue.
    issue: text("issue"),
    question: text("question").notNull(),
    options: jsonb("options").$type<QuestionOption[]>().notNull(),
    recommendation: text("recommendation").notNull(),
    context: text("context").notNull(),
    status: text("status").$type<QuestionStatus>().notNull(),
    answerOptionKey: text("answer_option_key"),
    answerText: text("answer_text"),
    answeredBy: text("answered_by"),
    answeredAt: timestamptz("answered_at"),
    // overseer when the overseer sent the answer on behalf of the user. Null for each other answer.
    answeredVia: text("answered_via").$type<Via>(),
    adr: text("adr"),
    // Who answers the question (QuestionOwner). ownerReason: why the owner is user, null for the owner overseer.
    owner: text("owner").$type<QuestionOwner>().notNull().default("overseer"),
    ownerReason: text("owner_reason"),
    // The agent tool call that made the row. Null for a question from the web or the API.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("questions_tool_call_idx").on(t.toolCallId),
    index("questions_status_idx").on(t.status),
    index("questions_issue_idx").on(t.issue),
    index("questions_run_idx").on(t.runId),
  ],
);
