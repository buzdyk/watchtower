import { sql } from "drizzle-orm";
import { index, integer, type AnySQLiteColumn, primaryKey, real, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
  ActivityKind,
  ActivityStatus,
  CheckoutUpdateStatus,
  DiskSpace,
  DraftAction,
  EpicMember,
  ExtractionStatus,
  Finding,
  HintAnswer,
  IssuePr,
  MessageAuthor,
  PublishFailure,
  QuestionOption,
  QuestionStatus,
  RunKind,
  RunStackService,
  RunStatus,
  Severity,
  SightingStatus,
  SuggestionItem,
  Team,
  Triage,
  WakeupReason,
} from "@watchtower/contract";

export const questions = sqliteTable(
  "questions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnySQLiteColumn => runs.id),
    issue: text("issue").notNull(),
    question: text("question").notNull(),
    options: text("options", { mode: "json" }).$type<QuestionOption[]>().notNull(),
    recommendation: text("recommendation").notNull(),
    context: text("context").notNull(),
    status: text("status").$type<QuestionStatus>().notNull(),
    answerOptionKey: text("answer_option_key"),
    answerText: text("answer_text"),
    answeredBy: text("answered_by"),
    answeredAt: text("answered_at"),
    adr: text("adr"),
    // The agent tool call that made the row. Null for a question from the web or the API.
    toolCallId: text("tool_call_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("questions_tool_call_idx").on(t.toolCallId),
    index("questions_status_idx").on(t.status),
    index("questions_issue_idx").on(t.issue),
    index("questions_run_idx").on(t.runId),
  ],
);

