import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createSdkMcpServer,
  type HookCallback,
  type Options,
  type SDKMessage,
  type SDKRateLimitInfo,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApiRequestError,
  type ChatBefore,
  LEASE_TTL_MS,
  type Client,
  DEV_STATUSES,
  type DiskSpace,
  type EpicMember,
  type InProgressWatch,
  isClosed,
  isUnfiledBlock,
  type MessageSubagent,
  type Question,
  type Reply,
  type ReplyRound,
  type ReplyRoundStatus,
  type ReportDisk,
  type Run,
  type ScopingDraft,
  RunKind,
  RUN_IS_RUNNING,
  RUN_IS_STOPPED,
  STOPPED_BY_USER,
  WAKEUP_NOT_PENDING,
  SCOPED_STATUS,
  samePr,
  UnreadableBodyError,
  UnreadableRunError,
  type Wakeup,
  type WaitingChecks,
  SIGHTING_DEV_STATUSES,
} from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { abortable } from "./abort.ts";
import { answerComment } from "./activity.ts";
import { type CheckoutPort, type CheckoutUpdate, failure, toReport } from "./checkout.ts";
import { type AutoMerge, DEFAULT_CONFIG, type DevAfterScoping, type HandoffAfterDev, type MergeMain } from "./config.ts";
import { contractReader } from "./contract-check.ts";
import { DOCKER_DISK, type DiskPort, formatGib, lowDisks, PRUNE_COOLDOWN_MS } from "./disk.ts";
import type { ChangeStream } from "./events.ts";
import { LINEAR_SERVER, pushGate } from "./gate.ts";
import type { GitHubPort, OpenPr, PrState } from "./github.ts";
import { createBranchFiles } from "./branch-files.ts";
import { createHints } from "./hints.ts";
import type { JevPort } from "./jev.ts";
import { HAND_BACK, SAVE_ISSUE_DOCUMENT } from "./issue-tools.ts";
import { LinearLastingError, type LinearPort } from "./linear.ts";
import { createLinearMcp, linearProxy } from "./linear-mcp.ts";
import type { ExecResult } from "./ops.ts";
import { changedIssues, changedSection, epicMember, PublishError, publishDraft, publishedIssues, readEpic } from "./publish.ts";
import {
  answerPrompt,
  answersPrompt,
  chatPrompt,
  chatReplyPrompt,
  checkPrompt,
  checkSystemAppend,
  handoffPrompt,
  issueLinkNote,
  issuePrompt,
  mergePrompt,
  prNumber,
  resumePrompt,
  systemAppend,
  withIssueLine,
  withUserMessage,
} from "./prompts.ts";
import { masked, secretValues, sessionEnv } from "./run-env.ts";
import { createMergeCheck } from "./merge-check.ts";
import { createPublishCheck } from "./publish-check.ts";
import { createProcessPort, type KillResult, type ProcessPort } from "./processes.ts";
import { ACTIVE, branchFilesOf, createOrder } from "./order.ts";
import { retryPost } from "./post.ts";
import { prRepo, recordsChecks, type RunnerRepos } from "./repos.ts";
import { createSync } from "./sync.ts";
import { activityLog } from "./tool-activity.ts";
import { createWebSearch, type WebSearch } from "./search.ts";
import { ASK_QUESTION, createToolset, type Toolset } from "./tools.ts";
import type { StackReportPort } from "./stack-report.ts";
import type { StackSweepPort } from "./stacks.ts";
import { periodic } from "./periodic.ts";
import { inWorktrees, type WorktreePort } from "./worktree.ts";

export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export type RunnerDeps = {
  client: Client;
  query: QueryFn;
  linear: LinearPort;
  github: GitHubPort;
  worktrees: WorktreePort;
  // The branch that implementation PRs go into.
  prBase?: string;
  // The runner env. Agents get it without the secrets.
  env?: NodeJS.ProcessEnv;
  // Gives each agent the read tools of the Linear MCP server, through a proxy in the runner.
  // The token stays in the runner process. An agent gets neither the token nor the remote server.
  linearToken?: string;
  linearMcp?: typeof createLinearMcp;
  // The most agent turns at a time: the claimed runs and the resume turns of the poll.
  maxRuns?: number;
  // The repo of Watch Tower and the target repo (ADR 0024). A run gets record_check only when the two are the same
  // repo, and the merged-PR poll drops the waiting checks of a PR in another repo than Watch Tower. Without it, each
  // run gets record_check and the poll drops no check of another repo.
  repos?: RunnerRepos;
  toolset?: typeof createToolset;
  // The search sessions of search_web in a scoping run or a chat (ADR 0030). Without it, the runner makes one with
  // query, client and env.
  webSearch?: WebSearch;
  heartbeatMs?: number;
  // The most time between two ticks of the serve loop. With changes, a tick also starts at once on a
  // ready of the stream and on a change of WAKE_TOPICS, so the poll is only the fallback.
  pollMs?: number;
  // The changes of the store, from GET /events. Without it, the serve loop only polls.
  changes?: ChangeStream;
  // The least time between two syncs of the Linear issues. A tick of the serve loop starts a sync
  // when this time has passed since the last one started.
  syncMs?: number;
  // Gives each open sighting a hint (dev or scoping), and each unfiled extraction a probability for each action.
  // Without it (no JEV_API_TOKEN), sightings and extractions get no hint.
  jev?: JevPort;
  // The least time between two rounds of hints.
  hintMs?: number;
  // The time after the first failed try to file an extraction. When it has passed, the next failed
  // try reports the error to the API and stops. A lasting Linear error stops after the first try.
  fileGiveUpMs?: number;
  // Fast-forwards the primary checkout to its base. Without it, nothing updates the checkout.
  checkout?: CheckoutPort;
  // The least time between two updates of the primary checkout. A run that starts there updates it first.
  checkoutMs?: number;
  // Reads the free space of the disks before each claim, and before a poll resumes a run. Below its
  // limit, the runner claims no run and resumes no run. Without it, the runner does not check the disks.
  disk?: DiskPort;
  // The most time between two reports of the disks to the API. A change of the low disks or of the read
  // errors reports at once.
  diskReportMs?: number;
  // Stops the stack of each worktree of a done watch, and each orphan stack (WT-634). Without it, the runner
  // stops no stack. Its make down runs in a slot of the queue of worktrees.serial: a resume in a worktree waits
  // for the slot of the sweep that runs, not for a make worktree.
  stacks?: StackSweepPort;
  // The least time between two sweeps of the stacks. The first tick sweeps.
  stackSweepMs?: number;
  // Reports the stack of each worktree to the newest run of that worktree (WT-158). Without it, the runner reports
  // no stack. The report only reads Docker.
  stacksReport?: StackReportPort;
  // The least time between two passes of the report of the stacks. The first tick reports.
  stackReportMs?: number;
  // The wait after a claim stops on a run with no readable ID, before the runner claims again. Each stop in
  // a row doubles the wait, up to CLAIM_RETRY_MAX_MS.
  claimRetryMs?: number;
  // The least time between two checks for open PRs that are behind origin/<prBase>, between two checks
  // for merged PRs, and between two merge checks.
  mergeMs?: number;
  // The most merge runs that are active at a time, so that a busy base does not fill maxRuns. The
  // runner queues no merge run while this many are active. 0: the runner queues no merge run.
  maxMergeRuns?: number;
  // When the runner queues a merge run: merge_main of watchtower.yaml (MergeMain in config.ts).
  mergeMain?: MergeMain;
  // Whether the runner queues a handoff run when an implementation or merge run ends done with a PR: handoff_after_dev
  // of watchtower.yaml (HandoffAfterDev in config.ts).
  handoffAfterDev?: HandoffAfterDev;
  // Whether the runner queues a dev run for each published issue in Todo when a publish ends a scoping run done:
  // dev_after_scoping of watchtower.yaml (DevAfterScoping in config.ts).
  devAfterScoping?: DevAfterScoping;
  // The checkout that gh of the publish check runs in: the checkout of the runner cli, not WATCHTOWER_REPO (ADR 0026).
  // Without it, the runner publishes no release.
  publishCwd?: string;
  // Whether the merge check merges a PR that the merge rule gives merge, and the hold paths of the rule:
  // auto_merge and merge_hold_paths of watchtower.yaml (ADR 0021).
  autoMerge?: AutoMerge;
  mergeHoldPaths?: string[];
  // The number of the test PR in WATCHTOWER_REPO: release_test_pr of watchtower.yaml. A check run then gets the test
  // tools, which write only to this PR and its watch (ADR 0027). They need the target repo of repos.
  releaseTestPr?: number | null;
  // The time in milliseconds, as Date.now gives it.
  now?: () => number;
  log?: (message: string) => void;
  // The ID and the pid of this runner process for the runner lease. The ID is new for each process.
  lease?: { runner: string; pid: number };
  // Kills the processes of a run that the user stopped, by the env marker of the run. Without it, the port on /proc.
  processes?: ProcessPort;
};

// How serve ended: the signal stopped it, or another runner took the lease.
export type ServeEnd = "stopped" | "lost";

// The longest wait for an answer to a take of the lease. A take that times out skips the tick.
const LEASE_TIMEOUT_MS = 10_000;
// The longest wait for each ack of a delivered wakeup, in the poll and at the stop. It is half of STOP_TIMEOUT of make runner
// (10 s), so that the release of the lease after the acks can get time before the SIGKILL. This is best effort:
// the acks after the turns can wait STOP_ACK_TIMEOUT_MS again, and the release can wait LEASE_TIMEOUT_MS.
// A SIGKILL before an ack ends is a crash: the next runner can give that wakeup a turn. A SIGKILL before the
// release leaves the lease until it expires.
export const STOP_ACK_TIMEOUT_MS = 5_000;
// The longest time between two renews of the lease that this runner holds. It is well below LEASE_TTL_MS,
// so that the lease stays when some renews in a row fail or time out.
export const LEASE_RENEW_MS = 10_000;
// A claim needs a renew that is newer than this age. A take that the API answered after this age can be
// near its end, and another runner can hold the lease then.
const LEASE_CLAIM_AGE_MS = LEASE_TTL_MS - LEASE_TIMEOUT_MS;
// The clock of the abort deadline and of the claim age. setTimeout runs on a monotonic clock, so a jump of the
// wall clock (Date.now) does not move the deadline.
const monotonic = () => performance.now();

export type StartInput = {
  // The kind of the run. A run without a kind gets it from the Linear status of its issue.
  kind: RunKind;
  prompt: string;
  cwd: string;
  // A scoping run has no worktree and no branch.
  branch: string | null;
  worktree: string | null;
  // The open PR of the branch that a handoff, merge or answer run works on. The start checked that it is the PR of
  // the watch.
  prUrl?: string;
  // The commit of origin/<base> that a merge run merges.
  baseSha?: string;
  // In a dev run: the branch on origin that its worktree started from, and that its PR goes into. The API keeps
  // it, so that a resume and a worktree that is made again from origin keep it.
  base?: string;
  // A scoping run on an issue opens the draft of the epic with these members: the issue first,
  // then its children.
  epic?: EpicMember[];
  // Runs at the init message of the SDK in the first turn of the run.
  onInit?: () => Promise<void>;
};

// A run as the runner works on it. A handoff, merge or answer run that the runner just started has the PR that
// the start checked. A resumed run has none: the turn checks the PR of the watch again.
type Working = Run & { checkedPr?: string };

// The options of a turn of the agent. Names, not places, so that a new option cannot move another.
type TurnOptions = {
  // The Agent SDK session that the turn resumes.
  resumeId?: string | null;
  onStart?: () => Promise<unknown>;
  // True for a chat or review turn of a run that waits, and for its restart or usage-limit turn. The turn leaves
  // the run waiting, also when it fails.
  keepWaiting?: boolean;
  // True for a turn on a chat message, and for a restart or usage-limit turn that completes a cut chat turn. A
  // chat turn on a run that handed back must not need a PR.
  chat?: boolean;
  // The status and the error of the run before the chat turn. Undefined when the run was not done, failed or
  // waiting, and for a turn that is not a chat turn. A review turn on a waiting run has the waiting status.
  chatBefore?: ChatBefore;
  // Runs after the agent ends the turn without an error, before the run gets its status.
  afterTurn?: () => Promise<void>;
  // Stops the beats of the run. The beats start before the turn, so a slow PR check does not stop them.
  stopBeats?: () => void;
  // Runs at the init message of the SDK, when the agent starts. It logs its errors.
  onInit?: () => Promise<void>;
  // The status and the error of the run before the lock of a resume turn. A stop before the turn starts puts
  // the run back to them. Undefined in the first turn of a claimed run.
  before?: { status: Run["status"]; error: string | null };
};

// interrupted: the runner stopped before the turn ended, or a Claude usage limit stopped it. A runner-restarted
// or usage-limit wakeup resumes the run.
export type Outcome = "done" | "waiting" | "interrupted" | "failed";

// How a turn ended. usageLimit: a Claude usage limit stopped the turn. resumeAt: the end of the pause, in
// milliseconds. limit: the rateLimitType of the SDK.
type TurnEnd = {
  outcome: Outcome;
  error: string | null;
  usageLimit?: { resumeAt: number; limit: string | null };
  prUrl?: string;
  handedBack?: boolean;
  // True when stop() came before the turn started: the runner did not call onStart and query().
  stoppedBeforeStart?: boolean;
  // True when the user stopped the run (STOPPED_BY_USER). The api failed the run and locked it.
  stoppedByUser?: boolean;
};

const STOPPED = "The runner stopped before the turn ended.";
// The error of a turn that the runner aborted when it had no held renew of the lease for LEASE_TTL_MS (WT-589).
export const LEASE_LAPSED = `The runner aborted the turn: no renew of the runner lease held for ${LEASE_TTL_MS / 1000} s.`;
const NO_HEARTBEAT = "No heartbeat. The runner stopped without a clean shutdown.";
// The missed heartbeats after which a running run that no runner process runs is interrupted.
const STALE_BEATS = 3;
// The most base PRs that the merged check follows from the base of a stacked PR.
const MAX_BASE_LEVELS = 5;
// The longest time that the end of a turn waits for the activity posts. An API that does not answer does
// not hold the status of the run.
export const ACTIVITY_FLUSH_MS = 30_000;
// The reason of a check while a turn runs in the primary checkout. A skip gives it after the blocker of
// an update, or alone when no blocker stops an update.
const TURN_IN_CHECKOUT = "a turn runs in the checkout";

// The topics of the store that can give the runner work: a queued run, or a pending wakeup.
export const WAKE_TOPICS: ReadonlySet<string> = new Set(["runs", "wakeups"]);

// The longest wait before a claim after a stop.
const CLAIM_RETRY_MAX_MS = 60 * 60_000;

// The reason of the claim stop when the contract of the runner is not the contract of the api. It has no
// period at its end, as the other reasons: the log and the Dashboard add one.
export const CONTRACT_STOP =
  "The contract of this runner is not the contract of the api. Restart the runner: make runner, or the runner action of the Ops page";

// The pause at a Claude usage limit when the SDK gives no reset time, or a reset time that is less than
// USAGE_LIMIT_MIN_MS ahead.
export const USAGE_LIMIT_DELAY_MS = 15 * 60_000;
const USAGE_LIMIT_MIN_MS = 60_000;

// The wakeups whose turn completes a turn that was cut: a stop of the runner, or a usage limit.
const CUT = new Set<string>(["runner-restarted", "usage-limit"]);
// The wakeups of an answer of the user. A review-disputed wakeup is not in the set: it is a verdict of the reviewer
// run, so its block gets no "Your answer waits" note.
const ANSWERED = new Set<string>(["question-answered", "review-answered"]);

// The block of an answer or chat-reply wakeup whose change to running got a 409. watchId and issue: the watch
// and the issue of the run. While a running run has the same watch or the same issue, each change to running
// gets a 409. seen: the count of runs changes at the start of the resume, or null when serve read no stream then.
// noted: the messages of the watch have the note of the wakeup.
type Block = { watchId: string; issue: string | null; seen: number | null; noted: boolean };

// A pause of the runner at a usage limit, in milliseconds by the clock of the runner. limit: the
// rateLimitType of the SDK, or null when the runner does not know it.
type Pause = { since: number; until: number; limit: string | null };

// The start of the note of a failed turn in the messages of the watch. A turn that put text of the agent in
// the messages replied, so the note does not say that the agent could not reply.
function failedTurn(replied: boolean): string {
  return replied ? "The turn of the agent failed" : "The agent could not reply";
}

const SERVER = "watchtower";
// The wakeups that start no agent turn.
const NO_TURN = new Set<string>(["scoping-complete", "file-extraction", "send-replies", "run-stopped"]);
const BASE_TOOLS = ["Read", "Glob", "Grep"];
const IMPLEMENTATION_TOOLS = [...BASE_TOOLS, "Edit", "Write", "Bash"];
// A handoff run starts subagents and runs the skills of /handoff-pr (ADR 0009).
const HANDOFF_TOOLS = [...IMPLEMENTATION_TOOLS, "Agent", "Skill"];
const HANDOFF_SKILLS = ["handoff-pr", "grill-pr", "grill-pr-review", "proof-pr"];
// An answer run has the tools of a handoff run, and only the skills of /answer-pr (ADR 0025).
const ANSWER_SKILLS = ["answer-pr", "grill-pr"];
// The statuses of a reply round whose fix commits are not on origin yet. A sent or superseded round lets a merge
// run go on, and so does a failed round with each reply posted (unsent()).
const UNSENT_ROUNDS: readonly ReplyRoundStatus[] = ["draft", "sending", "failed"];

// True when a reply round holds a merge run. A send posts only after its push, so a failed round with each reply
// that is not dropped posted has its fix commits on origin: only a resolve is left.
function unsent(round: ReplyRound): boolean {
  if (!UNSENT_ROUNDS.includes(round.status)) return false;
  if (round.status !== "failed") return true;
  const live = round.replies.filter((r) => !r.dropped);
  return live.length === 0 || live.some((r) => r.postedAt === null);
}
// The lines at the end of the output of make prune that the log keeps.
const PRUNE_LOG_LINES = 10;
// A chat reads the checkout and writes nothing to it (ADR 0019). The disallow list is a second guard on the tools list.
const CHAT_TOOLS = BASE_TOOLS;
// A chat reads the web only through search_web (ADR 0030).
const CHAT_DISALLOWED = ["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"];
// A chat loads the setup of a normal Claude Code session (ADR 0011).
const CHAT_SETTINGS: NonNullable<Options["settingSources"]> = ["user", "project", "local"];

// The notes of a chat run when the linear server of the chat does not work. Each run gets each note at most once.
// The linear server of a chat is the server of .mcp.json. It sends LINEAR_TOKEN in a header (ADR 0011).
const LINEAR_TOKEN_FIX =
  "The server sends LINEAR_TOKEN of the devcontainer in a header. When the token is missing or not valid, set a Linear API key as LINEAR_TOKEN in .devcontainer/.env, then rebuild the container.";
// What to do for each status of the linear server that gets the Linear note. A pending server can
// still connect, so it gets no note.
const LINEAR_FIXES = new Map<string | null, string>([
  [
    null,
    "The chat takes the server from .mcp.json in the primary checkout of the runner. Make sure that .mcp.json has the linear server, and that the settings of Claude Code allow it.",
  ],
  ["failed", LINEAR_TOKEN_FIX],
  ["needs-auth", LINEAR_TOKEN_FIX],
  [
    "disabled",
    "The settings of Claude Code disable the server. Enable it in the settings, or with /mcp in claude in the primary checkout of the runner.",
  ],
]);
// The Linear note for the status of the linear server, or null when the status gets no note.
export function linearNote(status: string | null): string | null {
  const fix = LINEAR_FIXES.get(status);
  if (fix === undefined) return null;
  const state = status === null ? "is not in the setup of the chat" : `has the status ${status}`;
  return `The linear MCP server ${state}, so this chat cannot read or write Linear. ${fix}`;
}
// Each Linear note: a run gets at most one Linear note, also when the status changes between turns.
const LINEAR_NOTES = [...LINEAR_FIXES.keys()].map((status) => linearNote(status)!);
// The live statuses in which the dev run of Dev on a sighting starts: the sighting statuses, and DEV_STATUSES.
const SIGHTING_DEV_RUN_STATUSES = [...new Set([...SIGHTING_DEV_STATUSES, ...DEV_STATUSES])];
const KIND_FOR_STATUS: Record<string, "scoping" | "implementation"> = {
  Scoping: "scoping",
  [SCOPED_STATUS]: "implementation",
};

// The Linear status of the issue of a filed extraction, from the then of its file-extraction wakeup.
export function filingStatus(then: Wakeup["then"]): string {
  if (then === "scope") return "Scoping";
  if (then === "dev") return SCOPED_STATUS;
  return "Backlog";
}

