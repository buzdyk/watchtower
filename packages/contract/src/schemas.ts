import { z } from "zod";

// Payload shapes shared by the API, the `watchtower` agent tools and the web app (ADR 0004, ADR 0005).
// A change here is a change to all three.

export const Id = z.string().min(1);
// Postgres has no year 0000, so a timestamp in it gives a 500: the schema refuses it.
export const Timestamp = z
  .string()
  .datetime()
  .refine((at) => !at.startsWith("0000-"), "a year from 0001 to 9999");
// The key of a team can have a digit after its first letter, for example AB2-3.
export const IssueKey = z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, "Linear issue key, for example WT-12");

// The key of a team. Its Linear team is linear_team of its settings, else this key (ADR 0033). The teams of the api
// are the teams that have a runner report (ADR 0033), not a fixed list: the web app reads them from GET /runners.
export const Team = z.string().regex(/^[A-Z][A-Z0-9]*$/);

// The optional team of a list query: only the items of the team. No team: the items of all the teams.
export const TeamFilter = z.object({ team: Team.optional() });
// The key of a blocker. The blocker can be in a team that Watch Tower does not store.
export const BlockerKey = IssueKey;
// The largest value of an integer column of the store (a Postgres integer has 32 bits).
export const INT4_MAX = 2_147_483_647;

// --- Writers -----------------------------------------------------------------

// The request headers of the overseer session (/oversee, ADR 0040). It uses the token of the user, so it marks each
// write. actor: the write is of the overseer. onBehalf: the user picked in chat and the overseer only sent the pick,
// so the write stays of the user. The marker records who acted: it is not a lock.
export const WRITER_HEADERS = { actor: "X-Watchtower-Actor", onBehalf: "X-Watchtower-On-Behalf" } as const;

// How a write came: overseer when the overseer sent it, with WRITER_HEADERS. Null for each other write.
export const Via = z.enum(["overseer"]).nullable();

// --- Messages ----------------------------------------------------------------

// The messages of a watch: the text of the user and the text of the agent in each run of the watch.
export const MessageAuthor = z.enum(["agent", "user"]);

// The subagent of an agent message: the session started it with the `Agent` tool.
export const MessageSubagent = z.object({
  // The ID of the Agent tool call that started the subagent (parent_tool_use_id).
  id: z.string().min(1),
  // The description of the Agent tool call, else its subagent_type, else "Subagent".
  label: z.string().min(1),
});

export const Message = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  author: MessageAuthor,
  // The run of an agent message. Null for a user message.
  runId: Id.nullable(),
  text: z.string(),
  // Null for a user message and for the main agent.
  subagent: MessageSubagent.nullable(),
  // A line of the runner in an agent message, not a reply of the agent. False for a user message.
  note: z.boolean(),
  createdAt: Timestamp,
  // When Back to unfiled withdrew the Fix here message before an agent got it. Null for each other message.
  withdrawnAt: Timestamp.nullable(),
});

export const CreateMessage = z.object({
  text: z.string().trim().min(1),
});

// The text of the agent in a run. A subagent message has its subagent. note: a line of the runner, not a reply of the
// agent. The reply of an exchange leaves it out.
export const CreateAgentMessage = CreateMessage.extend({
  subagent: MessageSubagent.nullable().default(null),
  note: z.boolean().default(false),
});

// --- Activity ----------------------------------------------------------------

// What the agent of a run does between its messages: each tool call, each end of a turn, and the
// start and end of each subagent. The record makes no judgment.
export const ActivityKind = z.enum(["tool", "stop", "subagent-start", "subagent-stop"]);

// The result of a tool call. denied: the push gate of the runner denied the call, so the tool did not run.
export const ActivityStatus = z.enum(["ok", "error", "denied"]);

// The maximum length of a tool name, a tool use ID, an agent ID and an agent type in an activity. The
// runner cuts a longer value.
export const ACTIVITY_NAME_MAX = 200;

// The subagent that did the activity: the agent_id and agent_type of the Agent SDK hook.
export const ActivityAgent = z.object({
  id: z.string().min(1).max(ACTIVITY_NAME_MAX),
  type: z.string().max(ACTIVITY_NAME_MAX),
});

// The maximum length of the summary of an activity. The runner cuts a longer summary.
export const ACTIVITY_SUMMARY_MAX = 200;

// A full git commit hash.
export const Sha = z.string().regex(/^[0-9a-f]{40}$/, "a full git commit hash");

// A SHA-256 hash in hex.
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex");

const activityShape = {
  kind: ActivityKind,
  // The tool of a tool call. Null for the other kinds.
  tool: z.string().min(1).max(ACTIVITY_NAME_MAX).nullable().default(null),
  // A short summary of the input with the secrets masked: the command, the file path or the pattern.
  // Never the contents of a file or the output of the tool.
  summary: z.string().max(ACTIVITY_SUMMARY_MAX).default(""),
  // The result of a tool call. Null for the other kinds.
  status: ActivityStatus.nullable().default(null),
  // The time that the tool ran, from the Agent SDK. Null when the SDK did not give it.
  durationMs: z.number().int().nonnegative().max(INT4_MAX).nullable().default(null),
  // The hash of the masked input and of the masked output or error. Two calls with the same input or
  // output have the same hash, without the store keeping the text.
  inputHash: Sha256.nullable().default(null),
  outputHash: Sha256.nullable().default(null),
  toolUseId: z.string().min(1).max(ACTIVITY_NAME_MAX).nullable().default(null),
  // Null for the main agent.
  agent: ActivityAgent.nullable().default(null),
  // The time of the event in the runner.
  at: Timestamp,
};

export const CreateActivity = z
  .object(activityShape)
  .refine((a) => (a.kind === "tool" ? a.tool !== null && a.status !== null : a.tool === null && a.status === null), {
    message: "a tool activity has a tool and a status, and only a tool activity has them",
    path: ["tool"],
  })
  .refine((a) => !a.kind.startsWith("subagent-") || a.agent !== null, {
    message: "a subagent activity has its agent",
    path: ["agent"],
  });

export const Activity = z.object({
  ...activityShape,
  id: Id,
  runId: Id,
  // The time that the API stored the activity. The retention limit uses it.
  createdAt: Timestamp,
});

// The newest activity first. limit: ACTIVITY_LIST_LIMIT when not set.
export const ACTIVITY_LIST_LIMIT = 200;
export const ActivityListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(ACTIVITY_LIST_LIMIT),
});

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

