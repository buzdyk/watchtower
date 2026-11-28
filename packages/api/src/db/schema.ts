import { getTableColumns, sql, type Table } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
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
  AskStatus,
  CostBasis,
  CheckStatus,
  CheckoutUpdateStatus,
  DiskSpace,
  DraftAction,
  EpicMember,
  ExchangeEnd,
  ExchangeFacts,
  ExchangeInput,
  LabelSource,
  LabelValue,
  LinearCheck,
  ExtractionAction,
  ExtractionDecider,
  ExtractionStatus,
  HandBack,
  HandoffOutcome,
  HandoffShape,
  FileThen,
  Finding,
  Watch,
  FindingStatus,
  HintAnswer,
  IssuePr,
  MessageAuthor,
  OpsAction,
  OpsFollowUp,
  PublishFailure,
  QuestionOption,
  QuestionStatus,
  ReleaseCommit,
  ReleasePr,
  ReleaseStatus,
  ReplyRoundStatus,
  RunDocumentAction,
  RunKind,
  RunStackService,
  StackReport,
  RunStatus,
  SearchInjection,
  SearchSource,
  SearchStatus,
  Severity,
  SightingStatus,
  SuggestionItem,
  TargetRepo,
  Team,
  TeamSettings,
  Triage,
  UsageSource,
  Verdict,
  TurnEndStatus,
  WakeupReason,
} from "@watchtower/contract";

// A timestamp column. The row types keep the ISO string of toISOString(): Postgres takes the string as a
// time, and a read gives the string back in that form, not in the text form of Postgres.
const timestamptz = customType<{ data: string; driverData: string | Date }>({
  dataType: () => "timestamp with time zone",
  fromDriver: (v) => isoFromDriver(v),
});

// The text form of a timestamptz with DateStyle ISO: "2026-10-27 05:43:33.43+00". The offset can have
// minutes and seconds ("+05:30", "+05:21:10"), and a year before 1 has " BC".
const pgText = /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?( BC)?$/;

// The form of toISOString(): "2026-10-27T05:43:33.430Z".
const isoText = /^[+-]?\d{4,6}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

// The ISO string of toISOString() for a value that the driver reads from a timestamptz column. The parser of
// Date does not read the text form of Postgres correctly: it reads the year 0050 as 1950, and it refuses an
// offset with seconds. The milliseconds keep the first three digits of the fraction. openDb sets DateStyle
// ISO on each connection. A text in a different form is an error, because a different DateStyle can put the
// day before the month.
export function isoFromDriver(v: string | Date): string {
  if (v instanceof Date) return v.toISOString();
  if (isoText.test(v)) return v;
  const m = pgText.exec(v);
  if (!m) throw new Error(`store: a timestamptz in a text form that is not DateStyle ISO: "${v}"`);
  const [, year, month, day, hour, minute, second, fraction = "", sign, offsetHours, offsetMinutes = "0", offsetSeconds = "0", bc] = m;
  // Date.UTC reads the years 0 to 99 as 1900 to 1999, but setUTCFullYear does not.
  const time = new Date(0);
  time.setUTCFullYear(bc ? 1 - Number(year) : Number(year), Number(month) - 1, Number(day));
  time.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, "0").slice(0, 3)));
  const offset = (Number(offsetHours) * 3600 + Number(offsetMinutes) * 60 + Number(offsetSeconds)) * 1000;
  return new Date(time.getTime() - (sign === "-" ? -offset : offset)).toISOString();
}

// The order of the rows: the routes order by it and compare it. An upsert keeps the seq of the row. The
// API leaves it out of its responses: see fields.
const seq = bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity();

// The columns of the table without seq, for a select or a returning.
export function fields<T extends Table>(table: T): Omit<T["_"]["columns"], "seq"> {
  const { seq: _, ...columns } = getTableColumns(table) as Record<string, unknown>;
  return columns as Omit<T["_"]["columns"], "seq">;
}

// ChatBefore as the api stores it. Only the api sets and reads the two times. A Run and the input of a change to
// running have only status and error. statusAt: the statusAt of the run before the chat turn. turnAt: the time of
// the change to running of the turn. A row from before the two times has neither.
export type StoredChatBefore = ChatBefore & { statusAt?: string; turnAt?: string };

// A row of the table without seq, as fields selects it.
export type Row<T extends Table> = Omit<T["$inferSelect"], "seq">;