export function createRunner({
  client,
  query,
  linear,
  github,
  worktrees,
  prBase = "main",
  env = process.env,
  linearToken,
  linearMcp = createLinearMcp,
  maxRuns = DEFAULT_CONFIG.maxRuns,
  repos,
  toolset = createToolset,
  webSearch,
  heartbeatMs = 30_000,
  pollMs = 5_000,
  changes,
  syncMs = 60_000,
  jev,
  hintMs = 30_000,
  fileGiveUpMs = 10 * 60_000,
  checkout,
  checkoutMs = 60_000,
  disk,
  diskReportMs = 60_000,
  stacks,
  stackSweepMs = 5 * 60_000,
  stacksReport,
  stackReportMs = 30_000,
  claimRetryMs = 60_000,
  mergeMs = 60_000,
  maxMergeRuns = 2,
  mergeMain = DEFAULT_CONFIG.mergeMain,
  handoffAfterDev = DEFAULT_CONFIG.handoffAfterDev,
  devAfterScoping = DEFAULT_CONFIG.devAfterScoping,
  autoMerge = DEFAULT_CONFIG.autoMerge,
  mergeHoldPaths = DEFAULT_CONFIG.mergeHoldPaths,
  publishCwd,
  releaseTestPr = DEFAULT_CONFIG.releaseTestPr,
  now = Date.now,
  log = console.error,
  lease = { runner: randomUUID(), pid: process.pid },
  processes = createProcessPort(),
}: RunnerDeps) {
  // True when the runs get record_check: the target repo is the repo of Watch Tower (ADR 0024).
  const checks = !repos || recordsChecks(repos);
  const search = webSearch ?? createWebSearch({ query, client, env, log, jev });
  if (repos && (repos.watchtower === null || repos.target === null)) {
    const which =
      repos.watchtower === null
        ? repos.target === null
          ? "the cli checkout and WATCHTOWER_REPO"
          : "the cli checkout"
        : "WATCHTOWER_REPO";
    // Without the repo of Watch Tower, the merged-PR poll cannot compare a PR with it, and drops no check for its repo.
    const poll = repos.watchtower === null ? ", and the poll drops no check of another repo" : "";
    const reasons = [repos.why?.watchtower, repos.why?.target].filter(Boolean).join("; ");
    const because = reasons ? ` (${reasons})` : "";
    log(`release checks: the runner cannot read the GitHub repo of the origin of ${which}${because}, so no run gets record_check${poll}`);
  }
  // The test PR of the check runs, in the target repo (ADR 0027). Without the target repo, the gate cannot tell the
  // test PR from a PR of another repo, so a check run gets no test tools.
  const testPr = releaseTestPr !== null && repos?.target ? { pr: releaseTestPr, repo: repos.target } : null;
  if (releaseTestPr !== null && !testPr) {
    log(`release_test_pr: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools of PR #${releaseTestPr}`);
  }
  const active = new Map<string, Promise<Outcome>>();
  const controllers = new Set<AbortController>();
  // True after stop(). A resume turn that begins later is aborted at once: stop() came during an await of its
  // resume. The background jobs stop on their own stop(). The work of the background jobs that is not a Job (the
  // ports, the checkout skip and check, the loops in a job) reads it.
  let runnerStopped = false;
  // True from the abort deadline of the lease until the next held renew: the runner aborted its turns. A turn
  // that begins then is aborted at once, also a first turn, and the runner claims no run.
  let leaseLapsed = false;
  // True after a take gave lost: another runner took the lease. The runner claims and resumes no run, and serve
  // ends after the work of the tick.
  let leaseLost = false;
  // Issue key (or watch ID, in a watch without an issue) to the work on its run. One run for each at a time.
  const working = new Map<string, Promise<void>>();
  // Wakeup ID to the filing of its extraction. One filing for each wakeup at a time.
  const filing = new Map<string, Promise<void>>();
  // Send-replies wakeup ID to the replies that its send posted, until the API ends the send. The API also has the
  // postedAt of each reply, but a failed call leaves a posted reply with no postedAt: this set stops a second post.
  const sentReplies = new Map<string, Set<string>>();
  // The replies whose resolve went in a send, by wakeup, as sentReplies.
  const resolvedReplies = new Map<string, Set<string>>();
  // Wakeup ID to the time of the first failed try to file its extraction.
  const fileFailures = new Map<string, number>();
  // The base or the hold of each dev run, from its blockers.
  const order = createOrder({ client, linear, github, root: worktrees.root });
  // The last line of the hold check of each queued dev run. The same line logs once.
  const holdLines = new Map<string, string>();
  // The answer and chat-reply wakeups whose run cannot run now, by wakeup ID: the run is running, or another
  // run is active. The runner logged them. A poll skips such a wakeup until the block can be gone. See stillBlocked.
  const blocked = new Map<string, Block>();
  // The count of the "runs" changes and the ready events of the stream of serve. A block keeps the count at
  // the start of its resume. streamed: serve reads the stream, so the count follows the changes of the runs.
  // A lost event of the stream sets streamed to false until the next ready.
  let runsSeen = 0;
  let streamed = false;
  // IDs of the answer wakeups whose run has an open question. The runner logged them.
  const answersWait = new Set<string>();
  // The wakeups whose turn started, and whose ack failed, by ID. The prompt of the turn has them, so a poll before a stop
  // acks them and starts no turn. stop() acks them before the exit, so that the next runner gives no turn to them.
  const delivered = new Map<string, Wakeup>();
  // The acks of delivered at the first stop(). A later stop() awaits them.
  let stopAcks: Promise<void> | undefined;
  // The ack in flight of each delivered wakeup, by ID. Only ackDelivered reads it.
  const acking = new Map<string, Promise<void>>();
  // From the ID of the first wakeup of a turn to the run that resume read before the change to running. A lost
  // response leaves the run running, so a retry reads the run as running: the entry gives it the read of the
  // first try. A success or a 409 of the change clears the entry, and so does a poll that does not list it.
  const readBefore = new Map<string, Run>();
  // IDs of the wakeups whose resume could not read the live issue of the run. The runner logged them. A read that
  // succeeds clears the entry, and so does a poll that does not list it.
  const issueUnread = new Set<string>();
  // Run ID to the documents that save_issue_document created in the run. Each turn gets a new toolset, so the set
  // lives here: a save with the id in a later turn, after a record that failed, still records "created". The end
  // of the run, done or failed, clears its entry. A restart of the runner loses the sets.
  const createdDocuments = new Map<string, Set<string>>();
  // IDs of the claimed runs whose work is in progress in this process, before and while their agent runs.
  const claimedIds = new Set<string>();
  // Run ID to the work of the claimed run, for the stop of the run: it waits for the end of the work.
  const claimTasks = new Map<string, Promise<void>>();
  // Run ID to the controller of the setup and the turn of the run: of a claimed run from the claim, of a resume from its
  // start. The stop of the run by the user aborts it with STOPPED_BY_USER. Each run has its own controller, so the stop
  // of one run does not abort the work on another run.
  const runStops = new Map<string, AbortController>();
  // Run ID to the stop in progress of the run: the abort and the kills (halt). A second stop of the run shares it.
  const halting = new Map<string, Promise<KillResult>>();
  // Wakeup ID to the work on its run-stopped wakeup. One at a time for each wakeup.
  const stopping = new Map<string, Promise<void>>();
  // Run IDs of the resume turns of the poll, from the start of resume() to its end. A resume turn takes a slot of
  // maxRuns, as a claimed run in working does. A publish, a send of replies and a filing start no agent turn and
  // take no slot.
  const resuming = new Set<string>();
  // IDs of the pending wakeups that wait for a free slot. The runner logged them.
  const slotWaits = new Set<string>();
  // Run IDs of the resumes that changed the run to running, so that the turn of the agent started. The end of the
  // resume reads and clears the entry.
  const turnStarted = new Set<string>();
  // From the ID of a wakeup whose resume started no turn or threw, to the end time of that resume. at: the end
  // time. skipped: a poll skipped the wakeup. See resumeEnded.
  const resumeSkips = new Map<string, { at: number; skipped: boolean }>();
  // IDs of the wakeups whose resume ended at the 409 that blocked them. The end of the resume reads and clears the
  // entry. An entry in blocked from an earlier resume does not count: see resumeEnded.
  const blockEnds = new Set<string>();
  // True when the last poll left a wakeup of an agent turn for lack of a slot. The claim then claims no run, so
  // that a slot that frees goes to that wakeup at the next poll. Each poll sets it again.
  let slotWaiting = false;
  // Starts a tick of serve at once. serve sets it.
  let wakeServe: () => void = () => {};
  // Set when the runner stops claiming: a claimed run has no readable ID, the claim body cannot be read, or the
  // api has another contract version. The runner claims again after a wait. delay: the wait of this stop. A
  // readable run or no run clears it. The same version on GET /health also clears a version stop.
  let claimStop: { reason: string; since: number; retryAt: number; delay: number } | null = null;
  // The state of the claim that the API has, as JSON. Undefined before the first report that succeeded,
  // so that the first claim of a new runner clears a stop of the last one.
  let reportedClaim: string | undefined;
  // The last usage limit that a turn of this runner hit. It holds until its end also when the interrupt
  // failed, and the store has no usage-limit wakeup for it.
  let usageHit: Pause | null = null;
  // The pause that the pending usage-limit wakeups give, from the last read of the wakeups. The pause thus
  // goes on after a restart of the runner. Undefined before the first read.
  let storedPause: Pause | null | undefined;
  // The end of the pause that the runner logged last, or null when it logged no pause or the end of one.
  let loggedPause: number | null = null;
  // Run ID to the error of each claimed run that this runner cannot read and did not fail yet: the PATCH
  // failed. Nothing else ends such a run. The API does not claim a running run again. interruptStale skips an
  // unreadable run, so the run stays running until failUnfailed fails it. Each claim tries the PATCH again.
  const unfailed = new Map<string, string>();
  // The IDs of the runs that this runner cannot read and logged, for the life of the process: each such run logs
  // once. A run without a readable ID logs as null. The runner does not interrupt or fail such a run, and does
  // not ack its wakeups: a newer runner on the same API can read it.
  const unreadableLogged = new Set<string | null>();
  // One connection to the Linear MCP server for all the agents.
  const linearRemote = linearToken ? linearMcp(linearToken) : undefined;
  const issueSync = createSync({ client, linear });
  // The sync of the Linear issues. stop() aborts it, so that the sync does not wait for Linear. A run gives false
  // when the sync failed or the runner stopped, else true. It logs its own error.
  const sync = periodic({
    name: "sync",
    every: syncMs,
    run: (signal) =>
      issueSync.sync(signal).then(
        () => true,
        (err) => {
          if (!signal.aborted) log(`sync: ${err}`);
          return false;
        },
      ),
    log,
  });
  // A forced sync came during a sync in flight: one more sync starts after it, and this promise ends after that sync.
  let resync: Promise<boolean> | undefined;
  const hints = jev
    ? createHints({ client, jev, branchFiles: branchFilesOf(createBranchFiles({ base: `origin/${prBase}`, log }), order, prBase), log })
    : undefined;
  // Asks Jev about the open sightings and the unfiled extractions in the background, as the sync does.
  const hinting = hints && periodic({ name: "hints", every: hintMs, run: (signal) => hints.hint(signal), log });
  // The runs with a turn in the primary checkout. The checkout updates only when it has no such turn,
  // so that no agent reads files that change under it.
  const inRoot = new Set<string>();
  // The update of the checkout. updateCheckout keeps the wait of checkoutMs, because a check of the checkout also restarts that wait.
  const updating = periodic({ name: "checkout", every: 0, run: (signal) => runCheckoutUpdate(signal), now, log });
  // A check of the checkout during a turn there: a fetch and a count, with no fast-forward. No turn waits for it.
  let checking: Promise<void> | undefined;
  // The fetch and the count of a skip that the local blockers gave, after the update returned. No run waits for it.
  let skipping: Promise<void> | undefined;
  let lastCheckoutAt = -Infinity;
  // Sweeps the stacks in the background, at most once each stackSweepMs.
  const stackSweeping = stacks && periodic({ name: "stacks", every: stackSweepMs, run: () => stacks.sweep(), now, log });
  // Reports the stacks in the background, at most once each stackReportMs. A stop aborts the pass.
  const stackReporting =
    stacksReport && periodic({ name: "stacks report", every: stackReportMs, run: (signal) => stacksReport.report(signal), now, log });
  // The last result that the runner logged. A skip with the same reason logs once, not on each tick.
  let lastCheckoutLog = "";
  // The reports of the updates to the API. A turn in the checkout does not wait for them.
  let reporting: Promise<void> | undefined;
  // A check of the disks. Calls that come while it runs share it. A run gives true when a disk holds the runs.
  const diskChecking = disk && periodic({ name: "disk", every: 0, run: (signal) => checkDisk(disk, signal), now, log });
  let lastDiskReportAt = -Infinity;
  // The low disks and the read errors of the last report. A change logs once and reports at once.
  let lastDiskState = "";
  let lastDiskHeld = false;
  let diskReporting: Promise<void> | undefined;
  // The error of the last report that failed. A failed report sends again on each check, so the same error
  // logs once.
  let lastDiskReportError = "";
  // The make prune that runs on a low docker disk, with the check after it. stop() does not wait for it. The
  // cooldown starts at the end of a prune, so startPrune keeps it.
  const pruning = disk?.prune && periodic({ name: "disk", every: 0, run: (signal) => runPrune(disk, signal), now, log });
  let lastPruneEndedAt = -Infinity;
  // Checks for open PRs that are behind origin/<prBase> in the background, at most once each mergeMs, and queues a
  // merge run as mergeMain says.
  const queueing = periodic({ name: "merge check", every: mergeMs, run: () => checkMerges(), now, log });
  // The last error of the merge check of each issue. The same error logs once, not on each check.
  const mergeErrors = new Map<string, string>();
  // The branch of each issue that the merge check took from Linear. The branch of an issue does not change.
  const mergeBranches = new Map<string, string>();
  // The commits of origin/<branch> and origin/<prBase> of each issue that got no merge run at the last
  // check: its branch had no open PR, another open PR, or a PR whose base is not prBase. GitHub gets no
  // new question, and the log no new line, until one of the two commits moves. base: the base of the PR of the
  // watch at that check, null when the branch had no open PR or another open PR.
  const noOpenPr = new Map<string, { commits: string; base: string | null }>();
  // The count of retargets. A merge check that a retarget passed keeps no entry of a base that is not prBase: gh
  // can give it the base from before the retarget.
  let retargets = 0;
  // The same commits of each issue whose merge had no conflicts at the last check, with mergeMain conflicts.
  // The API and git merge-tree get no new call until one of the two commits moves.
  const noConflicts = new Map<string, string>();
  // Checks the PRs of the open watches for a merge in the background, at most once each mergeMs, and ends the
  // watch of a merged PR. Then it polls the watches with waiting checks. mergeMain does not turn it off.
  const endingMerged = periodic({
    name: "merged check",
    every: mergeMs,
    run: () =>
      endMergedWatches()
        .catch((err) => log(`merged check: ${err}`))
        .then(() => pollWaitingChecks().catch((err) => log(`merged check of waiting checks: ${err}`))),
    now,
    log,
  });
  // The last line of the check of merged PRs for each watch: a blocked Mark done or an error. The same line
  // logs once.
  const mergedLines = new Map<string, string>();
  // The same for each watch of the poll of waiting checks.
  const waitingLines = new Map<string, string>();
  // Runs the merge rule on the PRs of the open watches in the background, at most once each mergeMs, stores each
  // verdict and merges on merge (merge-check.ts).
  const checkingVerdicts = periodic({ name: "merge verdict", every: mergeMs, run: () => mergeCheck.check(), now, log });
  const mergeCheck = createMergeCheck({
    client,
    github,
    root: worktrees.root,
    autoMerge,
    holdPaths: mergeHoldPaths,
    // Without the target repo, the check holds each PR with the number of the test PR: a hold is the safe side.
    testPr: releaseTestPr === null ? null : { pr: releaseTestPr, repo: repos?.target ?? null },
    stopped: () => runnerStopped,
    log,
  });
  // The publish check also stops after the abort deadline of the lease, and after a lost lease: another runner can
  // then hold the lease and publish the same release.
  const publishCheck =
    publishCwd === undefined
      ? undefined
      : createPublishCheck({ client, github, linear, root: publishCwd, stopped: () => runnerStopped || leaseLapsed || leaseLost, log });
  // Publishes the done releases to GitHub and Linear in the background, at most once each mergeMs (publish-check.ts,
  // ADR 0026).
  const publishing =
    publishCheck && periodic({ name: "publish", every: mergeMs, run: () => publishCheck.check(), now, log });
  // The last error line of the filing of each leftover extraction. The same line logs once.
  const fileLines = new Map<string, string>();
  // The fetches and pushes of the runner and the updates and checks of the checkout run one at a time, in one
  // queue: the worktrees share the refs of the repo, and two of them at a time can fail on a ref lock.
  let fetching: Promise<unknown> = Promise.resolve();
  // The github of the issue tools: a push writes refs/remotes/origin/<branch>, so it waits in the queue too.
  const queuedGithub: GitHubPort = {
    ...github,
    push: (input) => inFetchQueue(() => github.push(input)),
    pushHead: (input) => inFetchQueue(() => github.pushHead(input)),
  };

  // Starts the agent of a claimed run. When the agent gets its Agent SDK session, the API makes a
  // chat-reply wakeup for each message that the user sent while the run started, and a poll gives it
  // to the agent only after the first turn, since the run is active. stopBeats: the beats of the claim. The
  // turn stops them at its end. Without it, the turn starts its own beats.
  async function startRun(
    claimed: Run,
    { kind, prompt, cwd, branch, worktree, prUrl, baseSha, base, epic, onInit }: StartInput,
    stopBeats?: () => void,
  ): Promise<Outcome> {
    return exclusive(claimed.id, async () => {
      const set = { ...(baseSha ? { baseSha } : {}), ...(base ? { base } : {}) };
      // cwd: the directory of the session, for the command on the run card that resumes it in a terminal.
      await client.runs.update(claimed.id, { worktree, branch, cwd, ...set });
      await client.runs.heartbeat(claimed.id);
      const r: Working = { ...claimed, kind, worktree, branch, ...set, ...(prUrl ? { checkedPr: prUrl } : {}) };
      if (r.issue && epic) await client.drafts.open(r.issue, { runId: r.id, members: epic });
      return run(r, prompt, cwd, { stopBeats, onInit });
    });
  }

  // signal: the stop of the run by the user. It ends the setup step that awaits: the Linear read, the worktree, the
  // fetch or the checkout update. No turn starts, and the work writes no status: the api failed the run.
  async function work(r: Run, stopBeats: () => void, signal: AbortSignal): Promise<void> {
    const step = <T>(promise: Promise<T>) => abortable(promise, signal);
    try {
      if (r.kind === "review") throw new Error("The runner does not start a review run.");
      if (r.kind === "chat") {
        // A chat works in the primary checkout, on main, with or without an issue (ADR 0011).
        await step(updateCheckout(true));
        // A chat on a watch that has its issue: the system prompt gives the key, and the note marks the
        // line of issueLinkNote as given for the run. The note posts at the init, as in resume(), so a first turn that
        // fails before the init gives the line on the next turn. The message stays first in the prompt.
        const onInit = r.issue ? noteAtInit(r.id, issueLinkNote(r.issue)) : undefined;
        await startRun(
          r,
          { kind: "chat", prompt: chatPrompt(r.prompt), cwd: worktrees.root, branch: null, worktree: null, onInit },
          stopBeats,
        );
        return;
      }
      if (r.kind === "check") {
        // A check run reads the primary checkout and the live api, and writes nothing (ADR 0024).
        await step(updateCheckout(true));
        const prompt = withUserMessage(await step(checkRunPrompt(r)), r.prompt);
        await startRun(r, { kind: "check", prompt, cwd: worktrees.root, branch: null, worktree: null }, stopBeats);
        return;
      }
      if (!r.issue) {
        // A watch without an issue from before chats: a scoping run on the prompt of the user, in the repo root.
        if (r.kind === "implementation") throw new Error("An implementation run needs a watch with an issue.");
        if (r.kind === "handoff") throw new Error("A handoff run needs a watch with an issue.");
        if (r.kind === "merge") throw new Error("A merge run needs a watch with an issue.");
        if (r.kind === "answer") throw new Error("An answer run needs a watch with an issue.");
        const prompt = chatPrompt(r.prompt);
        await step(updateCheckout(true));
        await startRun(r, { kind: "scoping", prompt, cwd: worktrees.root, branch: null, worktree: null }, stopBeats);
        return;
      }
      const issue = await step(linear.getIssue(r.issue));
      // Linear derives the branch name from the title, so a new title after the dev run gives another name. The
      // branch of the newest run of the watch that has one wins: the dev run made it, and its PR is on it.
      const branch = (await step(client.watches.get(r.watchId))).runs.findLast((run) => run.branch)?.branch ?? issue.branch;
      if (r.kind === "handoff") {
        // The run works on the PR of the watch, in the worktree of the issue. The issue stays in its status.
        // The runner fetches origin for it: step 0 of /handoff-pr compares origin/main with origin/<base>.
        const cwd = await step(ensureWorktree({ key: issue.key, branch: branch }));
        const { url: prUrl } = await step(watchPr(r.watchId, cwd, branch));
        await step(fetchOrigin(cwd));
        const prompt = withUserMessage(handoffPrompt(prNumber(prUrl)), r.prompt);
        await startRun(r, { kind: "handoff", prompt, cwd, branch: branch, worktree: cwd, prUrl }, stopBeats);
        return;
      }
      if (r.kind === "answer") {
        // The run answers the review threads of the PR of the watch, in the worktree of the issue, as a handoff
        // run does (ADR 0025). The runner fetches origin for it and moves the branch to origin/<branch>, so that
        // /answer-pr pins the head of the PR. A branch that is only ahead keeps its commits: the fix commits of an
        // earlier round that the user did not send. The issue keeps its status.
        const cwd = await step(ensureWorktree({ key: issue.key, branch: branch }));
        const { url: prUrl } = await step(watchPr(r.watchId, cwd, branch));
        await step(fetchOrigin(cwd));
        const { ahead, behind } = await step(github.fastForward({ cwd, branch: branch }));
        if (ahead > 0 && behind > 0) {
          throw new Error(
            `${branch} and origin/${branch} diverged: ${ahead} local commits are not on origin, and ` +
              `origin has ${behind} commits that the branch does not have. Merge or rebase the branch in ${cwd}, then start the run again.`,
          );
        }
        const prompt = withUserMessage(answerPrompt(prNumber(prUrl)), r.prompt);
        await startRun(r, { kind: "answer", prompt, cwd, branch: branch, worktree: cwd, prUrl }, stopBeats);
        return;
      }
      if (r.kind === "merge") {
        // The run merges the base into the PR of the watch, in the worktree of the issue (ADR 0013).
        // The agent has no token, so the runner fetches the base for it. The issue stays in its status.
        const cwd = await step(ensureWorktree({ key: issue.key, branch: branch }));
        const open = await step(watchPr(r.watchId, cwd, branch));
        const baseError = mergeBaseError(open);
        if (baseError) throw new Error(baseError);
        const prUrl = open.url;
        await step(fetchOrigin(cwd));
        // The runner queues no second merge run on this commit.
        const baseSha = (await step(github.head({ cwd, ref: `origin/${prBase}` }))) ?? undefined;
        const prompt = withUserMessage(mergePrompt(prNumber(prUrl), prBase), r.prompt);
        await startRun(r, { kind: "merge", prompt, cwd, branch: branch, worktree: cwd, prUrl, baseSha }, stopBeats);
        return;
      }
      const kind = r.kind ?? KIND_FOR_STATUS[issue.status];
      if (!kind) {
        throw new Error(
          `${issue.key} has status ${issue.status || "unknown"}. Only Scoping and Todo give a run kind. Choose the kind for the run.`,
        );
      }
      if (kind === "scoping") {
        // The API gates a scoping run on its issue store, which can be up to one sync old. The live issue decides.
        if (isClosed(issue)) throw new Error(`${issue.key} is ${issue.status || "closed"}. A scoping run needs an open issue.`);
        // The epic: the issue and its children, one level. A child is an epic without children.
        const children = await step(linear.children(issue.key));
        const prompt = withUserMessage(issuePrompt(kind, issue, { children }), r.prompt);
        const epic = [issue, ...children].map(epicMember);
        await step(updateCheckout(true));
        await startRun(r, { kind, prompt, cwd: worktrees.root, branch: null, worktree: null, epic }, stopBeats);
        return;
      }
      // The API gates a dev run on its issue store, which can be up to one sync old. The live status decides.
      // fromSighting picks the statuses: only the dev run of Dev on a sighting also accepts Backlog.
      // Each other dev run needs DEV_STATUSES (ADR 0003).
      const devStatuses = r.fromSighting ? SIGHTING_DEV_RUN_STATUSES : DEV_STATUSES;
      if (kind === "implementation" && !devStatuses.includes(issue.status)) {
        throw new Error(`${issue.key} has status ${issue.status || "unknown"}. A dev run needs ${devStatuses.join(", ")}.`);
      }
      const { base, heldBy } = await step(order.of(r, { atClaim: true }));
      if (heldBy.length) {
        // Linear has an open blocker with an active dev run and no branch on origin, or two or more open blockers
        // with a branch. The run waits in the queue again, and the claim skips it until a check of the queue frees it.
        await step(client.runs.update(r.id, { status: "queued", heldBy }));
        holdLine(r.id, `waits for ${heldBy.join(", ")}`);
        return;
      }
      const prompt = withUserMessage(issuePrompt(kind, issue), r.prompt);
      // The run keeps its branch and its base before make worktree makes the branch. make does not move an existing
      // branch to a new base, so a later dev run of the issue takes this base also when this run fails.
      await step(client.runs.update(r.id, { branch: branch, base }));
      // A run with one open blocker that has a branch is stacked on that branch. Its PR goes into that branch.
      const from = base ? { base: `origin/${base}` } : {};
      const cwd = await step(ensureWorktree({ key: issue.key, branch: branch, ...from }));
      if (issue.status !== "In Progress") await step(linear.setStatus(issue.key, "In Progress"));
      await startRun(r, { kind, prompt, cwd, branch: branch, worktree: cwd, ...(base ? { base } : {}) }, stopBeats);
    } catch (err) {
      if (signal.aborted || isStopped(err)) {
        log(`run ${r.id}: the user stopped the run before its turn. The runner starts no turn.`);
        return;
      }
      // The error of gh can hold a secret value, as the other run errors can. The user can stop the run after the
      // step failed and before this write: the write then gets 409 RUN_IS_STOPPED, and that is the stop.
      try {
        await client.runs.update(r.id, { status: "failed", error: masked(message(err), env), runner: lease.runner });
      } catch (failErr) {
        if (!isStopped(failErr)) throw failErr;
        log(`run ${r.id}: the user stopped the run before its turn. The runner starts no turn.`);
      }
    }
  }

  // The first message of a check run: the sha of its release, and each check of the run with the PR of its watch.
  async function checkRunPrompt(r: Run): Promise<string> {
    const checks = (await client.watches.checks(r.watchId)).filter((c) => c.checkRunId === r.id);
    if (checks.length === 0) throw new Error("The check run has no checks.");
    const release = checks[0]!.releaseId ? await client.releases.get(checks[0]!.releaseId) : null;
    const withPr = await Promise.all(
      checks.map(async (c) => ({ id: c.id, title: c.title, body: c.body, prUrl: (await client.watches.get(c.watchId)).prUrl })),
    );
    return checkPrompt(release?.sha ?? null, withPr);
  }

  async function claim(): Promise<void> {
    await failUnfailed();
    // A new runner can claim before its first poll. A poll reads the wakeups before each claim of serve.
    if (storedPause === undefined) storedPause = pauseOf(await client.wakeups.pending());
    const paused = usagePaused();
    await reportClaim();
    // The check of the queue reads only the API and origin, so it runs also when the runner claims no run.
    await holdQueued();
    // The disk check also reports the disks, so it runs also during a pause.
    const diskFull = await diskHeld();
    if (paused || diskFull) return;
    if (claimStop && now() < claimStop.retryAt) return;
    const contract = await apiContract();
    if (contract !== null && contract !== CONTRACT_VERSION) {
      await stopClaim(CONTRACT_STOP);
      return;
    }
    if (claimStop?.reason === CONTRACT_STOP && contract === CONTRACT_VERSION) {
      log("claim: the contract of the api is the contract of this runner. The runner claims runs again.");
      claimStop = null;
      await reportClaim();
    }
    // The awaits above can free a slot. A wakeup that waits for a slot gets it before a queued run.
    while (slotsInUse() < maxRuns && !slotWaiting && !leaseLapsed && !leaseLost) {
      let r: Run | null;
      try {
        r = await client.runs.claim({ runner: lease.runner });
      } catch (err) {
        if (err instanceof UnreadableBodyError) {
          await stopClaim(`The claim response body cannot be read as JSON: ${message(err.cause)}`);
          return;
        }
        if (!(err instanceof UnreadableRunError)) throw err;
        await unreadable(err);
        return;
      }
      if (claimStop) {
        log("claim: the claim gave a readable run or no run. The runner claims runs again.");
        claimStop = null;
        await reportClaim();
      }
      if (!r) return;
      const key = r.issue ?? r.watchId;
      if (working.has(key)) {
        // 409 RUN_IS_STOPPED: the user stopped the run after the claim, and the api failed it.
        await client.runs
          .update(r.id, { status: "failed", error: `${r.issue ?? "The watch"} already has a run in progress in this runner.` })
          .catch((err) => {
            if (!isStopped(err)) throw err;
          });
        continue;
      }
      claimedIds.add(r.id);
      const runStop = new AbortController();
      runStops.set(r.id, runStop);
      // The claim set the run running. The beats start now, not at the turn: the Linear read can last up to its
      // timeout, the worktree and the checkout update have no time limit, and the heartbeat check of another runner
      // must not find the run stale. The turn of startRun takes these beats and stops them at its end, before the flush.
      const stopBeats = beat(r.id);
      const task = work(r, stopBeats, runStop.signal)
        .catch((err) => log(`run ${r.id}: ${err}`))
        .finally(() => {
          stopBeats();
          working.delete(key);
          claimedIds.delete(r.id);
          claimTasks.delete(r.id);
          if (runStops.get(r.id) === runStop) runStops.delete(r.id);
          slotFreed();
        });
      working.set(key, task);
      claimTasks.set(r.id, task);
    }
  }

  // Holds each queued dev run with an open blocker that has an active dev run and no branch on origin, or with two
  // or more open blockers that have a branch. Frees each held run that has neither. The claim skips a held run, so
  // the claim after this check gets a free run. A check that fails leaves the run as it is, and the next poll checks
  // it again. The check skips a queued run that the runner cannot read: it cannot read its hold. A newer runner
  // holds it, or the claim of this runner fails it.
  async function holdQueued(): Promise<void> {
    let queued: Run[];
    try {
      ({ runs: queued } = await client.runs.listReadable({ status: "queued" }));
    } catch (err) {
      log(`hold check: the runner cannot list the queued runs: ${err}`);
      return;
    }
    const dev = queued.filter((r) => r.kind === "implementation" && !r.worktree);
    for (const id of holdLines.keys()) if (!dev.some((r) => r.id === id)) holdLines.delete(id);
    const check = order.check();
    for (const r of dev) {
      try {
        const { heldBy } = await check(r);
        if (heldBy.join() === r.heldBy.join()) continue;
        await client.runs.update(r.id, { heldBy });
        holdLine(r.id, heldBy.length ? `waits for ${heldBy.join(", ")}` : "waits for no blocker");
      } catch (err) {
        holdLine(r.id, `the hold check failed: ${masked(message(err), env)}`);
      }
    }
  }

  // The slots of maxRuns in use: the claimed runs and the resume turns.
  function slotsInUse(): number {
    return working.size + resuming.size;
  }

  function holdLine(runId: string, line: string): void {
    if (holdLines.get(runId) === line) return;
    holdLines.set(runId, line);
    log(`run ${runId}: ${line}`);
  }

  // The API set the run running, and this runner cannot read it. The runner fails it by its ID, so that
  // it does not block its watch and its issue. The next tick claims again.
  async function unreadable(err: UnreadableRunError): Promise<void> {
    if (err.runId === null) {
      await stopClaim(unparsed(err));
      return;
    }
    const raw = err.raw as { kind?: unknown };
    const error =
      typeof raw.kind === "string" && !RunKind.safeParse(raw.kind).success
        ? `This runner does not know the kind ${raw.kind}. Restart the runner.`
        : err.message;
    log(`claim: ${err.message}`);
    unfailed.set(err.runId, error);
    await failUnfailed();
  }

  // The contract version of the api, before each claim. Null: the claim goes on, and a version stop stays until
  // the claim clears it.
  const apiContract = contractReader(
    client,
    log,
    (err) => `claim: the runner cannot read the contract version of the api, so it claims without the check: ${err}`,
  );

  // The runner stops claiming, and backs off with each stop in a row. A version stop and a stop for an
  // unreadable claim each have their own series.
  async function stopClaim(reason: string): Promise<void> {
    if (claimStop && (claimStop.reason === CONTRACT_STOP) !== (reason === CONTRACT_STOP)) claimStop = null;
    const delay = claimStop ? Math.min(claimStop.delay * 2, CLAIM_RETRY_MAX_MS) : claimRetryMs;
    const at = now();
    claimStop = { reason: brief(reason), since: claimStop?.since ?? at, retryAt: at + delay, delay };
    log(`claim: ${claimStop.reason}. The runner stops claiming runs until ${new Date(claimStop.retryAt).toISOString()}.`);
    await reportClaim();
  }

  // Tells the API the state of the claim and the pause at a usage limit, when the API does not have it yet.
  // A failed report logs, and the next claim tries again.
  async function reportClaim(): Promise<void> {
    const claimStopReport = claimStop && {
      reason: claimStop.reason,
      since: new Date(claimStop.since).toISOString(),
      retryAt: new Date(claimStop.retryAt).toISOString(),
    };
    const pause = usagePause();
    const usageLimit = pause && {
      since: new Date(pause.since).toISOString(),
      resetsAt: new Date(pause.until).toISOString(),
      limit: pause.limit,
    };
    const json = JSON.stringify([claimStopReport, usageLimit]);
    if (json === reportedClaim) return;
    try {
      await client.runner.report({ claimStop: claimStopReport, usageLimit });
      reportedClaim = json;
    } catch (err) {
      log(`claim: the runner cannot report the state of its claim. The next claim tries again: ${err}`);
    }
  }

  // The pause of the pending usage-limit wakeups that are not due: until the latest dueAt, since the oldest
  // wakeup. Null when each one is due.
  function pauseOf(pending: Wakeup[]): Pause | null {
    const limits = pending.filter((w) => w.reason === "usage-limit" && w.dueAt && Date.parse(w.dueAt) > now());
    if (limits.length === 0) return null;
    return {
      since: Math.min(...limits.map((w) => Date.parse(w.createdAt))),
      until: Math.max(...limits.map((w) => Date.parse(w.dueAt!))),
      limit: null,
    };
  }

  // The pause at a usage limit now: the pause of the store and the last limit of a turn here. Null when
  // neither holds. The limit of a turn here gives the rateLimitType.
  function usagePause(): Pause | null {
    const at = now();
    const held = [storedPause, usageHit].filter((p): p is Pause => !!p && p.until > at);
    if (held.length === 0) return null;
    const hit = usageHit && usageHit.until > at ? usageHit : null;
    return {
      since: Math.min(...held.map((p) => p.since)),
      until: Math.max(...held.map((p) => p.until)),
      limit: hit?.limit ?? null,
    };
  }

  // True while the runner is paused at a usage limit: it claims no run and starts no agent turn. A
  // publish and a filing go on. Logs the start, a new end, and the end of the pause once.
  function usagePaused(): boolean {
    const pause = usagePause();
    if (pause && pause.until !== loggedPause) {
      const limit = pause.limit ? ` (${pause.limit})` : "";
      log(`usage limit${limit}: the runner claims no run and resumes no run until ${new Date(pause.until).toISOString()}.`);
    } else if (!pause && loggedPause !== null) {
      log("usage limit: the limit is reset. Runs start again.");
    }
    loggedPause = pause?.until ?? null;
    return pause !== null;
  }

  // A turn hit a usage limit. A pause that holds keeps its start, and ends at the later end.
  function holdUsage(until: number, limit: string | null): void {
    const at = now();
    const held = usageHit && usageHit.until > at ? usageHit : null;
    usageHit = { since: held?.since ?? at, until: Math.max(until, held?.until ?? 0), limit: limit ?? held?.limit ?? null };
  }

  // Fails each unreadable run in unfailed. A run stays there until its PATCH succeeds or answers 404. A
  // failed PATCH does not stop the others or the claim of the readable runs.
  async function failUnfailed(): Promise<void> {
    for (const [runId, error] of unfailed) {
      try {
        await client.runs.failUnreadable(runId, error);
        unfailed.delete(runId);
      } catch (err) {
        // A 404: the run is gone, so nothing is left to fail.
        if (err instanceof ApiRequestError && err.status === 404) {
          unfailed.delete(runId);
          log(`run ${runId}: the unreadable run is gone: ${err}`);
          continue;
        }
        log(`run ${runId}: the runner cannot fail the unreadable run. The next claim tries again: ${err}`);
      }
    }
  }

  // The issue tools need an implementation, a handoff, a merge or an answer run with a branch and a worktree. The PR of
  // a dev run goes into the base of the run: the branch of its blocker for a stacked run, else prBase. When
  // origin does not have that branch at open_pr, the PR goes into prBase.
  function createdOf(runId: string): Set<string> {
    let set = createdDocuments.get(runId);
    if (!set) createdDocuments.set(runId, (set = new Set()));
    return set;
  }

  function workFor(r: Run): Parameters<typeof toolset>[0]["work"] {
    if (r.kind !== "implementation" && r.kind !== "handoff" && r.kind !== "merge" && r.kind !== "answer") return undefined;
    if (!r.branch || !r.worktree) return undefined;
    return {
      run: { id: r.id, watchId: r.watchId, branch: r.branch, worktree: r.worktree },
      linear,
      github: queuedGithub,
      base: () => prBaseOf(r),
      created: createdOf(r.id),
    };
  }

  // The base of the PR of a run: the base of a dev run when origin has that branch, else prBase.
  async function prBaseOf(r: Run): Promise<string> {
    return (r.kind === "implementation" ? await order.onOrigin(r.base) : null) ?? prBase;
  }

  // Files the extraction to Linear: a new issue, with no model call. No run resumes. The issue is in
  // Backlog, in Scoping after Scope, or in SCOPED_STATUS after Dev. The link then starts the watch.
  async function fileExtraction(wakeup: Wakeup): Promise<void> {
    const extraction = await client.extractions.get(wakeup.refId);
    // A filed extraction: the runner stopped after the link and before the ack.
    if (extraction.status === "unfiled") {
      // The issue gets the id of the extraction. A retry after Linear created the issue gets the
      // same issue, not a second one.
      const key = await linear.createIssue({
        id: extraction.id,
        team: extraction.team,
        title: extraction.title,
        description: extraction.body,
        status: filingStatus(wakeup.then),
      });
      await client.extractions.link(extraction.id, { issue: key });
    }
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
  }

  // The next poll tries again. When fileGiveUpMs has passed since the first failed try, or on a
  // lasting error, the API gets the error and ends the filing: the user can then file the extraction
  // again or drop it. When the report fails, the next poll tries the filing and the report again.
  async function fileFailed(wakeup: Wakeup, err: unknown): Promise<void> {
    log(`file extraction ${wakeup.refId}: ${err}`);
    const first = fileFailures.get(wakeup.id) ?? now();
    fileFailures.set(wakeup.id, first);
    if (!(err instanceof LinearLastingError) && now() - first < fileGiveUpMs) return;
    // Linear can create the issue and then lose the response. A lasting error comes before Linear
    // creates the issue, so only the other errors need the lookup.
    if (!(err instanceof LinearLastingError) && (await linkFound(wakeup))) return;
    try {
      await client.extractions.fail(wakeup.refId, { wakeupId: wakeup.id, error: brief(masked(message(err), env)) });
    } catch (e) {
      // 409: the filing of the wakeup ended, and no poll gives the wakeup again.
      if (e instanceof ApiRequestError && e.status === 409) fileFailures.delete(wakeup.id);
      throw e;
    }
    fileFailures.delete(wakeup.id);
  }

  // Before the filing fails, a last lookup finds the issue that Linear created with the id of the
  // extraction. The runner links it and acks the wakeup, so no issue stays in Linear without a link.
  // False when Linear has no such issue. A failed lookup also gives false: the filing then fails, as a
  // pending filing would try again for as long as Linear is down.
  async function linkFound(wakeup: Wakeup): Promise<boolean> {
    let key: string | null;
    try {
      key = await linear.findIssue(wakeup.refId);
    } catch (err) {
      log(`look up the issue of extraction ${wakeup.refId}: ${err}`);
      return false;
    }
    if (!key) return false;
    await client.extractions.link(wakeup.refId, { issue: key });
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
    return true;
  }

  // Sends the reply round of a send-replies wakeup, with no model call (ADR 0025). The PR must be open, its head must be
  // the pinned head or the push sha, and the worktree HEAD must be the push sha. The runner pushes the push sha, posts
  // each reply that is not posted, and resolves each thread with resolve. The API gets each post before the next. A
  // failed check or push posts nothing. A failed post, resolve or record of a post stops the send, and the round fails
  // when work is left. The posted replies stay posted. A failed resolve is work left, so a new Send resolves the
  // thread again. When each reply is posted and each resolve went, the round is sent.
  async function sendReplies(wakeup: Wakeup): Promise<Outcome> {
    const r = await client.runs.get(wakeup.runId);
    const round = (await client.watches.replyRounds(r.watchId)).find((x) => x.id === wakeup.refId);
    if (!round) throw new Error(`the watch ${r.watchId} has no reply round ${wakeup.refId}`);
    const posted = sentReplies.get(wakeup.id) ?? new Set<string>();
    sentReplies.set(wakeup.id, posted);
    // A send resolves the thread of a posted reply again, so a posted reply with resolve is work left until its
    // resolve goes. A pass after a failed end of the send keeps the resolves of the earlier pass.
    const resolved = resolvedReplies.get(wakeup.id) ?? new Set<string>();
    resolvedReplies.set(wakeup.id, resolved);
    const finish = async (failure: string | null): Promise<Outcome> => {
      const left = round.replies.some(
        (reply) =>
          !reply.dropped &&
          ((reply.postedAt === null && !posted.has(reply.id)) || (reply.resolve && !resolved.has(reply.id))),
      );
      if (failure !== null && !left) {
        log(`send the replies of round ${round.id}: ${masked(failure, env)}. Each reply went out, so the round is sent.`);
      }
      const end =
        failure !== null && left
          ? { status: "failed" as const, error: brief(masked(failure, env), "The send failed with no error text.") }
          : { status: "sent" as const };
      try {
        await client.replyRounds.finish(round.id, { wakeupId: wakeup.id, ...end, posted: [...posted] });
      } catch (err) {
        // 409: the send of the wakeup already ended, and the response was lost.
        if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      }
      sentReplies.delete(wakeup.id);
      resolvedReplies.delete(wakeup.id);
      return "done";
    };
    // The end of the send acks the wakeup, so a pending wakeup has its round in sending.
    if (round.status !== "sending") throw new Error(`the reply round is ${round.status}, not sending`);
    if (!r.worktree || !r.branch) return finish("The run of the round has no worktree.");
    let cwd: string;
    let prHead: string;
    try {
      cwd = await liveWorktree(r, r.worktree);
      const pr = await github.prHead({ cwd, url: `https://github.com/${round.repo}/pull/${round.pr}` });
      // A push for a merged or closed PR moves its branch or makes it again, and the replies go on a closed PR.
      if (pr.state !== "OPEN") return finish(`The PR is ${pr.state.toLowerCase()}. The send posts and resolves nothing more.`);
      prHead = pr.head;
      // After a push of an earlier send, the PR head is the push sha.
      if (prHead !== round.headSha && prHead !== round.pushSha) {
        return finish(`The PR moved since ${round.headSha.slice(0, 7)}. Start a new answer round.`);
      }
      if ((await github.head({ cwd, ref: "HEAD" })) !== round.pushSha) {
        return finish("The worktree moved since the drafts were saved.");
      }
      // The checked sha, not HEAD: another run of the watch can commit in the worktree after the check.
      if (prHead !== round.pushSha) await queuedGithub.pushHead({ cwd, branch: r.branch, sha: round.pushSha });
    } catch (err) {
      return finish(message(err));
    }
    // The API sets the postedAt of the reply, so a runner that stops before the end of the send does not post it
    // again. Returns the error of a failed call.
    const record = async (reply: Reply): Promise<string | null> => {
      posted.add(reply.id);
      try {
        await client.replyRounds.posted(round.id, { wakeupId: wakeup.id, replyId: reply.id });
        return null;
      } catch (err) {
        return `The API did not record the reply to ${reply.threadId}: ${message(err)}`;
      }
    };
    for (const reply of round.replies) {
      if (reply.dropped) continue;
      // A posted reply does not go out again, but its resolve does: it can have failed after the post. A resolve of
      // a resolved thread changes nothing.
      const sent = reply.postedAt !== null || posted.has(reply.id);
      if (sent && !reply.resolve) continue;
      // After a failed record, the resolve of the reply goes, but no other reply.
      let unrecorded: string | null = null;
      try {
        if (!sent && reply.body !== "") {
          await github.replyToThread({ cwd, threadId: reply.threadId, body: reply.body });
          unrecorded = await record(reply);
        }
        if (reply.resolve) {
          await github.resolveThread({ cwd, threadId: reply.threadId });
          resolved.add(reply.id);
        }
        if (!sent && reply.body === "") unrecorded = await record(reply);
      } catch (err) {
        return finish(unrecorded ?? message(err));
      }
      if (unrecorded !== null) return finish(unrecorded);
    }
    return finish(null);
  }

  // Gives a run that this runner set running, with no turn, the status and the error of read. PATCH cannot set
  // interrupted, so an interrupted run is interrupted again, as at a stop before the turn. Both calls carry this
  // runner: 409 when another runner resumed the run.
  async function putBack(read: Run): Promise<void> {
    if (read.status === "waiting" || read.status === "failed" || read.status === "done") {
      await client.runs.update(read.id, { status: read.status, error: read.error, runner: lease.runner });
    } else {
      await client.runs.interrupt(read.id, read.error ?? STOPPED, { runner: lease.runner });
    }
  }

  // Resumes the run of the wakeup with its Agent SDK session ID. A done or failed run runs again: the
  // same run, not a new one. The resume has its own controller of the run (runStops): a stop of the run by the user
  // ends the setup of the turn and the turn, and the resume then writes no status.
  async function resume(wakeup: Wakeup): Promise<Outcome> {
    const runStop = new AbortController();
    runStops.set(wakeup.runId, runStop);
    try {
      return await resumeRun(wakeup, runStop.signal);
    } catch (err) {
      // 409 RUN_IS_STOPPED on a write before the turn, for example the change to failed of a run with no session: the
      // user stopped the run, and the api acked its wakeups.
      if (!runStop.signal.aborted && !isStopped(err)) throw err;
      log(`run ${wakeup.runId}: the user stopped the run before its turn. The runner starts no turn.`);
      return "failed";
    } finally {
      if (runStops.get(wakeup.runId) === runStop) runStops.delete(wakeup.runId);
    }
  }

  async function resumeRun(wakeup: Wakeup, signal: AbortSignal): Promise<Outcome> {
    const step = <T>(promise: Promise<T>) => abortable(promise, signal);
    // Before each read of the run: a change of the runs after it lets a later poll try the wakeup again.
    const seen = streamed ? runsSeen : null;
    // One turn gets each pending answer of the run. The poll starts it only when the run has no open
    // question, so no answer to a question of this turn comes later. A delivered answer is in an earlier turn.
    // A restart or usage-limit turn also gets the pending answers: the poll starts it first, and an answer
    // can come while the run is running with no turn, for example when the change to waiting failed.
    let wakeups = [wakeup];
    let answered: Wakeup[] = [];
    if (wakeup.reason === "question-answered" || CUT.has(wakeup.reason)) {
      answered = (await client.wakeups.pending()).filter(
        (w) => w.runId === wakeup.runId && w.reason === "question-answered" && !delivered.has(w.id),
      );
    }
    if (wakeup.reason === "question-answered") wakeups = answered.some((w) => w.id === wakeup.id) ? answered : [wakeup];
    let found: Run;
    try {
      found = await client.runs.get(wakeup.runId);
    } catch (err) {
      // No turn and no ack: the wakeup waits for a runner that can read the run.
      if (!(err instanceof UnreadableRunError)) throw err;
      skipUnreadable("resume", err, wakeup.runId);
      return "waiting";
    }
    // A retry of a change to running whose response was lost: the status, the error and chatBefore are
    // those before the change, which wrote them. Each check below and the turn then read them as a first try.
    const prior = readBefore.get(wakeups[0]!.id);
    const retried = prior !== undefined && found.status === "running";
    const read = retried ? { ...found, status: prior.status, error: prior.error, chatBefore: prior.chatBefore } : found;
    // A run from before the kind was stored: an implementation run has a branch.
    const r = { ...read, kind: read.kind ?? (read.branch ? "implementation" : "scoping") } satisfies Run;
    // Only an interrupted run has a turn to resume. A run of a second stop, before the ack of the first
    // wakeup, has two runner-restarted wakeups: the first resumes it, and the second ends here. A run that
    // is running again has a turn in progress, or the heartbeat check interrupts it.
    if (CUT.has(wakeup.reason) && r.status !== "interrupted") {
      await client.wakeups.ack(wakeup.id);
      return "done";
    }
    if (!r.sdkSessionId) {
      // The run has no Agent SDK session ID. A chat message does not change its status or its error, and
      // the runner gives it back: it waits for a run with a session.
      if (wakeup.reason === "chat-reply") {
        await client.wakeups.ack(wakeup.id, { delivered: false });
        return "failed";
      }
      // The update comes before the ack. When the update fails, the wakeup stays pending, and the next poll
      // tries again: an interrupted run with no wakeup blocks its watch.
      await client.runs.update(r.id, { status: "failed", error: "No Agent SDK session to resume." });
      for (const w of wakeups) await client.wakeups.ack(w.id);
      return "failed";
    }
    // The claim reads the live issue only for the first turn. A wakeup can come after a close of the issue in
    // Linear, so a scoping run on an issue and a dev run read it again before each turn (WT-674). Other kinds do
    // not read it.
    if (r.issue !== null && (r.kind === "scoping" || r.kind === "implementation")) {
      let issue: Awaited<ReturnType<typeof linear.getIssue>>;
      try {
        issue = await linear.getIssue(r.issue);
        issueUnread.delete(wakeup.id);
      } catch (err) {
        // No turn and no ack: a later poll tries the wakeup again. One log line for each wakeup, not one for each poll.
        if (!issueUnread.has(wakeup.id)) {
          issueUnread.add(wakeup.id);
          log(`resume ${r.id}: read ${r.issue} in Linear: ${message(err)}. A later poll tries ${wakeup.reason} ${wakeup.refId} again.`);
        }
        return "waiting";
      }
      // The read can last up to the Linear timeout, so the lease can lapse during it. Then the runner writes nothing, as before the
      // change to running below: the wakeup stays pending.
      if (leaseLapsed || leaseLost) return "waiting";
      if (isClosed(issue)) {
        const status = issue.status || "closed";
        // The run has a turn of another wakeup, or the heartbeat check interrupts it. As after a 409 RUN_IS_RUNNING
        // below, nothing is written or acked, and a later resume reads the issue again. A retry after a lost response
        // has the status of its first read. It gets here only when that read was also running.
        if (r.status === "running") {
          for (const w of wakeups) {
            const block = blocked.get(w.id);
            blocked.set(w.id, { watchId: r.watchId, issue: r.issue, seen, noted: block?.noted ?? false });
            if (block) continue;
            log(`${w.reason} ${w.refId}: ${issue.key} is ${status}, and run ${r.id} is running. The runner reads the issue again when it stops running.`);
          }
          return "waiting";
        }
        // The run keeps its status and its error. The agent does not read the message, and the note tells the user.
        if (wakeup.reason === "chat-reply") {
          // A retry after a lost response: the change to running of the first try applied. The run gets its status
          // and its error back, as at a stop before the turn.
          if (retried) await putBack(r);
          // After the writes: when a write fails, the next poll still has the read of the first try.
          readBefore.delete(wakeups[0]!.id);
          for (const w of wakeups) blocked.delete(w.id);
          await client.wakeups.ack(wakeup.id);
          await postNote(r.id, `Your message did not reach the agent: ${issue.key} is ${status} in Linear.`);
          return "failed";
        }
        // The update comes before the acks, as for a run with no session. On a retry after a lost response, the
        // update also ends the running status of the first try.
        const error = `${issue.key} is ${status}. A ${r.kind === "scoping" ? "scoping" : "dev"} run needs an open issue.`;
        await client.runs.update(r.id, { status: "failed", error });
        readBefore.delete(wakeups[0]!.id);
        for (const w of wakeups) blocked.delete(w.id);
        for (const w of wakeups) await client.wakeups.ack(w.id);
        return "failed";
      }
    }
    // A chat message to a run that waits for an answer: after the turn, the run waits for the answer
    // again. A waiting run can have an answer whose wakeup is not done yet. An interrupted run can have an
    // open question: the runner can stop after the status update and before the ack.
    // A scoping run on an issue waits for the publish of its draft, not for an answer: its turn
    // leaves it waiting anyway.
    const draftRun = r.kind === "scoping" && r.issue !== null;
    // A review-answered or review-disputed turn on a waiting run also leaves the run waiting, as a chat turn does.
    // A question-answered turn needs no check: the poll starts it only when the run has no open question.
    const review = wakeup.reason === "review-answered" || wakeup.reason === "review-disputed";
    const between = wakeup.reason === "chat-reply" || CUT.has(wakeup.reason) || review;
    const asked = between && (await client.questions.list({ runId: r.id, status: "open" })).length > 0;
    // The status and the error of the run before the chat turn. The change to running of a chat turn keeps
    // them on the run, so a restart or usage-limit turn after a stop, a crash or a usage limit in that turn
    // runs as the chat turn, and ends as the chat turn would have ended. A review turn keeps only a waiting
    // status, so its restart turn also leaves the run waiting.
    const before =
      wakeup.reason === "chat-reply" && (r.status === "done" || r.status === "failed" || r.status === "waiting")
        ? { status: r.status, error: r.error }
        : review && r.status === "waiting"
          ? { status: r.status, error: r.error }
          : CUT.has(wakeup.reason)
            ? (r.chatBefore ?? undefined)
            : undefined;
    // A review turn is not a chat turn. The restart turn of a review turn on a waiting run reads chatBefore, so it
    // is a chat turn, with no effect: keepWaiting is true, and turn() returns at the keepWaiting branch before it
    // reads chat. After a hand back, missingPr does not run, and the note of a chat turn that did not start
    // needs a done or failed status.
    const chat = wakeup.reason === "chat-reply" || (CUT.has(wakeup.reason) && before !== undefined);
    const keepWaiting = between && (before?.status === "waiting" || asked);
    // A waiting run without an open question waits for an answer whose wakeup is not done yet, or for the
    // publish of its draft.
    const questionOpen = asked || (keepWaiting && !draftRun);
    let prompt: string;
    if (wakeup.reason === "chat-reply") {
      const text = (await client.watches.messages(r.watchId)).find((m) => m.id === wakeup.refId)?.text;
      if (text === undefined) throw new Error(`No message ${wakeup.refId} in watch ${r.watchId}.`);
      prompt = chatReplyPrompt(text, questionOpen);
    } else if (wakeup.reason === "question-answered") {
      prompt = answersPrompt(await batchQuestions(r.id, wakeups));
    } else {
      prompt = await resumePrompt(client, wakeup, questionOpen);
      // A run with another open question waits for that answer too: its answer turn gets all the answers. A
      // restart turn that leaves the run waiting, for example of a chat turn on a waiting run, keeps the answers
      // pending too: the answer turn after it gets them.
      if (CUT.has(wakeup.reason) && !keepWaiting && answered.length > 0) {
        wakeups = [wakeup, ...answered];
        prompt = [prompt, answersPrompt(await batchQuestions(r.id, answered))].join("\n\n");
      }
    }
    // After the abort deadline of the lease, or after a renew in the work of the tick gave lost, the runner starts
    // no turn, as the claim does: the wakeup stays pending. A poll that began before the deadline gets here.
    if (leaseLapsed || leaseLost) return "waiting";
    // The run runs again for the turn, so the page shows the agent at work. The change to running is the
    // lock of the turn: the runner sends it also for a run that it read as running, and starts the turn only
    // when the change succeeds. It carries the first wakeup of the batch and this runner, and sets chatBefore
    // of the turn (a change without it clears it). 409: the run is running, the wakeup is not pending, the
    // watch is done or another run is active. A retry of this runner after a lost response gets the run as it is.
    readBefore.set(wakeups[0]!.id, r);
    try {
      await client.runs.update(r.id, {
        status: "running",
        error: null,
        wakeupId: wakeups[0]!.id,
        runner: lease.runner,
        ...(before ? { chatBefore: before } : {}),
      });
      readBefore.delete(wakeups[0]!.id);
    } catch (err) {
      if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      readBefore.delete(wakeups[0]!.id);
      // The user stopped the run: the api failed it and locked it. The wakeups of the batch end, and no turn starts. A
      // chat message goes back, so that it waits for the next run of the watch, as the api does at the stop.
      if (err.message === RUN_IS_STOPPED) {
        for (const w of wakeups) {
          await (w.reason === "chat-reply" ? client.wakeups.ack(w.id, { delivered: false }) : client.wakeups.ack(w.id));
          blocked.delete(w.id);
        }
        log(`${wakeup.reason} ${wakeup.refId}: ${err.message}. Run ${r.id} does not resume.`);
        return "done";
      }
      // Another process acked the wakeup. The run stays as it is, and the next poll does not list the wakeup.
      if (err.message === WAKEUP_NOT_PENDING) {
        const w = wakeups[0]!;
        blocked.delete(w.id);
        log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} does not resume for it.`);
        return "done";
      }
      // Another turn runs the run: the turn of another wakeup, or of this wakeup from another runner. As for a
      // second stop above, the wakeup ends.
      if (err.message === RUN_IS_RUNNING && CUT.has(wakeup.reason)) {
        await client.wakeups.ack(wakeup.id);
        blocked.delete(wakeup.id);
        return "done";
      }
      // A done watch never lets the run run again. The runner gives a chat message back, and drops an
      // answer. The api refuses done while an answer waits for its run, and Mark done of a chat acks the
      // answer, so only an answer that is older than that check gets here. A chat message also goes back
      // when a later run of the watch exists: that run reads it.
      const watch = await client.watches.get(r.watchId);
      const reply = wakeup.reason === "chat-reply";
      const later = reply && (watch.runs.at(-1)?.id ?? r.id) !== r.id;
      if (watch.doneAt !== null || later) {
        for (const w of wakeups) {
          log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} does not resume.`);
          await (reply ? client.wakeups.ack(w.id, { delivered: false }) : client.wakeups.ack(w.id));
          blocked.delete(w.id);
        }
        return "done";
      }
      // The run is running, or another run is active: the wakeup stays pending, and a later poll resumes the run.
      // A running run with no turn gets no heartbeat: the heartbeat check interrupts it, and its runner-restarted
      // wakeup goes first, with the pending answers. The error of the 409 gives the case, as the watch can change
      // after the update. One log line for each wakeup. A message or an answer of the user gets one note for each
      // batch, marked when its post succeeds. A restart or usage-limit wakeup gets none. A 409 on a run that was
      // not running at the read is a race with the resume of another runner: no note.
      const until = err.message === RUN_IS_RUNNING ? "it stops running" : "the other run ends";
      const many = wakeups.length > 1;
      const answers = many ? "Your answers wait" : "Your answer waits";
      const what = wakeup.reason === "chat-reply" ? "Your message waits" : ANSWERED.has(wakeup.reason) ? answers : null;
      const raced = err.message === RUN_IS_RUNNING && r.status !== "running";
      let unnoted = false;
      for (const w of wakeups) {
        const block = blocked.get(w.id);
        if (!block?.noted) unnoted = true;
        blocked.set(w.id, { watchId: r.watchId, issue: r.issue, seen, noted: block?.noted ?? false });
        if (block) continue;
        log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} resumes when ${until}.`);
      }
      blockEnds.add(wakeup.id);
      if (what !== null && !raced && unnoted) {
        const text = `${what}: ${err.message}. The agent gets ${many && what === answers ? "them" : "it"} when ${until}.`;
        if (await postNote(r.id, text)) {
          for (const w of wakeups) {
            const block = blocked.get(w.id);
            if (block) block.noted = true;
          }
        }
      }
      return "done";
    }
    for (const w of wakeups) blocked.delete(w.id);
    turnStarted.add(r.id);
    // The change to running set the heartbeat. The beats start now, not at the turn: the Linear calls below
    // and the PR check of the turn have no time limit, and the heartbeat check of another runner must not
    // find the run stale. The turn stops the beats at its end. The stop below is for an error before that.
    const stopBeats = beat(r.id);
    try {
      let afterTurn: (() => Promise<void>) | undefined;
      if (wakeup.reason === "chat-reply" && draftRun) {
        ({ prompt, afterTurn } = await step(withChangedIssues(r.issue!, r.id, prompt)));
      }
      // The run is running now. liveWorktree waits for the slot of the sweep that runs, and makes the worktree again
      // when the sweep removed it (WT-635).
      const worktree = r.worktree ? await step(liveWorktree(r, r.worktree)) : null;
      const cwd = worktree ?? worktrees.root;
      // The directory of the turn, for the command on the run card that resumes the session in a terminal. Only
      // the run card reads it, so a failed write does not stop the turn.
      if (r.cwd !== cwd) {
        await client.runs.update(r.id, { cwd }).catch((err: unknown) => log(`run ${r.id}: set cwd: ${message(err)}`));
      }
      // The agent of an implementation run or a merge run has no GitHub token (ADR 0012, ADR 0013), so the runner
      // fetches origin before each resume of these runs. The first turn gets fresh refs from the fetch of
      // ensureWorktree.
      if ((r.kind === "implementation" || r.kind === "merge") && worktree) await step(fetchBeforeTurn(r.id, cwd));
      // The prompt has each wakeup, so a failed ack does not fail the turn: a later poll acks the wakeup and
      // starts no turn. The acks come before the answer logs, so that a resume that runs again does not log
      // an answer again.
      const onStart = async () => {
        const acks = await Promise.allSettled(wakeups.map((w) => client.wakeups.ack(w.id)));
        acks.forEach((ack, i) => {
          if (ack.status === "fulfilled") return;
          const w = wakeups[i]!;
          delivered.set(w.id, w);
          log(`ack ${w.reason} ${w.refId}: ${ack.reason}. A later poll or the stop acks it.`);
        });
        for (const w of wakeups) if (w.reason === "question-answered") await logAnswer(w.refId);
      };
      // A chat run whose watch got its issue by a link: the first turn on the issue gets the key, and the
      // note marks the line as given for the run. The note posts at the init of the turn, so a turn that
      // fails before the agent starts gives the line again next turn. A failed read or post also gives the
      // line again next turn.
      let onInit: (() => Promise<void>) | undefined;
      if (r.kind === "chat" && r.issue) {
        const note = issueLinkNote(r.issue);
        const given = await step(hasNote(r.id, r.watchId, [note]));
        if (!given) prompt = withIssueLine(r.issue, prompt);
        if (given === false) onInit = noteAtInit(r.id, note);
      }
      return await run({ ...r, worktree }, prompt, cwd, {
        resumeId: r.sdkSessionId,
        onStart,
        keepWaiting,
        chat,
        chatBefore: before,
        afterTurn,
        stopBeats,
        onInit,
        before: { status: r.status, error: r.error },
      });
    } finally {
      stopBeats();
    }
  }

  // Sends a heartbeat of the run each heartbeatMs, until a call of the function that it returns. A second
  // call does nothing.
  // A heartbeat that gets 409 RUN_IS_STOPPED stops the work on the run, as a run-stopped wakeup does. The poll acks
  // that wakeup later.
  function beat(runId: string): () => void {
    const heartbeat = () =>
      client.runs.heartbeat(runId).catch((err) => {
        log(`heartbeat ${runId}: ${err}`);
        if (!isStopped(err)) return;
        halt(runId).then(
          (result) => log(haltLine(runId, result)),
          (err) => log(`stop run ${runId}: ${err}`),
        );
      });
    const timer = setInterval(heartbeat, heartbeatMs);
    return () => clearInterval(timer);
  }

  // A publish found issues that changed in Linear. The runner reads the epic again, opens the draft with the
  // new members, and gives the agent the changed issues before the message. Thus save_draft accepts a child
  // that came into the epic. The failure stays on the draft, and the publish stops on it. afterTurn clears
  // it. The runner calls afterTurn only after a turn with no error that was not stopped. When the read or
  // the open fails, the agent gets the message only.
  async function withChangedIssues(
    root: string,
    runId: string,
    prompt: string,
  ): Promise<{ prompt: string; afterTurn?: () => Promise<void> }> {
    try {
      const draft = await client.drafts.get(root).catch((err) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      });
      const stored = draft?.publishFailure?.changed ?? [];
      if (!draft || draft.runId !== runId || stored.length === 0) return { prompt };
      const epic = await readEpic(linear, root);
      // The open below takes the new text of every member, so the agent gets every change since the read.
      const changed = [...new Set([...stored, ...changedIssues(draft, epic)])];
      const members = epic.map(epicMember);
      const keys = new Set(epic.map((i) => i.key));
      const left = changed.filter((key) => !keys.has(key));
      await client.drafts.open(root, { runId, members });
      return {
        prompt: [...changedSection(epic.filter((i) => changed.includes(i.key)), left), prompt].join("\n"),
        afterTurn: async () => {
          await client.drafts.readChanges(root, { runId }).catch((err) => log(`clear the changes of ${root}: ${err}`));
        },
      };
    } catch (err) {
      log(`read the changed issues of ${root}: ${err}`);
      return { prompt };
    }
  }

  // On success the run is done. A failed step or a drift is stored on the draft, and the run stays waiting.
  // When that report fails, the wakeup stays pending, and the next poll goes on from the step. When the API
  // completed the draft but the response of the ack did not come, the publish is done: the API acked the wakeup.
  async function publish(wakeup: Wakeup): Promise<Outcome> {
    let draft: ScopingDraft;
    try {
      draft = await publishDraft(client, linear, wakeup);
    } catch (err) {
      if (!(err instanceof PublishError)) {
        // The draft is gone: no publish can end the wakeup.
        if (err instanceof ApiRequestError && err.status === 404) await client.wakeups.ack(wakeup.id);
        throw err;
      }
      const error = brief(masked(err.message, env), "The publish failed with no error text.");
      log(`publish ${wakeup.refId}: ${err.step}${err.ref ? ` ${err.ref}` : ""}: ${error}`);
      const read = await client.drafts.get(wakeup.refId);
      if (err.step === "complete" && read.completedAt !== null) {
        log(`publish ${wakeup.refId}: the API completed the draft, so the publish is done`);
        return published(wakeup, read);
      }
      const failure = { step: err.step, ref: err.ref, error, changed: err.changed };
      await client.drafts.failPublish(wakeup.refId, { runId: read.runId, wakeupId: wakeup.id, failure });
      return "waiting";
    }
    return published(wakeup, draft);
  }

  // The end of a publish that completed the draft.
  async function published(wakeup: Wakeup, draft: ScopingDraft): Promise<Outcome> {
    // The store gets the moved issues at once, so the watch page shows Start dev run. A direct upsert of
    // the root would move the sync cursor past the issues that changed in Linear after the last sync.
    const synced = syncIssues(true);
    if (devAfterScoping === "auto") await queueDevRuns(wakeup, draft, synced);
    return "done";
  }

  // Queues a dev run for each issue that the publish gave a spec and that Linear has in Todo (dev_after_scoping:
  // auto), in the order of publishedIssues with the Linear blockers of the children. The root goes in the watch of
  // the scoping run, a child in its open watch, else in a new watch. The queue waits for a sync of the moved issues,
  // as the API gates a dev run on its issue store. A failed sync, a stop during the sync or a failed queue logs one
  // line, and the publish stays done. The publish queues once: a click on a completed draft gets 409.
  async function queueDevRuns(wakeup: Wakeup, draft: ScopingDraft, synced: Promise<boolean>): Promise<void> {
    const root = wakeup.refId;
    const issues = publishedIssues(draft);
    if (issues.length === 0) return;
    let keys: string[];
    let statuses: Map<string, string>;
    try {
      if (!(await synced)) {
        const why = runnerStopped ? "the runner stopped during the sync" : "the sync failed";
        log(`queue no dev run after the publish of ${root}: ${why}. Start the dev runs by hand.`);
        return;
      }
      statuses = new Map((await readEpic(linear, root)).map((i) => [i.key, i.status]));
      // A Linear relation that the draft does not have also orders the queue, so that a blocker gets its run first.
      // Only an issue in Todo gets a run, so only its blockers can change the order of the runs.
      const todo = issues.length > 1 ? issues.filter((k) => statuses.get(k) === SCOPED_STATUS) : [];
      const blockers = new Map(
        await Promise.all(todo.map(async (k) => [k, (await linear.blockers(k)).map((b) => b.key)] as const)),
      );
      keys = publishedIssues(draft, blockers);
    } catch (err) {
      log(`queue the dev runs after the publish of ${root}: ${message(err)}`);
      return;
    }
    for (const key of keys) {
      try {
        const status = statuses.get(key);
        if (status !== SCOPED_STATUS) {
          log(`queue no dev run of ${key} after the publish of ${root}: it is ${status ?? "not in the epic"}`);
          continue;
        }
        let queued: Run;
        if (key === root) {
          const { watchId } = await client.runs.get(wakeup.runId);
          queued = await client.runs.create({ watchId, kind: "implementation" });
        } else {
          const open = (await client.watches.list({ issue: key })).find((w) => w.doneAt === null);
          queued = open
            ? await client.runs.create({ watchId: open.id, kind: "implementation" })
            : (await client.watches.create({ issue: key, kind: "implementation" })).run;
        }
        log(`run ${queued.id}: queued a dev run of ${key} after the publish of ${root}`);
      } catch (err) {
        log(`queue a dev run of ${key} after the publish of ${root}: ${message(err)}`);
      }
    }
  }

  // The questions of the answer wakeups, in the order of the questions. The API lists the questions of a
  // run new first, and breaks a tie on the time with the order of the writes. A question that the list does
  // not have comes at the end.
  async function batchQuestions(runId: string, wakeups: Wakeup[]): Promise<Question[]> {
    const ids = new Set(wakeups.map((w) => w.refId));
    const listed = (await client.questions.list({ runId })).filter((q) => ids.has(q.id)).reverse();
    const found = new Set(listed.map((q) => q.id));
    const missing = [...ids].filter((id) => !found.has(id));
    return [...listed, ...(await Promise.all(missing.map((id) => client.questions.get(id))))];
  }

  // A question in a watch without an issue gets no Linear comment.
  async function logAnswer(questionId: string): Promise<void> {
    try {
      const q = await client.questions.get(questionId);
      if (q.issue) await linear.comment(q.issue, answerComment(q));
    } catch (err) {
      log(`log answer ${questionId}: ${err}`);
    }
  }

  // A turn of the agent, then the run ends done or failed, or waits. A run that asked a question gets waiting
  // only now, after the turn: until then an answer's change to running gets 409, and no second turn starts on
  // the session. When the update fails, the run stays running with no beats, and the heartbeat check
  // interrupts it. The beats of the run start before the turn: the beats of stopBeats from
  // the change to running, or else new beats. The turn stops them at its end, before the activity flush.
  async function run(r: Working, prompt: string, cwd: string, options: TurnOptions = {}): Promise<Outcome> {
    const outcome = await endTurn(r, prompt, cwd, options);
    // A done or failed run ends: its created documents go. A waiting or interrupted run keeps them.
    if (outcome === "done" || outcome === "failed") createdDocuments.delete(r.id);
    return outcome;
  }

  async function endTurn(r: Working, prompt: string, cwd: string, options: TurnOptions): Promise<Outcome> {
    const stop = options.stopBeats ?? beat(r.id);
    // The stop of the run by the user. It can come after the turn, while a write of its end is in flight: the api then
    // gives 409, and the end treats it as the stop, with no error line.
    const userStop = runStops.get(r.id)?.signal;
    const byUser = (err: unknown) => isStopped(err) || userStop?.reason === STOPPED_BY_USER;
    let ended: TurnEnd;
    try {
      ended = await turn(r, prompt, cwd, { ...options, stopBeats: stop });
    } finally {
      stop();
    }
    const { outcome, error, usageLimit, prUrl, handedBack, stoppedBeforeStart, stoppedByUser } = ended;
    // No status and no interrupt: the api failed the run at the stop, and each such write gets 409 RUN_IS_STOPPED.
    if (stoppedByUser || userStop?.reason === STOPPED_BY_USER) return "failed";
    // PATCH cannot set interrupted, so an interrupted run is interrupted again: its new runner-restarted wakeup
    // ends at the CUT check. When the PATCH fails, the run stays running, and the heartbeat check of the next
    // runner interrupts it.
    const back = options.before;
    if (stoppedBeforeStart && back && (back.status === "waiting" || back.status === "failed" || back.status === "done")) {
      // The put back carries this runner: 409 when another runner resumed the run.
      let stoppedNow = false;
      await client.runs.update(r.id, { status: back.status, error: back.error, runner: lease.runner }).catch((err) => {
        if (byUser(err)) stoppedNow = true;
        else log(`put back run ${r.id} after a stop before its turn: ${err}`);
      });
      return stoppedNow ? "failed" : back.status;
    }
    if (outcome === "interrupted") {
      // The API sets the run interrupted with a runner-restarted wakeup, or failed after too many in a row.
      // At a usage limit, the wakeup is usage-limit, due at resumeAt, and the run does not fail. The pause
      // also holds in this runner, so it holds when the call fails.
      // When the call fails, the run stays running, and the heartbeat check of the next runner finds it.
      if (usageLimit) holdUsage(usageLimit.resumeAt, usageLimit.limit);
      // The interrupt carries this runner: 409 when another runner resumed the run.
      const more = { ...(usageLimit ? { resumeAt: new Date(usageLimit.resumeAt).toISOString() } : {}), runner: lease.runner };
      let stoppedNow = false;
      const stored = await client.runs.interrupt(r.id, error ?? STOPPED, more).catch((err) => {
        if (byUser(err)) stoppedNow = true;
        else log(`interrupt run ${r.id}: ${err}`);
        return null;
      });
      return stoppedNow || stored?.status === "failed" ? "failed" : outcome;
    }
    // The end carries this runner: 409 when another runner resumed the run.
    const update = outcome === "failed" ? { status: outcome, error, runner: lease.runner } : { status: outcome, runner: lease.runner };
    let stoppedNow = false;
    const stored = await client.runs.update(r.id, update).then(
      () => true,
      (err) => {
        if (byUser(err)) stoppedNow = true;
        else log(`end run ${r.id}: ${err}`);
        return false;
      },
    );
    if (stoppedNow) return "failed";
    // The end of a merge run also queues the handoff: a merge run queued after the dev run makes its queue get
    // 409 (WT-590).
    const handoffDue = (r.kind === "implementation" && !handedBack) || r.kind === "merge";
    if (stored && outcome === "done" && handoffDue && handoffAfterDev === "auto") {
      await queueHandoff(r, prUrl);
    }
    return outcome;
  }

  // Queues one handoff run for each PR of the watch. A handoff run with an updatedAt at or after prOpenedAt is for
  // that PR. A merged PR gets none. A failed queue logs one line, and the run stays done. turnPrUrl: the PR that
  // open_pr gave in the turn, also when the write to the run failed. After a merge run, the PR is the PR of the watch.
  async function queueHandoff(r: Working, turnPrUrl: string | undefined): Promise<void> {
    try {
      const watch = await client.watches.get(r.watchId);
      const afterMerge = r.kind === "merge";
      const prUrl = afterMerge ? watch.prUrl : (turnPrUrl ?? watch.runs.find((x) => x.id === r.id)?.prUrl);
      if (!prUrl || !watch.prUrl || !watch.prOpenedAt || watch.prMergedAt || !samePr(prUrl, watch.prUrl)) return;
      const opened = Date.parse(watch.prOpenedAt);
      // prOpenedAt is the open time on GitHub, so a handoff run that failed before the watch took the PR can be
      // later than it: after a dev run, a failed handoff run does not count. After a merge run, it counts, so a
      // failed handoff gets no second queue: the user or the overseer starts it. An update of an earlier handoff
      // run moves updatedAt: the user then starts the handoff run.
      const counts = (x: Run) => x.kind === "handoff" && (afterMerge || x.status !== "failed") && Date.parse(x.updatedAt) >= opened;
      if (watch.runs.some(counts)) return;
      // After a merge run, only when the last dev run ended done with the PR. The run data stores no hand back: only the
      // Scoping check below finds a dev run that handed back.
      const dev = watch.runs.findLast((x) => x.kind === "implementation");
      if (afterMerge && (dev?.status !== "done" || !dev.prUrl || !samePr(dev.prUrl, watch.prUrl))) return;
      // An issue in Scoping is not finished: a hand back left it there.
      if (r.issue && (await linear.getIssue(r.issue)).status === "Scoping") return;
      // After a merge run, only when the PR is open on GitHub: the api stores no close, and the user can close the
      // PR during the merge run. When GitHub does not answer, no handoff.
      if (afterMerge) {
        const pr = await github.prState({ cwd: worktrees.root, url: watch.prUrl }).catch((err) => {
          log(`queue a handoff after run ${r.id}: the state of ${watch.prUrl}: ${message(err)}`);
          return null;
        });
        if (pr?.state !== "OPEN") return;
      }
      const queued = await client.runs.create({ watchId: r.watchId, kind: "handoff" });
      log(`run ${queued.id}: queued a handoff of ${watch.prUrl} after run ${r.id}`);
    } catch (err) {
      log(`queue a handoff after run ${r.id}: ${message(err)}`);
    }
  }

  async function turn(
    r: Working,
    prompt: string,
    cwd: string,
    {
      resumeId,
      onStart,
      keepWaiting = false,
      chat = false,
      chatBefore,
      afterTurn,
      stopBeats = () => {},
      onInit,
      before,
    }: TurnOptions = {},
  ): Promise<TurnEnd> {
    const scoping = r.kind === "scoping";
    // A chat turn on a failed implementation run that opens no PR, does not hand back and saves no document leaves
    // the run failed, with its earlier error.
    const failed = chatBefore?.status === "failed" ? { error: chatBefore.error } : undefined;
    // A chat: the setup of a normal Claude Code session, with no push gate (ADR 0011).
    const chatRun = r.kind === "chat";
    // A check run reads the checkout and the live api, as a chat reads the checkout, with the Linear read tools of
    // the proxy (ADR 0024).
    const checkRun = r.kind === "check";
    // A merge run works on its PR as a handoff run does, with only push_branch (ADR 0013). An answer run works on
    // its PR with save_replies, and pushes nothing (ADR 0025).
    const onPr = r.kind === "handoff" || r.kind === "merge" || r.kind === "answer";
    // stop() aborts the controllers, and its flag aborts a resume turn that begins later. A first turn after
    // stop() runs, and stop() waits for it. runPr gives a first turn the PR of its start at once. After the
    // abort deadline of the lease, each turn that begins is aborted, also a first turn.
    const abortController = new AbortController();
    controllers.add(abortController);
    if (leaseLapsed) abortController.abort(LEASE_LAPSED);
    else if (runnerStopped && before) abortController.abort();
    // The stop of the run by the user aborts the turn with STOPPED_BY_USER, also when it came before the turn.
    const userStop = runStops.get(r.id)?.signal;
    const stopTurn = () => abortController.abort(STOPPED_BY_USER);
    if (userStop?.aborted) stopTurn();
    else userStop?.addEventListener("abort", stopTurn, { once: true });
    // True when the user stopped the run: in the turn, or after the query ended. The end of the turn then writes
    // nothing to the run and does not move its issue: the api failed the run.
    const stoppedByUser = () => abortController.signal.reason === STOPPED_BY_USER || userStop?.reason === STOPPED_BY_USER;
    // A message of the end of the turn. A run that the user stopped gets none.
    const endMessage = async (text: string) => {
      if (stoppedByUser()) return;
      await retryPost((o) => client.runs.addMessage(r.id, { text }, o)).catch((err) => log(`message ${r.id}: ${err}`));
    };
    // runPr catches its errors.
    const pr = onPr ? await runPr(r, cwd) : undefined;
    const handoff =
      pr && "url" in pr
        ? { prUrl: pr.url, pr: prNumber(pr.url), merge: r.kind === "merge", answer: r.kind === "answer" }
        : undefined;
    const stopAfterQuestion: HookCallback = async () =>
      tools.asked() ? { continue: false, stopReason: "Waiting for an answer in Watch Tower." } : {};
    const stopAfterHandBack: HookCallback = async () =>
      tools.handedBack() ? { continue: false, stopReason: "Handed back to Scoping." } : {};

    // Before the toolset. Without the proxy, the agent runs without Linear: no server, no allow rule,
    // no prompt lines and no suggest_issues.
    // A chat uses the linear server of .mcp.json, with LINEAR_TOKEN of the devcontainer, not the proxy.
    const linearServer = linearRemote && !chatRun
      ? await linearProxy(linearRemote, (text) => masked(text, env)).catch((err) => {
          log(`Linear MCP for run ${r.id}: ${err}. The agent runs without Linear.`);
          return undefined;
        })
      : undefined;
    const withLinear = linearServer !== undefined;
    const drafting = scoping && r.issue !== null && (await holdsDraft(r.issue, r.id));
    const tools = toolset({
      client,
      runId: r.id,
      watchId: r.watchId,
      issue: r.issue,
      readsLinear: withLinear || chatRun,
      linear,
      work: workFor(r),
      ...(handoff ? { handoff: { prUrl: handoff.prUrl, merge: handoff.merge, answer: handoff.answer } } : {}),
      secrets: secretValues(env),
      mask: (text) => masked(text, env),
      kind: r.kind,
      checks,
      // Only a check run gets the test tools (ADR 0027). The runner posts with its own token, in the primary checkout.
      ...(checkRun && testPr ? { test: { ...testPr, github, cwd: worktrees.root } } : {}),
      // Only a scoping run that holds the draft of its issue gets the draft tools. Each query call is a new turn.
      ...(drafting ? { scoping: { turn: randomUUID() } } : {}),
      // A scoping run and a chat search the web through a search session (ADR 0030).
      ...(scoping || chatRun ? { search: (question: string, signal?: AbortSignal) => search.ask({ id: r.id, watchId: r.watchId }, question, signal) } : {}),
    });

    // The hooks record the tool calls, the ends of the turns and the subagents of the run. They also run for
    // each tool call of a subagent.
    const activity = activityLog({ client, runId: r.id, mask: (text) => masked(text, env), log });

    let sdkSessionId = r.sdkSessionId;
    let error: string | null = null;
    // True when the agent did not start: the run on a PR has no PR to work on.
    let notStarted = false;
    // True when the messages of the watch have text of the agent from this turn. Text of a subagent does not count.
    let replied = false;
    // A turn in the primary checkout waits for an update that runs, and no update starts during the turn.
    const inCheckout = cwd === worktrees.root;
    if (inCheckout) inRoot.add(r.id);
    // True when stop() aborted the query.
    let stopped = false;
    // The last rate_limit_event of the query when it rejected a request, and whether the last assistant message
    // of the agent had the rate_limit error. With an error at the end, the turn stopped at a usage limit. A later
    // event that does not reject clears the rejected event. A later message of the agent with no error clears
    // both: the API accepted a request after the event. A rejected event on overage does not stop the query,
    // so it is not a hit, but it is a hit when the overage is also rejected. The rate_limit error of a
    // subagent message does not stop the agent, so it is not a hit.
    let rejected: SDKRateLimitInfo | null = null;
    let rateLimited = false;
    // True from the call of query(), or of onStart after a failed PR check: the wakeups of the turn are delivered.
    // A stop before it is a stop before the turn started.
    let started = false;
    try {
      if (inCheckout && updating.active) await updating.kick();
      if (pr && "error" in pr) {
        if (abortController.signal.aborted) throw new Error(STOPPED);
        // The agent does not start. The ack ends the wakeup, so the run does not resume again.
        started = true;
        await onStart?.();
        throw new TurnError(pr.error);
      }
      // A handoff, a merge and an answer run write to their worktree as an implementation run does.
      const implementing = r.kind === "implementation" || onPr;
      const writeTools = r.kind === "handoff" || r.kind === "answer" ? HANDOFF_TOOLS : IMPLEMENTATION_TOOLS;
      const options: Options = chatRun
        ? {
            cwd,
            abortController,
            env: sessionEnv(env, r.kind, r.id),
            // The user, project and local settings: AGENTS.md, the skills, the hooks, the deny rules and
            // the MCP servers of .mcp.json. The runner adds only its own server.
            settingSources: CHAT_SETTINGS,
            mcpServers: { [SERVER]: createSdkMcpServer({ name: SERVER, tools: tools.tools }) },
            tools: CHAT_TOOLS,
            disallowedTools: CHAT_DISALLOWED,
            allowedTools: tools.tools.map((t) => `mcp__${SERVER}__${t.name}`),
            // No terminal is there to answer a permission prompt.
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: systemAppend(true, r.issue !== null, undefined, true, r.issue, true, true),
            },
            // The activity hooks and the stop after ask_question. No push gate. The hooks of the settings
            // run too.
            hooks: {
              ...activity.hooks,
              PostToolUse: [
                { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfterQuestion] },
                ...activity.hooks.PostToolUse,
              ],
            },
            ...(resumeId ? { resume: resumeId } : {}),
          }
        : {
            cwd,
            abortController,
            env: sessionEnv(env, r.kind, r.id),
            mcpServers: {
              [SERVER]: createSdkMcpServer({ name: SERVER, tools: tools.tools }),
              ...(linearServer ? { [LINEAR_SERVER]: linearServer } : {}),
            },
            // Only the servers above. A Linear server from a user or project config would skip the read-only rule.
            strictMcpConfig: true,
            // The proxy gives only the Linear read tools. The push gate also denies every Linear tool that does not read.
            allowedTools: [
              ...(implementing ? writeTools : BASE_TOOLS),
              ...tools.tools.map((t) => `mcp__${SERVER}__${t.name}`),
              ...(withLinear ? [`mcp__${LINEAR_SERVER}`] : []),
            ],
            ...(implementing
              ? {
                  tools: writeTools,
                  permissionMode: "bypassPermissions",
                  allowDangerouslySkipPermissions: true,
                }
              : {}),
            // The session lists only the skills that /handoff-pr uses. The SDK enforces the limit for the main
            // agent. It is meant for each subagent too: the first live run checks it (ADR 0009). No agents
            // option: its skills field preloads the skills into each subagent, and does not limit them.
            ...(r.kind === "handoff" ? { skills: HANDOFF_SKILLS } : {}),
            ...(r.kind === "answer" ? { skills: ANSWER_SKILLS } : {}),
            // A scoping agent reads the repo and writes only to Watch Tower. A check run too, and the disallow list is a
            // second guard, as in a chat.
            ...(scoping ? { tools: BASE_TOOLS } : {}),
            ...(checkRun ? { tools: BASE_TOOLS, disallowedTools: CHAT_DISALLOWED } : {}),
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: checkRun
                ? checkSystemAppend(withLinear, testPr ? testPr.pr : null)
                : systemAppend(
                    withLinear,
                    r.issue !== null,
                    handoff && { pr: handoff.pr, merge: handoff.merge, answer: handoff.answer },
                    false,
                    null,
                    checks,
                    scoping,
                  ),
            },
            hooks: {
              ...activity.hooks,
              // The gate also runs for each tool call of a subagent.
              // The record keeps each tool call that the gate denies.
              PreToolUse: [
                {
                  hooks: [
                    activity.gate(
                      pushGate(cwd, {
                        ...(handoff ? { handoff: { pr: handoff.pr, merge: handoff.merge, answer: handoff.answer } } : {}),
                        documents: tools.tools.some((t) => t.name === SAVE_ISSUE_DOCUMENT),
                      }),
                    ),
                  ],
                },
              ],
              // Only a toolset with hand_back gets its hook. A handoff run has no hand_back.
              PostToolUse: [
                { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfterQuestion] },
                ...(tools.tools.some((t) => t.name === HAND_BACK)
                  ? [{ matcher: `mcp__${SERVER}__${HAND_BACK}`, hooks: [stopAfterHandBack] }]
                  : []),
                ...activity.hooks.PostToolUse,
              ],
            },
            // The SDK sends the text of a subagent only with this option. The messages of the watch show the
            // text of each subagent in its group.
            // The runner posts only text blocks, so the thinking of a subagent stays out.
            forwardSubagentText: true,
            ...(resumeId ? { resume: resumeId } : {}),
          };

      // A stop during an await above: the turn does not start.
      if (abortController.signal.aborted) throw new Error(STOPPED);
      started = true;
      const messages = query({ prompt, options });
      await onStart?.();
      // The label of each subagent that an agent started in this query, by the ID of its Agent call. A
      // subagent can start a subagent, so the runner keeps the Agent calls of each thread.
      const subagents = new Map<string, string>();
      for await (const message of messages) {
        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== sdkSessionId) {
            sdkSessionId = message.session_id;
            await client.runs.update(r.id, { sdkSessionId });
          }
          if (chatRun) {
            const linearStatus = message.mcp_servers.find((m) => m.name === LINEAR_SERVER)?.status ?? null;
            // A pending server gets no note: the runner reads the status only at the init.
            const note = linearNote(linearStatus);
            if (note) await noteOnce(r.id, r.watchId, note, LINEAR_NOTES);
          }
          await onInit?.();
        } else if (message.type === "rate_limit_event") {
          const info = message.rate_limit_info;
          const hit = info.isUsingOverage !== true || info.overageStatus === "rejected";
          rejected = info.status === "rejected" && hit ? info : null;
        } else if (message.type === "assistant") {
          if (message.parent_tool_use_id === null) {
            rateLimited = message.error === "rate_limit";
            if (!message.error) rejected = null;
          }
          addSubagents(subagents, message, (text) => masked(text, env));
          const text = masked(assistantText(message), env);
          const subagent = subagentOf(subagents, message);
          // The text goes into the messages of the watch of the run.
          if (text) {
            await retryPost((o) => client.runs.addMessage(r.id, { text, subagent }, o)).then(
              () => (replied ||= message.parent_tool_use_id === null),
              (err) => log(`message ${r.id}: ${err}`),
            );
          }
        } else if (message.type === "result") {
          const failed = resultError(message);
          error = failed === null ? null : masked(failed, env);
        }
      }
    } catch (err) {
      stopped = abortController.signal.aborted;
      const reason = abortController.signal.reason;
      if (stopped) error = reason === LEASE_LAPSED || reason === STOPPED_BY_USER ? reason : STOPPED;
      else error = masked(err instanceof TurnError ? err.message : String(err), env);
      notStarted = err instanceof TurnError;
    } finally {
      stopBeats();
      controllers.delete(abortController);
      userStop?.removeEventListener("abort", stopTurn);
      inRoot.delete(r.id);
    }
    // The last activity of the turn is in the store before the run gets its status, or the wait ends after
    // ACTIVITY_FLUSH_MS.
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flushed = await Promise.race([
      activity.flush().then(() => true),
      new Promise<false>((resolve) => {
        flushTimer = setTimeout(() => resolve(false), ACTIVITY_FLUSH_MS);
      }),
    ]);
    clearTimeout(flushTimer);
    if (!flushed) {
      log(`activity ${r.id}: ${activity.pending()} posts not sent after ${ACTIVITY_FLUSH_MS} ms. The run gets its status.`);
    }
    // The user stopped the run: the api failed it. The end of the turn writes nothing to it.
    if (stoppedByUser()) return { outcome: "failed", error: STOPPED_BY_USER, stoppedByUser: true };
    if (error === null && !stopped) await afterTurn?.();
    if (stopped && !started) return { outcome: "interrupted", error, stoppedBeforeStart: true };

    // A stop after the question is a normal pause: run() sets the run waiting.
    if (tools.asked()) return { outcome: "waiting", error: null };
    // A hand back ends the run, also when the stop comes before the turn ends.
    if (stopped && !tools.handedBack()) return { outcome: "interrupted", error };
    // A Claude usage limit stopped the turn. The run is interrupted, also in a chat turn on a waiting run, and
    // resumes after the reset. A query that goes on after a rejected event (for example on overage) and ends
    // with no error is a normal turn.
    if (error && (rejected || rateLimited) && !tools.handedBack()) {
      const resumeAt = resumeTime(rejected?.resetsAt);
      const limit = rejected?.rateLimitType ?? null;
      const text = `The turn stopped at a Claude usage limit: ${error.replace(/\.+$/, "")}. The run resumes at ${new Date(resumeAt).toISOString()}.`;
      return { outcome: "interrupted", error: text, usageLimit: { resumeAt, limit } };
    }
    // The run waits again, also after a failed chat turn: for the answer to its question, for the turn of an
    // answer, or for the publish of its draft. A hand back ends the run.
    if (keepWaiting && !tools.handedBack()) {
      if (error) {
        log(`turn of run ${r.id}: ${error}. The run waits again.`);
        // The user sees in the messages that the turn failed, and what the run waits for. A run can wait
        // with no question open: for the turn of an answer, or for the publish of the draft of a scoping run
        // on an issue. For example, the user answered while the run was interrupted, and the restart turn
        // failed.
        const asking = await client.questions.list({ runId: r.id, status: "open" }).then((q) => q.length > 0, () => true);
        const wait = asking
          ? " It still waits for your answer."
          : scoping && r.issue
            ? await draftWait(r.issue, r.id)
            : await answerWait(r.id);
        await endMessage(masked(`${failedTurn(replied)}: ${error.replace(/\.+$/, "")}.${wait}`, env));
      }
      return { outcome: "waiting", error: null };
    }
    // A chat message to a done or failed handoff run whose PR merged or closed. The run keeps its status,
    // a failed run keeps its earlier error, and a message tells the user that the agent did not reply.
    if (chat && notStarted && (chatBefore?.status === "done" || failed) && error) {
      await endMessage(masked(`The agent could not reply: ${error.replace(/\.+$/, "")}.`, env));
      if (failed) return { outcome: "failed", error: failed.error };
      return { outcome: "done", error: null };
    }
    // The chat turn did not fix the failed run: it opened no PR, did not hand back and saved no document. A failed
    // open_pr call gives its own error below. A save that Linear refused or that the api did not record does not
    // count. A document of the turn ends the run as at the end of a first turn: missingPr decides (ADR 0028). A
    // document counts only for a run with no PR: a PR of the run needs the open_pr call that pushes the branch, so a
    // document does not clear its earlier error. A chat turn does not fix a failed handoff or merge run. It fixes a
    // failed answer run when its last save_replies call saved the round.
    const saved = tools.replies();
    let documented =
      r.kind === "implementation" && failed !== undefined && tools.documented() && !tools.handedBack() && tools.pr() === null;
    if (documented) {
      // A failed read fails the turn: it does not show that the run has no PR. missingPr does not read the PR again,
      // because a later read that succeeds can end a run with a PR done.
      try {
        if ((await client.runs.get(r.id)).prUrl) documented = false;
      } catch (err) {
        error ??= masked(`The agent ended, and the runner could not read the PR of the run: ${message(err)}`, env);
      }
    }
    const fixed =
      (r.kind === "implementation" && (tools.handedBack() || tools.pr() !== null || documented)) ||
      (r.kind === "answer" && saved !== null && "roundId" in saved);
    // An answer run whose last save_replies call failed has no round of its last replies. A later call that saves
    // clears the error.
    const unsaved = r.kind === "answer" && saved && "error" in saved ? `The last save_replies call failed: ${saved.error}` : null;
    if (!error && unsaved) error = unsaved;
    // The new error goes to the log and to the messages, so the user sees that the turn failed. A failed
    // save_replies call gives the run its new error.
    if (failed && (r.kind === "implementation" || onPr) && !fixed) {
      const kept = error !== null && error === unsaved ? error : failed.error;
      if (error) {
        const said = error.replace(/\.+$/, "");
        log(`turn of run ${r.id}: ${said}. The run stays failed${kept === error ? "" : " with its earlier error"}.`);
        await endMessage(masked(`${failedTurn(replied)}: ${said}.`, env));
      }
      return { outcome: "failed", error: kept };
    }
    // An implementation run ends with a PR, a document or a hand back. An earlier turn can have opened the PR. A chat
    // turn that fixes a failed run with a document gets the checks of a first turn.
    if (!error && r.kind === "implementation" && !tools.handedBack()) error = await missingPr(r, tools, cwd, chat && !documented, stoppedByUser);
    if (error && !tools.handedBack()) {
      // A chat turn on a failed run that ends with a new error: the user sees the new error in the messages. For example,
      // the turn saved a document and its branch has work, or its open_pr call failed.
      if (failed && (r.kind === "implementation" || onPr)) {
        const said = error.replace(/\.+$/, "");
        log(`turn of run ${r.id}: ${said}. The run stays failed.`);
        await endMessage(masked(`${failedTurn(replied)}: ${said}.`, env));
      }
      return { outcome: "failed", error };
    }
    // The run that holds the draft waits for the publish, and the publish ends the run done. A clean draft
    // publishes with no click. A draft that the API refuses waits for the user. A turn after the publish
    // leaves the run done. A draft that is out of date cannot publish, so the run ends done, for example
    // when the user closed the issue in Linear.
    if (drafting && r.issue) {
      const draft = await client.drafts.get(r.issue).catch((err) => {
        log(`read draft ${r.issue}: ${err}`);
        return null;
      });
      if (!draft?.completedAt && !draft?.outdated) {
        if (draft && !draft.publishing && !stoppedByUser()) await autoPublish(r.issue, r.id);
        return { outcome: "waiting", error: null };
      }
    }
    // The PR that open_pr gave in the turn, and the hand back of the turn, for the handoff run after a dev run.
    // A call that failed after the push gives no PR here: the handoff reads the PR of the run from the watch.
    const opened = tools.pr();
    const prUrl = opened && "url" in opened ? { prUrl: opened.url } : {};
    return { outcome: "done", error: null, handedBack: tools.handedBack(), ...prUrl };
  }

  // Posts the note in the messages of the watch, once for each run: no message of the run is one of
  // `same`. The agent replies of the run have the same author, so only the exact text of a note
  // matches. A failed read or post logs, and the turn goes on. True when the messages had the note
  // before the call.
  async function noteOnce(runId: string, watchId: string, text: string, same: readonly string[] = [text]): Promise<boolean> {
    const had = await hasNote(runId, watchId, same);
    if (had === false) await postNote(runId, text);
    return had === true;
  }

  // True when an agent message of the run is one of `same`. Null when the read fails: the read logs.
  async function hasNote(runId: string, watchId: string, same: readonly string[]): Promise<boolean | null> {
    try {
      const messages = await client.watches.messages(watchId);
      return messages.some((m) => m.runId === runId && m.author === "agent" && same.includes(m.text));
    } catch (err) {
      log(`note ${runId}: ${err}`);
      return null;
    }
  }

  // Posts the note at the first init of the turn. An SDK stream can send more than one init message.
  function noteAtInit(runId: string, text: string): () => Promise<void> {
    let posted = false;
    return async () => {
      if (posted) return;
      posted = true;
      await postNote(runId, text);
    };
  }

  // Posts the note in the messages of the watch. A failed post logs, and the turn goes on.
  // True when the post succeeds.
  async function postNote(runId: string, text: string): Promise<boolean> {
    return retryPost((o) => client.runs.addMessage(runId, { text }, o)).then(
      () => true,
      (err) => (log(`note ${runId}: ${err}`), false),
    );
  }

  // The sentence in the messages after a failed chat turn of a scoping run with no open question. The sentence
  // of answerWait comes first: the publish waits for the turn of the answer. A draft that is complete, out of
  // date or that publishes does not wait for Scoping complete: the web shows no Scoping complete. When the
  // read of the draft fails, the sentence is empty.
  async function draftWait(root: string, runId: string): Promise<string> {
    const answered = await answerWait(runId);
    if (answered) return answered;
    const draft = await client.drafts.get(root).catch((err) => {
      log(`read draft ${root}: ${err}`);
      return null;
    });
    return draft && !draft.completedAt && !draft.outdated && !draft.publishing ? " The draft waits for Scoping complete." : "";
  }

  // The sentence in the messages after a failed chat turn of a waiting run with no open question: an answer
  // whose wakeup is pending resumes the run next. Else the sentence is empty. When the read of the wakeups
  // fails, the sentence is empty. A delivered answer gets no turn.
  async function answerWait(runId: string): Promise<string> {
    const answered = await client.wakeups.pending().then(
      (pending) => pending.some((w) => w.runId === runId && w.reason === "question-answered" && !delivered.has(w.id)),
      (err) => {
        log(`read wakeups of run ${runId}: ${err}`);
        return false;
      },
    );
    return answered ? " Your answer resumes it." : "";
  }

  // Publishes the draft at the end of its run. The API refuses a draft with no spec of the root, with
  // problems, with open questions or with a proposed child draft. A message to the agent that waits can
  // change the draft, so the draft waits for that turn.
  async function autoPublish(root: string, runId: string): Promise<void> {
    try {
      const pending = await client.wakeups.pending();
      // A delivered wakeup gets no turn.
      if (pending.some((w) => w.runId === runId && !NO_TURN.has(w.reason) && !delivered.has(w.id))) return;
      await client.drafts.complete(root);
    } catch (err) {
      log(`auto-publish ${root}: ${err}`);
    }
  }

  // True when the run holds the draft of the issue. A failed load other than a 404 gives true: the
  // draft tools then tell the error to the agent.
  async function holdsDraft(root: string, runId: string): Promise<boolean> {
    return client.drafts.get(root).then(
      (draft) => draft.runId === runId,
      (err: unknown) => !(err instanceof ApiRequestError && err.status === 404),
    );
  }

  // The open PR of the branch, when it is the PR of the watch. A watch with no PR takes the open PR of the
  // branch, for example a PR that a user opened. Throws when the branch has no open PR, or another one.
  // The watch takes the time that the PR opened on GitHub, not the time of the run.
  // After a rename or a move of the repo, gh gives the PR a new URL. The run works on that URL, and the watch
  // keeps its URL and the time of the open: GitHub redirects the old URL.
  async function watchPr(watchId: string, cwd: string, branch: string): Promise<OpenPr> {
    const open = await github.findOpenPr({ cwd, branch });
    if (!open) throw new Error(`${branch} has no open PR.`);
    const { prUrl } = await client.watches.get(watchId);
    if (!prUrl) {
      await client.watches.setPr(watchId, { prUrl: open.url, openedAt: open.createdAt });
      return open;
    }
    if (!samePr(open.url, prUrl)) throw new Error(`The open PR of ${branch} changed from ${prUrl} to ${open.url}.`);
    return open;
  }

  // The error of a merge run on a PR whose base is not prBase, else null. A stacked PR has the branch of
  // another PR as its base: a merge of prBase adds its commits to the diff.
  function mergeBaseError({ url, base }: { url: string; base: string }): string | null {
    if (base === prBase) return null;
    return `The base of ${url} is ${base}, not ${prBase}. A merge of ${prBase} would add its commits to the diff.`;
  }

  // The PR that a handoff, merge or answer run works on in this turn: the PR that the start checked, or on a
  // resume the PR of the watch, checked again. Else the reason that the run fails. On a resume, a merge run
  // also needs the base prBase: the user can retarget the PR while the run waits.
  async function runPr(r: Working, cwd: string): Promise<{ url: string } | { error: string }> {
    if (r.checkedPr) return { url: r.checkedPr };
    if (!r.branch) return { error: `A ${r.kind} run has no branch.` };
    try {
      const open = await watchPr(r.watchId, cwd, r.branch);
      const error = r.kind === "merge" ? mergeBaseError(open) : null;
      return error ? { error } : { url: open.url };
    } catch (err) {
      return { error: message(err) };
    }
  }

  // Null when the run ends with a PR, or with a document of its issue and a branch with no work, else the reason that it
  // does not. The last
  // open_pr call of the turn decides, also when the run has a PR: a call that failed before the push leaves the PR
  // without the last commits. A call that pushed, then failed, counts when the run has a PR: the PR is on the branch
  // of the run. When gh gave a different PR, the PR of the run is not open, so the call does not count. With no
  // open_pr call, a chat turn needs no PR: the agent can have handed back in an earlier turn. A chat turn that saved a
  // document on a failed run comes with chat false, so it gets the checks of a first turn.
  // stopped: true when the user stopped the run. The issue then does not move.
  async function missingPr(r: Run, tools: Toolset, cwd: string, chat: boolean, stopped: () => boolean): Promise<string | null> {
    const pr = tools.pr();
    if (pr && "url" in pr) return null;
    if (pr && !pr.pushed) return masked(pr.error, env);
    if (chat && !pr) return null;
    let prUrl: string | null;
    try {
      prUrl = (await client.runs.get(r.id)).prUrl;
    } catch (err) {
      return masked(`The agent ended, and the runner could not read the PR of the run: ${message(err)}`, env);
    }
    if (pr) return prUrl && (!pr.opened || samePr(prUrl, pr.opened)) ? null : masked(pr.error, env);
    if (prUrl) return null;
    // A dev run with no open_pr call and no PR that saved a document of its issue, and whose branch has no work, delivers
    // the document (ADR 0028): it ends done, and the issue moves to In Review. A failed move logs, and the run stays
    // done. A read that the api does not answer is tried again: the document is in Linear, and one lost read must not
    // fail the run.
    let documents: number;
    try {
      documents = (await retryPost((o) => client.runs.documents(r.id, o))).length;
    } catch (err) {
      return masked(`The agent ended without a PR, and the runner could not read the documents of the run: ${message(err)}`, env);
    }
    if (!documents) return "The agent ended without a PR.";
    // A document does not deliver the work of a branch: a branch with uncommitted changes or with commits ahead of the
    // base of its PR needs a PR. A failed read of git fails the run: it does not show that the branch has no work.
    try {
      if ((await github.uncommitted({ cwd })).length > 0) return "The agent ended without a PR.";
      const base = await prBaseOf(r);
      const ahead = await github.ahead({ cwd, base });
      if (!Number.isInteger(ahead)) throw new Error(`git gave no count of the commits ahead of origin/${base}`);
      if (ahead > 0) return "The agent ended without a PR.";
    } catch (err) {
      return masked(`The agent ended without a PR, and the runner could not read the branch of the run: ${message(err)}`, env);
    }
    if (r.issue && !stopped()) {
      const key = r.issue;
      await linear.setStatus(key, "In Review").catch((err) => log(`move ${key} to In Review after run ${r.id}: ${message(err)}`));
    }
    return null;
  }

  // One agent for each run at a time.
  function exclusive(runId: string, task: () => Promise<Outcome>): Promise<Outcome> {
    const running = task().finally(() => active.delete(runId));
    active.set(runId, running);
    return running;
  }

  // The end of a pause: the reset time of the SDK in epoch seconds, or USAGE_LIMIT_DELAY_MS from now when the
  // SDK gives none, or one that is less than USAGE_LIMIT_MIN_MS ahead.
  function resumeTime(resetsAt: number | undefined): number {
    const at = now();
    const reset = resetsAt === undefined ? NaN : resetsAt * 1000;
    return reset - at >= USAGE_LIMIT_MIN_MS ? reset : at + USAGE_LIMIT_DELAY_MS;
  }

  // True when the run of the answer has an open question, or the check fails. The agent can ask more than
  // one question in a turn: the answer waits, and the last answer resumes the run with all the answers. The
  // check is in the poll, so that a chat reply to the run does not wait behind the answer. One log line for
  // each wakeup, not one for each poll.
  async function asking(wakeup: Wakeup): Promise<boolean> {
    let open: number;
    try {
      open = (await client.questions.list({ runId: wakeup.runId, status: "open" })).length;
    } catch (err) {
      log(`read the open questions of run ${wakeup.runId}: ${err}`);
      return true;
    }
    if (open === 0) {
      answersWait.delete(wakeup.id);
      return false;
    }
    if (!answersWait.has(wakeup.id)) {
      answersWait.add(wakeup.id);
      log(`question-answered ${wakeup.refId}: run ${wakeup.runId} has an open question. It resumes with all the answers.`);
    }
    return true;
  }

  // A wakeup whose turn started and whose ack failed: the ack only, with no turn. Each ack has the timeout
  // STOP_ACK_TIMEOUT_MS, so an api that does not answer holds the stop STOP_ACK_TIMEOUT_MS at most.
  // A stop can come while the ack of a poll is in flight. The ack of the stop then awaits that ack and sends
  // no second ack: the api gets one ack at a time, and a failed ack logs once. After a failed ack of the poll,
  // the stop does not send its ack, as with a failed ack of the stop.
  function ackDelivered(wakeup: Wakeup): Promise<void> {
    const inFlight = acking.get(wakeup.id);
    if (inFlight) return inFlight;
    // The callback of finally runs after the set, also when the ack fails at once.
    const ack = sendAck(wakeup).finally(() => acking.delete(wakeup.id));
    acking.set(wakeup.id, ack);
    return ack;
  }

  async function sendAck(wakeup: Wakeup): Promise<void> {
    try {
      await client.wakeups.ack(wakeup.id, undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
      delivered.delete(wakeup.id);
    } catch (err) {
      log(`ack ${wakeup.reason} ${wakeup.refId}: ${err}`);
    }
  }

  // After each await, the poll returns when the signal aborted or stop() came. The poll can end after the stop,
  // and then starts no resume, publish, send of replies, filing, ack or interrupt.
  async function poll(signal?: AbortSignal): Promise<void> {
    const stopped = () => runnerStopped || signal?.aborted === true;
    // A poll that fails before its wakeups clears the gate, so the claim goes on.
    slotWaiting = false;
    // Before the wakeups: a pending answer to a run that is running with no turn starts a resume on each
    // poll, and the check skips a run that a resume holds. The interrupt then makes a runner-restarted
    // wakeup that this poll reads, and that goes first.
    const running = await interruptStale(stopped).catch((err) => {
      log(`heartbeat check: ${err}`);
      return null;
    });
    if (stopped()) return;
    const pending = await client.wakeups.pending();
    if (stopped()) return;
    storedPause = pauseOf(pending);
    // The API can end a filing and lose the response, so the runner does not know that it ended.
    // A wakeup that is not pending and has no filing in progress needs no failure time.
    const ids = new Set(pending.map((w) => w.id));
    for (const id of fileFailures.keys()) if (!ids.has(id) && !filing.has(id)) fileFailures.delete(id);
    for (const id of blocked.keys()) if (!ids.has(id)) blocked.delete(id);
    for (const id of answersWait) if (!ids.has(id)) answersWait.delete(id);
    for (const id of delivered.keys()) if (!ids.has(id)) delivered.delete(id);
    for (const id of readBefore.keys()) if (!ids.has(id)) readBefore.delete(id);
    for (const id of slotWaits) if (!ids.has(id)) slotWaits.delete(id);
    for (const id of resumeSkips.keys()) if (!ids.has(id)) resumeSkips.delete(id);
    for (const id of issueUnread) if (!ids.has(id)) issueUnread.delete(id);
    // A runner-restarted or usage-limit wakeup goes before the other wakeups of its run. Its turn completes the
    // turn that the stop or the limit cut, and a later wakeup then resumes the run. Else a chat turn ends the
    // run, and the restart turn then resumes a run that has no work to continue.
    const restarted = (w: Wakeup) => CUT.has(w.reason);
    // A run-stopped wakeup goes first: the stop ends the work on its run before a later wakeup of the run starts work.
    const stoppedRun = (w: Wakeup) => w.reason === "run-stopped";
    // A usage limit and a full disk hold the agent turns. A publish and a filing write only to Linear, so
    // they go on.
    const paused = usagePaused();
    const held = pending.some((w) => !NO_TURN.has(w.reason)) && ((await diskHeld()) || paused);
    // True after this poll left a wakeup for lack of a slot. The poll then starts no later resume: a slot can free
    // during an await of the poll, and a later wakeup must not take it before the wakeup that waits.
    let waiting = false;
    // The runs of the wakeups that this poll skipped for a resume that started no turn or threw. The poll resumes no
    // later wakeup of such a run, so a restart wakeup stays first.
    const skippedRuns = new Set<string>();
    const ordered = [
      ...pending.filter(stoppedRun),
      ...pending.filter(restarted),
      ...pending.filter((w) => !restarted(w) && !stoppedRun(w)),
    ];
    for (const wakeup of ordered) {
      // An ack or a check of an earlier wakeup awaits. The stop can come in that time.
      if (stopped()) return;
      if (wakeup.reason === "run-stopped") {
        if (stopping.has(wakeup.id)) continue;
        const task = stopRun(wakeup)
          .catch((err) => log(`stop run ${wakeup.runId}: ${err}`))
          .finally(() => stopping.delete(wakeup.id));
        stopping.set(wakeup.id, task);
        continue;
      }
      if (wakeup.reason === "scoping-complete") {
        // No agent turn and no publish of the run at the same time.
        if (active.has(wakeup.runId)) continue;
        exclusive(wakeup.runId, () => publish(wakeup)).catch((err) => log(`publish ${wakeup.refId}: ${err}`));
        continue;
      }
      if (wakeup.reason === "send-replies") {
        // No agent turn of this run while the runner sends, and one send at a time. Another run of the watch can
        // commit in the shared worktree, so the send pushes the checked sha, not HEAD.
        if (active.has(wakeup.runId)) continue;
        exclusive(wakeup.runId, () => sendReplies(wakeup)).catch((err) => log(`send the replies of round ${wakeup.refId}: ${err}`));
        continue;
      }
      if (wakeup.reason === "file-extraction") {
        if (filing.has(wakeup.id)) continue;
        const task = fileExtraction(wakeup)
          .catch((err) => fileFailed(wakeup, err))
          .catch((err) => log(`report the failed filing of extraction ${wakeup.refId}: ${err}`))
          .finally(() => filing.delete(wakeup.id));
        filing.set(wakeup.id, task);
        continue;
      }
      if (delivered.has(wakeup.id)) {
        // After a stop, the acks of the stop are the only acks of the delivered wakeups. The loop checks the stop
        // before this ack.
        await ackDelivered(wakeup);
        continue;
      }
      if (held || active.has(wakeup.runId) || halting.has(wakeup.runId)) continue;
      if (stillBlocked(wakeup.id, running)) continue;
      if (skippedRuns.has(wakeup.runId)) continue;
      const skip = resumeSkips.get(wakeup.id);
      if (skip && (!skip.skipped || now() - skip.at < pollMs)) {
        skip.skipped = true;
        skippedRuns.add(wakeup.runId);
        continue;
      }
      // The check awaits. Another caller of poll can start the run in that time.
      if (wakeup.reason === "question-answered" && ((await asking(wakeup)) || active.has(wakeup.runId))) continue;
      if (stopped()) return;
      // No free slot, or an earlier wakeup waits for one: the wakeup stays pending, and a later poll tries it again.
      // The order of the wakeups thus holds, and a restart wakeup goes first. The poll runs before the claim, and
      // slotWaiting stops the claim, so the resumes take the free slots first.
      if (waiting || slotsInUse() >= maxRuns) {
        waiting = true;
        slotWaiting = true;
        if (!slotWaits.has(wakeup.id)) {
          slotWaits.add(wakeup.id);
          log(`${wakeup.reason} ${wakeup.refId}: run ${wakeup.runId} waits for a free slot: max_runs is ${maxRuns}.`);
        }
        continue;
      }
      slotWaits.delete(wakeup.id);
      const runId = wakeup.runId;
      resumeSkips.delete(wakeup.id);
      resuming.add(runId);
      let threw = false;
      exclusive(runId, () => resume(wakeup))
        .catch((err) => {
          threw = true;
          log(`resume ${runId}: ${err}`);
        })
        .finally(() => {
          resuming.delete(runId);
          resumeEnded(wakeup, threw);
        });
    }
  }

  // The work on a run-stopped wakeup: the stop of the work on its run in this runner (halt). When the kills leave no
  // process of the run, the wakeup gets its ack. Else it stays pending, and the next poll tries again.
  async function stopRun(wakeup: Wakeup): Promise<void> {
    const result = await halt(wakeup.runId);
    if (result.left.length === 0) await client.wakeups.ack(wakeup.id);
    log(haltLine(wakeup.runId, result));
  }

  // Stops the work on the run in this runner, and only on this run: aborts its controller with STOPPED_BY_USER, then
  // kills each process with the marker of the run. When the work on the run in this runner ends, it kills again: a
  // process can start between the first kill and the end of the turn. A run with no work in this runner (waiting,
  // interrupted, or after a restart of the runner) gets the kills only. A second call during a stop shares it.
  function halt(runId: string): Promise<KillResult> {
    const inFlight = halting.get(runId);
    if (inFlight) return inFlight;
    const stop = (async () => {
      runStops.get(runId)?.abort(STOPPED_BY_USER);
      const first = await processes.killRun(runId);
      const tasks = [active.get(runId), claimTasks.get(runId)].filter((t) => t !== undefined);
      if (tasks.length === 0) return first;
      await Promise.allSettled(tasks);
      const second = await processes.killRun(runId);
      // A process that the first call killed can still be in its exit at the second call: it counts once.
      return { killed: [...new Set([...first.killed, ...second.killed])], left: second.left };
    })().finally(() => halting.delete(runId));
    halting.set(runId, stop);
    return stop;
  }

  function haltLine(runId: string, { killed, left }: KillResult): string {
    if (left.length > 0) {
      return `stop run ${runId}: processes of the run are left after the kills: ${left.join(", ")}. The next poll tries again.`;
    }
    return `stop run ${runId}: the user stopped the run. The runner killed ${killed.length} processes of the run.`;
  }

  // A resume that started a turn frees a slot. A resume that started no turn or threw gets a skip: the poll skips its
  // wakeup in the next poll and in each poll less than pollMs after the end, so the free slot goes to the later wakeups
  // and the claim. A resume that ended at its own 409, with a count of the stream, gets no skip, as a change of the runs
  // can end the block. It wakes serve: stillBlocked skips it, and the slot goes on. A retry that ends with no turn for
  // another cause gets the skip, also when blocked has the entry of an earlier resume.
  function resumeEnded(wakeup: Wakeup, threw: boolean): void {
    const started = turnStarted.delete(wakeup.runId);
    const blockEnd = blockEnds.delete(wakeup.id);
    if (started && !threw) {
      slotFreed();
      return;
    }
    if (!threw && blockEnd && (blocked.get(wakeup.id)?.seen ?? null) !== null) {
      wakeServe();
      return;
    }
    resumeSkips.set(wakeup.id, { at: now(), skipped: false });
  }

  // Called when a claimed run or a resume turn frees its slot. It starts a tick at once when a wakeup waits for a
  // slot, so that the wakeup does not wait for pollMs.
  function slotFreed(): void {
    if (slotWaiting) wakeServe();
  }

  // A crash leaves a run running with no agent at work. When no process of this runner runs it and its
  // last sign of life is older than STALE_BEATS heartbeats, the runner interrupts it, so a poll resumes it.
  // The last sign of life is the last heartbeat, else the claim: a crash before the first heartbeat of
  // startRun leaves a run with no heartbeat. Its resume fails it with no Agent SDK session. The runner that
  // claimed a run beats from the claim, so a slow start in another runner does not go stale.
  // The supervisor checks the ops runs, so the runner skips them (ADR 0017). It skips a run that it cannot
  // read: a newer runner can run it. An unreadable ops run or a run in unfailed does not log.
  // Returns the readable runs that are running after the check. After the stop, the check interrupts no run:
  // another runner can hold the lease and run the turn of the run.
  async function interruptStale(stopped: () => boolean): Promise<Run[]> {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
    if (stopped()) return [];
    for (const err of unreadable) {
      if ((err.runId !== null && unfailed.has(err.runId)) || rawKind(err) === "ops") continue;
      skipUnreadable("heartbeat check", err);
    }
    const running = new Map<string, Run>();
    for (const r of runs) {
      running.set(r.id, r);
      if (r.kind === "ops" || active.has(r.id) || claimedIds.has(r.id)) continue;
      const alive = r.lastHeartbeatAt ?? r.claimedAt;
      if (alive === null || now() - Date.parse(alive) <= STALE_BEATS * heartbeatMs) continue;
      // An interrupt before this one awaits. The stop can come in that time.
      if (stopped()) return [];
      try {
        await client.runs.interrupt(r.id, NO_HEARTBEAT);
        log(`run ${r.id}: ${NO_HEARTBEAT}`);
      } catch (err) {
        // 409: the run is not running any more, for example since its runner ended it.
        if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      }
      running.delete(r.id);
    }
    return [...running.values()];
  }

  // True when a poll skips the blocked wakeup with no call, as the block cannot be gone yet. A run in running,
  // the runs that this poll read as running, has the watch or the issue of the blocked run. This run can be the
  // blocked run, another run of the watch, or a run of another watch on the same issue. Or the stream of serve gave no change of the runs
  // since the start of the resume that found the block. A heartbeat is a change of the runs, so the count holds
  // the wakeup only while no run beats. running is null when the poll could not read the runs.
  function stillBlocked(wakeupId: string, running: Run[] | null): boolean {
    const block = blocked.get(wakeupId);
    if (!block) return false;
    const blocks = (o: Run) => o.watchId === block.watchId || (block.issue !== null && o.issue === block.issue);
    if (running?.some(blocks)) return true;
    return streamed && block.seen === runsSeen;
  }

  // Logs a run that this runner cannot read, once for each run ID in the life of the process.
  function skipUnreadable(where: string, err: UnreadableRunError, runId = err.runId): void {
    if (unreadableLogged.has(runId)) return;
    unreadableLogged.add(runId);
    log(`${where}: ${unreadableLine(err, runId)}. The runner skips the run: a newer runner can read it.`);
  }

  // Starts a sync of the Linear issues in the background, so that a slow or failed Linear call does not stop the
  // wakeups and the runs. At most one sync at a time. force skips the wait of syncMs, for a change in Linear that the
  // store must get at once. A forced call during a sync in flight starts one more sync after it, as the sync in
  // flight can have read Linear before the change. The promise of a forced call ends after a sync that started after
  // the call. It gives false when that sync failed or the runner stopped, else true.
  function syncIssues(force = false): Promise<boolean> {
    if (runnerStopped) return Promise.resolve(false);
    if (sync.active && force) {
      resync ??= sync.kick().then(() => {
        resync = undefined;
        return syncIssues(true);
      });
      return resync;
    }
    // undefined: the wait of syncMs skipped the sync.
    return sync.kick({ force }).then((ok) => ok ?? true);
  }

  // Fast-forwards the primary checkout in the background, at most once each checkoutMs. force skips the wait,
  // for a run that starts there. At most one update at a time, and none during a turn there: then the runner
  // only checks the checkout. A failed update leaves the checkout as it is. The update reads the local blockers
  // first, out of the queue of the fetches. A blocker returns the update at once, and skipCheckout fetches,
  // counts and reports in the queue. A failed read is a blocker, and its error is the reason of the skip.
  function updateCheckout(force = false): Promise<void> {
    if (!checkout || runnerStopped) return Promise.resolve();
    if (updating.active) return updating.kick().then(() => {});
    // A skip in the background reads the checkout that it found blocked. A new update waits for the next call.
    if (skipping) return Promise.resolve();
    // A last update in the future means that the clock stepped back. The wait then has passed.
    const since = now() - lastCheckoutAt;
    if (!force && since >= 0 && since < checkoutMs) return Promise.resolve();
    if (inRoot.size) {
      checkCheckout(checkout);
      return Promise.resolve();
    }
    lastCheckoutAt = now();
    return updating.kick().then(() => {});
  }

  // The fast-forward of the checkout. stop() aborts the signal.
  function runCheckoutUpdate(signal: AbortSignal): Promise<void> {
    const port = checkout!;
    return port
      .blocked()
      // A read that fails, such as a docker compose ls that times out, is a blocker. A full update would
      // read the stacks again and wait for the same timeout. The skip gives no current for this blocker.
      .then(
        (blocked) => (blocked === null ? null : { reason: blocked, failed: false }),
        (err: unknown) => ({ reason: failure(err), failed: true }),
      )
      .then((blocked) => {
        // stop() can come while the update reads the blockers, or waits for a fetch. The update does not start then.
        if (signal.aborted) return;
        if (blocked !== null) return skipCheckout(port, blocked.reason, blocked.failed);
        const next = fetching
          .then(() => (signal.aborted ? undefined : port.update()))
          .then((result) => result && settleCheckout(port.base, result));
        fetching = next.catch(() => {});
        return next;
      })
      .catch((err) => log(`checkout: ${err}`));
  }

  // The fetch and the count of a skip that blocked() gave. It waits in the queue of the fetches, and no
  // caller waits for it. It fast-forwards nothing. failed says that blocked() threw.
  function skipCheckout(port: CheckoutPort, blocked: string, failed: boolean): void {
    skipping = fetching
      .then(() => (runnerStopped ? undefined : port.skip(blocked, failed)))
      .then((result) => result && settleCheckout(port.base, result))
      .catch((err) => log(`checkout: ${err}`))
      .finally(() => (skipping = undefined));
    fetching = skipping;
  }

  // During a turn in the checkout, the runner fetches and counts, and reports the state, so that the web
  // app does not say that the runner stopped its reports. A checkout at origin/<base> is current, else the
  // report is a skip. The fetch moves only refs. The caller does not wait.
  function checkCheckout(port: CheckoutPort): void {
    if (checking) return;
    lastCheckoutAt = now();
    // The check fetches too, so it waits in the queue of the fetches.
    checking = fetching
      .then(() => (runnerStopped ? undefined : port.check(TURN_IN_CHECKOUT)))
      .then((result) => result && settleCheckout(port.base, result))
      .catch((err) => log(`checkout: ${err}`))
      .finally(() => (checking = undefined));
    fetching = checking;
  }

  function settleCheckout(base: string, result: CheckoutUpdate): void {
    const line =
      result.status === "updated"
        ? `checkout: fast-forwarded ${worktrees.root} from ${result.from.slice(0, 7)} to ${result.to.slice(0, 7)}`
        : result.status === "skipped"
          ? `checkout: not updated: ${result.reason}`
          : "";
    if (line && line !== lastCheckoutLog) log(line);
    lastCheckoutLog = line;
    reportCheckout(base, result);
  }

  // The web app shows the last report, so the user sees a checkout that stays old. The reports go
  // one after the other, so the API keeps the newest. The reason is the error text of git or docker, so
  // it leaves the runner without the secret values, as a run error does.
  function reportCheckout(base: string, result: CheckoutUpdate): void {
    const report = toReport(base, result);
    if (report.reason) report.reason = masked(report.reason, env);
    const next: Promise<void> = (reporting ?? Promise.resolve())
      .then(() => client.checkout.report(report))
      .then(
        () => undefined,
        (err) => log(`checkout: report failed: ${err}`),
      )
      .finally(() => {
        if (reporting === next) reporting = undefined;
      });
    reporting = next;
  }

  // True when a disk has less free space than the limit: then the runner starts no agent turn, and the
  // wakeups stay pending until the disk has space again. A run that runs goes on. A disk that the runner
  // cannot read holds nothing, and the web app shows its error.
  // After stop(), a check that settles holds the claims and the resumes, and logs and reports nothing.
  async function diskHeld(): Promise<boolean> {
    if (!diskChecking) return false;
    return (await diskChecking.kick({ force: true })) ?? true;
  }

  async function checkDisk(port: DiskPort, signal: AbortSignal): Promise<boolean> {
    let disks: DiskSpace[];
    try {
      disks = await port.check();
    } catch (err) {
      if (signal.aborted) return true;
      log(`disk: ${err}`);
      return false;
    }
    if (signal.aborted) return true;
    // An error after the read holds nothing, as a failed read does.
    try {
      const low = lowDisks(disks, port.minFree);
      const held = low.length > 0;
      const errors = disks.filter((d) => d.error !== null).map((d) => `cannot read ${d.path}: ${d.error}`);
      // The free space changes on each check, so a line logs when the hold, the low disks or the errors change.
      const state = JSON.stringify([low.map((d) => d.path), errors]);
      if (state !== lastDiskState) {
        if (held) {
          const each = low.map((d) => `${d.path} has ${formatGib(d.free!)} free`).join(", ");
          log(`disk: ${each}, less than ${formatGib(port.minFree)}. The runner claims no run and resumes no run until the disk has space.`);
        } else if (lastDiskHeld) {
          log("disk: no disk is below the limit. Runs start again.");
        }
        for (const e of errors) log(`disk: ${e}`);
      }
      lastDiskHeld = held;
      if (state !== lastDiskState || now() - lastDiskReportAt >= diskReportMs) {
        lastDiskState = state;
        lastDiskReportAt = now();
        reportDisk({ minFree: port.minFree, disks, held }, state);
      }
      if (low.some((d) => d.path === DOCKER_DISK)) startPrune(port);
      return held;
    } catch (err) {
      log(`disk: ${err}`);
      return false;
    }
  }

  // On a low docker disk, runs make prune in the background, then checks the disks again. The prune frees
  // only the docker disk, so a low / starts no prune. One prune at a time, and none for PRUNE_COOLDOWN_MS
  // after the last one ended. The port settles the prune by its time limit, so a hung prune does not stop the
  // prunes for good.
  function startPrune(port: DiskPort): void {
    if (!pruning || port.minFree <= 0 || pruning.active || now() - lastPruneEndedAt < PRUNE_COOLDOWN_MS) return;
    void pruning.kick();
  }

  async function runPrune(port: DiskPort, signal: AbortSignal): Promise<void> {
    log(`disk: ${DOCKER_DISK} is low, the runner runs make prune`);
    let result: ExecResult;
    try {
      result = await port.prune!();
    } catch (err) {
      result = { exitCode: 127, output: `${err instanceof Error ? err.message : String(err)}\n` };
    }
    lastPruneEndedAt = now();
    if (signal.aborted) return;
    log(`disk: make prune exited with code ${result.exitCode}`);
    for (const line of lastLines(result.output, PRUNE_LOG_LINES)) log(`disk: ${line}`);
    // A check that started before the end of the prune does not see the space that it freed.
    if (diskChecking?.active) await diskChecking.kick();
    if (!signal.aborted) await diskHeld();
  }

  // The web app shows the last report. The reports go one after the other, so the API keeps the newest.
  // When a report fails and no later check changed the state, the next check reports again, so that the
  // web app does not show an old hold for diskReportMs. The state stays, so the next check logs nothing again.
  function reportDisk(report: ReportDisk, state: string): void {
    const next: Promise<void> = (diskReporting ?? Promise.resolve())
      .then(() => client.disk.report(report))
      .then(
        () => {
          lastDiskReportError = "";
        },
        (err) => {
          const error = String(err);
          if (error !== lastDiskReportError) log(`disk: report failed: ${error}`);
          lastDiskReportError = error;
          if (lastDiskState === state) lastDiskReportAt = -Infinity;
        },
      )
      .finally(() => {
        if (diskReporting === next) diskReporting = undefined;
      });
    diskReporting = next;
  }

  function inFetchQueue<T>(work: () => Promise<T>): Promise<T> {
    const next = fetching.then(work);
    fetching = next.catch(() => {});
    return next;
  }

  function fetchOrigin(cwd: string): Promise<void> {
    return inFetchQueue(() => github.fetch({ cwd }));
  }

  // A fetch that fails does not stop the turn: the agent works on the refs that it has. After stop(), the turn
  // aborts at its start, so it gets no fetch, also when its fetch waits in the queue.
  async function fetchBeforeTurn(runId: string, cwd: string): Promise<void> {
    try {
      await inFetchQueue(async () => {
        if (!runnerStopped) await github.fetch({ cwd });
      });
    } catch (err) {
      log(`run ${runId}: git fetch origin failed: ${masked(message(err), env)}. The turn starts on the refs that it has.`);
    }
  }

  // The worktree of a run that resumes or sends a reply round. The sweep removes the worktree of a done watch (WT-635),
  // and the user can reopen the watch after that. Then make worktree makes it again from the branch, and the run gets
  // the new path, which is the same path when make worktree finds no other worktree of the branch. The check waits for
  // the slot of the sweep that runs and for a make worktree of that worktree, not for a make worktree of other
  // worktrees.
  // make worktree makes a worktree only in .worktrees/ of the repo of the runner. A gone worktree in another directory
  // is of another repo, for example before a change of WATCHTOWER_REPO: the call fails, and makes no worktree.
  async function liveWorktree(r: Run, worktree: string): Promise<string> {
    // A slot of the sweep that starts later reads the run as running, or its watch as open, and runs no make down and
    // no removal in the worktree. A slot that runs now can have read the runs before that change: the call waits for
    // the end of that slot only, not for a make worktree of another worktree in the queue.
    const slot = stacks?.slot();
    if (slot) await slot;
    if (!r.issue || !r.branch || (await worktrees.present(worktree))) return worktree;
    // The same rule as the key of present: a make worktree of a path in .worktrees/ makes the worktree of its name.
    const dir = join(worktrees.root, ".worktrees");
    if (!inWorktrees(worktrees.root, worktree)) {
      throw new Error(`The worktree ${worktree} of the run is gone, and it is not in ${dir}/: make worktree does not make it again.`);
    }
    const made = await ensureWorktree({ key: r.issue, branch: r.branch, ...(r.base ? { base: `origin/${r.base}` } : {}) });
    if (made !== worktree) await client.runs.update(r.id, { worktree: made });
    log(`run ${r.id}: ${worktree} was gone, make worktree made ${made}`);
    return made;
  }

  // make worktree fetches origin outside the queue of the fetches, so the runner fetches in the root through the
  // queue first, and make skips its fetch. Only the fetch waits in the queue, not the install. A fetch that fails
  // logs as the WARN line of the script, and make runs on the refs that it has. When make then fails, its error
  // gets the masked error of the fetch, because the fetch is a possible cause.
  async function ensureWorktree(input: { key: string; branch: string; base?: string }): Promise<string> {
    let fetchError: string | undefined;
    try {
      await fetchOrigin(worktrees.root);
    } catch (err) {
      fetchError = masked(message(err), env);
      log(`make worktree NAME=${input.key.toLowerCase()}: WARN: git fetch origin failed: ${fetchError}`);
    }
    try {
      // make worktree waits for the slot of the sweep that runs. A later slot reads this claimed run.
      return await worktrees.ensureWorktree({ ...input, fetched: true });
    } catch (err) {
      if (fetchError === undefined) throw err;
      throw new Error(`${message(err)} (before make worktree, git fetch origin failed: ${fetchError})`, { cause: err });
    }
  }

  // Starts the merge check of queueing, unless mergeMain or maxMergeRuns turns it off.
  async function queueMerges(): Promise<void> {
    if (mergeMain === "never" || maxMergeRuns < 1) return;
    await queueing.kick();
  }

  // A watch gets a merge run when it is not done, has an issue, has no active run, and its PR is the open PR
  // of its branch, has the base prBase, is behind origin/<prBase> and passes mergeMain. No merge run of the
  // watch may have the commit of origin/<prBase> already: a failed merge run does not run again until the base
  // moves. A watch with an active run gets its merge run on a later check, after the run ends.
  async function checkMerges(): Promise<void> {
    const root = worktrees.root;
    // One fetch updates the remote refs of all the worktrees.
    await fetchOrigin(root);
    const baseSha = await github.head({ cwd: root, ref: `origin/${prBase}` });
    if (!baseSha) throw new Error(`origin/${prBase} does not exist.`);
    const watches = await client.inProgress.list();
    // An issue that left the list loses its entries, so that the maps do not grow.
    const issues = new Set(watches.map((w) => w.issue));
    for (const map of [mergeErrors, mergeBranches, noOpenPr, noConflicts]) {
      for (const issue of map.keys()) if (!issues.has(issue)) map.delete(issue);
    }
    let merging = watches.filter((w) => w.latestRun?.kind === "merge" && ACTIVE.includes(w.latestRun.status)).length;
    // Oldest first: the inProgress list is newest first.
    for (const w of [...watches].reverse()) {
      if (runnerStopped || merging >= maxMergeRuns) return;
      if (!w.issue || !w.prUrl || (w.latestRun && ACTIVE.includes(w.latestRun.status))) continue;
      // A chat gets no merge run: the api refuses a merge run in a chat (ADR 0011).
      if (w.latestRun?.kind === "chat") continue;
      try {
        if (await queueMerge(w, w.issue, baseSha)) merging++;
        mergeErrors.delete(w.issue);
      } catch (err) {
        const line = `merge check ${w.issue}: ${err}`;
        if (mergeErrors.get(w.issue) !== line) log(line);
        mergeErrors.set(w.issue, line);
      }
    }
  }

  // True when the runner queued a merge run in the watch.
  async function queueMerge(w: InProgressWatch, issue: string, baseSha: string): Promise<boolean> {
    const root = worktrees.root;
    const retargetsAtStart = retargets;
    let branch = w.latestRun?.branch ?? mergeBranches.get(issue);
    if (!branch) {
      branch = (await linear.getIssue(issue)).branch;
      mergeBranches.set(issue, branch);
    }
    const head = await github.head({ cwd: root, ref: `origin/${branch}` });
    if (!head) return false;
    if ((await github.behind({ cwd: root, branch, base: prBase })) === 0) return false;
    // The fetch does not prune, so the branch of a merged or closed PR stays on origin.
    const commits = `${head} ${baseSha}`;
    if (noOpenPr.get(issue)?.commits === commits || noConflicts.get(issue) === commits) return false;
    const { runs } = await client.watches.get(w.id);
    if (runs.some((r) => r.kind === "merge" && r.baseSha === baseSha)) return false;
    // The fix commits of an answer run stay local until the user sends its round (ADR 0025). A merge run pushes
    // them, so it waits while the newest round is a draft, sends, or failed before each reply went out. Only an
    // answer run saves a round.
    if (runs.some((r) => r.kind === "answer")) {
      const [round] = await client.watches.replyRounds(w.id);
      if (round && unsent(round)) return false;
    }
    // A merge with no conflicts can wait for the user: "Merge main" on the watch page, or a handoff run.
    if (mergeMain === "conflicts" && !(await github.conflicts({ cwd: root, branch, base: prBase }))) {
      noConflicts.set(issue, commits);
      return false;
    }
    // A merge run works on the PR of the watch, whose base is prBase. Another open PR of the branch, or another
    // base, fails the run at its start.
    const open = await github.findOpenPr({ cwd: root, branch });
    if (!open || !w.prUrl || !samePr(open.url, w.prUrl)) {
      if (open) log(`merge check ${issue}: the open PR of ${branch} is ${open.url}, not the PR of the watch ${w.prUrl}`);
      // A retarget changes the base of the PR, not which PR is open.
      noOpenPr.set(issue, { commits, base: null });
      return false;
    }
    if (open.base !== prBase) {
      log(`merge check ${issue}: the base of ${open.url} is ${open.base}, not ${prBase}`);
      if (retargets === retargetsAtStart) noOpenPr.set(issue, { commits, base: open.base });
      return false;
    }
    noOpenPr.delete(issue);
    try {
      const r = await client.runs.create({ watchId: w.id, kind: "merge", baseSha });
      log(`run ${r.id}: queued a merge of origin/${prBase} at ${baseSha.slice(0, 7)} into ${branch}`);
      return true;
    } catch (err) {
      // 409: the watch got an active run, or it is done, since the list. A later check tries again.
      if (err instanceof ApiRequestError && err.status === 409) return false;
      throw err;
    }
  }

  async function checkMergedPrs(): Promise<void> {
    await endingMerged.kick();
  }

  async function checkMergeVerdicts(): Promise<void> {
    await checkingVerdicts.kick();
  }

  async function checkPublishes(): Promise<void> {
    await publishing?.kick();
  }

  // Each open watch with a PR, also a watch without an issue. The merge marks a watch done once: a watch with
  // mergeDoneAt that the user reopened stays open. A failure for one watch logs, and the next check tries again.
  async function endMergedWatches(): Promise<void> {
    const watches = await client.inProgress.list();
    const ids = new Set(watches.map((w) => w.id));
    for (const id of mergedLines.keys()) if (!ids.has(id)) mergedLines.delete(id);
    for (const w of watches) {
      if (runnerStopped) return;
      if (!w.prUrl || w.mergeDoneAt) continue;
      const name = w.issue ?? `watch ${w.id}`;
      let line: string | null;
      try {
        line = await endMergedWatch(w, w.prUrl, name);
      } catch (err) {
        line = `merged check ${name}: ${err}`;
      }
      if (line && mergedLines.get(w.id) !== line) log(line);
      if (line) mergedLines.set(w.id, line);
      else mergedLines.delete(w.id);
    }
  }

  // The line to log when the watch stays open after the merge of its PR, else null. A watch whose merge the
  // API stored (prMergedAt) gets no new question to GitHub: only the checks of Mark done can still fail.
  // A stacked PR has the branch of another PR as its base. Its merge ends the watch only when its
  // code is on the base of its repo (baseOf): each base PR of the chain merged at or after the PR above it merged
  // into its branch, and the lowest base PR merged into the base. An open stacked PR whose base PR landed gets that base.
  async function endMergedWatch(w: InProgressWatch, prUrl: string, name: string): Promise<string | null> {
    let mergedAt = w.prMergedAt;
    if (!mergedAt) {
      const pr = await github.prState({ cwd: worktrees.root, url: prUrl });
      if (pr.state === "CLOSED") return null;
      const at = await baseOf(prUrl);
      if (pr.state === "OPEN" && pr.base === at.base) {
        // GitHub can retarget a stacked PR when it deletes the branch of the merged base PR. The entry of a merge
        // check that saw the old base then stays, because the commits do not move. Without the entry, the next
        // merge check asks GitHub again. An entry of no open PR, or of another open PR, stays. The merge check
        // knows only prBase, so the clean-up applies only to that base.
        const entry = w.issue && at.base === prBase ? noOpenPr.get(w.issue) : undefined;
        if (w.issue && entry?.base && entry.base !== prBase) noOpenPr.delete(w.issue);
        return null;
      }
      if (pr.state === "MERGED" && pr.base === at.base) {
        mergedAt = pr.mergedAt;
      } else {
        // An open PR has no merge time, so the order of the merges does not apply to it.
        const chain = await landing(pr.base, pr.state === "MERGED" ? { url: prUrl, mergedAt: pr.mergedAt } : null, at);
        if (pr.state === "OPEN") {
          if (chain.landed) return await retarget(w, prUrl, at.base, name);
          return chain.line && `merged check ${name}: no retarget of ${prUrl}: ${chain.line}`;
        }
        if (!chain.landed) {
          return chain.line && `merged check ${name}: ${prUrl} merged into ${pr.base}, but the watch stays open: ${chain.line}`;
        }
        mergedAt = chain.mergedAt;
      }
    }
    const { watch, blocked } = await client.watches.merged(w.id, { prUrl, mergedAt });
    if (blocked && isUnfiledBlock(blocked)) await fileLeftovers(w.id, prUrl, name);
    if (blocked) return `merged check ${name}: ${prUrl} merged, but the watch stays open: ${blocked}`;
    if (watch.mergeDoneAt) log(`merged check ${name}: ${prUrl} merged, so the watch is done`);
    return null;
  }

  // The watches with a PR and waiting checks (ADR 0024). A failure for one watch logs, and the next check tries again.
  async function pollWaitingChecks(): Promise<void> {
    if (runnerStopped) return;
    const items = await client.checks.waiting();
    const ids = new Set(items.map((w) => w.watchId));
    for (const id of waitingLines.keys()) if (!ids.has(id)) waitingLines.delete(id);
    for (const w of items) {
      if (runnerStopped) return;
      let line: string | null;
      try {
        line = await pollWaiting(w);
      } catch (err) {
        line = `merged check watch ${w.watchId}: ${err}`;
      }
      if (line && waitingLines.get(w.watchId) !== line) log(line);
      if (line) waitingLines.set(w.watchId, line);
      else waitingLines.delete(w.watchId);
    }
  }

  // The line to log for a watch with waiting checks, else null. Only a release of Watch Tower runs a check, so a PR
  // in another repo drops them, with no call to GitHub. The open watches are the job of endMergedWatch. For a done
  // watch with no known merge: a closed PR drops its checks, and a merge into the base of its repo, also through the
  // chain of a stacked PR, sets prMergedAt, so that the next release starts them. The watch stays done. An open PR
  // gets nothing, and no retarget. The base and the repo of the chain come from baseOf.
  async function pollWaiting({ watchId, prUrl, doneAt, prMergedAt }: WaitingChecks): Promise<string | null> {
    if (!prUrl) return null;
    const name = `watch ${watchId}`;
    if (repos?.watchtower && prRepo(prUrl) !== repos.watchtower) return drop(watchId, prUrl, "other-repo", name);
    if (!doneAt || prMergedAt) return null;
    const pr = await github.prState({ cwd: worktrees.root, url: prUrl });
    if (pr.state === "CLOSED") return drop(watchId, prUrl, "closed", name);
    if (pr.state !== "MERGED") return null;
    let mergedAt = pr.mergedAt;
    const at = await baseOf(prUrl);
    if (pr.base !== at.base) {
      const chain = await landing(pr.base, { url: prUrl, mergedAt: pr.mergedAt }, at);
      if (!chain.landed) return chain.line && `merged check ${name}: ${prUrl} merged into ${pr.base}, but its release checks wait: ${chain.line}`;
      mergedAt = chain.mergedAt;
    }
    await client.watches.merged(watchId, { prUrl, mergedAt });
    log(`merged check ${name}: ${prUrl} of the done watch merged, so a release after the merge starts its release checks`);
    return null;
  }

  // Drops the waiting checks of the watch for the reason, with one line for the checks that the API dropped.
  async function drop(watchId: string, prUrl: string, reason: "closed" | "other-repo", name: string): Promise<null> {
    const dropped = await client.watches.dropChecks(watchId, { prUrl, reason });
    const why = reason === "closed" ? "closed without a merge" : "is in another repo than Watch Tower";
    const n = dropped.length;
    if (n > 0) log(`merged check ${name}: ${prUrl} ${why}, so the runner dropped ${n} waiting release ${n === 1 ? "check" : "checks"}`);
    return null;
  }

  // The base that a PR merges into, and the repo of its chain of base PRs (ADR 0024).
  // The base of the target repo is prBase, and gh reads the chain in worktrees.root. A PR of another repo (the repo
  // of Watch Tower, when the runner targets a product repo) merges into the default branch of its repo, and its
  // chain is in its repo. A runner that cannot read the target repo, or a URL that is not a GitHub PR, gets prBase.
  async function baseOf(prUrl: string): Promise<{ base: string; repo?: string }> {
    const repo = prRepo(prUrl);
    if (!repos?.target || !repo || repo === repos.target) return { base: prBase };
    return { base: await github.defaultBranch({ cwd: worktrees.root, repo }), repo };
  }

  // Sets the base of an open stacked PR to the base of its repo (baseOf), after its base PR landed. The merge queue
  // of queueMerges then applies to a PR of the target repo. The line of a failure, else null: the next check tries again.
  async function retarget(w: InProgressWatch, prUrl: string, base: string, name: string): Promise<string | null> {
    try {
      await github.retargetPr({ cwd: worktrees.root, url: prUrl, base });
    } catch (err) {
      return `merged check ${name}: retarget of ${prUrl} to ${base} failed: ${err}`;
    }
    // The merge check kept "no open PR on prBase" for the commits of the branch and of prBase. The new base does
    // not change them, so the next merge check asks GitHub again.
    retargets++;
    if (w.issue) noOpenPr.delete(w.issue);
    log(`merged check ${name}: the base PR of ${prUrl} landed, so the runner retargets it to ${base}`);
    return null;
  }

  // Follows the chain of base PRs from the branch until a PR merged into the base: prBase, or at.base for the
  // branches of at.repo. landed: the merge time of that PR. Else a line for the log, or null while a base PR is open: a later check looks again. The walk
  // stops after MAX_BASE_LEVELS levels, or at a branch that it saw before, so that a cycle of bases cannot loop.
  // child is the PR that merged into the branch, null for an open PR. A base PR carries the code of the child
  // only when the child merged at or before the base PR merged.
  async function landing(
    branch: string,
    child: { url: string; mergedAt: string } | null,
    at: { base: string; repo?: string } = { base: prBase },
  ): Promise<{ landed: true; mergedAt: string } | { landed: false; line: string | null }> {
    const seen = new Set<string>();
    for (let level = 0; level < MAX_BASE_LEVELS; level++) {
      if (seen.has(branch)) return { landed: false, line: `the chain of base PRs comes back to ${branch}` };
      seen.add(branch);
      const step = carrier(branch, child, await github.branchPrs({ cwd: worktrees.root, branch, repo: at.repo }), at.base);
      if (!step.pr) return { landed: false, line: step.line };
      const pr = step.pr;
      child = { url: pr.url, mergedAt: pr.mergedAt };
      if (pr.base === at.base) return { landed: true, mergedAt: pr.mergedAt };
      branch = pr.base;
    }
    return { landed: false, line: `the chain of base PRs has more than ${MAX_BASE_LEVELS} levels` };
  }

  // The merged PR of the branch that carries the code of the child to the next base, from the PRs of the branch,
  // the newest first. A branch can have more than one PR. For a merged child: the first PR that merged at or after
  // the child, so the earliest PR with its code. For an open child: the newest merged PR, and only when no PR of
  // the branch is open. An open PR can carry new commits of the branch that the child builds on, and a retarget
  // would then show them in the diff of the child. Else a line for the log, or null while the code of the child
  // can still land through an open PR.
  function carrier(
    branch: string,
    child: { url: string; mergedAt: string } | null,
    prs: Array<PrState & { url: string; base: string }>,
    base: string,
  ): { pr: { url: string; mergedAt: string; base: string }; line?: never } | { pr?: never; line: string | null } {
    const merged = prs.flatMap((pr) => (pr.state === "MERGED" ? [{ url: pr.url, mergedAt: pr.mergedAt, base: pr.base }] : []));
    const newestMerged = merged[0];
    const open = prs.find((pr) => pr.state === "OPEN");
    if (child) {
      const childAt = Date.parse(child.mergedAt);
      let earliest: (typeof merged)[number] | undefined;
      for (const pr of merged) {
        const at = Date.parse(pr.mergedAt);
        if (at >= childAt && (!earliest || at < Date.parse(earliest.mergedAt))) earliest = pr;
      }
      if (earliest) return { pr: earliest };
      if (open) return { line: null };
      if (newestMerged) {
        return {
          line: `${child.url} merged into ${branch} after the PR of ${branch} merged into ${newestMerged.base}, so its code is not on ${base}`,
        };
      }
    } else {
      if (open && newestMerged) return { line: `${branch} has the open PR ${open.url}, so its code can change` };
      if (open) return { line: null };
      if (newestMerged) return { pr: newestMerged };
    }
    const newest = prs[0];
    if (!newest) return { line: `${branch} has no PR` };
    return { line: `the PR of ${branch}, ${newest.url}, closed without a merge` };
  }

  // Files each leftover extraction of the watch of a merged PR to Backlog, in the team of the extraction
  // (ADR 0016). Only an unfiled extraction that is not filing and has no error: the runner files it once, and
  // after a failed filing the user files or drops it. The link of the issue lets a later check close the watch.
  async function fileLeftovers(watchId: string, prUrl: string, name: string): Promise<void> {
    for (const e of await client.watches.extractions(watchId)) {
      if (runnerStopped) return;
      if (e.status !== "unfiled" || e.filing || e.error) continue;
      // An extraction with no body gets only the line, with no empty lines before it.
      const line = `Filed by Watch Tower when ${prUrl} merged.`;
      try {
        // leftover: the API files only an unfiled extraction, so a drop since the list stays, and it records
        // the action as of "watchtower", not of the user.
        await client.extractions.file(e.id, { body: e.body.trim() ? `${e.body}\n\n${line}` : line, leftover: true });
      } catch (err) {
        // 409: the user or Jev filed, dropped or fixed the extraction since the list. Another error logs, and the
        // runner goes on to the next extraction. The next check tries this extraction again. The same error
        // line logs once.
        if (err instanceof ApiRequestError && err.status === 409) {
          fileLines.delete(e.id);
        } else {
          const errLine = `merged check ${name}: file extraction ${e.id}: ${err}`;
          if (fileLines.get(e.id) !== errLine) log(errLine);
          fileLines.set(e.id, errLine);
        }
        continue;
      }
      fileLines.delete(e.id);
      log(`merged check ${name}: ${prUrl} merged, so the runner files extraction ${e.id} to Backlog`);
    }
  }

  // True after the first take of the lease. A 409 after it means that another runner took the lease.
  let leaseHeld = false;
  // The ID of the holder of the last wait that the runner logged, and the last error of a take. Each logs once.
  let leaseWaitLog = "";
  let leaseErrorLog = "";
  // The time of the request of the last take that the API answered with held, on the monotonic clock: a change of
  // the wall clock does not move the abort deadline or the claim age.
  let leaseHeldAt = -Infinity;
  // The take in flight. One take at a time: a renew during the work of a tick and the take of the next tick
  // share it.
  let taking: Promise<"held" | "waiting" | "lost" | "failed"> | undefined;
  // The timer of the abort deadline: LEASE_TTL_MS after leaseHeldAt. The API sets the end of the lease with
  // the time that it got the take, which is not before the request, so the abort comes before another runner
  // can take the lease. It stays after the end of serve, as stop() can wait for a first turn, and the end of
  // stop() clears it.
  let leaseDeadline: ReturnType<typeof setTimeout> | undefined;

  // The abort deadline passed with no held renew. The runner aborts each turn in progress, as stop() does, so
  // that no second agent runs on the same session and worktree. The next held renew ends the lapse.
  function lapseLease(): void {
    leaseDeadline = undefined;
    if (leaseLapsed) return;
    leaseLapsed = true;
    log(`lease: no held renew of the runner lease for ${LEASE_TTL_MS / 1000} s. The runner aborts its turns, and claims and resumes nothing until a renew holds the lease.`);
    for (const controller of controllers) controller.abort(LEASE_LAPSED);
  }

  function armLeaseDeadline(asked: number): void {
    clearTimeout(leaseDeadline);
    leaseDeadline = setTimeout(lapseLease, Math.max(0, asked + LEASE_TTL_MS - monotonic()));
  }

  // Takes or renews the lease. held: this runner works on this tick. waiting: another runner holds the lease
  // and this runner never held it. lost: another runner took the lease from this runner. failed: no answer
  // from the API, so the tick is skipped. The turns in progress go on after a failed take, until the abort
  // deadline: LEASE_TTL_MS after the request of the last held renew. After lost, the stop interrupts them.
  async function takeLease(): Promise<"held" | "waiting" | "lost" | "failed"> {
    let result;
    const asked = monotonic();
    try {
      result = await client.runner.lease(lease, { timeoutMs: LEASE_TIMEOUT_MS });
    } catch (err) {
      const line = `lease: ${err}. The runner skips this tick.`;
      if (line !== leaseErrorLog) log(line);
      leaseErrorLog = line;
      return "failed";
    }
    leaseErrorLog = "";
    const holder = result.lease;
    if (result.held) {
      if (!leaseHeld) log(`lease: this runner (pid ${lease.pid}) holds the runner lease.`);
      leaseHeld = true;
      leaseHeldAt = asked;
      leaseWaitLog = "";
      armLeaseDeadline(asked);
      if (leaseLapsed) {
        leaseLapsed = false;
        log("lease: a renew holds the runner lease again. The runner claims and resumes runs again.");
      }
      return "held";
    }
    if (leaseHeld) {
      log(`lease: the runner with pid ${holder.pid} took the runner lease. This runner stops.`);
      leaseLost = true;
      return "lost";
    }
    if (holder.runner !== leaseWaitLog) {
      log(`lease: the runner with pid ${holder.pid} holds the runner lease until ${holder.expiresAt}. This runner waits for it.`);
    }
    leaseWaitLog = holder.runner;
    return "waiting";
  }

  // takeLease(), or the take in flight.
  function renewLease(): Promise<"held" | "waiting" | "lost" | "failed"> {
    taking ??= takeLease().finally(() => (taking = undefined));
    return taking;
  }

  // Runs the work of a tick, and renews the lease each LEASE_RENEW_MS until the work ends. A poll or a claim can
  // take longer than LEASE_TTL_MS, for example a slow git fetch, Linear or api call. Without these renews the
  // abort deadline passes while the api answers, and each turn gets an interrupt that counts toward
  // INTERRUPT_LIMIT. The renews stop after a lost, and the work ends before serve sees the lost.
  async function renewDuring(work: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const ended = new AbortController();
    const until = AbortSignal.any([ended.signal, signal]);
    const renewing = (async () => {
      while (!leaseLost && !until.aborted) {
        await sleep(LEASE_RENEW_MS, until);
        if (!until.aborted) await renewLease();
      }
    })();
    try {
      await work();
    } finally {
      ended.abort();
      // A take in flight ends before serve goes on, so that no take comes after the release of stop.
      await renewing;
    }
  }

  // Each tick takes or renews the lease first, and works only when this runner holds it. A tick comes each
  // LEASE_RENEW_MS at most, and renewDuring renews during the work. The work runs on a wake, or when pollMs passed
  // since the last work. A wake during a tick starts the next tick at once, so no change after the reads is lost.
  // It ends on the signal, or when another runner took the lease: then the stream ends too, and the caller stops
  // this runner as on SIGTERM.
  async function serve(signal: AbortSignal): Promise<ServeEnd> {
    const waker = createWaker();
    const lost = new AbortController();
    const streamSignal = AbortSignal.any([signal, lost.signal]);
    // True after a wake for work: ready, or a change of WAKE_TOPICS. The first tick works.
    let changed = true;
    // The end of the last work. -Infinity: the work is due.
    let workedAt = -Infinity;
    wakeServe = () => {
      changed = true;
      waker.wake();
    };
    const streaming = changes
      ? changes((event) => {
          // A ready can follow missed changes, so it counts as a change of the runs. After a lost, the count does
          // not follow the changes of the runs until the next ready.
          if (event.kind === "lost") {
            streamed = false;
            return;
          }
          if (event.kind === "ready" || event.topic === "runs") runsSeen += 1;
          if (event.kind === "ready") streamed = true;
          if (event.kind === "ready" || WAKE_TOPICS.has(event.topic)) {
            changed = true;
            waker.wake();
            // A release of the lease changes the runner report. A runner that waits for the lease takes it at
            // once. A runner that holds the lease does not wake on its own renews.
          } else if (event.topic === "runner_report" && !leaseHeld) waker.wake();
        }, streamSignal).catch((err) => log(`events: ${err}`))
      : Promise.resolve();
    const endLost = async (): Promise<ServeEnd> => {
      lost.abort();
      await streaming;
      streamed = false;
      return "lost";
    };
    while (!signal.aborted) {
      const held = await renewLease();
      if (held === "lost") return endLost();
      if (held === "held" && !signal.aborted && (changed || now() - workedAt >= pollMs)) {
        changed = false;
        void syncIssues();
        void hinting?.kick();
        void updateCheckout();
        void queueMerges();
        void checkMergedPrs();
        void checkMergeVerdicts();
        void checkPublishes();
        void stackSweeping?.kick();
        void stackReporting?.kick();
        await renewDuring(async () => {
          // At the signal, serve stops waiting for the poll, so a poll call that hangs does not hold the stop. The
          // poll ends in the background and starts no work. The claim does not run.
          const polled = poll(signal).catch((err) => log(`poll: ${err}`));
          await abortable(polled, signal).catch(() => {});
          // The renews of the poll can fail, and then another runner can hold the lease: this runner does not
          // claim. The next tick renews the lease or stops this runner.
          if (!signal.aborted && !leaseLost && monotonic() - leaseHeldAt < LEASE_CLAIM_AGE_MS) {
            await claim().catch((err) => log(`claim: ${err}`));
          }
        }, signal);
        workedAt = now();
        if (leaseLost) return endLost();
      }
      const due = held === "held" ? Math.max(0, workedAt + pollMs - now()) : pollMs;
      await waker.wait(Math.min(LEASE_RENEW_MS, due), signal);
    }
    await streaming;
    streamed = false;
    return "stopped";
  }

  // Removes the lease after stop(), so that the next runner takes it at once. The lease stays when another
  // runner holds it. A release that fails leaves the lease until it expires.
  async function release(): Promise<void> {
    await client.runner.release({ runner: lease.runner }, { timeoutMs: LEASE_TIMEOUT_MS }).catch((err) => log(`lease: release: ${err}`));
  }

  async function idle(): Promise<void> {
    while (active.size || working.size || filing.size || stopping.size || halting.size) {
      await Promise.allSettled([...active.values(), ...working.values(), ...filing.values(), ...stopping.values(), ...halting.values()]);
    }
  }

  async function stop(): Promise<void> {
    runnerStopped = true;
    for (const controller of controllers) controller.abort();
    // Job.stop aborts at once, before the ports stop their commands.
    const jobs = [sync, hinting, updating, queueing, endingMerged, checkingVerdicts, publishing, diskChecking, stackSweeping, stackReporting].map((j) => j?.stop());
    // The port kills the prune, so stop() does not wait for it.
    void pruning?.stop();
    disk?.stop?.();
    stacks?.stop();
    // A SIGTERM runs stop() two times. The acks start at the first stop only, so that a failed ack is sent
    // and logged once.
    stopAcks ??= ackAtStop();
    await Promise.all([idle(), ...jobs, skipping, checking, stopAcks]);
    await Promise.all([reporting, diskReporting]);
    clearTimeout(leaseDeadline);
  }

  // The acks of the delivered wakeups go with the interrupts of the turns. A turn that a stop cuts can add a
  // wakeup to delivered, so the wakeups that came after the first acks get theirs after idle(). A failed ack
  // logs and does not hold the exit. A crash still loses the set: the next runner gives such a wakeup a turn.
  async function ackAtStop(): Promise<void> {
    const acked = new Set(delivered.keys());
    const ackAll = (wakeups: Wakeup[]) =>
      Promise.all(wakeups.map((w) => ackDelivered(w)));
    const acks = ackAll([...delivered.values()]);
    await idle();
    await Promise.all([acks, ackAll([...delivered.values()].filter((w) => !acked.has(w.id)))]);
  }

  return { startRun, poll, claim, serve, idle, stop, release, updateCheckout, queueMerges, checkMergedPrs, checkMergeVerdicts, checkPublishes };
}

// Serves until the signal or a lost lease, then stops the runner. After a clean stop it releases the lease.
// Returns the exit code of the process: 1 when another runner took the lease.
export async function serveUntilStop(
  runner: Pick<ReturnType<typeof createRunner>, "serve" | "stop" | "release">,
  signal: AbortSignal,
): Promise<number> {
  const end = await runner.serve(signal);
  await runner.stop();
  if (end === "lost") return 1;
  await runner.release();
  return 0;
}

// The 409 of a write to a run that the user stopped.
function isStopped(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status === 409 && err.message === RUN_IS_STOPPED;
}

// Exits the process with the code of serveUntilStop, also when the code is 0. A poll call can still be in
// flight after the stop, and its fetch holds the event loop until the timeout of the client. That poll starts
// no work, so the exit does not wait for it.
export async function serveThenExit(
  runner: Pick<ReturnType<typeof createRunner>, "serve" | "stop" | "release">,
  signal: AbortSignal,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  exit(await serveUntilStop(runner, signal));
}

function resultError(message: Extract<SDKMessage, { type: "result" }>): string | null {
  if (message.subtype === "success") return message.is_error ? message.result || "error" : null;
  return message.subtype;
}

// The text blocks of an assistant message, joined. Tool calls and thinking are left out.
// A message with an error is an API error from the SDK, not agent text. The result of the run reports it.
// The SDK sends the text before a cut at max_output_tokens as messages without an error.
function assistantText(message: Extract<SDKMessage, { type: "assistant" }>): string {
  if (message.error) return "";
  return message.message.content
    .flatMap((block) => (block.type === "text" ? [block.text.trim()] : []))
    .filter((text) => text !== "")
    .join("\n\n");
}

const AGENT_TOOL = "Agent";
const SUBAGENT = "Subagent";

// Keeps the label of each Agent call of a message: its description, else its
// subagent_type, else "Subagent". The label goes into the messages, so it is masked as the text is.
function addSubagents(
  subagents: Map<string, string>,
  message: Extract<SDKMessage, { type: "assistant" }>,
  mask: (text: string) => string,
) {
  for (const block of message.message.content) {
    if (block.type !== "tool_use" || block.name !== AGENT_TOOL) continue;
    const input = (block.input ?? {}) as { description?: unknown; subagent_type?: unknown };
    const label = [input.description, input.subagent_type]
      .map((value) => (typeof value === "string" ? mask(value).trim() : ""))
      .find((value) => value !== "");
    subagents.set(block.id, label ?? SUBAGENT);
  }
}

// The subagent of a message, or null for the main agent. The runner does not see the Agent call of a
// subagent that started before a resume, so that subagent gets the label "Subagent".
function subagentOf(
  subagents: Map<string, string>,
  message: Extract<SDKMessage, { type: "assistant" }>,
): MessageSubagent | null {
  const id = message.parent_tool_use_id;
  return id ? { id, label: subagents.get(id) ?? SUBAGENT } : null;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const BRIEF_MAX = 500;

// The parse error of the claimed run on one line, for example "id: Invalid input: expected string".
function unparsed(err: UnreadableRunError): string {
  return `The claimed run ${err.runId ?? "without an ID"} does not parse: ${parseIssues(err)}`;
}

// The error of a run that does not parse, on one line, for a log.
export function unreadableLine(err: UnreadableRunError, runId = err.runId): string {
  return `The run ${runId ?? "without an ID"} does not parse: ${parseIssues(err)}`;
}

// The kind of the raw run that does not parse, or null when it has no kind of type string.
export function rawKind(err: UnreadableRunError): string | null {
  const kind = err.raw !== null && typeof err.raw === "object" ? (err.raw as { kind?: unknown }).kind : undefined;
  return typeof kind === "string" ? kind : null;
}

function parseIssues(err: UnreadableRunError): string {
  return err.parseError.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
}

// The first line of the text that is not blank, with a maximum of BRIEF_MAX characters. A 5xx page
// from a proxy can put a long HTML body into the error. The card and the status element show the
// error, so it stays short.
function brief(text: string, empty = "The filing failed with no error text."): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  if (line === "") return empty;
  return line.length > BRIEF_MAX ? `${line.slice(0, BRIEF_MAX - 1)}…` : line;
}

// wake ends the current wait, or the next one when no wait is in progress.
function createWaker() {
  let woken = false;
  let end: (() => void) | undefined;
  return {
    wake() {
      woken = true;
      end?.();
    },
    async wait(ms: number, signal: AbortSignal): Promise<void> {
      if (!woken) {
        const stop = new AbortController();
        const ended = new Promise<void>((resolve) => (end = resolve));
        await Promise.race([ended, sleep(ms, AbortSignal.any([signal, stop.signal]))]);
        stop.abort();
        end = undefined;
      }
      woken = false;
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

// The reason that a turn ends before its agent starts. Its message is the error of the run.
class TurnError extends Error {}

// The last lines of the text that are not empty.
function lastLines(text: string, count: number): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "").slice(-count);
}