// Only http and https, so the web app does not link a javascript: or data: URL.
const HttpUrl = z.url({ protocol: /^https?$/, error: "an http or https URL" });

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
    // The ID of the agent tool call that sent this. A second call with the same ID returns the
    // stored row, so a call that the agent sends again after a lost response makes no second row.
    toolCallId: z.string().min(1).optional(),
  })
  .refine((q) => q.options.some((o) => o.key === q.recommendation), {
    message: "recommendation must be the key of one of the options",
    path: ["recommendation"],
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

// The query of GET /questions. waits=true: only the questions that wait (Question.waits). A question that waits is
// open, so the filter needs no status.
export const QuestionsQuery = Question.pick({ status: true, issue: true, runId: true })
  .partial()
  .extend({ waits: z.literal("true").optional(), ...TeamFilter.shape });

// --- Reviews -----------------------------------------------------------------

export const Severity = z.enum(["blocking", "non-blocking"]);
export const Side = z.enum(["LEFT", "RIGHT"]);
export const Triage = z.enum(["fix", "answer", "file"]);

// The status of an extraction. See Extractions below.
export const ExtractionStatus = z.enum(["unfiled", "filed", "dropped", "fixing", "fixed"]);

export const FindingAnswer = z.object({
  id: Id,
  findingId: Id,
  triage: Triage,
  body: z.string(),
  // fix: the commit and the pinning test.
  fixedIn: z.string().nullable(),
  pinningTest: z.string().nullable(),
  // file: the linked issue. With an extraction, the API gives the Linear issue of the extraction once the user
  // files it, and null before that.
  linkedIssue: IssueKey.nullable(),
  // file: the extraction on the watch that holds the finding as work, when it has no Linear issue yet (WT-141).
  extractionId: Id.nullable(),
  // The status of the extraction, so that a reviewer sees a dropped or a fixed extraction (WT-878). Null when
  // extractionId is null.
  extractionStatus: ExtractionStatus.nullable(),
  authorRunId: Id,
  createdAt: Timestamp,
});

export const CreateFindingAnswer = z
  .object({
    triage: Triage,
    body: z.string().min(1),
    fixedIn: z.string().nullable().default(null),
    pinningTest: z.string().nullable().default(null),
    linkedIssue: IssueKey.nullable().default(null),
    extractionId: Id.nullable().default(null),
    authorRunId: Id,
  })
  .refine((a) => a.triage !== "fix" || (a.fixedIn !== null && a.pinningTest !== null), {
    message: "a fix needs fixedIn and pinningTest",
  })
  .refine((a) => a.triage !== "file" || (a.linkedIssue === null) !== (a.extractionId === null), {
    message: "a filed finding needs linkedIssue or extractionId, not both",
  })
  .refine((a) => a.triage === "file" || a.extractionId === null, {
    message: "only a filed finding takes extractionId",
  });

// open: no answer yet, or the reviewer disputed the last answer. answered: an answer waits for a verdict.
// accepted: the reviewer accepted the last answer.
export const FindingStatus = z.enum(["open", "answered", "accepted"]);
export const Verdict = z.enum(["accepted", "disputed"]);

// Only the reviewer run of the round gives a verdict on an answered finding.
export const FindingVerdict = z.object({
  id: Id,
  findingId: Id,
  verdict: Verdict,
  body: z.string(),
  authorRunId: Id,
  createdAt: Timestamp,
});

export const CreateFindingVerdict = z.object({
  verdict: Verdict,
  body: z.string().min(1),
  authorRunId: Id,
});

export const Finding = z.object({
  id: Id,
  reviewId: Id,
  // B1, B2 for blocking; N1, N2 for non-blocking.
  label: z.string().regex(/^[BN]\d+$/),
  severity: Severity,
  path: z.string(),
  line: z.number().int().positive().max(INT4_MAX),
  endLine: z.number().int().positive().max(INT4_MAX).nullable(),
  side: Side,
  scenario: z.string(),
  fix: z.string(),
  pinningTest: z.string().nullable(),
  status: FindingStatus,
  // The thread of the finding: its answers and the verdicts on them, each oldest first.
  answers: z.array(FindingAnswer),
  verdicts: z.array(FindingVerdict),
  createdAt: Timestamp,
});

export const CreateFinding = z.object({
  label: z.string().regex(/^[BN]\d+$/),
  severity: Severity,
  path: z.string().min(1),
  line: z.number().int().positive().max(INT4_MAX),
  endLine: z.number().int().positive().max(INT4_MAX).nullable().default(null),
  side: Side.default("RIGHT"),
  scenario: z.string().min(1),
  fix: z.string().min(1),
  pinningTest: z.string().nullable().default(null),
});

export const Review = z.object({
  id: Id,
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "owner/name"),
  pr: z.number().int().positive().max(INT4_MAX),
  headSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  reviewerRunId: Id,
  // The PR head that the closed round covers. Null until the reviewer closes the round, and again after a
  // new finding, a new answer or a verdict.
  coversSha: Sha.nullable(),
  findings: z.array(Finding),
  createdAt: Timestamp,
});

export const CreateReview = z.object({
  repo: Review.shape.repo,
  pr: Review.shape.pr,
  headSha: Review.shape.headSha,
  reviewerRunId: Id,
});

// The query of GET /reviews. path: the rounds with at least one finding on one of these paths, an exact match. Each
// round has all its findings. limit: the newest rounds to that number. No limit: all the rounds.
export const ListReviews = z.object({
  repo: Review.shape.repo.optional(),
  pr: Review.shape.pr.optional(),
  path: z.array(CreateFinding.shape.path).min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
// The reviewer run closes the round at the PR head that it covers: each blocking finding is accepted, and each
// non-blocking finding is answered or accepted.
export const CloseReview = z.object({
  coversSha: Sha,
  authorRunId: Id,
});


// --- Reply rounds ----------------------------------------------------------------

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

// --- Suggestions -----------------------------------------------------------

// The input of the watchtower tool suggest_issues.
export const SuggestIssues = z.object({
  items: z
    .array(
      z.object({
        issue: IssueKey,
        // Why the issue fits the ask of the user. One or two sentences.
        summary: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(50),
});

// A stored list, in the timeline of the watch at its createdAt.
export const Suggestion = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  runId: Id,
  items: SuggestIssues.shape.items,
  createdAt: Timestamp,
});

// The body of POST /chats/:id/suggestions. The run must be a run of the chat.
export const CreateSuggestion = SuggestIssues.extend({
  runId: Id,
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
});

// --- Searches ----------------------------------------------------------------

// A search of the web by a run (search_web). It records what the search was asked, the queries it sent and the
// URLs it read, and what it found. A finding holds no text of a page: only the URL, the title and an overview in
// the words of the search agent. Nobody checked a finding.
export const SearchStatus = z.enum(["done", "failed"]);

export const SearchSource = z
  .object({
    url: z.url({ protocol: /^https?$/, error: "an http or https URL" }).max(2_000, { error: "at most 2,000 characters" }),
    title: z.string().max(200),
    overview: z.string().max(600),
  })
  .strict();

// The Jev score of the fetched pages for instructions to an agent (WT-683). It is a warning only: it blocks
// nothing. Null only when the runner has no Jev. model: the model that answered, and max: the highest p of a scored
// page. They are both null when no page got a score: each Jev call failed, or the search fetched no page. flagged:
// the fetched URLs with a p at the threshold of the runner or over it. unscored: the fetched URLs that are not flagged
// and have a text with no score, because its Jev call failed. So no URL is in flagged and in unscored.
export const SearchInjection = z
  .object({
    model: z.string().min(1).max(100).nullable(),
    max: z.number().min(0).max(1).nullable(),
    flagged: z.array(z.string().max(2_000)).max(20),
    unscored: z.array(z.string().max(2_000)).max(20),
  })
  .strict();

const SearchFields = z.object({
  // The run that called search_web.
  runId: Id,
  question: z.string().min(1).max(500),
  status: SearchStatus,
  // Null when failed. Not empty.
  summary: z.string().min(1).max(1_000).nullable(),
  // Each url is in fetched.
  sources: z.array(SearchSource).max(10),
  // The queries of the search tool. Not empty.
  queries: z.array(z.string().min(1).max(300)).max(10),
  // The URLs that the fetch tool read. Not empty.
  fetched: z.array(z.string().min(1).max(2_000)).max(20),
  // Set only when failed. Not empty.
  error: z.string().min(1).max(500).nullable(),
  injection: SearchInjection.nullable(),
});

// The body of POST /searches. The API finds the watch from the run. A key that is not in the schema gets 400, so
// no text of a page goes into the store under another key.
export const RecordSearch = SearchFields.extend({
  injection: SearchFields.shape.injection.default(null),
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
})
  .strict()
  .refine((s) => s.sources.every((source) => s.fetched.includes(source.url)), {
    message: "each source url is in fetched",
    path: ["sources"],
  })
  .refine((s) => s.injection === null || s.injection.flagged.every((url) => s.fetched.includes(url)), {
    message: "each flagged url is in fetched",
    path: ["injection", "flagged"],
  })
  .refine((s) => s.injection === null || s.injection.unscored.every((url) => s.fetched.includes(url)), {
    message: "each unscored url is in fetched",
    path: ["injection", "unscored"],
  })
  .refine((s) => s.injection === null || !s.injection.unscored.some((url) => s.injection!.flagged.includes(url)), {
    message: "no url is flagged and unscored",
    path: ["injection", "unscored"],
  })
  .refine((s) => s.injection === null || (s.injection.model === null) === (s.injection.max === null), {
    message: "model and max are both null or both set",
    path: ["injection", "max"],
  })
  .refine((s) => s.injection === null || s.injection.max !== null || s.injection.flagged.length === 0, {
    message: "a flagged url needs a score",
    path: ["injection", "flagged"],
  })
  .refine((s) => (s.status === "done" ? s.summary !== null : s.summary === null), {
    message: "a done search has a summary, and a failed search has none",
    path: ["summary"],
  })
  .refine((s) => (s.status === "failed" ? s.error !== null : s.error === null), {
    message: "a failed search has an error, and a done search has none",
    path: ["error"],
  });

export const Search = SearchFields.extend({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  createdAt: Timestamp,
});

// The 400 of a watch with no issue, and of a chat run in a watch.
export const START_A_CHAT = "a watch needs an issue: start a chat at /chats";

// --- Watches -----------------------------------------------------------------

// The decision of the merge rule (mergeVerdict in merge.ts).
export const MergeDecision = z.enum(["merge", "wait", "hold"]);

// Who did an action: the user, an agent of a run, Watch Tower itself (the api, the runner, a sighting or Jev), or the
// overseer session (/oversee) with the token of the user (ADR 0040).
export const Actor = z.enum(["user", "agent", "watchtower", "overseer"]);

// A watch holds all the work on one topic or ticket: its messages, its runs and its extractions.
// It can link to one Linear issue, or to none.
export const Watch = z.object({
  id: Id,
  issue: IssueKey.nullable(),
  // The team of the watch (ADR 0033): the team of the row of its issue when the watch started, else the team of the
  // request, the team that the user picked for a chat, and WT for an ops or a check watch. Only the runner of the team claims the runs of the watch. It does not change:
  // when the issue leaves the team, the watch ends. WT when the body has none, for example from an older api.
  team: Team.default("WT"),
  createdAt: Timestamp,
  // When the user marked the watch done, the merge of its PR did, or its ops run ended. Null while the watch is
  // open. Only the end of an ops run sets it from a run status. A new question of a run of the watch sets it back
  // to null.
  doneAt: Timestamp.nullable(),
  // The pull request of the watch, and the PR that a handoff, merge or answer run works on. Null until the watch
  // has a PR.
  prUrl: z.string().url().nullable(),
  // When the watch got its PR. Null while the watch has no PR.
  prOpenedAt: Timestamp.nullable(),
  // When the PR of the watch merged. Null until the runner sees the merge. A new PR sets it back to null.
  prMergedAt: Timestamp.nullable(),
  // When the merge of the PR marked the watch done. The merge marks a watch done only once: a reopen keeps
  // this time, so a watch that the user reopens stays open. A new PR sets it back to null.
  mergeDoneAt: Timestamp.nullable(),
  // The last verdict of the merge rule on the open PR of the watch (ADR 0021), and the PR head that it read.
  // The merge check of the runner writes it, only when the verdict changes. at: when the verdict last changed, not
  // the time of the last check. Null until the first check. A new PR sets it back to null.
  mergeVerdict: z
    .object({ decision: MergeDecision, reasons: z.array(z.string()), headSha: Sha, at: Timestamp })
    .nullable(),
  // Who started the watch. Null for a watch from before the store recorded it.
  startedBy: Actor.nullable(),
  // overseer when the overseer sent the start (WRITER_HEADERS). Null for each other start.
  startedVia: Via.default(null),
  // True: each handoff run of the watch gets the shape shots and full, each with the reason user, and the runner
  // does not call Jev (ADR 0031). POST /watches/:id/full-handoff sets it. False for a watch from before the flag.
  fullHandoff: z.boolean(),
  // True for the watch of the test PR of the release checks (ADR 0027): POST /watches with stopFirstRun, or
  // POST /watches/:id/pr with testPr, sets it. Nothing clears it. False when the body has none, for example from an
  // older api.
  testPr: z.boolean().default(false),
});

// --- Usage -------------------------------------------------------------------

// The token usage and the estimated cost of the Agent SDK queries of the runs. The store keeps each row with no
// retention limit, not in activity.

// The query of the runner that gave the usage: a turn of a run, a search of the web, an ops query, or a summary title
// of a chat.
export const UsageSource = z.enum(["turn", "search", "ops", "title"]);
// The price table of costUsd, from the SDK. list: the list prices of Claude Code. managed: the rates of the managed
// settings of the organization. unknown: no price matched the model, so costUsd is a guess.
export const CostBasis = z.enum(["list", "managed", "unknown"]);

// The bound of each token field of one stored row: the api clamps the row to it. A sum of up to 900,000 rows stays
// below 2^53, so a read of the totals gives an exact integer, and UsageTotals parses it.
export const MAX_USAGE_TOKENS = 1e10;
// The bound of costUsd of one model of a body.
export const MAX_USAGE_COST_USD = 1e6;

// A token field of a body: a total of the session, so a long session can go above MAX_USAGE_TOKENS.
const tokens = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ModelUsage = z.object({
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadInputTokens: tokens,
  cacheCreationInputTokens: tokens,
  // An estimate. costBasis gives the price table.
  costUsd: z.number().min(0).max(MAX_USAGE_COST_USD),
  costBasis: CostBasis,
});

// The body of POST /runs/:id/usage: the modelUsage of the SDK result of one query, by model ID. The SDK adds up the
// modelUsage of all the turns of a session, so the body carries the totals of the session, and the api stores the
// difference to the newest body of the session that is not late, in the order of at. A field below that body, or a
// model of that body that is not in the body, is a reset: the api stores the body as is. A body with an at before that
// body, or with the same at and a reset, is late: it adds a query and no tokens. key: the runner makes it for each
// query, so a retry of the same query adds no row. sessionId: the SDK session of the query. The api clamps each token
// field of a stored row to MAX_USAGE_TOKENS, and keeps the session totals of the body as they are.
export const CreateUsage = z.object({
  key: Id,
  sessionId: Id,
  source: UsageSource,
  models: z.record(z.string().min(1), ModelUsage).refine((m) => Object.keys(m).length > 0, "at least one model"),
  at: Timestamp,
});

// The sums of the usage rows. queries: the number of keys.
export const UsageTotals = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheCreationTokens: z.number().int(),
  costUsd: z.number(),
  queries: z.number().int(),
});

// A watch with a merged PR, and the usage of all the runs of the watch. GET /usage/prs: newest merge first.
export const UsagePr = z.object({
  watchId: Id,
  issue: IssueKey.nullable(),
  prUrl: z.string(),
  mergedAt: Timestamp,
  usage: UsageTotals,
});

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

// --- Runs --------------------------------------------------------------------

// The fixed ops actions (ADR 0017, ADR 0023). Each has one fixed command.
export const OpsAction = z.enum(["runner", "pull", "up", "release"]);
// The actions that an ops run can name as its follow-up. A pull names up or runner. A release runs its follow-up
// in its own run and names none (ADR 0023).
export const OpsFollowUp = OpsAction.extract(["runner", "up"]);

// The proof of a handoff run (ADR 0031). shots: the proof of /proof-pr. output: commands and their output only.
export const HandoffProof = z.enum(["shots", "output"]);
// The review of a handoff run (ADR 0031). skim: the main agent holds both seats and starts no subagent. light: one
// reviewer subagent, the fixes of the main agent and the verdicts of a new reviewer subagent. full: steps 1 to 3 of
// /handoff-pr.
export const HandoffReview = z.enum(["skim", "light", "full"]);
// Why an axis of the shape took its value: Jev was sure, Jev was not sure, no Jev answer, a full review path (rule 4,
// only for the review), the fullHandoff flag of the watch, a small branch (the size rule, only for the review), or a
// range after a merge run (the merge rule, only for the review, only with a range: skim). hold-path: a merge hold path,
// the rule 4 of before WT-845. Only a stored shape has it.
export const ShapeReason = z.enum(["jev", "jev-unsure", "no-jev", "review-path", "hold-path", "user", "size", "merge"]);
// The most paths that a shape records in reviewPaths.
export const REVIEW_PATHS_MAX = 20;
// The reasons that end the pick (ADR 0031, rules 1 and 2): both axes have the same one, and no Jev answer. A no-jev
// proof with the review reason merge or review-path does not end the pick: a read range of merges of the base.
const pickEnds: ReadonlySet<string> = new Set(["user", "no-jev"]);
// The threshold that the read gives each axis of a stored shape with a Jev answer and no threshold keys: the fixed
// threshold of the pick before WT-814.
const OLD_SHAPE_THRESHOLD = 0.8;
// The limit of the size rule that the read gives a stored shape with a Jev answer and no skimMaxLines key: the fixed
// limit of the pick before WT-834.
const OLD_SHAPE_SKIM_MAX_LINES = 50;
// The most commits and the most files that the range of a shape records.
export const REVIEW_RANGE_COMMITS_MAX = 50;
export const REVIEW_RANGE_FILES_MAX = 100;
// The changes after the newest closed review round (ADR 0031). from: the coversSha of the round. to: the head at the
// pick. commits: the commits from from to to with changes of their own (ownCommits of MergeInput), the newest first.
// A clean merge of the base has no changes of its own, so it is not in commits. files: the paths that the own changes
// of the commits change, sorted, at most REVIEW_RANGE_FILES_MAX. Null when the pick did not read them: a failed read,
// or no Jev token and a range with a commit that is not a merge of the base.
export const ReviewRange = z
  .object({
    from: Sha,
    to: Sha,
    commits: z.array(Sha).min(1).max(REVIEW_RANGE_COMMITS_MAX),
    files: z.array(z.string().min(1)).max(REVIEW_RANGE_FILES_MAX).nullable(),
  })
  .refine((range) => range.from !== range.to, { message: "a range has commits after from", path: ["to"] });
export type ReviewRange = z.infer<typeof ReviewRange>;
// The shape of a handoff run (ADR 0031). The safe side is shots and full. The refine accepts only a shape that the
// rules of the pick can give. It does not check the probabilities against the thresholds: HandoffShape does.
const ShapeFields = z
  .object({
    proof: HandoffProof,
    proofReason: ShapeReason,
    review: HandoffReview,
    reviewReason: ShapeReason,
    // The Jev model that answered, for example "jev-latest@1.14.0". Null when no Jev answer.
    model: z.string().min(1).nullable(),
    // The probability that output proof is enough. Null when no Jev answer.
    pOutput: z.number().min(0).max(1).nullable(),
    // The probability that light review is enough. Null when no Jev answer.
    pLight: z.number().min(0).max(1).nullable(),
    // The outputProofThreshold and the lightReviewThreshold of the settings of the team at the pick (ADR 0036).
    // Null when no Jev answer.
    outputThreshold: z.number().min(0).max(1).nullable(),
    lightThreshold: z.number().min(0).max(1).nullable(),
    // The skimMaxLines of the settings of the team at the pick: the limit of the size rule. Null when no Jev answer.
    skimMaxLines: z.number().int().min(0).nullable(),
    // The paths of the branch that matched the fullReviewPaths of the settings of the team at the pick (rule 4),
    // sorted, at most REVIEW_PATHS_MAX. [] when none matched. Null when no Jev answer, apart from a read range of merges
    // of the base.
    reviewPaths: z.array(z.string().min(1)).max(REVIEW_PATHS_MAX).nullable(),
    // The maxHandoffRounds of the settings of the team at the pick: the most review rounds after the first review. The
    // first message of the run gives it. Null only in a stored shape from before WT-921.
    maxRounds: z.number().int().min(0).nullable(),
    // The added and removed lines of the files that the pick read: of the files that match no testPaths glob of the
    // settings of the team at the pick, and of the files that match one. A binary file has no lines. Null when no
    // Jev answer, apart from a read range of merges of the base.
    codeLines: z.number().int().min(0).nullable(),
    testLines: z.number().int().min(0).nullable(),
    // The range of a handoff run after a closed review round (ADR 0031): the review and the pick read only the commits
    // of the range. No key: the review and the pick read the branch against its base.
    range: ReviewRange.optional(),
    // The HEAD at the pick of a skim of the size rule with no range: a claim compares it with HEAD (ADR 0031). No key
    // in the other shapes, and when the runner could not read HEAD.
    head: Sha.optional(),
  })
  .superRefine((shape, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const axes = [
      { key: "proof", value: shape.proof, reason: shape.proofReason, safe: "shots", cheap: "output" },
      { key: "review", value: shape.review, reason: shape.reviewReason, safe: "full", cheap: "light" },
    ] as const;
    const jevKeys = ["model", "pOutput", "pLight", "outputThreshold", "lightThreshold", "skimMaxLines"] as const;
    // The reasons of the review axis only.
    for (const reason of ["hold-path", "review-path", "size", "merge"] as const) {
      if (shape.proofReason === reason) fail("proofReason", `${reason} applies only to the review`);
    }
    if (shape.reviewReason === "hold-path" && shape.review !== "full") fail("review", "hold-path gives the full review");
    if (shape.reviewReason === "review-path" && shape.review !== "full") fail("review", "review-path gives the full review");
    // The size rule and the merge rule: only they give skim. The size rule only with output proof, the merge rule only
    // with a range, and with either proof.
    if (shape.reviewReason === "size" && shape.review !== "skim") fail("review", "size gives the skim review");
    if (shape.reviewReason === "merge" && shape.review !== "skim") fail("review", "merge gives the skim review");
    if (shape.reviewReason === "merge" && shape.range === undefined) fail("range", "merge applies only to a shape with a range");
    if (shape.review === "skim" && shape.reviewReason !== "size" && shape.reviewReason !== "merge") {
      fail("reviewReason", "only size and merge give the skim review");
    }
    if (shape.reviewReason === "size" && shape.proof !== "output") fail("proof", "the skim review of the size rule has output proof");
    if (shape.proofReason === "no-jev" && (shape.reviewReason === "merge" || shape.reviewReason === "review-path")) {
      // A range of merges of the base that the pick read, and no Jev answer: rule 2 gives the proof, rule 4 or the merge
      // rule the review. The shape has the review paths and the line counts of the read of the range, and no Jev keys.
      if (shape.proof !== "shots") fail("proof", "no-jev gives the safe value");
      for (const key of jevKeys) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no Jev model, no probabilities, no thresholds and no size limit");
      }
      for (const key of ["reviewPaths", "codeLines", "testLines"] as const) {
        if (shape[key] === null) fail(key, "a shape with a read of the range has the review paths and the line counts");
      }
      if (!shape.range?.files) fail("range", "no-jev with merge or review-path needs a range that the pick read");
      return;
    }
    if (pickEnds.has(shape.proofReason) || pickEnds.has(shape.reviewReason)) {
      // Rules 1 and 2: the pick ends with the safe value of each axis, the same reason on both, and no Jev answer.
      if (shape.proofReason !== shape.reviewReason) fail("reviewReason", "user and no-jev apply to both axes");
      for (const axis of axes) if (axis.value !== axis.safe) fail(axis.key, "user and no-jev give the safe value");
      for (const key of jevKeys) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no Jev model, no probabilities, no thresholds and no size limit");
      }
      if (shape.reviewPaths !== null) fail("reviewPaths", "a shape with no Jev answer has no review paths");
      for (const key of ["codeLines", "testLines"] as const) {
        if (shape[key] !== null) fail(key, "a shape with no Jev answer has no line counts");
      }
      // The fullHandoff flag of the watch reviews the whole branch.
      if (shape.proofReason === "user" && shape.range !== undefined) fail("range", "the user override reviews the whole branch");
      return;
    }
    // Rules 3 and 4: Jev answered.
    for (const key of jevKeys) {
      if (shape[key] === null) fail(key, "a shape with a Jev answer has the Jev model, the probabilities, the thresholds and the size limit");
    }
    for (const axis of axes) {
      if (axis.reason === "jev" && axis.value !== axis.cheap) fail(axis.key, "jev gives the cheap value");
      if (axis.reason === "jev-unsure" && axis.value !== axis.safe) fail(axis.key, "jev-unsure gives the safe value");
    }
  });
// The shape that the runner writes. Rule 3 also: jev needs a probability at or above the threshold of its axis, and
// jev-unsure a probability below it. Rule 4: with a Jev answer, reviewPaths is a sorted list with no repeats, and
// review-path is the review reason exactly when the list is not empty, also with a read of a range and no Jev answer.
// With a Jev answer, codeLines and testLines are not null. hold-path is only for a stored shape.
export const HandoffShape = ShapeFields.superRefine((shape, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (shape.maxRounds === null) fail("maxRounds", "the runner records the round cap of the settings in the shape");
  if (shape.head !== undefined && (shape.reviewReason !== "size" || shape.range !== undefined)) {
    fail("head", "only a skim of the size rule with no range has the head of the pick");
  }
  for (const key of ["proofReason", "reviewReason"] as const) {
    if (shape[key] === "hold-path") fail(key, "hold-path is only for a stored shape: rule 4 gives review-path");
  }
  if (shape.model !== null || shape.reviewPaths !== null) {
    const paths = shape.reviewPaths;
    if (paths === null) fail("reviewPaths", "a shape with a Jev answer has the review paths");
    else {
      if (paths.some((path, i) => i > 0 && paths[i - 1]! >= path)) fail("reviewPaths", "the review paths are sorted, with no repeats");
      if ((shape.reviewReason === "review-path") !== (paths.length > 0)) {
        fail("reviewReason", "review-path is the review reason exactly when a path matched");
      }
    }
    for (const key of ["codeLines", "testLines"] as const) {
      if (shape[key] === null) fail(key, "a shape with a Jev answer has the line counts");
    }
  }
  const axes = [
    { key: "proof", reason: shape.proofReason, p: shape.pOutput, threshold: shape.outputThreshold },
    { key: "review", reason: shape.reviewReason, p: shape.pLight, threshold: shape.lightThreshold },
  ] as const;
  for (const { key, reason, p, threshold } of axes) {
    if (p === null || threshold === null) continue;
    if (reason === "jev" && p < threshold) ctx.addIssue({ code: "custom", path: [key], message: "jev needs a probability at or above the threshold" });
    if (reason === "jev-unsure" && p >= threshold) ctx.addIssue({ code: "custom", path: [key], message: "jev-unsure needs a probability below the threshold" });
  }
});
// The shape of a stored run. A shape from before the thresholds or the size limit has no key for them: the read gives
// OLD_SHAPE_THRESHOLD and OLD_SHAPE_SKIM_MAX_LINES with a Jev answer, and null with none. A shape from before WT-845
// has no reviewPaths key, a shape from before WT-916 has no codeLines and no testLines key, and a shape from before
// WT-921 has no maxRounds key: the read gives null. The read does not check rules 3 and 4, so that a stored shape does
// not make its run unreadable. A write uses HandoffShape.
export const StoredHandoffShape = z.preprocess((value) => {
  if (typeof value !== "object" || value === null) return value;
  const shape = value as Record<string, unknown>;
  const noJev = pickEnds.has(String(shape.proofReason)) || pickEnds.has(String(shape.reviewReason));
  const old = noJev ? null : OLD_SHAPE_THRESHOLD;
  return { outputThreshold: old, lightThreshold: old, skimMaxLines: noJev ? null : OLD_SHAPE_SKIM_MAX_LINES, reviewPaths: null, codeLines: null, testLines: null, maxRounds: null, ...shape };
}, ShapeFields);