// The columns of the table without seq and without the columns that only the feed reads.
function fieldsWithout<T extends Table, K extends keyof Omit<T["_"]["columns"], "seq">>(table: T, ...omit: K[]): Omit<T["_"]["columns"], "seq" | K> {
  const columns: Record<string, unknown> = { ...fields(table) };
  for (const key of omit) delete columns[key as string];
  return columns as Omit<T["_"]["columns"], "seq" | K>;
}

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

export const reviews = pgTable(
  "reviews",
  {
    seq,
    id: text("id").primaryKey(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    reviewerRunId: text("reviewer_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    coversSha: text("covers_sha"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("reviews_repo_pr_idx").on(t.repo, t.pr)],
);

export const findings = pgTable(
  "findings",
  {
    seq,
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
    // Set by each answer and each verdict, so the status does not depend on the order of two tables.
    status: text("status").$type<FindingStatus>().notNull().default("open"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [unique("findings_review_label_unique").on(t.reviewId, t.label)],
);

export const findingAnswers = pgTable(
  "finding_answers",
  {
    seq,
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id),
    triage: text("triage").$type<Triage>().notNull(),
    body: text("body").notNull(),
    fixedIn: text("fixed_in"),
    pinningTest: text("pinning_test"),
    linkedIssue: text("linked_issue"),
    // A filed finding with no Linear issue yet: the extraction that holds it (WT-141).
    extractionId: text("extraction_id").references((): AnyPgColumn => extractions.id),
    authorRunId: text("author_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("finding_answers_finding_idx").on(t.findingId)],
);

export const findingVerdicts = pgTable(
  "finding_verdicts",
  {
    seq,
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id),
    verdict: text("verdict").$type<Verdict>().notNull(),
    body: text("body").notNull(),
    authorRunId: text("author_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("finding_verdicts_finding_idx").on(t.findingId)],
);

// The draft replies of an answer run (ReplyRound).
export const replyRounds = pgTable(
  "reply_rounds",
  {
    seq,
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references((): AnyPgColumn => watches.id),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    pushSha: text("push_sha").notNull(),
    status: text("status").$type<ReplyRoundStatus>().notNull(),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("reply_rounds_watch_idx").on(t.watchId)],
);

// The record of a release ops run (ADR 0023), one for each release run.
export const releases = pgTable(
  "releases",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    status: text("status").$type<ReleaseStatus>().notNull(),
    sha: text("sha"),
    prevSha: text("prev_sha"),
    failedStep: text("failed_step"),
    prs: jsonb("prs").$type<ReleasePr[]>().notNull(),
    commits: jsonb("commits").$type<ReleaseCommit[]>().notNull().default([]),
    prsError: text("prs_error"),
    startedAt: timestamptz("started_at").notNull(),
    finishedAt: timestamptz("finished_at"),
    // The publish of the release (ADR 0026). number: the highest number + 1 when the release becomes done, not a
    // serial column, which numbers each row. The unique index allows many nulls.
    number: integer("number"),
    tag: text("tag"),
    githubUrl: text("github_url"),
    commentedIssues: jsonb("commented_issues").$type<string[]>().notNull().default([]),
    publishedAt: timestamptz("published_at"),
    publishError: text("publish_error"),
  },
  (t) => [uniqueIndex("releases_run_unique").on(t.runId), uniqueIndex("releases_number_unique").on(t.number)],
);

// The seq keeps the order of the replies in the round.
export const replies = pgTable(
  "replies",
  {
    seq,
    id: text("id").primaryKey(),
    roundId: text("round_id")
      .notNull()
      .references(() => replyRounds.id),
    threadId: text("thread_id").notNull(),
    pr: integer("pr").notNull(),
    path: text("path"),
    label: text("label"),
    triage: text("triage").$type<Triage>().notNull(),
    body: text("body").notNull(),
    resolve: boolean("resolve").notNull(),
    dropped: boolean("dropped").notNull().default(false),
    postedAt: timestamptz("posted_at"),
  },
  (t) => [index("replies_round_idx").on(t.roundId)],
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

export const watches = pgTable(
  "watches",
  {
    seq,
    id: text("id").primaryKey(),
    issue: text("issue"),
    // The team of the watch (ADR 0033). The claim, the wakeups and the run list filter by it.
    team: text("team").$type<Team>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
    // Set when the user marks the watch done, or when the merge of its PR does.
    doneAt: timestamptz("done_at"),
    // The pull request of the watch, and when the watch got it.
    prUrl: text("pr_url"),
    prOpenedAt: timestamptz("pr_opened_at"),
    // When the PR merged, and when the merge marked the watch done. A reopen keeps mergeDoneAt, so the merge
    // marks a watch done only once. A new PR clears both.
    prMergedAt: timestamptz("pr_merged_at"),
    mergeDoneAt: timestamptz("merge_done_at"),
    // The last verdict of the merge check of the runner on the PR (ADR 0021). A new PR clears it.
    mergeVerdict: jsonb("merge_verdict").$type<NonNullable<Watch["mergeVerdict"]>>(),
    // Who started the watch. Null for a watch from before the column: the migration does not fill it in.
    startedBy: text("started_by").$type<Actor>(),
    startedVia: text("started_via").$type<Via>(),
    // Who marked the watch done, and the via: the writer of Mark done, or watchtower with a null via for a close of
    // Watch Tower (closeIfNoBlocker: no work left, a published parent, the end of an ops or check run) or for the end
    // of an issue that left its team (doneReason). Null for a merge, an open watch, a watch from before the columns and
    // a close of Watch Tower that an older api wrote. The feed gives the actor user to a null done that is not a merge
    // and not the end of an ops or check run. Watch does not show them.
    doneBy: text("done_by").$type<Actor>(),
    doneVia: text("done_via").$type<Via>(),
    // Why Watch Tower ended the watch: left-team when its issue left its team (endWatchesOf), run-end when its ops run
    // or check run closed it (closeOpsWatch). A run-end that a migration found keeps the doneBy of the old close. Null for
    // each other done, for an open watch, and for an end from before the column that the migrations did not find.
    // Watch does not show it.
    doneReason: text("done_reason").$type<DoneReason>(),
    // True: each handoff run of the watch gets the full shape (Watch.fullHandoff). False for a watch from before the column.
    fullHandoff: boolean("full_handoff").notNull().default(false),
    // True for the watch of the test PR of the release checks (Watch.testPr, ADR 0027).
    testPr: boolean("test_pr").notNull().default(false),
  },
  (t) => [
    index("watches_issue_idx").on(t.issue),
    // At most one watch that is not done for an issue.
    uniqueIndex("watches_open_issue_unique").on(t.issue).where(sql`${t.doneAt} is null`),
  ],
);

// The PR log of a watch: one row for each PR that the watch had (watches.prUrl). When a new URL of the same PR
// (samePr) replaces the URL of the watch, the row of that URL gets the new URL. openedAt is the prOpenedAt of the
// watch when it got the PR, mergedAt the first prMergedAt. closedAt: the close time of GitHub of a PR closed with no
// merge. A closedAt that a runner before WT-1056 wrote is the time of its check. closedAt goes back to null when the
// runner sees the PR open again. The runner reports the close or merge of a done watch while the watch has waiting
// release checks, and once at each start of the runner for its current PR (GET /watches/unsettled-prs): a null
// mergedAt or closedAt of a done watch with no waiting release checks is known only as of the last start of the runner.
export const watchPrs = pgTable(
  "watch_prs",
  {
    seq,
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    url: text("url").notNull(),
    openedAt: timestamptz("opened_at").notNull(),
    mergedAt: timestamptz("merged_at"),
    closedAt: timestamptz("closed_at"),
  },
  (t) => [primaryKey({ columns: [t.watchId, t.url] })],
);

// The columns of WatchPr.
export const watchPrFields = fieldsWithout(watchPrs, "watchId");

// The reason of an end of a watch by Watch Tower (watches.doneReason).
export type DoneReason = "left-team" | "run-end";

// The columns of Watch.
export const watchFields = fieldsWithout(watches, "doneBy", "doneVia", "doneReason");

// A chat (ADR 0038): a person leads it in the primary checkout of the runner. It has runs of kind chat, messages,
// extractions, searches and suggestions, and no issue.
export const chats = pgTable(
  "chats",
  {
    seq,
    id: text("id").primaryKey(),
    // The team of the chat (ADR 0033). The claim, the wakeups and the run list filter by it.
    team: text("team").$type<Team>().notNull(),
    // Who started the chat. Null for a chat that moved from a watch with no startedBy.
    startedBy: text("started_by").$type<Actor>(),
    startedVia: text("started_via").$type<Via>(),
    createdAt: timestamptz("created_at").notNull(),
    // Set by Close, null after Open.
    closedAt: timestamptz("closed_at"),
    // Who closed the chat last, and the via. Null for a chat from before the columns. Chat does not show them.
    closedBy: text("closed_by").$type<Actor>(),
    closedVia: text("closed_via").$type<Via>(),
    // The extraction or the ask whose Chat started the chat. At most one of the two is set.
    extractionId: text("extraction_id").references((): AnyPgColumn => extractions.id),
    askId: text("ask_id").references((): AnyPgColumn => asks.id),
    // The summary title of the runner, the model that wrote it and when the api stored it. Null before the
    // first summary title: the chat then has the first line of its prompt as its title.
    summaryTitle: text("summary_title"),
    summaryTitleModel: text("summary_title_model"),
    summaryTitleAt: timestamptz("summary_title_at"),
    // When the user asked for a new summary title. Null when no request waits. The title of the runner clears it.
    titleRequestedAt: timestamptz("title_requested_at"),
  },
  (t) => [
    // An item has one chat at most.
    uniqueIndex("chats_extraction_unique").on(t.extractionId).where(sql`${t.extractionId} is not null`),
    uniqueIndex("chats_ask_unique").on(t.askId).where(sql`${t.askId} is not null`),
    check("chats_one_item", sql`${t.extractionId} is null or ${t.askId} is null`),
  ],
);

// The columns of Chat. The summary title columns give the title facts of ChatListItem and ChatWithRuns.
export const chatFields = fieldsWithout(chats, "closedBy", "closedVia", "summaryTitle", "summaryTitleModel", "summaryTitleAt", "titleRequestedAt");

// The check of a row of a watch or a chat: exactly one of watch_id and chat_id is set (ADR 0038).
const oneOwner = (name: string, t: { watchId: AnyPgColumn; chatId: AnyPgColumn }) =>
  check(name, sql`(${t.watchId} is null) <> (${t.chatId} is null)`);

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

// A copy of each Linear issue of the teams.
export const issues = pgTable(
  "issues",
  {
    key: text("key").primaryKey(),
    team: text("team").$type<Team>().notNull(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    parent: text("parent"),
    labels: jsonb("labels").$type<string[]>().notNull(),
    description: text("description").notNull(),
    prs: jsonb("prs").$type<IssuePr[]>().notNull(),
    closedAt: timestamptz("closed_at"),
    updatedAt: timestamptz("updated_at").notNull(),
    syncedAt: timestamptz("synced_at").notNull(),
    // True: the issue can become a sighting. Linear created it after the first sync of its team started. Or it moved
    // in from a team that Watch Tower does not store, and Linear changed it after the first sync of its new team
    // started. Or a change after the first sync of its team gave it another status.
    sightable: boolean("sightable").notNull().default(false),
    // The keys that the issue had before it moved to another team (UpsertIssue.previousKeys). A done watch on one of
    // these keys stays done (ADR 0033). Empty for an issue that did not move, and for a row from before the column.
    previousKeys: jsonb("previous_keys").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    // When an upsert with statusSpans last replaced the spans of the issue (issue_status_spans), also with no spans.
    // Null: the spans were never read, and the key is in IssueCursor.noSpans.
    spansReadAt: timestamptz("spans_read_at"),
  },
  (t) => [index("issues_status_idx").on(t.status), index("issues_updated_at_idx").on(t.updatedAt)],
);

// The "blocks" relations of Linear: blocker blocks issue. The blocker can be in a team that Watch Tower
// does not store, so the row keeps its status and closedAt.
export const issueBlockers = pgTable(
  "issue_blockers",
  {
    issue: text("issue").notNull(),
    blocker: text("blocker").notNull(),
    status: text("status").notNull(),
    closedAt: timestamptz("closed_at"),
  },
  (t) => [primaryKey({ columns: [t.issue, t.blocker] })],
);

// The status spans of a synced issue (UpsertIssue.statusSpans): the time the issue spent in each Linear status. n: the
// order of the span, oldest first, from 0. An upsert with spans replaces all the spans of the issue, and the spans
// go with the row of the issue.
export const issueStatusSpans = pgTable(
  "issue_status_spans",
  {
    issue: text("issue")
      .notNull()
      .references(() => issues.key, { onDelete: "cascade" }),
    n: integer("n").notNull(),
    status: text("status"),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at"),
  },
  (t) => [primaryKey({ columns: [t.issue, t.n] })],
);

// Work without a ticket that an agent recorded in a run.
export const extractions = pgTable(
  "extractions",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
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
    // The watch that the link started after Scope or Dev.
    startedWatchId: text("started_watch_id").references(() => watches.id),
    // Who took the last action. Null while unfiled and not filing.
    decidedBy: text("decided_by").$type<ExtractionDecider>(),
    decidedVia: text("decided_via").$type<Via>(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    // The user message of the last Fix here. Null before Fix here, and for a Fix here from before the column.
    fixMessageId: text("fix_message_id").references(() => messages.id),
    createdAt: timestamptz("created_at").notNull(),
    // When the extraction got filed, dropped or fixed. Null while it is unfiled or fixing.
    decidedAt: timestamptz("decided_at"),
  },
  (t) => [
    index("extractions_watch_idx").on(t.watchId),
    index("extractions_chat_idx").on(t.chatId),
    uniqueIndex("extractions_tool_call_idx").on(t.toolCallId),
    oneOwner("extractions_one_owner", t),
  ],
);

// An action that only the user can do, which the agent of a run recorded with record_ask.
export const asks = pgTable(
  "asks",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<AskStatus>().notNull(),
    // The page of the action and its label. Null when the agent gave no page.
    url: text("url"),
    urlLabel: text("url_label"),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
    // When the user marked the ask done or dismissed it.
    closedAt: timestamptz("closed_at"),
  },
  (t) => [
    index("asks_watch_idx").on(t.watchId),
    index("asks_chat_idx").on(t.chatId),
    index("asks_status_idx").on(t.status),
    uniqueIndex("asks_tool_call_idx").on(t.toolCallId),
    oneOwner("asks_one_owner", t),
  ],
);

// A release check that the agent of a run recorded with record_check (ADR 0024). It waits for the first done
// release that brings the PR of its watch, or that starts after the merge of the PR. That release starts a check run, which records its result.
export const checks = pgTable(
  "checks",
  {
    seq,
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<CheckStatus>().notNull(),
    releaseId: text("release_id").references(() => releases.id),
    checkRunId: text("check_run_id").references((): AnyPgColumn => runs.id),
    resultBody: text("result_body"),
    extractionId: text("extraction_id").references(() => extractions.id),
    askId: text("ask_id").references(() => asks.id),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
    doneAt: timestamptz("done_at"),
  },
  (t) => [
    index("checks_watch_idx").on(t.watchId),
    index("checks_status_idx").on(t.status),
    index("checks_check_run_idx").on(t.checkRunId),
    uniqueIndex("checks_tool_call_idx").on(t.toolCallId),
  ],
);

// A search of the web by a run (search_web). No column holds the text of a page.
export const searches = pgTable(
  "searches",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    question: text("question").notNull(),
    status: text("status").$type<SearchStatus>().notNull(),
    summary: text("summary"),
    sources: jsonb("sources").$type<SearchSource[]>().notNull(),
    queries: jsonb("queries").$type<string[]>().notNull(),
    fetched: jsonb("fetched").$type<string[]>().notNull(),
    error: text("error"),
    // The Jev score of the fetched pages (WT-683). Null with no score.
    injection: jsonb("injection").$type<SearchInjection>(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    index("searches_watch_idx").on(t.watchId),
    index("searches_chat_idx").on(t.chatId),
    uniqueIndex("searches_tool_call_idx").on(t.toolCallId),
    oneOwner("searches_one_owner", t),
  ],
);

// An issue list that the agent of a chat sent with suggest_issues (ADR 0038).
export const suggestions = pgTable(
  "suggestions",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    // In the order of the agent.
    items: jsonb("items").$type<SuggestionItem[]>().notNull(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    index("suggestions_watch_idx").on(t.watchId),
    index("suggestions_chat_idx").on(t.chatId),
    uniqueIndex("suggestions_tool_call_idx").on(t.toolCallId),
    oneOwner("suggestions_one_owner", t),
  ],
);

// One row for each team: when the first sync of the team started. Issues of the team that Linear creates after it
// can become sightings.
export const issueSync = pgTable("issue_sync", {
  team: text("team").primaryKey(),
  firstSyncAt: timestamptz("first_sync_at").notNull(),
});

// One row for each team: when the last issue sync of the team ended with no error, and the Linear project that it read
// (null: the whole team). rescoping: a sync of a new scope started to write, and no sync ended with no error after it.
// No row before the first such sync or mark. A mark before the first sync with no error gives a null lastSyncAt.
export const issueSyncStatus = pgTable("issue_sync_status", {
  team: text("team").primaryKey(),
  lastSyncAt: timestamptz("last_sync_at"),
  project: text("project"),
  rescoping: boolean("rescoping").notNull().default(false),
  // The key of the Linear team of the last sync with no error (WT-1076). Null before the first such sync of a runner
  // that sends it.
  linearTeam: text("linear_team"),
});

// One row for each team: the last report of the update of the primary checkout of the runner of the team. No row
// before the first report.
export const checkoutReport = pgTable("checkout_report", {
  team: text("team").primaryKey(),
  status: text("status").$type<CheckoutUpdateStatus>().notNull(),
  base: text("base").notNull(),
  commit: text("commit"),
  behind: integer("behind"),
  reason: text("reason"),
  reportedAt: timestamptz("reported_at").notNull(),
});

// The last check of the disks of the runner of each team, in one row for each team, as the checkout report.
export const diskReport = pgTable("disk_report", {
  team: text("team").primaryKey(),
  minFree: bigint("min_free", { mode: "number" }).notNull(),
  disks: jsonb("disks").$type<DiskSpace[]>().notNull(),
  held: boolean("held").notNull(),
  reportedAt: timestamptz("reported_at").notNull(),
});

// One row for each team: the last snapshot of the worktree stacks of the host (ADR 0032), as the checkout report.
// A new snapshot replaces the row. stacks is null when docker compose ls failed, and error says why. The run ids are
// checked on the write: an id that is not a run is stored as null.
export const stacksReport = pgTable("stacks_report", {
  team: text("team").primaryKey(),
  stacks: jsonb("stacks").$type<StackReport[]>(),
  error: text("error"),
  reportedAt: timestamptz("reported_at").notNull(),
});

// One row for each team (ADR 0033): the last report of the state of the claim of the runner of the team, and its
// runner lease. No row before the first report, lease or drain record of the team. The three claim columns are all
// null when the runner claims runs. reportedAt is null when a lease or a drain record made the row and no report came
// yet. The three lease columns are all null when no runner holds the lease.
export const runnerReport = pgTable("runner_report", {
  team: text("team").primaryKey(),
  claimStopReason: text("claim_stop_reason"),
  claimStopSince: timestamptz("claim_stop_since"),
  claimRetryAt: timestamptz("claim_retry_at"),
  // The pause of the runner at a Claude usage limit. Null when the runner is not paused.
  usageLimitSince: timestamptz("usage_limit_since"),
  usageLimitResetsAt: timestamptz("usage_limit_resets_at"),
  usageLimitType: text("usage_limit_type"),
  // The GitHub repo (owner/name) and the CONTRACT_VERSION of the runner. Null when the runner did not send them.
  repo: text("repo"),
  contract: text("contract"),
  // The agent turns of the runner (ReportRunner.slots). Null when the runner did not send them.
  slotsMaxRuns: integer("slots_max_runs"),
  slotsActive: integer("slots_active"),
  slotsForced: integer("slots_forced"),
  // The chat turns (WT-929). Null for a report from before them: it reads as 0.
  slotsChats: integer("slots_chats"),
  // The host and the code version of the runner (ReportRunner.host, ReportRunner.code). Null when the runner did not
  // send them.
  host: text("host"),
  codeCommit: text("code_commit"),
  codeDigest: text("code_digest"),
  // The open PRs of the team and the limit of max_open_prs (ReportRunner.openPrs). Null when the team has no limit,
  // when the runner has no count yet, or when the runner did not send them.
  openPrsCount: integer("open_prs_count"),
  openPrsLimit: integer("open_prs_limit"),
  // The state of the target repo (ReportRunner.targetRepo), as one value: its worktreeFailure is a nested record. Null
  // when the runner did not send it.
  targetRepo: jsonb("target_repo").$type<TargetRepo>(),
  // The check of the Linear team with LINEAR_TOKEN (ReportRunner.linear), as one value. Null when the runner did not
  // send it.
  linear: jsonb("linear").$type<LinearCheck>(),
  reportedAt: timestamptz("reported_at"),
  leaseRunner: text("lease_runner"),
  leasePid: integer("lease_pid"),
  leaseExpiresAt: timestamptz("lease_expires_at"),
  // The last take or renew of the lease that held, by the clock of the API. The release keeps it.
  heartbeatAt: timestamptz("heartbeat_at"),
  // The drain record of the team (WT-818). Null when the team has none. drainOpsRunId is null also for a drain of
  // make runner or make up in a console. The write that ends the ops run of the record clears it.
  drainOpsRunId: text("drain_ops_run_id"),
  drainRunner: text("drain_runner"),
  drainSince: timestamptz("drain_since"),
  drainUntil: timestamptz("drain_until"),
  // The stop of a person on the drain line of the Ops page (WT-997). Null until a person presses Stop.
  drainStopAt: timestamptz("drain_stop_at"),
});

// The log of the runner lease of each team: runner_report keeps only the last lease and heartbeat. The take of the
// lease writes a row for a restart or after a heartbeat gap (see leaseLogRow). at is by the clock of the API.
export const runnerLeaseLog = pgTable(
  "runner_lease_log",
  {
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    team: text("team").notNull(),
    at: timestamptz("at").notNull(),
    runner: text("runner").notNull(),
    pid: integer("pid"),
    restart: boolean("restart").notNull(),
    // The last heartbeat before the take, when the take came after a gap. Null when no gap.
    gapFrom: timestamptz("gap_from"),
  },
  (t) => [index("runner_lease_log_team_at_idx").on(t.team, t.at)],
);

// One row for each team: the last report of the supervisor of the team (ADR 0017, ADR 0033). No row before the first
// report. A new report of the team replaces it.
export const supervisorReport = pgTable("supervisor_report", {
  team: text("team").primaryKey(),
  pid: integer("pid").notNull(),
  reportedAt: timestamptz("reported_at").notNull(),
});

// One sighting for each issue at most. A decided sighting stays, so the issue does not come back.
export const sightings = pgTable(
  "sightings",
  {
    seq,
    id: text("id").primaryKey(),
    issue: text("issue").notNull(),
    // The team of the issue row when the sighting opened, or when the issue moved to a new key or team. A decided
    // sighting keeps it after its issue row goes (WT-1076).
    team: text("team").$type<Team>().notNull(),
    status: text("status").$type<SightingStatus>().notNull(),
    message: text("message"),
    watchId: text("watch_id").references(() => watches.id),
    createdAt: timestamptz("created_at").notNull(),
    decidedAt: timestamptz("decided_at"),
  },
  (t) => [uniqueIndex("sightings_issue_unique").on(t.issue), index("sightings_status_idx").on(t.status)],
);

// The log of the Jev hints: one for each sighting and updatedAt of its issue. A hint for an older
// updatedAt stays. A hint is deleted with its sighting.
export const sightingHints = pgTable(
  "sighting_hints",
  {
    id: text("id").primaryKey(),
    sightingId: text("sighting_id")
      .notNull()
      .references(() => sightings.id, { onDelete: "cascade" }),
    forUpdatedAt: timestamptz("for_updated_at").notNull(),
    model: text("model").notNull(),
    pDev: doublePrecision("p_dev").notNull(),
    answer: text("answer").$type<HintAnswer>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("sighting_hints_sighting_updated_at_unique").on(t.sightingId, t.forUpdatedAt)],
);

// The hints of Jev on unfiled extractions. One for each extraction and question. The hints stay after the
// action of the user.
export const extractionHints = pgTable(
  "extraction_hints",
  {
    id: text("id").primaryKey(),
    extractionId: text("extraction_id")
      .notNull()
      .references(() => extractions.id, { onDelete: "cascade" }),
    // The decision and the variant, for example "extraction@v1".
    question: text("question").notNull(),
    model: text("model").notNull(),
    probabilities: jsonb("probabilities").$type<Record<ExtractionAction, number>>().notNull(),
    answer: text("answer").$type<ExtractionAction>(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("extraction_hints_extraction_question_unique").on(t.extractionId, t.question)],
);

// The spec drafts of an epic during scoping (ADR 0008). One draft for each root issue.
export const drafts = pgTable("drafts", {
  root: text("root").primaryKey(),
  // The run that may change the draft. A later run on the root takes it over.
  runId: text("run_id")
    .notNull()
    .references((): AnyPgColumn => runs.id),
  // The root first, then its children.
  members: jsonb("members").$type<EpicMember[]>().notNull(),
  completedAt: timestamptz("completed_at"),
  updatedAt: timestamptz("updated_at").notNull(),
  // Why the last publish stopped. A new publish and the open of a new run clear it. The changes of a check
  // stay until a turn of the run reads them.
  publishFailure: jsonb("publish_failure").$type<PublishFailure>(),
});

// One document of a draft for each ref. The seq keeps the order of the first save.
export const draftDocs = pgTable(
  "draft_docs",
  {
    seq,
    root: text("root")
      .notNull()
      .references(() => drafts.root),
    ref: text("ref").notNull(),
    action: text("action").$type<DraftAction>().notNull(),
    title: text("title").notNull(),
    markdown: text("markdown").notNull(),
    blockedBy: jsonb("blocked_by").$type<string[]>().notNull(),
    problems: jsonb("problems").$type<string[]>().notNull(),
    linearKey: text("linear_key"),
    writtenAt: timestamptz("written_at"),
    relatedAt: timestamptz("related_at"),
    publishedAt: timestamptz("published_at"),
    previous: text("previous"),
    linearUpdatedAt: timestamptz("linear_updated_at"),
    // The turn of the last save. The first save of a new turn sets previous.
    turn: text("turn").notNull(),
  },
  (t) => [primaryKey({ columns: [t.root, t.ref] })],
);

// The instructions of the runs (ADR 0034). A bundle is a named set of files. Each write makes a new version, and
// a version does not change: the api has no update and no delete of a version or of its files.
export const bundles = pgTable("bundles", {
  seq,
  name: text("name").primaryKey(),
  createdAt: timestamptz("created_at").notNull(),
});

// number: 1 for the first version of the bundle, then the highest number + 1.
export const bundleVersions = pgTable(
  "bundle_versions",
  {
    seq,
    id: text("id").primaryKey(),
    bundle: text("bundle")
      .notNull()
      .references(() => bundles.name),
    number: integer("number").notNull(),
    note: text("note").notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [unique("bundle_versions_bundle_number_unique").on(t.bundle, t.number)],
);

export const bundleFiles = pgTable(
  "bundle_files",
  {
    versionId: text("version_id")
      .notNull()
      .references(() => bundleVersions.id),
    path: text("path").notNull(),
    content: text("content").notNull(),
    executable: boolean("executable").notNull(),
  },
  (t) => [primaryKey({ columns: [t.versionId, t.path] })],
);

// The bundle of each team. A team has at most one bundle; a bundle can be the bundle of many teams.
export const teamBundles = pgTable(
  "team_bundles",
  {
    team: text("team").$type<Team>().primaryKey(),
    bundle: text("bundle")
      .notNull()
      .references(() => bundles.name),
  },
  (t) => [index("team_bundles_bundle_idx").on(t.bundle)],
);

// The runner settings of each team (ADR 0036). Each write makes a new version, and a version does not change: the
// api has no update and no delete of one version. The delete of a team removes all its versions. number: 1 for the
// first version of the team, then the highest number + 1.
export const teamSettingsVersions = pgTable(
  "team_settings_versions",
  {
    id: text("id").primaryKey(),
    team: text("team").$type<Team>().notNull(),
    number: integer("number").notNull(),
    note: text("note").notNull(),
    settings: jsonb("settings").$type<TeamSettings>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("team_settings_versions_team_number_unique").on(t.team, t.number)],
);

// The team tokens: a token of a team acts only for its team. The store keeps only the sha256 of the whole
// token (tokenHash, hex), never the token. revokedAt: a revoked token gets 401.
export const teamTokens = pgTable("team_tokens", {
  seq,
  id: text("id").primaryKey(),
  team: text("team").$type<Team>().notNull(),
  // The repo of a token from before the team-only tokens. Null for a token of the team only.
  repo: text("repo"),
  tokenHash: text("token_hash").notNull().unique("team_tokens_token_hash_unique"),
  createdAt: timestamptz("created_at").notNull(),
  revokedAt: timestamptz("revoked_at"),
});