export const reviews = sqliteTable(
  "reviews",
  {
    id: text("id").primaryKey(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    reviewerRunId: text("reviewer_run_id")
      .notNull()
      .references((): AnySQLiteColumn => runs.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("reviews_repo_pr_idx").on(t.repo, t.pr)],
);

export const findings = sqliteTable(
  "findings",
  {
    id: text("id").primaryKey(),
    reviewId: text("review_id")
      .notNull()
      .references(() => reviews.id),
    label: text("label").notNull(),
    severity: text("severity").$type<Severity>().notNull(),
    path: text("path").notNull(),
    line: integer("line").notNull(),
    endLine: integer("end_line"),
    side: text("side").$type<Finding["side"]>().notNull(),
    scenario: text("scenario").notNull(),
    fix: text("fix").notNull(),
    pinningTest: text("pinning_test"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [unique("findings_review_label_unique").on(t.reviewId, t.label)],
);

export const findingAnswers = sqliteTable(
  "finding_answers",
  {
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id),
    triage: text("triage").$type<Triage>().notNull(),
    body: text("body").notNull(),
    fixedIn: text("fixed_in"),
    pinningTest: text("pinning_test"),
    linkedIssue: text("linked_issue"),
    authorRunId: text("author_run_id")
      .notNull()
      .references((): AnySQLiteColumn => runs.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("finding_answers_finding_idx").on(t.findingId)],
);

export const wakeups = sqliteTable(
  "wakeups",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnySQLiteColumn => runs.id),
    reason: text("reason").$type<WakeupReason>().notNull(),
    refId: text("ref_id").notNull(),
    createdAt: text("created_at").notNull(),
    ackedAt: text("acked_at"),
    // False when the runner acked a chat-reply wakeup and did not give the message to the agent. The
    // message then waits for a run again.
    delivered: integer("delivered", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [index("wakeups_acked_idx").on(t.ackedAt)],
);

export const watches = sqliteTable(
  "watches",
  {
    id: text("id").primaryKey(),
    issue: text("issue"),
    createdAt: text("created_at").notNull(),
    // Set when the user marks the watch done.
    doneAt: text("done_at"),
    // The pull request of the watch, and when the watch got it.
    prUrl: text("pr_url"),
    prOpenedAt: text("pr_opened_at"),
  },
  (t) => [index("watches_issue_idx").on(t.issue)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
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
    error: text("error"),
    summary: text("summary"),
    sdkSessionId: text("sdk_session_id"),
    // Null until the runner starts the agent.
    lastHeartbeatAt: text("last_heartbeat_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    claimedAt: text("claimed_at"),
  },
  (t) => [
    index("runs_status_idx").on(t.status),
    index("runs_watch_idx").on(t.watchId),
    // GET /runs/stacks looks up the later runs of a worktree for each report.
    index("runs_worktree_idx").on(t.worktree),
    // At most one queued, running, waiting or interrupted run for an issue.
    uniqueIndex("runs_active_issue_unique")
      .on(t.issue)
      .where(sql`${t.status} in ('queued', 'running', 'waiting', 'interrupted')`),
  ],
);

// The last stack report of each run (ADR 0010). A new report replaces the row.
export const runStacks = sqliteTable("run_stacks", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id),
  project: text("project").notNull(),
  // Null when the runner could not read the stack.
  services: text("services", { mode: "json" }).$type<RunStackService[]>(),
  worktreeRunnerPid: integer("worktree_runner_pid"),
  error: text("error"),
  reportedAt: text("reported_at").notNull(),
});

// The chat of a watch: the messages of the user and the text of the agent in each run of the watch.
export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    author: text("author").$type<MessageAuthor>().notNull(),
    // Null for a user message.
    runId: text("run_id").references(() => runs.id),
    text: text("text").notNull(),
    // The subagent of an agent message: the ID of the Agent tool call and its label. Null for a user
    // message and for the main agent.
    subagentId: text("subagent_id"),
    subagentLabel: text("subagent_label"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("messages_watch_idx").on(t.watchId)],
);

// The activity of a run: each tool call, each end of a turn, and the start and end of each subagent.
// The API deletes a row when it is older than the retention limit.
export const activity = sqliteTable(
  "activity",
  {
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
    at: text("at").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("activity_run_idx").on(t.runId), index("activity_created_idx").on(t.createdAt)],
);

// A copy of each Linear issue of the teams.
export const issues = sqliteTable(
  "issues",
  {
    key: text("key").primaryKey(),
    team: text("team").$type<Team>().notNull(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    parent: text("parent"),
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    description: text("description").notNull(),
    prs: text("prs", { mode: "json" }).$type<IssuePr[]>().notNull(),
    closedAt: text("closed_at"),
    updatedAt: text("updated_at").notNull(),
    syncedAt: text("synced_at").notNull(),
    // True: the issue came after the first sync, so it can become a sighting.
    sightable: integer("sightable", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("issues_status_idx").on(t.status), index("issues_updated_at_idx").on(t.updatedAt)],
);

// The "blocks" relations of Linear: blocker blocks issue. The blocker can be in a team that Watch Tower
// does not store, so the row keeps its status and closedAt.
export const issueBlockers = sqliteTable(
  "issue_blockers",
  {
    issue: text("issue").notNull(),
    blocker: text("blocker").notNull(),
    status: text("status").notNull(),
    closedAt: text("closed_at"),
  },
  (t) => [primaryKey({ columns: [t.issue, t.blocker] })],
);

// Work without a ticket that an agent recorded in a run.
export const extractions = sqliteTable(
  "extractions",
  {
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    team: text("team").$type<Team>().notNull(),
    status: text("status").$type<ExtractionStatus>().notNull(),
    issue: text("issue"),
    // Why the last filing failed for good.
    error: text("error"),
    // The commit of a fixed extraction.
    sha: text("sha"),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("extractions_watch_idx").on(t.watchId), uniqueIndex("extractions_tool_call_idx").on(t.toolCallId)],
);

// An issue list that the agent of a watch without an issue sent with suggest_issues.
export const suggestions = sqliteTable(
  "suggestions",
  {
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    // In the order of the agent.
    items: text("items", { mode: "json" }).$type<SuggestionItem[]>().notNull(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("suggestions_watch_idx").on(t.watchId), uniqueIndex("suggestions_tool_call_idx").on(t.toolCallId)],
);

// One row: when the API stored the first issues. Issues that come after it can become sightings.
export const issueSync = sqliteTable("issue_sync", {
  id: integer("id").primaryKey(),
  firstSyncAt: text("first_sync_at").notNull(),
});

// One row: when the last issue sync ended with no error. No row before the first such sync.
export const issueSyncStatus = sqliteTable("issue_sync_status", {
  id: integer("id").primaryKey(),
  lastSyncAt: text("last_sync_at").notNull(),
});

// One row: the last report of the update of the primary checkout of the runner. No row before the first report.
export const checkoutReport = sqliteTable("checkout_report", {
  id: integer("id").primaryKey(),
  status: text("status").$type<CheckoutUpdateStatus>().notNull(),
  base: text("base").notNull(),
  commit: text("commit"),
  behind: integer("behind"),
  reason: text("reason"),
  reportedAt: text("reported_at").notNull(),
});

// The last check of the disks of the runner, in one row, as the checkout report.
export const diskReport = sqliteTable("disk_report", {
  id: integer("id").primaryKey(),
  minFree: integer("min_free").notNull(),
  disks: text("disks", { mode: "json" }).$type<DiskSpace[]>().notNull(),
  held: integer("held", { mode: "boolean" }).notNull(),
  reportedAt: text("reported_at").notNull(),
});

// One row: the last report of the state of the claim of the runner. No row before the first report. The
// three claim columns are all null when the runner claims runs.
export const runnerReport = sqliteTable("runner_report", {
  id: integer("id").primaryKey(),
  claimStopReason: text("claim_stop_reason"),
  claimStopSince: text("claim_stop_since"),
  claimRetryAt: text("claim_retry_at"),
  reportedAt: text("reported_at").notNull(),
});

// One sighting for each issue at most. A decided sighting stays, so the issue does not come back.
export const sightings = sqliteTable(
  "sightings",
  {
    id: text("id").primaryKey(),
    issue: text("issue").notNull(),
    status: text("status").$type<SightingStatus>().notNull(),
    message: text("message"),
    watchId: text("watch_id").references(() => watches.id),
    createdAt: text("created_at").notNull(),
    decidedAt: text("decided_at"),
  },
  (t) => [uniqueIndex("sightings_issue_unique").on(t.issue), index("sightings_status_idx").on(t.status)],
);

// The log of the Jev hints: one for each sighting and updatedAt of its issue. A hint for an older
// updatedAt stays. A hint is deleted with its sighting.
export const sightingHints = sqliteTable(
  "sighting_hints",
  {
    id: text("id").primaryKey(),
    sightingId: text("sighting_id")
      .notNull()
      .references(() => sightings.id, { onDelete: "cascade" }),
    forUpdatedAt: text("for_updated_at").notNull(),
    model: text("model").notNull(),
    pDev: real("p_dev").notNull(),
    answer: text("answer").$type<HintAnswer>().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("sighting_hints_sighting_updated_at_unique").on(t.sightingId, t.forUpdatedAt)],
);

// The spec drafts of an epic during scoping (ADR 0008). One draft for each root issue.
export const drafts = sqliteTable("drafts", {
  root: text("root").primaryKey(),
  // The run that may change the draft. A later run on the root takes it over.
  runId: text("run_id")
    .notNull()
    .references((): AnySQLiteColumn => runs.id),
  // The root first, then its children.
  members: text("members", { mode: "json" }).$type<EpicMember[]>().notNull(),
  completedAt: text("completed_at"),
  updatedAt: text("updated_at").notNull(),
  // Why the last publish stopped. A new publish and the open of a new run clear it. The changes of a check
  // stay until a turn of the run reads them.
  publishFailure: text("publish_failure", { mode: "json" }).$type<PublishFailure>(),
});

// One document of a draft for each ref. The rowid keeps the order of the first save.
export const draftDocs = sqliteTable(
  "draft_docs",
  {
    root: text("root")
      .notNull()
      .references(() => drafts.root),
    ref: text("ref").notNull(),
    action: text("action").$type<DraftAction>().notNull(),
    title: text("title").notNull(),
    markdown: text("markdown").notNull(),
    blockedBy: text("blocked_by", { mode: "json" }).$type<string[]>().notNull(),
    problems: text("problems", { mode: "json" }).$type<string[]>().notNull(),
    linearKey: text("linear_key"),
    writtenAt: text("written_at"),
    relatedAt: text("related_at"),
    publishedAt: text("published_at"),
    previous: text("previous"),
    linearUpdatedAt: text("linear_updated_at"),
    // The turn of the last save. The first save of a new turn sets previous.
    turn: text("turn").notNull(),
  },
  (t) => [primaryKey({ columns: [t.root, t.ref] })],
);