// What the review and the proof of a handoff run found (ADR 0031), for the calibration of the thresholds. The round of
// the run holds the findings of the reviewer's seat; this record holds only the counts that the round does not have.
// The refine checks only the counts. The PATCH checks the nulls against the shape of the run.
const OutcomeFields = z.object({
  // A full review: the blockers of step 1 after the merge of the reports. Null in a light or a skim review.
  sliceBlocking: z.number().int().min(0).nullable(),
  // A full review: the other findings of step 1 after the merge of the reports. Null in a light or a skim review.
  sliceNonBlocking: z.number().int().min(0).nullable(),
  // The new blockers that the re-grills of steps 3 to 6 found in the fixes, the sum of each pass.
  regrillBlocking: z.number().int().min(0),
  // The defects that the proof of step 5 showed.
  proofDefects: z.number().int().min(0),
  // Of proofDefects, the ones that only a screenshot or a video showed. Null when the proof took no shot.
  shotOnlyDefects: z.number().int().min(0).nullable(),
  // The review rounds that the run did after its first review: each fix of open blockers and re-grill of the fixes.
  // The maxRounds of the shape caps it, plus the rounds that the user added at the cap.
  rounds: z.number().int().min(0),
});
const shotsInProof = <T extends { shotOnlyDefects: number | null; proofDefects: number }>(o: T) =>
  o.shotOnlyDefects === null || o.shotOnlyDefects <= o.proofDefects;
const SHOTS_IN_PROOF = { message: "shotOnlyDefects is a part of proofDefects", path: ["shotOnlyDefects"] };
export const HandoffOutcome = OutcomeFields.refine(shotsInProof, SHOTS_IN_PROOF);
// The outcome of a stored run. An outcome from before WT-921 has no rounds key: the read gives null. A write uses
// HandoffOutcome.
export const StoredHandoffOutcome = z.preprocess(
  (value) => (typeof value === "object" && value !== null ? { rounds: null, ...value } : value),
  OutcomeFields.extend({ rounds: OutcomeFields.shape.rounds.nullable() }).refine(shotsInProof, SHOTS_IN_PROOF),
);

// A run is one agent conversation inside a watch, from the claim to its end, and each resume after it.
// The web app creates it. The runner claims it, starts the agent and reports back on the run.
// handoff: the steps of the shape that the runner picks, on the PR of the watch, which must be the open PR of the
// branch of the issue (ADR 0009, ADR 0031).
// merge: merges the base into the PR of the watch, and pushes it (ADR 0013).
// answer: /answer-pr on the PR of the watch, as a handoff run. It saves the draft replies as a reply round, and
// pushes and posts nothing (ADR 0025).
// chat: a session that a person leads in the primary checkout of the runner (ADR 0011), in a chat (ADR 0038). Only
// POST /chats and a message of a chat make it. A chat has no issue (ADR 0037).
// ops: one of the fixed ops actions, in a new watch without an issue (ADR 0017). Only POST /ops makes it, and
// only the supervisor claims it and its wakeups.
// check: does the release checks of a live release, in a new watch without an issue (ADR 0024). Only the api makes
// it, when a release that brings the PR of a waiting check, or that starts after
// its merge, becomes done. It only reads.
export const RunKind = z.enum(["scoping", "dev", "review", "handoff", "merge", "answer", "chat", "ops", "check"]);
// The reasoning effort of a run: the effort option of query() in the Agent SDK. The runModels of the team settings
// give it for each kind.
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
// The kinds that the web app, the CLI and the runner start in a watch. Not ops and not check: only the api makes
// them. Not chat: a chat starts at POST /chats (ADR 0038).
export const StartKind = z.enum(["scoping", "dev", "handoff", "merge", "answer"]);
// The kinds of run that the runner starts in the worktree of the issue, other than an answer run. A queued or
// claimed run of these kinds gets the worktree before its agent starts.
export const WORKTREE_RUN_KINDS: readonly (RunKind | null)[] = ["dev", "handoff", "merge"];

// waiting: the agent asked a question and waits for the answer.
// interrupted: the runner stopped before the turn ended, a Claude usage limit stopped it, or the agent stopped it
// for a drain. A runner-restarted, usage-limit or drained wakeup resumes the run.
export const RunStatus = z.enum(["queued", "running", "waiting", "interrupted", "done", "failed"]);

// An issue of open work that holds a queued dev run, and the paths of the Paths: line of the run that its files
// overlap.
export const HeldByPaths = z.object({ issue: IssueKey, paths: z.array(z.string().min(1)).min(1) });

// A service of a compose stack, as docker compose ps gives it.
export const RunStackService = z.object({
  // The compose service name (the Service field of docker compose ps), not the container name.
  name: z.string().min(1),
  // For example running or exited.
  state: z.string().min(1),
  // For example healthy or starting. Null when the service has no healthcheck.
  health: z.string().min(1).nullable(),
});

// The last report of the compose stack of the worktree of a run (ADR 0010). The runner sends it. The api
// stores one for each run.
export const RunStack = z.object({
  // COMPOSE_PROJECT_NAME of the worktree. Shown only. Nothing addresses a stack by it.
  project: z.string().min(1),
  // Null when the runner could not read the stack. Empty when the project has no container.
  services: z.array(RunStackService).nullable(),
  // The pid of a runner that runs in the worktree (the process of its .data/runner.pid is alive and started at or before the mtime of the file), or null.
  worktreeRunnerPid: z.number().int().positive().max(INT4_MAX).nullable(),
  // Why the runner could not read the stack. Null when services is not null.
  error: z.string().min(1).max(500).nullable(),
  // Set by the api when it stores the report.
  reportedAt: Timestamp,
});

// The body of PUT /runs/:id/stack. Strict: a field that the schema does not have, for example an action,
// gives 400.
export const PutRunStack = RunStack.omit({ reportedAt: true })
  .extend({ services: z.array(RunStackService.strict()).nullable() })
  .strict()
  .refine((r) => (r.services === null) !== (r.error === null), {
    message: "give services or error, not both",
    path: ["error"],
  });

// What the first save of a Linear document in a run did: created a new document, or updated a document that existed.
export const RunDocumentAction = z.enum(["created", "updated"]);

// A Linear document that a run created or updated. One row for each run and document.
export const RunDocument = z.object({
  runId: Id,
  watchId: Id,
  issue: IssueKey,
  // The Linear id of the document.
  documentId: Id,
  url: HttpUrl,
  title: z.string(),
  // The action of the first save. A later save does not change it.
  action: RunDocumentAction,
  createdAt: Timestamp,
  // The time of the last save.
  updatedAt: Timestamp,
});

// The body of PUT /runs/:runId/documents/:documentId: the document as Linear returned it. The API does not read Linear.
export const PutRunDocument = z.object({
  issue: IssueKey,
  url: HttpUrl,
  title: z.string().trim().min(1),
  action: RunDocumentAction,
});

// The status and the error of a done, failed or waiting run before a chat turn on it.
export const ChatBefore = z.object({ status: z.enum(["done", "failed", "waiting"]), error: z.string().nullable() });

// The name of a bundle of instructions (ADR 0034). See Bundle.
export const BundleName = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lower-case words with - between them, for example wt");

// The reasons of the hand_back of a handoff run (ADR 0039): the spec does not cover the work of the PR, or the fixes of
// the grill are too much for one PR. The hand_back of a dev run has none.
export const HandBackReason = z.enum(["underscoped", "too-big"]);

// What a run said at its hand_back to Scoping. reason: null for a dev run.
export const HandBack = z.object({ reason: HandBackReason.nullable(), gap: z.string().min(1) });

export const Run = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  // The issue of the watch. Null in a watch without an issue.
  issue: IssueKey.nullable(),
  // Null: a run from before watches. The runner picks the kind from the Linear status of the issue.
  kind: RunKind.nullable(),
  // The first user message of the run. Empty: the run starts from the issue only.
  prompt: z.string(),
  status: RunStatus,
  worktree: z.string().nullable(),
  branch: z.string().nullable(),
  // The PR that open_pr of the run opened. Null for a run that opened none. The watch holds the PR that the
  // pages show and that a handoff, merge or answer run works on.
  prUrl: z.string().url().nullable(),
  // In a merge run: the commit of origin/<base> that the agent merges. The runner sets it when it queues
  // the run, and again when the run starts.
  baseSha: Sha.nullable(),
  // In a dev run: the branch on origin that its worktree started from, and that its PR goes into. The branch of
  // its blocker for a stacked run. Null: the base of the runner (main).
  base: z.string().nullable(),
  error: z.string().nullable(),
  // The status and the error of the run before a chat turn on it. The change to running of the chat turn sets
  // it, so a stop, a crash, a usage limit or a drain in that turn keeps it. A restart, usage-limit or drained turn
  // sends it again and ends as the chat turn would have ended. A review turn on a waiting run sets the waiting
  // status, so its restart, usage-limit or drained turn also leaves the run waiting. Null for the other turns.
  chatBefore: ChatBefore.nullable(),
  // The Agent SDK session ID. Known after the first message of the agent.
  sdkSessionId: z.string().nullable(),
  // The directory that the session of the run runs in: the worktree, or the primary checkout of the
  // runner for a run with no worktree (scoping, check, chat). The runner sets it at the start of each
  // turn, with the sdkSessionId. Null before the first turn.
  cwd: z.string().min(1).nullable(),
  // Null until the runner starts the agent.
  lastHeartbeatAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  // The time of the last change of status. A new run has its createdAt, and a run from before the field its
  // updatedAt. A write that keeps the status does not change it. A chat turn that ends in the status of chatBefore
  // sets it back to the time before the turn.
  statusAt: Timestamp,
  // When the runner claimed the run.
  claimedAt: Timestamp.nullable(),
  // The last stack report of the run. Null: no report yet, or the run is not the newest run of its worktree (over
  // all watches and chats, the highest createdAt, then seq). The runner reports only to the newest run (ADR 0010).
  stack: RunStack.nullable(),
  // The action of an ops run. Null for the other kinds.
  opsAction: OpsAction.nullable(),
  // The report of an ops run: the summary of op_finish. Null until the run ends, and for the other kinds.
  summary: z.string().nullable(),
  // The action that the ops run names as the next step, for example up after a pull that changes the lockfile.
  // The user presses its button: an ops run does not start another action (ADR 0017). Null for no next step.
  opsFollowUp: OpsFollowUp.nullable(),
  // The open blockers that hold a queued dev run. Empty when the run is not held. The claim skips a held run.
  heldBy: z.array(IssueKey),
  // The open work of the team that changes the paths of the Paths: line of the issue of a queued dev run: each issue
  // and the paths of the line that its files overlap. Empty when the run is not held for an overlap. The claim skips a
  // run with a non-empty heldByPaths that is not forced, as it skips a run with a non-empty heldBy.
  heldByPaths: z.array(HeldByPaths),
  // The active check run that a queued check run waits for: a check run other than this run that is running,
  // waiting or interrupted. The claim skips the queued check run until that run ends (ADR 0027). Computed on read.
  // release: the release that started the active check run, null when no check of the run names one. Null for each
  // other run.
  waitsForCheck: z
    .object({ runId: Id, watchId: Id, release: z.object({ id: Id, sha: Sha.nullable() }).nullable() })
    .nullable(),
  // True only for the dev run that Dev on a sighting starts (POST /sightings/:id/decision, action dev).
  // The runner then accepts the live status in SIGHTING_DEV_STATUSES also. False for each other run.
  fromSighting: z.boolean(),
  // When the user or the overseer stopped the run (POST /runs/:id/stop) or canceled it (POST /runs/:id/cancel), or the
  // api stopped it (the issue left its team, or the start of the watch of the test PR with stopFirstRun). A stopped run
  // is failed, and no later write makes it active again. Null: no one stopped the run. A canceled run has the error
  // CANCELED_BY_USER or CANCELED_BY_OVERSEER (isCanceled).
  stoppedAt: Timestamp.nullable(),
  // The bundle version that the turn of the run loaded (ADR 0034). The claim sets it null. The runner sets it
  // with the change to running of a turn, or alone on the running run of its turn after a claim. Null: the turn
  // loaded no bundle.
  bundleVersionId: Id.nullable(),
  // The bundle and the number of bundleVersionId, for the watch page. Null when bundleVersionId is null.
  bundleVersion: z.object({ bundle: BundleName, number: z.number().int().min(1) }).nullable(),
  // The version of the runner settings of the team that the turn of the run loaded (ADR 0036): it gives the model and
  // the effort of the turn. The claim sets it null. The runner sets it as it sets bundleVersionId. Null: the turn
  // loaded no settings version, so it used the defaults of its team, no turn recorded one, or the delete of its team
  // removed the version (ADR 0036).
  settingsVersionId: Id.nullable(),
  // The team and the number of settingsVersionId, for the run card. Null when settingsVersionId is null.
  settingsVersion: z.object({ team: Team, number: z.number().int().min(1) }).nullable(),
  // The shape of a handoff run (ADR 0031). Null for a run that is not a handoff run, and null until the runner
  // picks the shape.
  handoffShape: StoredHandoffShape.nullable(),
  // What the review and the proof of a handoff run found (ADR 0031). Null for a run that is not a handoff run, and
  // null until the main agent records it in step 6.
  handoffOutcome: StoredHandoffOutcome.nullable(),
  // True after the handoff run handed its issue back to Scoping (ADR 0039). False for each other run.
  handedBack: z.boolean(),
  // The reason and the gap of the hand_back of the run. Null when the run did not hand back, and for a run from before
  // the column.
  handBack: HandBack.nullable(),
  // The sums of the usage rows of the run. Null: the run has no usage row.
  usage: UsageTotals.nullable(),
  // When the user pressed Start now on the queued run (POST /runs/:id/start-now). A forced run takes a free slot of
  // max_runs, else the one forced slot of the runner. The force holds for each turn of the run, and the end of the run
  // (done or failed) clears it. Null: the run is not forced.
  forcedAt: Timestamp.nullable(),
  // The HEAD of the worktree at the start of the open exchange (Exchange). Null with no open exchange, or with no
  // worktree. A runner that resumes a cut turn reads it, so the commits of the exchange start at its start.
  exchangeHead: Sha.nullable(),
});

// The query of GET /runs. team: only the runs of the watches of the team. Without it: the runs of all the teams.
export const RunListQuery = z.object({ issue: IssueKey.optional(), status: RunStatus.optional(), team: Team.optional() });

export const CreateRun = z
  .object({
    watchId: Id,
    kind: StartKind,
    prompt: z.string().default(""),
    // The commit of origin/<base> when the runner queued the merge run. Only a merge run has it.
    baseSha: Sha.nullable().default(null),
  })
  .refine((r) => r.baseSha === null || r.kind === "merge", {
    message: "only a merge run has a base commit",
    path: ["baseSha"],
  });

// The message of a branch that is not a git branch name.
export const BRANCH_NAME_MESSAGE = "a git branch name: no leading - or /, no space, control character, .., @{, //, ~^:?*[\\, no part that starts with . or ends with .lock, and no . or / at the end";

