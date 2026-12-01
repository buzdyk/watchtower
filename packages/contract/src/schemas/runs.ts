import { z } from "zod";
import { Id, INT4_MAX, IssueKey, Team, Timestamp } from "./base.ts";
import { Sha } from "./activity.ts";
import { HttpUrl } from "./internal.ts";
import { Suggestion } from "./suggestions.ts";
import { Search, START_A_CHAT } from "./searches.ts";
import { Actor, Watch } from "./watches.ts";
import { UsageTotals } from "./usage.ts";
import { OpsAction, OpsFollowUp, StoredHandoffOutcome, StoredHandoffShape } from "./handoff.ts";

// --- Runs --------------------------------------------------------------------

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
  // The active check run that a queued check run waits for: a check run of the team of its watch, other than this
  // run, that is running, waiting or interrupted. The claim skips the queued check run until that run ends (ADR
  // 0027). Computed on read. release: the release that started the active check run, null when no check of the run
  // names one. Null for each other run.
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

// The statuses of a sighting on which Dev starts a dev run. The user decides when an issue is ready for dev (ADR 0003).
export const SIGHTING_DEV_STATUSES: readonly string[] = ["Backlog", "Scoping", SCOPED_STATUS];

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

export type Effort = z.infer<typeof Effort>;
export type CreateWatch = z.input<typeof CreateWatch>;
export type SetWatchPr = z.input<typeof SetWatchPr>;
export type SetFullHandoff = z.input<typeof SetFullHandoff>;
export type WatchWithRuns = z.infer<typeof WatchWithRuns>;
export type StartedWatch = z.infer<typeof StartedWatch>;
export type ChatBefore = z.infer<typeof ChatBefore>;
export type Run = z.infer<typeof Run>;
export type HandBackReason = z.infer<typeof HandBackReason>;
export type HandBack = z.infer<typeof HandBack>;
export type HeldByPaths = z.infer<typeof HeldByPaths>;
export type RunStackService = z.infer<typeof RunStackService>;
export type RunStack = z.infer<typeof RunStack>;
export type PutRunStack = z.input<typeof PutRunStack>;
export type RunDocumentAction = z.infer<typeof RunDocumentAction>;
export type RunDocument = z.infer<typeof RunDocument>;
export type PutRunDocument = z.input<typeof PutRunDocument>;
export type RunKind = z.infer<typeof RunKind>;
export type StartKind = z.infer<typeof StartKind>;
export type RunListQuery = z.input<typeof RunListQuery>;
// The result of ops.start in the client. POST /ops answers only the run: 201 when it starts, 409 when another
// ops run of the team is active. started: false on the 409, and run is that ops run.
export type OpsStartResult = { started: boolean; run: Run };
export type RunStatus = z.infer<typeof RunStatus>;
export type CreateRun = z.input<typeof CreateRun>;
export type StartWatchRun = z.input<typeof StartWatchRun>;
export type BundleName = z.infer<typeof BundleName>;