// True for a git branch name, a subset of the rules of git check-ref-format --branch. The runner passes the branch to
// git as an argument, so a name that starts with "-" is not a name.
export const isBranchName = (name: string) =>
  name.length > 0 &&
  name !== "@" &&
  !/^[-/]|[/.]$|\.\.|@\{|\/\/|[\x00-\x20\x7f~^:?*[\\]/.test(name) &&
  name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

// Starts a watch and its first run. Without kind, the first run is a scoping run. A watch needs an issue: a chat
// starts at POST /chats (ADR 0038). The schema takes a null issue, so that its 400 names the chat.
export const CreateWatch = z
  .object({
    prompt: z.string().default(""),
    issue: IssueKey.nullable().default(null),
    kind: StartKind.optional(),
    // Who starts the watch. Without it: the user. The overseer is not a value: the headers name it (ADR 0040).
    startedBy: Actor.exclude(["overseer"]).default("user"),
    // The team of the watch when the store has no row of the issue. With a row: the team of the row, and another team
    // gives 400. A team other than WT with no runner report gives 400.
    team: Team.optional(),
    // The branch of the first run. A handoff, a merge or an answer run of the watch then works on the open PR of this
    // branch, not of the branch of the issue.
    branch: z.string().trim().min(1).refine(isBranchName, { message: BRANCH_NAME_MESSAGE }).optional(),
    // True: the API stops the first run in the same write, so that the watch is open with no active run. Only with
    // branch: the stopped run holds the branch of the watch.
    stopFirstRun: z.boolean().optional(),
  })
  .refine((w) => !w.stopFirstRun || w.branch !== undefined, {
    message: "only a watch with a branch stops its first run",
    path: ["stopFirstRun"],
  })
  .refine((w) => w.issue !== null, { message: START_A_CHAT, path: ["issue"] })
  .transform((w) => ({ ...w, issue: w.issue!, kind: w.kind ?? "scoping" }) satisfies { issue: string; kind: StartKind });

// The body of POST /watches/:id/runs: a new run in the watch. The prompt is the first user message of the run.
export const StartWatchRun = z.object({
  kind: StartKind,
  prompt: z.string().default(""),
});

// The Linear status in which an issue has passed scoping: it has its spec. The publish of a draft moves the
// issue to it, and the runner starts a dev run on it. DEV_STATUSES holds it.
export const SCOPED_STATUS = "Todo";

// The Linear statuses in which a dev run can start: the issue has passed scoping, or an earlier dev run started on it.
export const DEV_STATUSES: readonly string[] = [SCOPED_STATUS, "In Progress"];

// The Linear statuses of an issue that waits for work. A new issue in one of them becomes a sighting (ADR 0003).
export const WAITING_STATUSES: readonly string[] = ["Backlog", "Scoping", SCOPED_STATUS];

// The statuses of a sighting on which Dev starts a dev run. An issue leaves Scoping only with a spec (ADR 0003).
export const SIGHTING_DEV_STATUSES: readonly string[] = ["Backlog", SCOPED_STATUS];

// The body of POST /watches/:id/pr: the pull request of the watch. It replaces the PR that the watch had.
// Only a GitHub pull request URL: the runner compares PRs by their /pull/<n> part, and the open PR of a branch
// also by the current name of its repo on GitHub. Any other URL makes each handoff, merge and answer run fail.
// The number <n> has no leading zero.
// openedAt is the time that the PR opened on GitHub. With no openedAt, the API writes the time of the call.
// expectedPrUrl is a precondition: the API writes only when the stored PR URL is exactly this URL, in the same
// statement as the write. Else it writes nothing and gives the stored watch. Null means that the watch has no PR.
export const GitHubPrUrl = z.string().regex(/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/pull\/[1-9]\d*$/, "not a GitHub pull request URL");
export const SetWatchPr = z.object({
  prUrl: GitHubPrUrl,
  openedAt: Timestamp.optional(),
  expectedPrUrl: GitHubPrUrl.nullable().optional(),
  // true: the PR is the test PR of the release checks (ADR 0027), and the watch gets testPr. Absent: testPr does not
  // change.
  testPr: z.literal(true).optional(),
});

// The body of POST /watches/:id/full-handoff: sets or clears the fullHandoff flag of the watch.
export const SetFullHandoff = z.object({ fullHandoff: z.boolean() });

// True when the two URLs name the same PR. The branch is in one repo, so the number names its PR: a rename
// or a move of the repo changes the URL that gh gives, not the number.
// A URL with no PR number names no PR but itself.
export function samePr(a: string, b: string): boolean {
  const number = (url: string) => /\/pull\/(\d+)/.exec(url)?.[1];
  return a === b || (number(a) !== undefined && number(a) === number(b));
}

// The 409 errors of Mark done for the waits that the watch shows in messageWaits and answerWaits.
export const DONE_WAITS = {
  messageWaits: "a message waits for the agent",
  answerWaits: "an answer waits for its run",
} as const;

export const WatchWithRuns = Watch.extend({
  // Oldest first.
  runs: z.array(Run),
  // The issue lists of the agent. Oldest first. No route adds a list to a watch: each list is from before ADR 0038.
  suggestions: z.array(Suggestion),
  // True while a user message waits for the agent: no agent read it yet. Mark done waits for the reply. After the
  // PR merged, only a message that a wakeup still gives to the agent counts: no run reads a message given back.
  messageWaits: z.boolean(),
  // True while an answer to a question or to the findings of a review waits for its run: the runner did not
  // give it to the agent yet. A disputed verdict on an answer of the run also counts as an answer. Mark done waits
  // for the run to read the answer.
  answerWaits: z.boolean(),
  // True when the latest run ended before its agent started (it has no Agent SDK session ID), or the user
  // stopped it. No agent reads a new message now. The next run reads it when its agent has a session.
  latestRunUnstarted: z.boolean(),
  // The waiting scoping run that waits only for the publish of its draft, for example a run whose agent saved no
  // spec. It does not block Mark done, and Mark done ends it done. Null when the watch has no such run.
  draftWaitRunId: z.string().nullable(),
  // The Linear status of the issue of the watch. Null when the watch has no issue, or the store has no row for it.
  issueStatus: z.string().nullable(),
  // The searches of the web of the runs of the watch. Oldest first.
  searches: z.array(Search),
  // The sums of the usage rows of all the runs of the watch. Null: no run of the watch has a usage row.
  usage: UsageTotals.nullable(),
});

export const StartedWatch = z.object({ watch: Watch, run: Run });

// --- Digest ------------------------------------------------------------------

// GET /watches/:id/digest: the facts of the earlier runs of a watch, for the first message of a new run (WT-948). No
// transcripts, no tool output, no subagent reports and no review findings.
export const DigestQuery = z.object({
  // Only the items of the runs of the watch created before this run. 404 when the run is not in the watch.
  before: Id,
});

export const DigestRun = z.object({ id: Id, kind: RunKind.nullable() });

// Each item has its run and head: the newest commit of the exchanges of the watch that ended at or before at. Null
// when no such exchange has commits.
const digestItem = { at: Timestamp, run: DigestRun, head: Sha.nullable() };

export const DigestItem = z.discriminatedUnion("kind", [
  // A question that the user or the overseer answered. option: the label of the picked option, null for a text answer.
  z.object({ kind: z.literal("answer"), ...digestItem, question: z.string(), option: z.string().nullable(), text: z.string().nullable(), answeredBy: z.string(), via: Via }),
  // A record_decision of the agent: pick is the label of the option, reason is the text of the answer.
  z.object({ kind: z.literal("decision"), ...digestItem, question: z.string(), pick: z.string(), reason: z.string() }),
  // A user message of the watch that is not withdrawn. run: the newest run created before it, else null. writer:
  // overseer when the overseer sent it.
  z.object({ kind: z.literal("message"), ...digestItem, run: DigestRun.nullable(), text: z.string(), writer: z.enum(["user", "overseer"]) }),
  // An earlier run that ended done or failed. text: its last message of the main agent (no subagent, no note), else null.
  z.object({ kind: z.literal("run-end"), ...digestItem, status: z.enum(["done", "failed"]), text: z.string().nullable() }),
  // An earlier run with a hand_back (Run.handBack).
  z.object({ kind: z.literal("hand-back"), ...digestItem, reason: HandBackReason.nullable(), gap: z.string() }),
]);

// Oldest first, by at.
export const Digest = z.object({ items: z.array(DigestItem) });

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

// --- Issues ----------------------------------------------------------------

// The team of a route that keeps one state for each team (ADR 0033). The query must have it: a runner of a second
// team must not act as WT.
export const TeamQuery = z.object({ team: Team });

// --- Team tokens -----------------------------------------------------------

// A team token acts only for its team (docs/team-tokens.md). Only the global token makes and revokes them. The token
// carries only the team: the runner reads the repo from the origin of the checkout that it starts in.
export const TeamTokenRepo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
export const TeamTokenCreate = z.object({ team: Team });
export const TeamToken = z.object({
  id: z.uuid(),
  team: Team,
  // The repo of a token from before the team-only tokens. Null for a token of the team only.
  repo: z.string().nullable(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
// The answer of POST /team-tokens: the only answer with the token.
export const TeamTokenCreated = TeamToken.extend({ token: z.string() });
// The team of the token of the request. Null for the global token, or for no token.
export const TokenSelf = z.object({ team: Team.nullable() });
// The payload of a team token: its team, which a runner reads with no call. A token from before the team-only tokens
// also has a repo: the runner ignores it.
export const TeamTokenPayload = z.object({ v: z.literal(1), team: Team, repo: TeamTokenRepo.optional() });

// --- Teams -------------------------------------------------------------------

// The answer of DELETE /teams/:team: the team, and the count of each kind of row that the delete revoked or removed.
export const TeamDeleted = z.object({
  team: Team,
  revokedTokens: z.number().int().nonnegative(),
  issues: z.number().int().nonnegative(),
  sightings: z.number().int().nonnegative(),
  settingsVersions: z.number().int().nonnegative(),
});

export const IssuePr = z.object({ url: z.string().url(), title: z.string() });

// An issue that blocks another one: the "blocks" relation of Linear. The blocker can be in a team that
// Watch Tower does not store, so the relation keeps its key, its status and its closedAt.
export const IssueBlocker = z.object({
  key: BlockerKey,
  // The title of the blocker, from the synced issues. Null when the store has no row for the blocker.
  title: z.string().nullable().default(null),
  // The name of the workflow state of the blocker, for example "In Progress".
  status: z.string(),
  // When the blocker was completed or canceled.
  closedAt: Timestamp.nullable(),
});

// A copy of a Linear issue. Linear stays the source of truth.
export const Issue = z.object({
  key: IssueKey,
  team: Team,
  title: z.string(),
  // The name of the workflow state, for example "Todo".
  status: z.string(),
  parent: IssueKey.nullable(),
  labels: z.array(z.string()),
  description: z.string(),
  // The GitHub PR links of the issue.
  prs: z.array(IssuePr),
  // When the issue was completed or canceled.
  closedAt: Timestamp.nullable(),
  // The updatedAt of the issue in Linear.
  updatedAt: Timestamp,
  // When the API last wrote the row.
  syncedAt: Timestamp,
  // The issues that block the issue, sorted by key: the team, then the number.
  blockers: z.array(IssueBlocker),
});

// A comma list of IssueKey, for example "WT-1,WT-2". Parsed as the status of ExtractionListQuery.
const IssueKeyList = z
  .string()
  .transform((value) => value.split(","))
  .pipe(z.array(IssueKey).min(1));

// GET /issues. status and keys both apply. keys: only the rows of these keys. A key without a row is not in the
// result. No filter gives all the rows.
export const IssueListQuery = z.object({ status: z.string().optional(), keys: IssueKeyList.optional() }).extend(TeamFilter.shape);

// GET /watches, newest first. issue and issues both apply. issues: only the watches of these issues, in any state.
// No filter gives all the watches.
export const WatchListQuery = z.object({ issue: IssueKey.optional(), issues: IssueKeyList.optional() }).extend(TeamFilter.shape);

// Only the key, the title and the team of a synced issue. The team is the team of the row, not the prefix of the key
// (an issue that moves to another team can keep its key).
export const IssueTitle = Issue.pick({ key: true, title: true, team: true });

// The Linear statuses of a closed issue. An issue in another status is closed when it has a closedAt: a team can
// name its own completed status, for example "Released".
export const CLOSED_STATUSES = ["Done", "Canceled", "Duplicate"];

export const isClosed = (issue: Pick<Issue, "status" | "closedAt">) =>
  issue.closedAt !== null || CLOSED_STATUSES.includes(issue.status);

// A time that the issue spent in one Linear status: the stateHistory of the issue in Linear. endedAt: null for the
// current status.
export const IssueStatusSpan = z.object({
  // The name of the Linear state, for example "In Progress". Null when Linear gives no state.
  status: z.string().min(1).nullable(),
  startedAt: Timestamp,
  endedAt: Timestamp.nullable(),
});

// The API sets syncedAt. The blockers come with SetIssueBlockers.
export const UpsertIssue = Issue.omit({ syncedAt: true, blockers: true }).extend({
  // The createdAt of the issue in Linear. The API does not store it.
  createdAt: Timestamp,
  // The keys the issue had before it moved to another team. The API deletes their rows and stores these keys: a done
  // watch on one of them stays done (ADR 0033).
  previousKeys: z.array(IssueKey).default([]),
  // True when the issue moved in from a team outside the sync of the runner. Linear keeps the createdAt of the
  // issue after the move, so the API decides sightable by the updatedAt, also when it stores a row of the previous
  // key (ADR 0033). The API does not store it.
  movedIn: z.boolean().default(false),
  // The status spans of the issue, oldest first. They replace the stored spans of the issue, also when the stored row
  // is newer. Absent: the stored spans stay.
  statusSpans: z.array(IssueStatusSpan).optional(),
});

export const UpsertIssues = z.array(UpsertIssue);

// The query of PUT /issues. fetchStartedAt: when the sync started to get all the issues from Linear. Each team has
// its own first sync. The first PUT /issues with an issue of a team sets the first sync of the team to the earlier of
// fetchStartedAt and the time of the PUT. With no fetchStartedAt, it sets it to the time of the PUT. rescope: the
// sync reads all the issues of a new scope of the team. A new issue with no stored row of a previous key is then not
// sightable: the issues that exist when the team starts to see them are not sightings (ADR 0002).
export const UpsertIssuesQuery = z.object({
  fetchStartedAt: Timestamp.optional(),
  rescope: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
});

// The keys of the issues that Linear deleted or moved out of the teams. The API deletes their rows, and the open watch
// of each key ends (ISSUE_LEFT_TEAM).
export const RemoveIssues = z.array(IssueKey);

// One "blocks" relation: blocker blocks issue.
// The sync sends no title: the API reads it from the synced issues.
export const IssueBlocking = z.object({ issue: IssueKey, blocker: IssueBlocker.omit({ title: true }) });

// The "blocks" relations. With a team, they replace the stored relations whose blocked issue is of the team. With
// no team, they replace all the stored relations. So a removed relation goes.
export const SetIssueBlockers = z.array(IssueBlocking);

// Where the sync continues: the highest stored updatedAt of the issues of the team, and the keys of those issues
// with that updatedAt. With no team, of all the issues. Null and no keys when no such issue is stored. noSpans: up to
// ISSUE_NO_SPANS_MAX keys of the stored issues of the team whose spans were never read, the newest update first.
// project: the Linear project of the last sync of the team with no error, as the sync resolved it. Null for the
// whole team, and before the first such sync. rescoping: a sync of a new scope started to remove or write issues, and no
// sync ended with no error after it. The store can then hold the issues of two scopes. An api from before it gives none.
// linearTeam: the key of the Linear team of the last sync of the team with no error. Null before the first such sync of
// a runner that sends it.
export const IssueCursor = z.object({
  at: Timestamp.nullable(),
  keys: z.array(IssueKey),
  noSpans: z.array(IssueKey),
  project: z.string().nullable().default(null),
  rescoping: z.boolean().default(false),
  linearTeam: z.string().nullable().default(null),
});

// The body of POST /issues/sync: the project of the sync, as the sync resolved it. Null or no body: the whole team.
// linearTeam: the key of the Linear team that the sync read. Null or none: a runner from before it.
export const SyncIssues = z.strictObject({
  linearTeam: Team.nullable().default(null),
  project: z.string().min(1).nullable().default(null),
});

// The most keys in IssueCursor.noSpans.
export const ISSUE_NO_SPANS_MAX = 50;

// When the last issue sync ended with no error. Null before the first such sync. When every sync
// fails, the time stays old, so a reader can see that the copy is stale.
export const IssueSyncStatus = z.object({ lastSyncAt: Timestamp.nullable() });

// --- Checkout ----------------------------------------------------------------

// The result of the last update of the primary checkout of the runner (ADR 0013). updated and current
// leave the checkout at origin/<base>. skipped leaves it as it is, and reason says why.
export const CheckoutUpdateStatus = z.enum(["updated", "current", "skipped"]);

export const ReportCheckout = z.object({
  status: CheckoutUpdateStatus,
  // The branch that the checkout follows, for example main.
  base: z.string().min(1),
  // HEAD of the checkout after the update. Null when git could not read it.
  commit: z.string().min(1).nullable(),
  // The commits of origin/<base> that HEAD does not have, as of the fetch of this update. Null when the
  // fetch failed or git could not count them.
  behind: z.number().int().nonnegative().max(INT4_MAX).nullable(),
  // Why the update was skipped. Null when it was not.
  reason: z.string().min(1).nullable(),
});

// The API sets reportedAt with its own clock.
export const CheckoutReport = ReportCheckout.extend({ reportedAt: Timestamp });

// Null before the first report. The runner reports after each update, so an old report tells a reader
// that the runner does not check the checkout.
export const CheckoutState = z.object({ report: CheckoutReport.nullable() });

// --- Disk --------------------------------------------------------------------

// The free space of one disk of the runner, as statfs gives it for a path on the disk.
export const DiskSpace = z.object({
  // A path on the disk, for example /var/lib/docker.
  path: z.string().min(1),
  // The bytes that the runner can use, and the size of the disk. Null when the runner could not read the disk.
  free: z.number().int().nonnegative().nullable(),
  size: z.number().int().nonnegative().nullable(),
  // Why the runner could not read the disk. Null when it could.
  error: z.string().min(1).nullable(),
});

// The last check of the disks of the runner. Below minFree on one disk, the runner claims no run and
// resumes no run, and held is true. A disk that the runner could not read holds no run (WT-247).
export const ReportDisk = z.object({
  minFree: z.number().int().nonnegative(),
  disks: z.array(DiskSpace).min(1),
  held: z.boolean(),
});

// The API sets reportedAt with its own clock.
export const DiskReport = ReportDisk.extend({ reportedAt: Timestamp });

// Null before the first report. The runner reports once each minute, so an old report tells a reader that
// the runner does not check the disks.
export const DiskState = z.object({ report: DiskReport.nullable() });

// --- Stacks ------------------------------------------------------------------

// One worktree stack of the host in the snapshot of the runner (ADR 0032). services and error as in RunStack:
// one of them, not both.
export const StackReport = z.object({
  // COMPOSE_PROJECT_NAME. Shown only. No route acts on a stack by it.
  project: z.string().min(1),
  // The directory of the first compose file of the project (ConfigFiles of docker compose ls).
  worktree: z.string().min(1),
  // The newest run of the worktree. Null when the worktree has no run. The API stores null for an id that is
  // not a run.
  runId: Id.nullable(),
  // Null when the runner could not read the stack. Empty when the project has no container.
  services: z.array(RunStackService).nullable(),
  // Why the runner could not read the stack. Null when services is not null.
  error: z.string().min(1).max(500).nullable(),
});

// The body of PUT /stacks: all the worktree stacks of the host, or the error of docker compose ls. Strict: a
// field that the schema does not have gives 400.
export const PutStacks = z
  .object({
    stacks: z
      .array(
        StackReport.extend({ services: z.array(RunStackService.strict()).nullable() })
          .strict()
          .refine((r) => (r.services === null) !== (r.error === null), {
            message: "give services or error, not both",
            path: ["error"],
          }),
      )
      .nullable()
      .refine((stacks) => stacks === null || new Set(stacks.map((s) => s.project)).size === stacks.length, {
        message: "two stacks have the same project",
      }),
    // Why docker compose ls failed. Null when stacks is not null.
    error: z.string().min(1).max(500).nullable(),
  })
  .strict()
  .refine((r) => (r.stacks === null) !== (r.error === null), {
    message: "give stacks or error, not both",
    path: ["error"],
  });

// The run of a stack and its watch. watchDone: the user or the merge marked the watch done.
export const StackRun = z.object({
  id: Id,
  watchId: Id,
  issue: IssueKey.nullable(),
  kind: RunKind.nullable(),
  status: RunStatus,
  watchDone: z.boolean(),
});

// The last snapshot of the worktree stacks of the host. A new snapshot replaces it as a whole. reportedAt is
// set by the API with its own clock, null before the first snapshot. stacks is in the order of project.
export const Stacks = z.object({
  reportedAt: Timestamp.nullable(),
  error: z.string().nullable(),
  stacks: z.array(StackReport.extend({ run: StackRun.nullable() })),
});

// --- Runner ------------------------------------------------------------------

// The first sentence of the reason of each contract stop of a runner. isContractStop tells a contract stop from the
// other claim stops by it.
export const CONTRACT_STOP_LEAD = "The contract of this runner is not the contract of the api.";

export const isContractStop = (stop: { reason: string } | null | undefined): boolean =>
  !!stop && stop.reason.startsWith(CONTRACT_STOP_LEAD);

// The claim of the runner stopped. The causes: a claimed run had no readable ID, so the runner could not
// fail it, or the claim response body could not be read, or the contract of the runner is not the
// contract of the api (GET /health). A claim of an unreadable run sets one more run running until the
// stale check interrupts it (WT-217), so the runner waits before it claims again. Queued runs wait until then.
export const ClaimStop = z.object({
  // The error of the claim that stopped it.
  reason: z.string().min(1),
  // The first stop of this series, by the clock of the runner. A retry that stops again keeps it.
  since: Timestamp,
  // When the runner claims again, by the clock of the runner.
  retryAt: Timestamp,
});

// The runner is paused at a Claude usage limit: it claims no run and resumes no run until resetsAt.
// Publishes and filings go on.
export const UsageLimit = z.object({
  // The start of the pause: the time of the oldest pending usage-limit wakeup, or of the limit that this
  // runner hit.
  since: Timestamp,
  // The end of the pause: the latest dueAt of the pending usage-limit wakeups, or the end of a limit that
  // this runner hit and could not store.
  resetsAt: Timestamp,
  // The rateLimitType of the Agent SDK, for example five_hour or seven_day. Null when the runner does not
  // know it, for example after a restart.
  limit: z.string().min(1).nullable(),
});

// The agent turns of the runner. active counts the turns of the watch runs, also those in the forced slot, so it can be
// over maxRuns. chats counts the turns of the chat runs (ADR 0038): they take no slot of maxRuns.
export const RunnerSlots = z.object({
  maxRuns: z.number().int().min(0),
  active: z.number().int().min(0),
  forced: z.number().int().min(0),
  chats: z.number().int().min(0).default(0),
});

// The code version of the runner: the 40-hex commit of its git checkout, and the 64-hex DIGEST of its runner package.
// Null when the runner has none.
export const RunnerCode = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});

// The open PRs of the team, and the limit of max_open_prs. An open PR is a PR that is not merged and not closed, or
// a dev run that runs or is interrupted and has no PR yet. At count >= limit, the runner claims no dev run that is not forced.
export const OpenPrs = z.object({
  count: z.number().int().min(0).max(INT4_MAX),
  limit: z.number().int().min(1).max(INT4_MAX),
});

// True when the team is at its limit of open PRs: the claim skips each dev run that is not forced.
export const atPrLimit = (open: { count: number; limit: number } | null | undefined): boolean =>
  !!open && open.count >= open.limit;

// Why a dev run waits at the limit, as the log of the runner and the web app give it: "3 open PRs, the limit is 3".
export const prLimitReason = ({ count, limit }: { count: number; limit: number }): string =>
  `${count} open ${count === 1 ? "PR" : "PRs"}, the limit is ${limit}`;

// The state of the target repo of the runner (docs/target-repo.md). mode: the stack mode of its Makefile, or unreadable
// when the Makefile does not read. missing: the missing targets of a partial set, else []. error: the masked error of
// the read of an unreadable Makefile, else null.
export const TARGET_REPO_MODES = ["stack", "no-stack", "partial", "unreadable"] as const;
export const TargetRepo = z.object({
  mode: z.enum(TARGET_REPO_MODES),
  missing: z.array(z.enum(["worktree", "up", "down"])),
  error: z.string().max(2000).nullable(),
  // The last make worktree of this runner process that exited non-zero on a ready worktree of BRANCH: a target repo
  // exits 0 there. error: the masked stderr of make. Null until such a failure, and after a later make worktree on a
  // ready worktree exits 0.
  worktreeFailure: z
    .object({ at: Timestamp, runId: Id, name: z.string(), branch: z.string(), path: z.string(), error: z.string().max(2000) })
    .nullable(),
  // The entries of merge_hold_paths and full_review_paths of the current settings that match no file of the base ref of
  // the runner (WATCHTOWER_BASE_REF, else origin/main), by globRegex as the merge check matches them. Null when the git
  // call fails, and from an older runner.
  unmatchedPaths: z
    .object({
      // The id of the settings version of the check, null for the defaults of a team with no version.
      settingsVersionId: Id.nullable(),
      // The entries that match no file, in the order of the list.
      mergeHoldPaths: z.array(z.string()),
      fullReviewPaths: z.array(z.string()),
    })
    .nullable()
    .default(null),
});

// The check of the Linear team of the runner with LINEAR_TOKEN. key: the Linear team key that the runner checks: the
// linear_team of the settings, else the team of the runner. problem: null when the token reads the team. team: Linear
// has no team with the key, or the token cannot read it (Linear gives the same answer for both). token: Linear refuses
// the token, or the workspace is over a limit of its plan. checkedAt: the time of the last answer of Linear when the
// runner sent the report.
export const LinearCheck = z.object({
  key: Team,
  problem: z.enum(["token", "team"]).nullable(),
  checkedAt: Timestamp,
});

export const ReportRunner = z.object({
  // Null when the runner claims runs.
  claimStop: ClaimStop.nullable(),
  // Null when the runner is not paused at a usage limit.
  usageLimit: UsageLimit.nullable(),
  // The GitHub repo of the runner, owner/name. Null when the runner does not send it.
  repo: z
    .string()
    .regex(/^[^/\s]+\/[^/\s]+$/)
    .nullable()
    .default(null),
  // The CONTRACT_VERSION of the runner. Null when the runner does not send it.
  contract: z.string().min(1).nullable().default(null),
  // The agent turns of the runner: max_runs, the active turns, and the active turns in the forced slot. Null from a
  // runner that does not send it.
  slots: RunnerSlots.nullable().default(null),
  // The host of the runner: WATCHTOWER_HOST, else the hostname. Null from a runner that does not send it.
  host: z.string().min(1).max(200).nullable().default(null),
  // The code that runs: the commit of the checkout of the runner code (WT, make runner), or the DIGEST of the runner
  // package (project devcontainer). One of them, or both null. Null from a runner that does not send it.
  code: RunnerCode.nullable().default(null),
  // The ID of the runner process (TakeLease.runner). The API rejects the report with 409 while another runner holds
  // a lease that did not expire. Null from a runner that does not send it: the API does not check the lease.
  runner: z.uuid().nullable().default(null),
  // The open PRs of the team and the limit of max_open_prs. Null when the team has no limit, when the runner has no
  // count yet, or from a runner that does not send it.
  openPrs: OpenPrs.nullable().default(null),
  // The state of the target repo: the mode of its Makefile and the last make worktree that broke the contract. Null
  // from a runner that does not send it.
  targetRepo: TargetRepo.nullable().default(null),
  // The check of the Linear team with LINEAR_TOKEN. Null from a runner that does not send it, and before the first
  // answer of Linear.
  linear: LinearCheck.nullable().default(null),
});

// The API sets reportedAt with its own clock. The stored report does not keep the runner.
export const RunnerReport = ReportRunner.omit({ runner: true }).extend({ reportedAt: Timestamp });

// The runner lease: one runner process works at a time. A runner works only while it holds the lease.
// The holder renews it on each tick of its serve loop. A runner that a SIGKILL stopped holds it until
// expiresAt (WT-436).
export const LEASE_TTL_MS = 60_000;

// The longest time between two renews of the lease that a runner holds. It is well below LEASE_TTL_MS, so that the
// lease stays when some renews in a row fail or time out.
export const LEASE_RENEW_MS = 10_000;

// A time between two lease writes of the runner of a team above this is a gap of its heartbeat (Health).
export const HEARTBEAT_GAP_MS = 3 * LEASE_RENEW_MS;

export const TakeLease = z.object({
  // A new UUID for each runner process.
  runner: z.uuid(),
  pid: z.number().int().positive().max(INT4_MAX),
});

export const ReleaseLease = TakeLease.pick({ runner: true });

// The holder of the lease. The API sets expiresAt with its own clock: the time of the take plus LEASE_TTL_MS.
export const RunnerLease = TakeLease.extend({ expiresAt: Timestamp });

// The drain before a restart of the runner (WT-818): the runner that the record names claims no run and resumes no
// run while the record exists and its until has not passed. It asks each running run to stop at a safe point
// (WT-847), and a turn that runs longer than the cap is cut by the restart. The caller removes the record, and the write that ends
// the ops run of the record removes it.
export const DRAIN_MS = 20 * 60_000;

// The body of PUT /runner/drain. opsRunId: the active ops run of the team that drains, or null for make runner or make
// up in a console. runner: TakeLease.runner of the runner to drain.
export const StartDrain = z.object({ opsRunId: z.uuid().nullable(), runner: z.uuid() });

// The API sets since with its own clock, and until to since plus DRAIN_MS. stopAt: the time, by the clock of the API,
// when a person pressed Stop on the drain line of the Ops page (POST /runner/drain/stop). Null until then. The drain of
// the ops run then ends and the restart does not run (WT-997).
export const RunnerDrain = StartDrain.extend({ since: Timestamp, until: Timestamp, stopAt: Timestamp.nullable().default(null) });

// The query of DELETE /runner/drain. since: RunnerDrain.since of the record that the caller wrote. With since, only
// that record goes: a late end of an older drain does not remove a newer record. With no since, any record goes.
export const EndDrainQuery = z.object({ since: Timestamp.optional(), team: Team });

// The query of POST /runner/drain/stop. since: RunnerDrain.since of the record to stop.
export const StopDrainQuery = z.object({ since: Timestamp, team: Team });

// The runner of one team (ADR 0033). report: null before the first report of the team. The runner reports when it
// starts and when its claim stops or starts again. lease: the holder of the runner lease of the team, also when it
// expired. Null when no runner holds it. drain: the drain record of the team, null when it has none or after until.
export const RunnerState = z.object({
  team: Team,
  report: RunnerReport.nullable(),
  lease: RunnerLease.nullable(),
  drain: RunnerDrain.nullable(),
  // The last heartbeat of the runner of the team: the API sets it with its own clock at each take or renew of the lease
  // that holds (PUT /runner/lease 200). The release keeps it. Null before the first take, and from an older api that
  // does not send it.
  heartbeatAt: Timestamp.nullable().default(null),
});

// A runner of another team on GET /runners with a team token: only its team key. Strict: a row with other keys is
// not a RunnerTeam.
export const RunnerTeam = z.object({ team: Team }).strict();

// GET /runners, in the order of team. The global token: RunnerState for each team. A team token: RunnerState for its
// team, RunnerTeam for each other team. RunnerTeam is strict, so a row with more keys than the team that is not a
// valid RunnerState fails the parse: the parse does not change it into a RunnerTeam.
export const RunnerList = z.array(z.union([RunnerState, RunnerTeam]));

// True for a whole RunnerState, false for a RunnerTeam of GET /runners.
export const isRunnerState = (row: RunnerState | RunnerTeam): row is RunnerState => "report" in row;

// The query of GET /teams/:team/health. since: the start of the window of the restarts and the heartbeat gaps. The
// api gives now - 24 h when the query has none.
export const HealthQuery = z.object({ since: Timestamp.optional() });

// The live state of the runner of a team (WT-957). slots: maxRuns and forced of the last runner report, else null, the
// running and the queued runs by kind, and oldestQueuedAt: the oldest statusAt of a queued run that is not ops, that no
// blocker holds, that no overlap of paths holds unless it is forced (ADR 0042), and that waits for no check run, else
// null. failedLastHour: one group for each error, IDs, SHAs and
// numbers as a placeholder, newest first. restarts and heartbeatGaps: since the start, newest first. A gap with to
// null is open: the last heartbeat is more than HEARTBEAT_GAP_MS ago. It comes first, and it can start before since.
export const Health = z.object({
  slots: z.object({
    maxRuns: z.number().int().nonnegative().nullable(),
    forced: z.number().int().nonnegative().nullable(),
    active: z.record(RunKind, z.number().int().nonnegative()),
    queued: z.record(RunKind, z.number().int().nonnegative()),
    oldestQueuedAt: Timestamp.nullable(),
  }),
  failedLastHour: z.array(z.object({ error: z.string(), count: z.number().int().positive(), runIds: z.array(Id) })),
  restarts: z.array(z.object({ at: Timestamp, runner: z.string(), pid: z.number().int().nullable() })),
  heartbeatGaps: z.array(z.object({ from: Timestamp, to: Timestamp.nullable() })),
});

// The contract version of GET /health: 64 hex characters.
export const ContractVersion = z.string().regex(/^[0-9a-f]{64}$/, "a contract version: 64 hex characters");

// The query of GET /runner-package (ADR 0033, Runner package): the contract version of the package. The api serves
// only the package of its own contract, as gzip tar. watchtower install of the runner package reads it.
export const RunnerPackageQuery = z.object({ contract: ContractVersion });

// --- Ops ---------------------------------------------------------------------

// The query of POST /runs/claim and GET /wakeups. kind=ops: only ops runs and their wakeups, for the
// supervisor. Without kind: no ops run and no wakeup of an ops run, for the runner. runner: the process that
// claims, as in UpdateRun. The claimed run gets its turn. GET /wakeups does not read it. team: only the runs of the
// watches of the team, and their wakeups (ADR 0033). A file-extraction wakeup goes by the team of its extraction,
// not of its watch. The query must have the team. forced: only a forced run (Run.forcedAt), for the forced slot of
// the runner. Without it, the claim gives the forced runs first. GET /wakeups does not read it. The query string
// carries it as forced=true. chat: only a run of kind chat (ADR 0038), for the chat claim of the runner: a chat run
// takes no slot of maxRuns. Without it, the claim gives no chat run. GET /wakeups does not read it. The query string
// carries it as chat=true.
export const ClaimQuery = z.object({
  kind: z.literal("ops").optional(),
  runner: z.uuid().optional(),
  team: Team,
  forced: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
  chat: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
  // skipDev: no dev run that is not forced. The runner sends it while the team is at its limit of open PRs.
  skipDev: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
});

// The body of POST /ops: the action and the team of the ops run (ADR 0033). The API gives
// 400 for pull, up and release of a team other than WT. It also gives 400 for a team other than WT with no current
// supervisor report: only a supervisor claims an ops run. Strict: any other field gives 400.
export const StartOps = z.object({ action: OpsAction, team: Team }).strict();

// The body of PUT /supervisor.
export const PutSupervisor = z.object({ pid: z.number().int().positive().max(INT4_MAX) }).strict();

// The supervisor reports each minute (ADR 0017). A report older than this is not current: the supervisor stopped.
export const SUPERVISOR_STALE_MS = 2 * 60_000;

// The last report of the supervisor of a team. The API sets reportedAt with its own clock.
export const SupervisorReport = PutSupervisor.extend({ reportedAt: Timestamp });

export const OpsState = z.object({
  // Null before the first report of the supervisor of the team.
  supervisor: SupervisorReport.nullable(),
  // The newest ops run of the team for each action. Null when the action has no run.
  last: z.record(OpsAction, Run.nullable()),
});

// --- Bundles -----------------------------------------------------------------

// The instructions of the runs (ADR 0034). A bundle is a named set of files: skills, bindings and scripts, at the
// paths that the skills use. Each write makes a new version, and a version does not change. Each team has one bundle.

// A lone UTF-16 surrogate: a string with one is not valid UTF-8 text.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// The text of a bundle: a path, a content or a note. The store keeps it exactly, so the api refuses text that it
// cannot keep: the character U+0000, and a lone UTF-16 surrogate (text that is not valid UTF-8).
export const BundleText = z
  .string()
  .refine((text) => !text.includes("\u0000"), { message: "the text has the character U+0000" })
  .refine((text) => !LONE_SURROGATE.test(text), { message: "the text is not valid UTF-8: it has a lone UTF-16 surrogate" });

// The largest length of a path of a bundle file, in characters.
export const BUNDLE_PATH_MAX = 1024;

// A relative path with "/" between its segments: no leading or trailing "/", no empty segment, no "." or ".."
// segment and no "\". It is BundleText, of at most BUNDLE_PATH_MAX characters.
export const BundlePath = BundleText.min(1)
  .max(BUNDLE_PATH_MAX)
  .refine((path) => !path.includes("\\") && path.split("/").every((s) => s !== "" && s !== "." && s !== ".."), {
    message: 'a relative path with "/" between its segments, with no "..", "." or empty segment',
  });

// The directories of the files of a version that a run loads and make skills writes. Each other path of a version
// stays in the store: the runner and make skills skip it.
export const BUNDLE_LOADED_DIRS = ["docs/skills/", "docs/agents/", "scripts/"] as const;

// The name of each skill of the paths of a version: a directory of docs/skills/ with a SKILL.md
// (docs/skills/<name>/SKILL.md), in the order of the names. The order of the paths puts grill-pr-review before
// grill-pr, because "-" comes before "/".
export const bundleSkills = (paths: string[]): string[] =>
  paths
    .flatMap((path) => {
      const parts = path.split("/");
      return parts.length === 4 && parts[0] === "docs" && parts[1] === "skills" && parts[3] === "SKILL.md" ? [parts[2]!] : [];
    })
    .toSorted();

// executable: the file has the mode 755 when a run loads it, for example a script.
export const BundleFile = z.object({ path: BundlePath, content: BundleText, executable: z.boolean() });

// The largest content of a file, in UTF-8 bytes. The largest version: the contents of its files and its note, in
// UTF-8 bytes. A write above one of them gets 413.
export const BUNDLE_FILE_MAX_BYTES = 1024 * 1024;
export const BUNDLE_VERSION_MAX_BYTES = 8 * 1024 * 1024;
// The largest count of files of a version. A write with more gets 400.
export const BUNDLE_FILES_MAX = 1000;

// number: 1 for the first version of the bundle, then 2, 3... files: in path order.
export const BundleVersion = z.object({
  id: Id,
  bundle: BundleName,
  number: z.number().int().min(1),
  note: z.string(),
  createdAt: Timestamp,
  files: z.array(BundleFile),
});

export const BundleVersionSummary = BundleVersion.omit({ files: true });

// current: the newest version, null for a bundle with no version. files: the count of the files of current, 0 for a
// bundle with no version. skills: the names of the skills of current (bundleSkills), in name order, none for a bundle
// with no version. teams: the teams whose bundle it is.
export const Bundle = z.object({
  name: BundleName,
  current: BundleVersionSummary.nullable(),
  files: z.number().int().min(0),
  skills: z.array(z.string()),
  teams: z.array(Team),
});

export const CreateBundle = z.object({ name: BundleName });

// The paths of the files that make a write a 400: two files of one path, or a file at the path of a directory
// of another file. The web editor marks the same paths before a save.
export function clashingPaths(files: { path: string }[]): string[] {
  const paths = new Set(files.map((f) => f.path));
  const seen = new Set<string>();
  const clashes = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) clashes.add(path);
    seen.add(path);
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      if (paths.has(dir)) clashes.add(dir);
    }
  }
  return [...clashes];
}

// base: the number of the current version, null for the first version. A write with another base gets 409, so a
// write does not overwrite a version that the writer did not read.
export const WriteBundleVersion = z
  .object({
    base: z.number().int().min(1).nullable(),
    note: BundleText,
    files: z.array(BundleFile).min(1).max(BUNDLE_FILES_MAX),
  })
  .superRefine((input, ctx) => {
    const clashes = clashingPaths(input.files);
    if (clashes.length) {
      ctx.addIssue({ code: "custom", path: ["files"], message: `two files of one path, or a file at the path of a directory: ${clashes.join(", ")}` });
    }
  });

export const SetTeamBundle = z.object({ bundle: BundleName });

// --- Releases ----------------------------------------------------------------

// A PR that a release brings (ADR 0023). issue: the issue of the newest watch with this PR URL. Null when no watch
// has it. The url has the form of the PR URL of a watch, so that the API finds the watch by an exact match.
export const ReleasePr = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: SetWatchPr.shape.prUrl,
  issue: IssueKey.nullable(),
});

// A commit on the main line of a release that no PR brought (ADR 0023): a direct commit or a squash commit. The url is
// the commit on the GitHub repo of origin.
export const ReleaseCommit = z.object({
  sha: Sha,
  subject: z.string(),
  url: z.string().url(),
});

export const ReleaseStatus = z.enum(["running", "done", "failed"]);

// The tag of the GitHub release of a done release: "release-<number>" (ADR 0026).
export const ReleaseTag = z.string().regex(/^release-[1-9]\d*$/, "not a release tag");

// The URL of a GitHub release with a release tag. It has no user, query or fragment.
export const GithubReleaseUrl = z
  .string()
  .regex(/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/releases\/tag\/release-[1-9]\d*$/, "not a GitHub release URL");

// The record of a release ops run (ADR 0023). POST /ops with release makes it with the run. The supervisor
// reports its end once, with PUT /runs/:id/release.
export const Release = z.object({
  id: Id,
  runId: Id,
  status: ReleaseStatus,
  // The SHA of HEAD at op_finish. Null while running, and when the run ended with no op_finish.
  sha: Sha.nullable(),
  // The sha of the newest done release when the release started. Null for the first release.
  prevSha: Sha.nullable(),
  // The step that did not exit 0, or op_health when each step exited 0 and the health was not healthy. Null while
  // running, for a done release, and when the supervisor has no result of op_execute: op_execute did not run, or a
  // restart or the end of the run with no PUT lost the result.
  failedStep: z.string().nullable(),
  prs: z.array(ReleasePr),
  // The commits on the main line that no PR brought, oldest first. Empty when prsError is set.
  commits: z.array(ReleaseCommit),
  // Why the supervisor could not read the PR list, the line that the run summary has. Then prs and commits are
  // empty. Null when the supervisor read the list, for a first release, while running, and when the release ended
  // with no PUT.
  prsError: z.string().nullable(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  // The publish of the release (ADR 0026). number: set when the release becomes done, the highest number + 1. Null
  // for a running or failed release.
  number: z.number().int().positive().nullable(),
  // "release-<number>" after the GitHub release exists.
  tag: ReleaseTag.nullable(),
  githubUrl: GithubReleaseUrl.nullable(),
  // The issues that got the Linear comment of the release.
  commentedIssues: z.array(IssueKey),
  // Set when the GitHub release and each comment exist, or by the migration that adds number: then tag is null and
  // the release was not published (ADR 0026).
  publishedAt: Timestamp.nullable(),
  publishError: z.string().nullable(),
});

// One item of GET /releases: the release with the summary of its run. Null while the run runs, and when the run ended
// with no summary.
export const ReleaseListItem = Release.extend({ summary: z.string().nullable() });

// The body of PUT /runs/:id/release: the end of the release. The API fills the issue of each PR from the watches.
// prsError: why the PR list could not be read, with no PRs and no commits. A body with no prsError or no commits, from
// a supervisor before the field, gets null or no commits. Strict: any other field gives 400.
export const PutRelease = z
  .object({
    status: z.enum(["done", "failed"]),
    sha: Sha,
    failedStep: z.string().nullable(),
    // The url of each PR ends in /pull/ and its number.
    prs: z.array(
      ReleasePr.omit({ issue: true })
        .strict()
        .refine((pr) => pr.url.endsWith(`/pull/${pr.number}`), { message: "the url is not the PR of the number", path: ["url"] }),
    ),
    commits: z.array(ReleaseCommit.strict()).default([]),
    prsError: z.string().min(1).nullable().default(null),
  })
  .strict()
  .refine((r) => r.status !== "done" || r.failedStep === null, { message: "a done release has no failed step", path: ["failedStep"] })
  .refine((r) => r.prsError === null || (r.prs.length === 0 && r.commits.length === 0), {
    message: "a release with prsError has no PRs and no commits",
    path: ["prsError"],
  });

// GET /releases?unpublished=1: only the done releases with no publishedAt, oldest first. team: only the releases of
// the runs of the team.
export const ReleaseListQuery = z.object({ unpublished: z.literal("1").optional() }).extend(TeamFilter.shape);

// The body of PUT /releases/:id/publish: the publish check of the runner reports each step (ADR 0026). A null tag or
// githubUrl keeps the stored value. The API adds commentedIssues to the stored list. done: each step succeeded, and
// the API sets publishedAt and clears publishError. A done body has the tag and the GitHub URL. The tag and the
// GitHub URL have the number of the release, else 409. On a published release, a retry with the same body gets the
// stored release: done, no error, the stored tag and githubUrl, and each key of commentedIssues in the stored list.
// Any other body on a published release gets 409. Strict: any other field gives 400.
export const PutPublish = z
  .object({
    tag: ReleaseTag.nullable(),
    githubUrl: GithubReleaseUrl.nullable(),
    commentedIssues: z.array(IssueKey),
    done: z.boolean(),
    error: z.string().nullable(),
  })
  .strict()
  .refine((p) => p.tag === null || p.githubUrl === null || p.githubUrl.endsWith(`/releases/tag/${p.tag}`), {
    message: "the GitHub URL is not the release of the tag",
    path: ["githubUrl"],
  })
  .refine((p) => !p.done || p.error === null, { message: "a done publish has no error", path: ["error"] })
  .refine((p) => !p.done || (p.tag !== null && p.githubUrl !== null), {
    message: "a done publish has a tag and a GitHub URL",
    path: ["tag"],
  });

// --- In progress -------------------------------------------------------------

// GET /in-progress.
export const InProgressQuery = TeamFilter;

// A row of the In progress list: a watch that is not done, and the facts that tell the user what it is
// and what it waits for.
export const InProgressWatch = Watch.extend({
  // The title and the Linear status of the issue, from the synced issues. Null for a watch without an
  // issue, or when the store has no row for the issue.
  issueTitle: z.string().nullable(),
  issueStatus: z.string().nullable(),
  runCount: z.number().int().nonnegative(),
  // The runs of the watch with status "done".
  doneRuns: z.number().int().nonnegative(),
  // The newest run. Null for a watch with no run.
  latestRun: Run.nullable(),
  // The branch of the newest run of the watch that has a branch. Null when no run has a branch. A queued run gets its
  // branch only at the start of its turn, so latestRun.branch can be null on a watch with a branch.
  branch: z.string().nullable(),
  // The questions of the runs of the watch that wait (Question.waits).
  openQuestions: z.number().int().nonnegative(),
  unfiledExtractions: z.number().int().nonnegative(),
  // True while a user message waits for the agent.
  messageWaits: z.boolean(),
});

// --- Done --------------------------------------------------------------------

// A row of the Done list: a done watch, or a closed issue that has no watch. An issue row has only
// the fields that the list shows, not the description.
export const DoneIssue = Issue.pick({ key: true, title: true, status: true, prs: true, closedAt: true, updatedAt: true });

// How a watch became done: a merge, the end of its ops or check run, the end of an issue that left its team, a close
// of Watch Tower with no work left, else Mark done. The same order as the watch-done event of the feed.
export const DoneHow = z.enum(["merge", "run", "left-team", "no-work", "user"]);

// A done watch, with the same title facts as InProgressWatch, and the facts that its row shows.
export const DoneWatch = Watch.extend({
  issueTitle: z.string().nullable(),
  issueStatus: z.string().nullable(),
  // The kind of the first run. Null for a watch with no run, or a first run from before the kind was stored.
  firstRunKind: RunKind.nullable(),
  // The ops run of an ops watch: its action, its status, and the tag of its release. tag: null for an action
  // other than release, and for a release with no tag. Null for a watch that is not an ops watch.
  ops: z.object({ action: OpsAction, status: RunStatus, tag: ReleaseTag.nullable() }).nullable(),
  runCount: z.number().int().nonnegative(),
  doneHow: DoneHow,
});

export const DoneRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("watch"), watch: DoneWatch }),
  z.object({ kind: z.literal("issue"), issue: DoneIssue }),
]);

// The default limit of a read of the Done list.
export const DONE_LIMIT = 50;
// The highest limit of a read of the Done list.
export const DONE_MAX = 1000;

export const DoneQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(DONE_MAX).default(DONE_LIMIT) })
  .extend(TeamFilter.shape);

// --- Extractions ----------------------------------------------------------

// Work without a ticket that an agent found during a run. The user files it to Linear, drops it, or fixes it here.
// Scope and Dev file it, then start a watch on the new issue.
// Fixing: the agent of the latest run fixes it on the branch of the watch. Fixed: the agent pushed the fix.
// When the fix does not come, the user sets a fixing extraction back to unfiled. ExtractionStatus is above FindingAnswer.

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
    // Only the runner sends it, when it files a leftover extraction after the merge of the PR (ADR 0016). The
    // API then files only an unfiled extraction that is not filing, and records the action as "watchtower".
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

// --- Asks --------------------------------------------------------------------

// An action that only the user can do, for example merge a PR, set a token or check a proof by hand. An agent
// records it with record_ask, and the run goes on: an ask has no options and no answer. The user does the action,
// then marks the ask done or dismisses it. The run does not learn of it.
export const AskStatus = z.enum(["open", "done", "dismissed"]);

export const Ask = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038). A chat run records no ask, so only an
  // ask from before ADR 0038 has a chatId.
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  runId: Id,
  title: z.string(),
  body: z.string(),
  status: AskStatus,
  // The page where the user does the action, and its label. Null when the agent gave no page.
  url: z.string().nullable(),
  urlLabel: z.string().nullable(),
  // The issue of the watch that asked. Null for an ask of a chat, and for an ops or a check watch: they have no issue
  // (ADR 0038).
  watchIssue: IssueKey.nullable(),
  // The title of that issue in the synced issues. Null when the store has no row for it.
  watchIssueTitle: z.string().nullable(),
  // The kind of the run that recorded the ask.
  runKind: RunKind.nullable(),
  // The chat that Chat started about the ask. Null before the first Chat.
  startedChatId: Id.nullable(),
  createdAt: Timestamp,
  // When the user marked the ask done or dismissed it. Null for an open ask.
  closedAt: Timestamp.nullable(),
});

// GET /asks. status: only the asks with this status. team: the team of the watch or the chat of the run.
export const AskListQuery = Ask.pick({ status: true }).partial().extend(TeamFilter.shape);

// The URL of the page of an action: http: or https: only, so a link on the card cannot run code or open a file. No
// user name or password: the card shows the URL to the user. The API stores the normalized URL, so "http:github.com/x"
// becomes "http://github.com/x" and is not a relative link. The 2000 characters are of the normalized URL.
const actionUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};
const ActionUrl = z
  .string()
  .trim()
  .refine((url) => {
    const parsed = actionUrl(url);
    return parsed !== undefined && ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  }, "an http: or https: URL with no user name or password")
  .overwrite((url) => actionUrl(url)?.href ?? url)
  .max(2000);

// A short label for the link to the url, for example "PR #12".
const UrlLabel = z.string().trim().min(1).max(40);

// The url of an action needs no label, but a label needs a url.
const hasUrlForLabel = (a: { url?: string; urlLabel?: string }) => a.urlLabel === undefined || a.url !== undefined;
const LABEL_NEEDS_URL = { message: "urlLabel needs a url", path: ["urlLabel"] };

// The API finds the watch from the run.
export const RecordAsk = z
  .object({
    runId: Id,
    title: z.string().trim().min(1),
    // The steps of the action. An ask without steps does not tell the user what to do.
    body: z.string().trim().min(1),
    // The page where the user does the action: a PR, a Linear issue or document, a GitHub release, a page of the web
    // app. Give it whenever the action has a page.
    url: ActionUrl.optional(),
    // Only with url. Without it the card shows "Open the page".
    urlLabel: UrlLabel.optional(),
    // As in CreateQuestion.
    toolCallId: z.string().min(1).optional(),
  })
  .refine(hasUrlForLabel, LABEL_NEEDS_URL);

// --- Release checks ----------------------------------------------------------

// A check that an agent can do only after the PR of its watch is on main and live (ADR 0024). The agent records it
// with record_check, and the run goes on. It waits for the first done release that brings the PR of its watch,
// or that starts after the merge of the PR. That release starts one check run, which does each check of the
// release and records a result for each. waiting: no done release started it yet. running: a check run has it.
// passed, failed, needs-user: the result of the check run. dropped: no release can bring the PR: the watch closed
// with no PR, the PR closed without a merge, or the PR is in another repo than Watch Tower. resultBody says why.
export const CheckStatus = z.enum(["waiting", "running", "passed", "failed", "needs-user", "dropped"]);

// The result that a check run gives for a check.
export const CheckResultKind = z.enum(["passed", "failed", "needs-user"]);

export const Check = z.object({
  id: Id,
  // The watch of the run that recorded the check. Its PR decides the release.
  watchId: Id,
  runId: Id,
  title: z.string(),
  // What to check, and what shows that it passed.
  body: z.string(),
  status: CheckStatus,
  // The release that started the check run. Null while waiting, and for a dropped check.
  releaseId: Id.nullable(),
  // The check run of the release. Null while waiting, and for a dropped check.
  checkRunId: Id.nullable(),
  // What the agent of the check run saw. Null until the result. For a dropped check: why no release runs it.
  resultBody: z.string().nullable(),
  // The extraction of a failed check, on the watch of the check run.
  extractionId: Id.nullable(),
  // The ask of a needs-user check, on the watch of the check run.
  askId: Id.nullable(),
  createdAt: Timestamp,
  // When the check got its result, or was dropped. Null while waiting or running.
  doneAt: Timestamp.nullable(),
});

// The body of POST /checks. The API finds the watch from the run. A chat, an ops and a check run record no check.
export const RecordCheck = z.object({
  runId: Id,
  title: z.string().trim().min(1),
  // What to check, and what shows that it passed. A check without it does not tell the check run what to do.
  body: z.string().trim().min(1),
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
});

// The body of POST /checks/:id/result. runId: the check run of the check. A second result gives 409.
export const RecordCheckResult = z
  .object({
    runId: Id,
    result: CheckResultKind,
    // What the agent saw. For needs-user: the steps of the user.
    body: z.string().trim().min(1),
    // As in RecordAsk. The API copies them to the ask of a needs-user result. A passed or failed result makes no ask,
    // but the API still refuses a url or a label that RecordAsk refuses.
    url: ActionUrl.optional(),
    urlLabel: UrlLabel.optional(),
  })
  .refine(hasUrlForLabel, LABEL_NEEDS_URL);

// One item of GET /checks/waiting: a watch with a PR and at least one waiting check. The merged-PR poll of the
// runner reads it (ADR 0024). A waiting check of a watch with no PR is not in the list: Mark done drops it.
export const WaitingChecks = z.object({
  watchId: Id,
  prUrl: z.string().nullable(),
  doneAt: Timestamp.nullable(),
  prMergedAt: Timestamp.nullable(),
});

// Why the runner drops the waiting checks of a watch. closed: the PR of the done watch closed without a merge.
// other-repo: the PR is in another repo than Watch Tower, and only a release of Watch Tower runs a check.
export const DropReason = z.enum(["closed", "other-repo"]);

// The body of POST /watches/:id/checks/drop. prUrl: the PR that the runner read. The API drops only while it is the
// PR of the watch, in the same repo. It drops for closed only on a done watch: the user can reopen the PR of an open watch.
export const DropChecks = z.object({ prUrl: SetWatchPr.shape.prUrl, reason: DropReason });

// --- Sighting hints ----------------------------------------------------------

// Jev reads an open sighting and answers one question: does the issue read like a specification (dev),
// or does it wander (scoping)? The hint is advice for the user. Nothing acts on it. Each hint stays, so
// the hints and the decisions are the data to calibrate the routing gate (WT-28).
export const HintAnswer = z.enum(["dev", "scoping"]);

// The answer of a sighting hint is dev when P(dev) is this value or more. The answer of an extraction
// hint is the most probable action when its probability is this value or more, else null (WT-22).
export const DEV_CUTOFF = 0.9;
export const hintAnswer = (pDev: number): HintAnswer => (pDev >= DEV_CUTOFF ? "dev" : "scoping");

export const SightingHint = z.object({
  sightingId: Id,
  // The updatedAt of the issue that Jev read.
  forUpdatedAt: Timestamp,
  // The Jev version, for example "jev-latest@1.14.0".
  model: z.string(),
  pDev: z.number(),
  answer: HintAnswer,
  createdAt: Timestamp,
});

// The API sets the answer from pDev.
export const CreateSightingHint = z.object({
  forUpdatedAt: Timestamp,
  model: z.string().min(1),
  pDev: z.number().min(0).max(1),
});

// An open sighting with no hint for the updatedAt of its issue, with the text that Jev reads.
export const PendingHint = z.object({
  sightingId: Id,
  issue: IssueKey,
  title: z.string(),
  description: z.string(),
  updatedAt: Timestamp,
});

// --- Sightings ----------------------------------------------------------------

// A sighting is a new issue in the inbox that waits for a decision of the user. It is not yet work in
// Watch Tower. The user dismisses it or starts a watch on its issue.
export const SightingStatus = z.enum(["open", "dismissed", "watched"]);

export const Sighting = z.object({
  id: Id,
  issue: IssueKey,
  // The team of the sighting: the team of the issue row at its last write by a sync, kept after the row goes
  // (ADR 0033). Not the prefix of the key.
  team: Team,
  status: SightingStatus,
  // The message of the decision: the first user message of the run that the decision started, or the reason
  // for a dismiss. Null when the decision had no message.
  message: z.string().nullable(),
  // The watch that the decision started.
  watchId: Id.nullable(),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  // The title, the description and the Linear status of the issue, from the synced issues. The API reads them
  // when it sends the sighting, so they follow each sync. They are null when the store has no row for the issue.
  issueTitle: z.string().nullable(),
  issueDescription: z.string().nullable(),
  issueStatus: z.string().nullable(),
  // The issues that block the issue, from the synced relations.
  issueBlockers: z.array(IssueBlocker),
  // The hint for the current updatedAt of the issue. Null until Jev answers, and after the issue changes.
  hint: SightingHint.nullable(),
});

// GET /sightings. status: only the sightings with this status. team: the team of the sighting.
export const SightingListQuery = Sighting.pick({ status: true }).partial().extend(TeamFilter.shape);

// Scope starts a watch on the issue with a scoping run, and dev with a dev run. A dev run needs the issue in
// SIGHTING_DEV_STATUSES. Dismiss takes the sighting out of the inbox and starts nothing.
export const SightingAction = z.enum(["dismiss", "scope", "dev"]);

// The message of a decision is optional. A blank message is stored as null.
const decisionMessage = z
  .string()
  .nullable()
  .default(null)
  .transform((m) => (m && m.trim() ? m : null));

export const DecideSighting = z.object({
  action: SightingAction,
  // The reason for a dismiss, or the first user message of the run.
  message: decisionMessage,
});

// --- Drafts ------------------------------------------------------------------

// During scoping, Watch Tower holds the spec drafts of an epic (ADR 0008). An epic is a parent issue
// and its sub-issues. A single issue is an epic without children. The draft has the key of the parent.

// A proposed child that has no issue yet, for example "new-retry-the-sync".
export const NewRef = z.string().regex(/^new-[a-z0-9]+(-[a-z0-9]+)*$/, 'a proposed child: "new-<slug>"');
// An issue key, or the ref of a proposed child.
export const DraftRef = z.union([IssueKey, NewRef]);

export const DraftAction = z.enum(["update", "create", "cancel"]);

// The issue when the runner read it: its Linear updatedAt, and textHash, the sha256 hex of
// `${title}\n${description}`. Null on a member of an old draft. Then the drift check compares the
// updatedAt in Linear with the later of updatedAt and the linearUpdatedAt of the doc.
export const EpicMember = z.object({
  key: IssueKey,
  updatedAt: Timestamp,
  textHash: z.string().nullable().default(null),
});

export const DraftDoc = z.object({
  ref: DraftRef,
  action: DraftAction,
  title: z.string(),
  // Empty for "cancel".
  markdown: z.string(),
  // Refs in the same draft.
  blockedBy: z.array(DraftRef),
  // checkSpec on markdown.
  problems: z.array(z.string()),
  // The steps of the publish. A retry skips the steps that are done. A save clears writtenAt,
  // relatedAt and publishedAt, and keeps linearKey.
  // Step 1, a "new-" ref only: the issue that the publish made. A "cancel" of the ref keeps it.
  linearKey: IssueKey.nullable(),
  // Step 2: the publish wrote the description, and the title of a "create" doc.
  writtenAt: Timestamp.nullable(),
  // Step 3: the publish set blockedBy as Linear relations.
  relatedAt: Timestamp.nullable(),
  // Step 4: the publish moved the issue to Canceled for "cancel", and to Todo from Backlog or Scoping. An
  // issue in another status keeps it.
  publishedAt: Timestamp.nullable(),
  // The markdown before the first save of the current turn. Null for a new doc.
  previous: z.string().nullable(),
  // From the epic member, or the updatedAt after a write of the publish when that is later. Null for
  // "create". The drift check of the publish uses it for a member with no textHash.
  linearUpdatedAt: Timestamp.nullable(),
});

// The steps of the publish. check: the runner reads the epic in Linear again, before step 1.
// complete: step 5, completedAt and the end of the run.
export const PublishStep = z.enum(["check", "create", "write", "relate", "move", "complete"]);
// The steps that store their result on a doc.
export const DocPublishStep = PublishStep.extract(["create", "write", "relate", "move"]);

// Why the last publish stopped. A new publish goes on from the step that failed.
export const PublishFailure = z.object({
  step: PublishStep,
  // The doc of the step that failed. Null for check and complete.
  ref: DraftRef.nullable(),
  error: z.string().min(1),
  // check: the issues that changed in Linear after the run read them. The runner gives them to the
  // agent with the next user message. Until a turn of the agent ends with no error, the failure stays,
  // and each publish stops on these issues.
  changed: z.array(IssueKey),
});

export const ScopingDraft = z.object({
  root: IssueKey,
  // The run that may change the draft.
  runId: Id,
  // The root first, then its children. The textHash is the baseline of the drift check.
  members: z.array(EpicMember),
  // In the order of their first save.
  docs: z.array(DraftDoc),
  // Set by the publish (step 5). From then on, Linear is the source of truth for the epic.
  completedAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  // True while a scoping-complete wakeup waits for the runner.
  publishing: z.boolean(),
  publishFailure: PublishFailure.nullable(),
  // Why the draft cannot publish any more: the root issue is closed, or a dev, handoff, merge or answer run on
  // the root started after the scoping run of the draft. Null for a published draft. A new scoping run on the
  // root opens the draft again and clears it.
  outdated: z.string().nullable(),
});

// The runner opens the draft at the start of the run: the root first, then its children.
export const OpenDraft = z
  .object({ runId: Id, members: z.array(EpicMember).min(1) })
  .refine((d) => new Set(d.members.map((m) => m.key)).size === d.members.length, {
    message: "member keys must be unique",
    path: ["members"],
  });

const draftDocShape = {
  ref: DraftRef,
  action: DraftAction,
  title: z.string().trim().min(1),
  markdown: z.string().default(""),
  blockedBy: z
    .array(DraftRef)
    .refine((refs) => new Set(refs).size === refs.length, "blockedBy refs must be unique")
    .default([]),
};

// A proposed child is created. An issue is updated or canceled. A proposed child that the publish made in
// Linear can also be canceled: the API checks that its doc has a linearKey.
const refFitsAction = (d: { ref: string; action: DraftAction }) =>
  d.action === "create"
    ? NewRef.safeParse(d.ref).success
    : d.action === "update"
      ? IssueKey.safeParse(d.ref).success
      : DraftRef.safeParse(d.ref).success;
const refFitsActionMessage = {
  message: 'use a "new-<slug>" ref for create, an issue key for update, and either for cancel',
  path: ["ref"],
};

// The input of the save_draft tool and the payload of the API (ADR 0004).
export const SaveDraftDoc = z.object(draftDocShape).refine(refFitsAction, refFitsActionMessage);

// The runner supplies runId and turn: one turn ID for each query call.
export const SaveDraftDocRequest = z
  .object({ ...draftDocShape, runId: Id, turn: Id })
  .refine(refFitsAction, refFitsActionMessage);

export const DraftRun = z.object({ runId: Id });

// The runner stores the result of a step on the doc. "create" stores the key of the new issue.
// linearUpdatedAt: the updatedAt of the issue after the write of the step. It becomes the linearUpdatedAt
// of the doc, so a doc that is saved again does not read the write of the publish as a change in Linear.
// textHash: on "write", the sha256 hex of `${title}\n${description}` that Linear stored after the write. It
// becomes the textHash of the member of the issue, so the drift check compares against the text that the
// publish wrote, also after a save of the doc sets writtenAt to null.
export const MarkDraftDoc = z
  .object({
    runId: Id,
    step: DocPublishStep,
    linearKey: IssueKey.optional(),
    linearUpdatedAt: Timestamp.optional(),
    textHash: z.string().regex(/^[0-9a-f]{64}$/, "a sha256 hex").optional(),
  })
  .refine((m) => (m.step === "create") === (m.linearKey !== undefined), {
    message: 'give linearKey with the step "create" only',
    path: ["linearKey"],
  })
  .refine((m) => m.textHash === undefined || m.step === "write", {
    message: 'give textHash with the step "write" only',
    path: ["textHash"],
  });

// The runner ends the publish of the wakeup: it stores the failure, or sets completedAt.
export const FailPublish = z.object({ runId: Id, wakeupId: Id, failure: PublishFailure });
export const FinishPublish = z.object({ runId: Id, wakeupId: Id });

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

// --- Metrics -----------------------------------------------------------------

// The days of GET /metrics/prs with no from.
export const METRICS_DEFAULT_DAYS = 30;

// The query of GET /metrics/prs: the watches of the team with a prMergedAt from from to to, both included. from
// defaults to to - METRICS_DEFAULT_DAYS days, to defaults to now. With a team token and no team, the api uses the
// team of the token.
export const MetricsQuery = z
  .object({ team: Team, from: Timestamp.optional(), to: Timestamp.optional() })
  .refine((q) => q.from === undefined || q.to === undefined || Date.parse(q.from) <= Date.parse(q.to), {
    message: "from is after to",
    path: ["from"],
  });

// The status that ends a turn of a run.
export const TurnEndStatus = z.enum(["waiting", "interrupted", "done", "failed"]);

// A turn of a run: the claim or a change to running starts it, and the next change of status ends it. A chat turn on
// the run (a chat-reply wakeup, or chatBefore with no wakeup) is not a turn. startedAt - queuedAt is the slot wait.
// queuedAt: when the turn could start, not before the end of the turn before it. Turn 1: the createdAt of the run. A
// turn of wakeups: the createdAt of the latest wakeup, or its dueAt when later. Else the statusAt before the turn.
export const MetricsTurn = z.object({
  n: z.number().int().min(1),
  queuedAt: Timestamp,
  startedAt: Timestamp,
  // Null while the turn runs.
  endedAt: Timestamp.nullable(),
  endStatus: TurnEndStatus.nullable(),
  // The reason of the wakeup that started the turn. Null for turn 1, and for a turn with no wakeup.
  wakeupReason: WakeupReason.nullable(),
});

// A run of a merged PR. The times come from the columns of the run: claimedAt is the time of the first turn, and
// endedAt is the statusAt of a done or failed run. resumed: the runner gave a turn wakeup to the agent after the claim
// and before the end (the rule of the feed), so spanMs includes the waits between the turns and is an estimate.
// turns: the turns of the run, in order. Null for a claimed run from before the turn log: such a run keeps the
// estimate of spanMs.
export const MetricsRun = z.object({
  id: Id,
  kind: RunKind,
  status: RunStatus,
  error: z.string().nullable(),
  createdAt: Timestamp,
  claimedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  // claimedAt - createdAt. Null with no claim.
  slotWaitMs: z.number().int().nullable(),
  // endedAt - claimedAt. Null with no claim or no end.
  spanMs: z.number().int().nullable(),
  resumed: z.boolean(),
  bundleVersion: z.object({ bundle: BundleName, number: z.number().int().min(1) }).nullable(),
  // The settings version that the turn of the run loaded (Run.settingsVersion). Null for a run from before it, or when
  // the delete of its team removed the version (ADR 0036).
  settingsVersion: z.object({ team: Team, number: z.number().int().min(1) }).nullable(),
  // The runModels entry of the kind of the run in that version. A null model or effort: the run got the default of the
  // SDK, also for a kind with no entry. Null when settingsVersion is null, and for a kind that is not a model kind (ops,
  // review): such a run does not read run_models.
  modelSetting: z.object({ model: z.string().nullable(), effort: Effort.nullable() }).nullable(),
  // The distinct models of the usage rows of the run, in code point order. A model that is not the setting is for
  // example the model of a subagent or of an internal call of the SDK.
  usedModels: z.array(z.string()),
  usage: UsageTotals.nullable(),
  turns: z.array(MetricsTurn).nullable(),
});

const Count = z.number().int().min(0);

// The rework of a merged PR (WT-956). rounds and blockingFindings: the reviews of the repo and the number of the PR, also
// a review from before the current PR URL of the watch. The run counts are of the runs of the watch. questions: the
// questions of the runs, not the rows of record_decision. notTaken: the answers whose option key is not the
// recommendation, a free-text answer too, from the user or the overseer. An answer of the overseer on behalf of the user
// counts in user (ADR 0040). An answer from watchtower, which closes the question of a failed run, is not in notTaken.
export const MetricsRework = z.object({
  rounds: Count,
  blockingFindings: Count,
  // The sums of handoffOutcome over the handoff runs that have one. Null when no handoff run of the PR has a handoffOutcome:
  // a hand-back, a failed run and a run from before handoffOutcome record none, so the counts are not known.
  regrillBlocking: Count.nullable(),
  proofDefects: Count.nullable(),
  handoffRuns: Count,
  // The handoff runs with a handoffOutcome.
  outcomes: Count,
  mergeRuns: Count,
  answerRuns: Count,
  // The handoff runs with handedBack.
  handBacks: Count,
  // recorded: all the extractions of the watch.
  extractions: z.object({ recorded: Count, filed: Count, dropped: Count, fixed: Count }),
  questions: Count,
  notTaken: z.object({ user: Count, overseer: Count }),
});

// A watch with a merged PR, and all its runs other than chat and other than a canceled run (isCanceled), oldest first.
// createdAt: the time of the watch.
export const MetricsPr = z.object({
  watchId: Id,
  issue: IssueKey.nullable(),
  prUrl: z.string(),
  createdAt: Timestamp,
  prOpenedAt: Timestamp.nullable(),
  mergedAt: Timestamp,
  runs: z.array(MetricsRun),
  rework: MetricsRework,
});

// The agreement of Jev with the final decision (GET /metrics/jev). week: the Monday of the UTC week, as YYYY-MM-DD.
// extraction: the hints of the extractions of the team that the user filed, dropped or fixed in the range, by the
// week of decidedAt. Only the decisions of the user count (decidedBy user): an action of Jev, of the overseer, or a
// leftover that the merge filed (ADR 0016) is not in it. Only the newest hint of the extraction counts, for any
// question, so each extraction counts one time. hint: the action with the highest probability of the hint, not its
// answer. final: drop for dropped, fix for fixed, and for filed the start after the filing (scope or dev), else file.
// An unfiled or a fixing extraction, or one with no hint, is not in it.
export const JevExtractionRow = z.object({
  model: z.string(),
  week: z.string(),
  hint: ExtractionAction,
  final: ExtractionAction,
  count: z.number().int().min(1),
});
// The outcome of a handoff run: found when the slice grill of a full review found a blocker, the re-grills found a
// blocker, or the proof showed a defect, else clean. ADR 0031: a full run with a slice-grill blocker is the proxy for a
// blocker that a light review misses.
export const JevOutcome = z.enum(["clean", "found"]);
// handoff: the handoff runs of the watches of the team created in the range, by the week of createdAt, with the Jev
// model of the shape and an outcome. Only a review that Jev picked counts: reviewReason jev or jev-unsure. A run with no
// Jev answer (model null), with a review that a rule forced (size, review-path, hold-path), or with no outcome is not
// in it. Only the size rule gives skim, so no row has the skim review.
export const JevHandoffRow = z.object({
  model: z.string(),
  week: z.string(),
  review: HandoffReview,
  proof: HandoffProof,
  outcome: JevOutcome,
  count: z.number().int().min(1),
});
// The rows of each table: the newest week first, then by the other keys in their order.
export const JevAgreement = z.object({ extraction: z.array(JevExtractionRow), handoff: z.array(JevHandoffRow) });

// --- Errors ------------------------------------------------------------------

export const ApiError = z.object({
  error: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

export type MessageAuthor = z.infer<typeof MessageAuthor>;
export type MessageSubagent = z.infer<typeof MessageSubagent>;
export type Message = z.infer<typeof Message>;
export type CreateMessage = z.input<typeof CreateMessage>;
export type CreateAgentMessage = z.input<typeof CreateAgentMessage>;
export type ActivityKind = z.infer<typeof ActivityKind>;
export type ActivityStatus = z.infer<typeof ActivityStatus>;
export type ActivityAgent = z.infer<typeof ActivityAgent>;
export type Activity = z.infer<typeof Activity>;
export type CreateActivity = z.input<typeof CreateActivity>;
export type QuestionOption = z.infer<typeof QuestionOption>;
export type Answer = z.infer<typeof Answer>;
export type Question = z.infer<typeof Question>;
export type QuestionStatus = z.infer<typeof QuestionStatus>;
export type CreateQuestion = z.input<typeof CreateQuestion>;
export type AnswerQuestion = z.input<typeof AnswerQuestion>;
export type RecordDecision = z.input<typeof RecordDecision>;
export type UpdateQuestion = z.input<typeof UpdateQuestion>;
export type Severity = z.infer<typeof Severity>;
export type Side = z.infer<typeof Side>;
export type Triage = z.infer<typeof Triage>;
export type FindingAnswer = z.infer<typeof FindingAnswer>;
export type CreateFindingAnswer = z.input<typeof CreateFindingAnswer>;
export type Finding = z.infer<typeof Finding>;
export type FindingStatus = z.infer<typeof FindingStatus>;
export type Verdict = z.infer<typeof Verdict>;
export type FindingVerdict = z.infer<typeof FindingVerdict>;
export type CreateFindingVerdict = z.input<typeof CreateFindingVerdict>;
export type CloseReview = z.input<typeof CloseReview>;
export type CreateFinding = z.input<typeof CreateFinding>;
export type Review = z.infer<typeof Review>;
export type ListReviews = z.infer<typeof ListReviews>;
export type CreateReview = z.input<typeof CreateReview>;
export type ReplyRoundStatus = z.infer<typeof ReplyRoundStatus>;
export type Reply = z.infer<typeof Reply>;
export type ReplyRound = z.infer<typeof ReplyRound>;
export type CreateReply = z.input<typeof CreateReply>;
export type CreateReplyRound = z.input<typeof CreateReplyRound>;
export type UpdateReply = z.input<typeof UpdateReply>;
export type FinishReplyRound = z.input<typeof FinishReplyRound>;
export type PostedReply = z.input<typeof PostedReply>;
export type Wakeup = z.infer<typeof Wakeup>;
export type AckWakeup = z.input<typeof AckWakeup>;
export type WakeupReason = z.infer<typeof WakeupReason>;
export type Watch = z.infer<typeof Watch>;
export type Actor = z.infer<typeof Actor>;
export type FeedEventKind = z.infer<typeof FeedEventKind>;
export type FeedEvent = z.infer<typeof FeedEvent>;
export type FeedQuery = z.input<typeof FeedQuery>;
export type FeedPage = z.infer<typeof FeedPage>;
export type MetricsQuery = z.input<typeof MetricsQuery>;
export type Effort = z.infer<typeof Effort>;
export type TurnEndStatus = z.infer<typeof TurnEndStatus>;
export type MetricsTurn = z.infer<typeof MetricsTurn>;
export type MetricsRun = z.infer<typeof MetricsRun>;
export type MetricsRework = z.infer<typeof MetricsRework>;
export type MetricsPr = z.infer<typeof MetricsPr>;
export type JevExtractionRow = z.infer<typeof JevExtractionRow>;
export type JevOutcome = z.infer<typeof JevOutcome>;
export type JevHandoffRow = z.infer<typeof JevHandoffRow>;
export type JevAgreement = z.infer<typeof JevAgreement>;
export type CreateWatch = z.input<typeof CreateWatch>;
export type SetWatchPr = z.input<typeof SetWatchPr>;
export type SetFullHandoff = z.input<typeof SetFullHandoff>;
export type WatchWithRuns = z.infer<typeof WatchWithRuns>;
export type InProgressWatch = z.infer<typeof InProgressWatch>;
export type DoneWatch = z.infer<typeof DoneWatch>;
export type DoneHow = z.infer<typeof DoneHow>;
export type StartedWatch = z.infer<typeof StartedWatch>;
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
export type MergeDecision = z.infer<typeof MergeDecision>;
export type PutMergeVerdict = z.input<typeof PutMergeVerdict>;
export type MergedWatch = z.input<typeof MergedWatch>;
export type WatchPr = z.infer<typeof WatchPr>;
export type UnsettledPr = z.infer<typeof UnsettledPr>;
export type PathSpan = z.infer<typeof PathSpan>;
export type WatchPath = z.infer<typeof WatchPath>;
export type PrStateKind = z.infer<typeof PrStateKind>;
export type SetWatchPrState = z.input<typeof SetWatchPrState>;
export type MergedWatchResult = z.infer<typeof MergedWatchResult>;
export type ChatBefore = z.infer<typeof ChatBefore>;
export type Run = z.infer<typeof Run>;
export type HandBackReason = z.infer<typeof HandBackReason>;
export type HandBack = z.infer<typeof HandBack>;
export type DigestRun = z.infer<typeof DigestRun>;
export type DigestItem = z.infer<typeof DigestItem>;
export type Digest = z.infer<typeof Digest>;
export type HeldByPaths = z.infer<typeof HeldByPaths>;
export type ExchangeInput = z.infer<typeof ExchangeInput>;
export type ExchangeEnd = z.infer<typeof ExchangeEnd>;
export type ExchangeCommit = z.infer<typeof ExchangeCommit>;
export type ExchangeFacts = z.infer<typeof ExchangeFacts>;
export type Exchange = z.infer<typeof Exchange>;
export type LabelSource = z.infer<typeof LabelSource>;
export type LabelValue = z.infer<typeof LabelValue>;
export type ExchangeLabel = z.infer<typeof ExchangeLabel>;
export type PutMark = z.infer<typeof PutMark>;
export type UsageSource = z.infer<typeof UsageSource>;
export type CostBasis = z.infer<typeof CostBasis>;
export type ModelUsage = z.infer<typeof ModelUsage>;
export type CreateUsage = z.input<typeof CreateUsage>;
export type UsageTotals = z.infer<typeof UsageTotals>;
export type UsagePr = z.infer<typeof UsagePr>;
export type HandoffProof = z.infer<typeof HandoffProof>;
export type HandoffReview = z.infer<typeof HandoffReview>;
export type ShapeReason = z.infer<typeof ShapeReason>;
export type HandoffShape = z.infer<typeof HandoffShape>;
export type HandoffOutcome = z.infer<typeof HandoffOutcome>;
export type RunStackService = z.infer<typeof RunStackService>;
export type RunStack = z.infer<typeof RunStack>;
export type PutRunStack = z.input<typeof PutRunStack>;
export type RunDocumentAction = z.infer<typeof RunDocumentAction>;
export type RunDocument = z.infer<typeof RunDocument>;
export type PutRunDocument = z.input<typeof PutRunDocument>;
export type RunKind = z.infer<typeof RunKind>;
export type StartKind = z.infer<typeof StartKind>;
export type OpsAction = z.infer<typeof OpsAction>;
export type OpsFollowUp = z.infer<typeof OpsFollowUp>;
export type ClaimQuery = z.input<typeof ClaimQuery>;
export type OpenPrs = z.infer<typeof OpenPrs>;
export type RunListQuery = z.input<typeof RunListQuery>;
export type StartOps = z.input<typeof StartOps>;
export type PutSupervisor = z.input<typeof PutSupervisor>;
export type SupervisorReport = z.infer<typeof SupervisorReport>;
export type OpsState = z.infer<typeof OpsState>;
export type ReleasePr = z.infer<typeof ReleasePr>;
export type ReleaseCommit = z.infer<typeof ReleaseCommit>;
export type ReleaseStatus = z.infer<typeof ReleaseStatus>;
export type Release = z.infer<typeof Release>;
export type ReleaseListItem = z.infer<typeof ReleaseListItem>;
export type PutRelease = z.input<typeof PutRelease>;
export type ReleaseListQuery = z.infer<typeof ReleaseListQuery>;
export type PutPublish = z.infer<typeof PutPublish>;
// The result of ops.start in the client. POST /ops answers only the run: 201 when it starts, 409 when another
// ops run of the team is active. started: false on the 409, and run is that ops run.
export type OpsStartResult = { started: boolean; run: Run };
export type RunStatus = z.infer<typeof RunStatus>;
export type CreateRun = z.input<typeof CreateRun>;
export type StartWatchRun = z.input<typeof StartWatchRun>;
export type UpdateRun = z.input<typeof UpdateRun>;
export type InterruptRun = z.input<typeof InterruptRun>;
export type PutExchangeCommits = z.infer<typeof PutExchangeCommits>;
export type Team = z.infer<typeof Team>;
export type TeamFilter = z.input<typeof TeamFilter>;
export type InProgressQuery = z.input<typeof InProgressQuery>;
export type AskListQuery = z.input<typeof AskListQuery>;
export type SightingListQuery = z.input<typeof SightingListQuery>;
export type TeamQuery = z.input<typeof TeamQuery>;
export type IssuePr = z.infer<typeof IssuePr>;
export type IssueBlocker = z.infer<typeof IssueBlocker>;
export type IssueBlocking = z.infer<typeof IssueBlocking>;
export type Issue = z.infer<typeof Issue>;
export type IssueTitle = z.infer<typeof IssueTitle>;
export type IssueStatusSpan = z.infer<typeof IssueStatusSpan>;
export type UpsertIssue = z.input<typeof UpsertIssue>;
export type IssueCursor = z.infer<typeof IssueCursor>;
export type IssueSyncStatus = z.infer<typeof IssueSyncStatus>;
export type SyncIssues = z.input<typeof SyncIssues>;
export type CheckoutUpdateStatus = z.infer<typeof CheckoutUpdateStatus>;
export type ReportCheckout = z.infer<typeof ReportCheckout>;
export type CheckoutReport = z.infer<typeof CheckoutReport>;
export type CheckoutState = z.infer<typeof CheckoutState>;
export type DiskSpace = z.infer<typeof DiskSpace>;
export type ReportDisk = z.infer<typeof ReportDisk>;
export type DiskReport = z.infer<typeof DiskReport>;
export type DiskState = z.infer<typeof DiskState>;
export type StackReport = z.infer<typeof StackReport>;
export type PutStacks = z.input<typeof PutStacks>;
export type StackRun = z.infer<typeof StackRun>;
export type Stacks = z.infer<typeof Stacks>;
export type ClaimStop = z.infer<typeof ClaimStop>;
export type UsageLimit = z.infer<typeof UsageLimit>;
export type ReportRunner = z.input<typeof ReportRunner>;
export type RunnerSlots = z.infer<typeof RunnerSlots>;
export type RunnerCode = z.infer<typeof RunnerCode>;
export type TargetRepo = z.infer<typeof TargetRepo>;
export type UnmatchedPaths = NonNullable<TargetRepo["unmatchedPaths"]>;
export type LinearCheck = z.infer<typeof LinearCheck>;
export type RunnerReport = z.infer<typeof RunnerReport>;
export type RunnerState = z.infer<typeof RunnerState>;
export type RunnerTeam = z.infer<typeof RunnerTeam>;
export type RunnerList = z.infer<typeof RunnerList>;
export type Health = z.infer<typeof Health>;
export type HealthQuery = z.infer<typeof HealthQuery>;
export type TakeLease = z.infer<typeof TakeLease>;
export type ReleaseLease = z.infer<typeof ReleaseLease>;
export type RunnerLease = z.infer<typeof RunnerLease>;
export type StartDrain = z.infer<typeof StartDrain>;
export type EndDrainQuery = z.input<typeof EndDrainQuery>;
export type StopDrainQuery = z.input<typeof StopDrainQuery>;
export type RunnerDrain = z.infer<typeof RunnerDrain>;
// The result of a take. held: false when another runner holds the lease and it did not expire: lease is
// that holder.
export type LeaseResult = { held: boolean; lease: RunnerLease };
export type DoneIssue = z.infer<typeof DoneIssue>;
export type DoneRow = z.infer<typeof DoneRow>;
export type Extraction = z.infer<typeof Extraction>;
export type ExtractionStatus = z.infer<typeof ExtractionStatus>;
export type ExtractionPage = z.infer<typeof ExtractionPage>;
export type ExtractionDecider = z.infer<typeof ExtractionDecider>;
export type Via = z.infer<typeof Via>;
export type RecordExtraction = z.input<typeof RecordExtraction>;
export type FileExtraction = z.input<typeof FileExtraction>;
export type FileThen = z.infer<typeof FileThen>;
export type LinkExtraction = z.input<typeof LinkExtraction>;
export type FailExtraction = z.input<typeof FailExtraction>;
export type FixedExtraction = z.input<typeof FixedExtraction>;
export type AskStatus = z.infer<typeof AskStatus>;
export type Ask = z.infer<typeof Ask>;
export type RecordAsk = z.input<typeof RecordAsk>;
export type CheckStatus = z.infer<typeof CheckStatus>;
export type CheckResultKind = z.infer<typeof CheckResultKind>;
export type Check = z.infer<typeof Check>;
export type RecordCheck = z.input<typeof RecordCheck>;
export type RecordCheckResult = z.input<typeof RecordCheckResult>;
export type WaitingChecks = z.infer<typeof WaitingChecks>;
export type SearchStatus = z.infer<typeof SearchStatus>;
export type SearchSource = z.infer<typeof SearchSource>;
export type RecordSearch = z.input<typeof RecordSearch>;
export type Search = z.infer<typeof Search>;
export type SearchInjection = z.infer<typeof SearchInjection>;
export type DropReason = z.infer<typeof DropReason>;
export type DropChecks = z.input<typeof DropChecks>;
export type ExtractionAction = z.infer<typeof ExtractionAction>;
export type ExtractionHint = z.infer<typeof ExtractionHint>;
export type CreateExtractionHint = z.input<typeof CreateExtractionHint>;
export type DialogMessage = z.infer<typeof DialogMessage>;
export type PendingExtractionHint = z.infer<typeof PendingExtractionHint>;
export type SuggestIssues = z.input<typeof SuggestIssues>;
export type Suggestion = z.infer<typeof Suggestion>;
export type SuggestionItem = Suggestion["items"][number];
export type CreateSuggestion = z.input<typeof CreateSuggestion>;
export type SightingStatus = z.infer<typeof SightingStatus>;
export type Sighting = z.infer<typeof Sighting>;
export type SightingAction = z.infer<typeof SightingAction>;
export type HintAnswer = z.infer<typeof HintAnswer>;
export type SightingHint = z.infer<typeof SightingHint>;
export type CreateSightingHint = z.input<typeof CreateSightingHint>;
export type PendingHint = z.infer<typeof PendingHint>;
export type DecideSighting = z.input<typeof DecideSighting>;
export type NewRef = z.infer<typeof NewRef>;
export type DraftRef = z.infer<typeof DraftRef>;
export type DraftAction = z.infer<typeof DraftAction>;
export type EpicMember = z.infer<typeof EpicMember>;
export type DraftDoc = z.infer<typeof DraftDoc>;
export type ScopingDraft = z.infer<typeof ScopingDraft>;
export type OpenDraft = z.input<typeof OpenDraft>;
export type SaveDraftDoc = z.input<typeof SaveDraftDoc>;
export type SaveDraftDocRequest = z.input<typeof SaveDraftDocRequest>;
export type DraftRun = z.input<typeof DraftRun>;
export type PublishStep = z.infer<typeof PublishStep>;
export type DocPublishStep = z.infer<typeof DocPublishStep>;
export type PublishFailure = z.infer<typeof PublishFailure>;
export type MarkDraftDoc = z.input<typeof MarkDraftDoc>;
export type FailPublish = z.input<typeof FailPublish>;
export type FinishPublish = z.input<typeof FinishPublish>;
export type ApiError = z.infer<typeof ApiError>;
export type BundleName = z.infer<typeof BundleName>;
export type BundlePath = z.infer<typeof BundlePath>;
export type BundleFile = z.infer<typeof BundleFile>;
export type BundleVersion = z.infer<typeof BundleVersion>;
export type BundleVersionSummary = z.infer<typeof BundleVersionSummary>;
export type Bundle = z.infer<typeof Bundle>;
export type CreateBundle = z.input<typeof CreateBundle>;
export type WriteBundleVersion = z.input<typeof WriteBundleVersion>;
export type SetTeamBundle = z.input<typeof SetTeamBundle>;
export type TeamTokenCreate = z.input<typeof TeamTokenCreate>;
export type TeamToken = z.infer<typeof TeamToken>;
export type TeamTokenCreated = z.infer<typeof TeamTokenCreated>;
export type TeamDeleted = z.infer<typeof TeamDeleted>;
export type TokenSelf = z.infer<typeof TokenSelf>;
export type TeamTokenPayload = z.infer<typeof TeamTokenPayload>;
