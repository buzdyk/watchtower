import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { type Client, failedReleaseLine, type OpsAction, type OpsFollowUp, type PutRelease, type Run, type RunnerLease, type RunStackService, type Team, type UnreadableRunError } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { z } from "zod";
import {
  changesSupervisor,
  commandsText,
  commandText,
  type ConflictCheck,
  type ConflictRefs,
  isResolvedStep,
  resolvedStep,
  scratchName,
  tail,
  CONTRACT_PATTERN,
  FETCH_STEP,
  FF_MERGE_STEP,
  MERGE_STEP,
  PAUSE_TIMER_MS,
  PUSH_STEP,
  TEST_PHASE_TIMEOUT_MS,
  type CheckoutFacts,
  type GitFacts,
  type IndexLock,
  type LockCleanup,
  type ExecuteResult,
  type MainLine,
  type OpsPort,
  PROJECT_RUNNER_COMMAND,
  pullFollowUp,
  serviceProblem,
} from "./ops.ts";
import { DRAIN_POLL_MS, type DrainEnd, drainRunner, RESUME_AFTER_CUT } from "./drain.ts";
import { unreadableLine } from "./errors.ts";
import type { ResolvePrompt, ResolveSession } from "./resolver.ts";
import { maskStrings } from "./run-env.ts";
import { teamClient } from "./team.ts";
import { ASK_QUESTION, askQuestionTool } from "./tools.ts";
import { logOnce } from "./unreadable.ts";

export const OP_CHECK = "op_check";
export const OP_EXECUTE = "op_execute";
export const OP_HEALTH = "op_health";
export const OP_FINISH = "op_finish";
export const OP_RESOLVE = "op_resolve";
// The option key of a question of the resolver session that stops the release (ADR 0041).
export const RESOLVE_STOP = "stop";
// The only tools of the ops agent (ADR 0017, ADR 0041).
export const OPS_TOOLS = [OP_CHECK, OP_EXECUTE, OP_RESOLVE, OP_HEALTH, ASK_QUESTION, OP_FINISH] as const;

// The result of op_resolve (ADR 0041). sha: the merge commit, when resolved. files: the files with a conflict. tests:
// the runs of the test phase of the supervisor, in order: "<command> (exit <n>)" or "<command> (timed out after <m>
// min)", with m the deadline of the phase (TEST_PHASE_TIMEOUT_MS). None when no run of the phase ended before a stop of
// the supervisor. reason: when failed or asked-stop.
export type ResolveResult = {
  status: "resolved" | "asked-stop" | "failed";
  sha?: string;
  files: string[];
  tests?: string[];
  reason?: string;
};

// The state of op_resolve of a release, from the check of op_execute to the end of op_resolve. The supervisor keeps it
// for each run, so that a turn after an answer to the resolver session resumes it. A restart of the supervisor loses
// it: op_resolve then refuses. path: the scratch worktree, null before op_resolve makes it. session: the resolver
// session, for its resume. question: the open question of the session. ended: op_resolve ended, with a result.
export type ResolveState = {
  refs: ConflictRefs;
  files: string[];
  ahead: number;
  conflictCheck: ConflictCheck;
  path: string | null;
  session: string | null;
  question: string | null;
  ended: boolean;
};

// The result of op_execute, or of the steps of op_resolve, with the result of op_resolve.
type Executed = ExecuteResult & { resolve?: ResolveResult };

// The text of op_execute after a check that found a conflict of a release (ADR 0041).
export const RESOLVE_NEXT = `The check found a conflict, so the merge did not run and the checkout did not move. Call ${OP_RESOLVE}: a resolver session resolves the conflict in a scratch worktree, then the supervisor moves the checkout to its merge commit and runs the push, make install and the follow-up.`;

// The option keys of the go-on question of an op that started before WT-997. op_execute reads the newest answer:
// GO_ON: no drain. DRAIN or no answer: the drain. STOP: op_execute refuses.
export const GO_ON = "go-on";
export const DRAIN = "drain";
export const STOP = "stop";
// The option keys of each form of the go-on question: with DRAIN since WT-818 (WT-822), and before it with only GO_ON
// and STOP. A question with other option keys is not the go-on question, also when its answer has one of these keys.
const GO_ON_OPTIONS = [[GO_ON, DRAIN, STOP], [GO_ON, STOP]].map((keys) => keys.toSorted().join("\n"));
const isGoOnQuestion = (q: { options: { key: string }[] }) => GO_ON_OPTIONS.includes(q.options.map((o) => o.key).toSorted().join("\n"));

// The longest wait of op_health for a healthy stack after up, and for a new runner lease after runner. A release
// waits as long as up. The wait starts at the first op_health call after op_execute.
export const HEALTH_WAIT_MS: Record<OpsAction, number> = { up: 3 * 60_000, runner: 60_000, pull: 0, release: 3 * 60_000 };
// The time between two reads of op_health while it waits.
export const HEALTH_POLL_MS = 5_000;
// The longest wait for an answer of the api in op_health. A read that does not answer is a fact, not an error.
const PROBE_TIMEOUT_MS = 5_000;

// A team other than WT: a project devcontainer (ADR 0033, Ops). Its supervisor has only the runner action.
export const isProject = (team: Team) => team !== "WT";

// The command of the action for a supervisor of the team, as one line.
// ahead: the commits of main that origin/main does not have, as for commandText.
export const opsCommandText = (action: OpsAction, ahead = 0, team: Team = "WT") =>
  isProject(team) && action === "runner" ? PROJECT_RUNNER_COMMAND : commandText(action, ahead);

// The message that the supervisor posts before it runs the command. A later turn of the run finds it, so the
// command runs at most once in a run, also after a restart of the supervisor. Only the whole text counts: a text
// of the agent can start with the same words. ahead: the commits of main that origin/main does not have, after the
// fetch: the note names the steps that run.
export const executeNote = (action: OpsAction, ahead = 0, team: Team = "WT") => `The supervisor runs \`${opsCommandText(action, ahead, team)}\`.`;

// The line of the summary of each runner run in a project that ends with no stop of the user: the supervisor exits
// after the run, and the start script of the runner package starts it again (ADR 0033, Runner package).
// PROJECT_RESTART_LINE is for a run whose watchtower install exited 0 in this process, PROJECT_RESTART_SAME_LINE
// for each other run.
export const PROJECT_RESTART_LINE = "The supervisor now stops, and the start script of the runner package starts it again on the new package.";
export const PROJECT_RESTART_SAME_LINE = "The supervisor now stops, and the start script of the runner package starts it again.";
export const projectRestartLine = (installed: boolean) => (installed ? PROJECT_RESTART_LINE : PROJECT_RESTART_SAME_LINE);

// release: the end of the release, for PUT /runs/:id/release. Null when the supervisor cannot read the sha of HEAD.
export type OpsFinish = { status: "done" | "failed"; summary: string; followUp: OpsFollowUp | null; release?: PutRelease | null };

export type OpsHealth = {
  // null for pull: the pull has no health condition. A release is healthy as up, and after the follow-up runner
  // also with a new runner lease.
  healthy: boolean | null;
  problem: string | null;
  // None in a project: its health has no compose services.
  services?: RunStackService[] | { error: string };
  api: "answers" | "does not answer";
  lease: RunnerLease | null;
  runnerPid: number | null;
  runnerLogTail?: string;
};

export type OpsToolContext = {
  // Retries each call until the api answers.
  client: Client;
  // The same api with no retry: op_health reports an api that does not answer.
  probe: Client;
  run: Run & { opsAction: OpsAction };
  // The team of the supervisor: the runner lease, and the running runs of pull and runner, are of this team. The
  // tools send it on each call to a route of one team (teamClient).
  team: Team;
  ops: OpsPort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  mask?: (text: string) => string;
  healthWaitMs?: Record<OpsAction, number>;
  healthPollMs?: number;
  log?: (line: string) => void;
  // True when the op_execute of an earlier turn of this run, in this process, changed the supervisor, and its make
  // install succeeded, or a later make install succeeded. The summary then says that the supervisor starts again, and
  // supervisorChange is installed, unless restartPending is true.
  supervisorChanged?: boolean;
  // True when the op_execute of an earlier turn of this run, in this process, changed the supervisor, and its make
  // install did not succeed. The summary then says that the supervisor keeps its old code.
  supervisorNotInstalled?: boolean;
  // True when an earlier op_execute in this process changed the supervisor, and its make install did not succeed. A
  // make install of this run that succeeds then gives installed, also when the steps change no file. Without
  // op_execute in this turn, a supervisorChanged run then gives not-installed: the supervisor keeps its old code.
  restartPending?: boolean;
  // True when the supervisor runs in the loop of scripts/supervisor-loop. Only the loop starts the supervisor again
  // after its exit with SUPERVISOR_RESTART_EXIT. Out of the loop, the summary says to run make supervisor.
  inLoop?: boolean;
  // The time between two reads of the drain of op_execute. For the tests.
  drainPollMs?: number;
  // The state of op_resolve of each run of the supervisor (ResolveState): it outlives the turn.
  resolves?: Map<string, ResolveState>;
  // The resolver session of op_resolve. None: op_resolve refuses.
  resolveSession?: ResolveSession;
  // The abort of the turn: it stops the resolver session.
  signal?: AbortSignal;
};

// installed: the code that the supervisor loads changed, and a make install succeeded after the change, so a new start
// of the supervisor loads the new code. not-installed: the code changed, and make install did not succeed or did not
// run, so a new start can fail on the old dependencies. null: no change.
export type SupervisorChange = "installed" | "not-installed" | null;

export type OpsToolset = {
  tools: SdkMcpToolDefinition<any>[];
  asked: () => boolean;
  // The input of op_finish, with the facts of the run in the summary. Null until the agent calls it.
  finished: () => OpsFinish | null;
  // Resolves when the op_execute in progress ends, or the steps of op_resolve, at once when none runs.
  executing: () => Promise<void>;
  // Resolves when op_execute and op_resolve end, also a resolver session. A stop aborts the session first.
  settled: () => Promise<void>;
  // runner in a project: true when watchtower install of op_execute in this process exited 0.
  installed: () => boolean;
  // release: the failed report and its summary lines when a turn ends with no op_finish. release is null when the
  // sha of HEAD cannot be read. first: the first line of the summary, with the cause and the next step.
  failedRelease: () => Promise<{ release: PutRelease | null; first: string; lines: string[] }>;
  // The change to the code that the supervisor loads, by the steps of this run, by an earlier turn of the run, or by
  // an earlier run whose make install did not succeed. Files that git cannot read count as a change.
  supervisorChange: () => SupervisorChange;
  // The summary lines about the supervisor and its loop, as the summary of op_finish has them.
  supervisorLines: () => string[];
};

// A running run as op_check shows it. unreadable: the contract cannot read the run, and the other fields are the
// raw fields, or null when they are not strings. drainWaits, for up and release only: true for a run of the team of
// the supervisor, as the drain waits for it, false for a run of another team, and null for a run without an ID, as
// the supervisor cannot find it in the list of the team. pull and runner list only the runs of the team.
type RunningRun = {
  id: string | null;
  kind: string | null;
  issue: string | null;
  watchId: string | null;
  unreadable?: true;
  drainWaits?: boolean | null;
};

function rawRunning(err: UnreadableRunError): RunningRun {
  const raw = (err.raw !== null && typeof err.raw === "object" ? err.raw : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return { id: err.runId, kind: text(raw.kind), issue: text(raw.issue), watchId: text(raw.watchId), unreadable: true };
}

// The count and the word, with the plural of the word for each count other than 1: "1 file", "2 files".
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The text as one sentence: with a period at the end, but not a second one after the period of git output.
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const fetchReason = (error: string) => sentence(`git cannot fetch origin main: ${error}`);
const checkoutReason = (error: string) => sentence(`git cannot read the checkout: ${error}`);

// The blocker line of the lock of the index. The line names the lock by the command that gives its path, as the path
// is not .git/index.lock in a worktree. A merge fails on the lock with exit 128. The supervisor removes only the lock
// that its own merge step left when it timed out and got SIGKILL (lockCleanupLine). Each other lock is a blocker that
// a person removes.
const LOCK = "index lock of the checkout (`git rev-parse --git-path index.lock`)";
const RM_LOCK = '`rm "$(git rev-parse --git-path index.lock)"` in the checkout';
export function indexLockBlockers(lock: IndexLock): string[] {
  switch (lock.state) {
    case "none":
      return [];
    case "stale":
      return [
        `The ${LOCK} is stale, for example of a merge that was killed: no git process of this container runs in the checkout. Check that no git runs on the host too, for example in an IDE or a terminal, then remove it: ${RM_LOCK}. Then run the pull again.`,
      ];
    case "held":
      return [`A git that runs (pids ${lock.pids.join(", ")}) has the ${LOCK}. Wait until it ends, then run the pull again. Do not remove the lock.`];
    case "unknown":
      return [
        `The supervisor cannot tell whether the ${LOCK} is stale: ${lock.error}. Check with \`pgrep -a git\`. Check that no git runs on the host too, for example in an IDE or a terminal. When none runs and the lock exists, remove it: ${RM_LOCK}.`,
      ];
  }
}

// The line of the removal of the index lock after a merge step that timed out. A lock that stays gets the blocker line
// of its state, as op_check gives it. A stale lock that the supervisor cannot remove gets the stale line and the error.
export function lockCleanupLine(cleanup: LockCleanup, step: string | null): string {
  if (cleanup.removed) return `\`${step}\` timed out and left the ${LOCK}, and the supervisor removed it.`;
  if (cleanup.reason === "rm-failed") return `${indexLockBlockers({ state: "stale" }).join(" ")} The supervisor cannot remove it: ${sentence(cleanup.error ?? "no error")}`;
  return indexLockBlockers(cleanup.lock).join(" ");
}

// How a drain of op_execute ended. failed: the drain threw, and the restart ran at once.
type OpsDrainEnd = DrainEnd | { end: "failed"; error: string };

// No step restarted the runner: a release with no follow-up, or a step before the restart failed.
const NO_DRAIN_LINE = "No step restarted the runner, so no drain ran.";

// The summary of the agent after a person stopped the drain (WT-997).
export const STOPPED_SUMMARY = "Stopped by the user.";

// up and release: the list of the running runs of other teams after the drain failed. The timeline line and the
// summary line.
const OTHERS_UNKNOWN_LINE = "The supervisor cannot list the running runs of other teams, so the restart can stop runs that the drain does not name.";
const OTHERS_UNKNOWN_SUMMARY = "The supervisor could not list the running runs of other teams after the drain, so the restart can have stopped runs that the summary does not name.";

export function drainEndLine(d: OpsDrainEnd): string {
  switch (d.end) {
    case "skipped":
      // drainRunner skips for more than one reason, and gives none of them: the timeline has the reason.
      return "No drain ran. The restart ran at once. The timeline of the run says why.";
    case "idle":
      return "The drain ended: no run of the team was running. Then the restart ran.";
    case "until":
      if (d.listed) return `The drain ended at its until. The restart cut these runs in a turn: ${d.interrupted.join("; ")}.`;
      // The list of the running runs failed at until: the drain knows only the runs of the last list.
      return d.interrupted.length
        ? `The drain ended at its until, with no list of the running runs. The restart cut each of these runs of the last list that was still in a turn: ${d.interrupted.join("; ")}.`
        : "The drain ended at its until, with no list of the running runs. No run of the last list was still in a turn.";
    case "removed":
      // drainRunner ends so when a person presses Force, and when another drain replaces it. The timeline has the
      // cause.
      return "The drain record was removed or replaced, for example by Force on the Ops page. Then the restart ran.";
    case "stopped":
      return "A person stopped the drain on the Ops page, so the restart did not run.";
    case "aborted":
      return "The drain stopped before its end.";
    case "failed":
      return `The drain failed: ${sentence(d.error)} The restart ran at once.`;
  }
}

const ONCE = "op_execute already ran in this run. It runs once. Nothing ran.";
// A call while another call runs: the first call can still refuse, so this call does not say that it ran.
const IN_PROGRESS = "Another op_execute call is in progress. Nothing ran.";
const AFTER_FINISH = "op_finish already ran in this run, so op_execute does not run. Nothing ran.";
const FINISH_WAITS = "op_execute is in progress. Wait for its result, then call op_finish.";

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

const FinishInput = z.object({
  status: z.enum(["done", "failed"]),
  summary: z.string().trim().min(1).max(2000),
});

export function createOpsTools({
  client: apiClient,
  probe: apiProbe,
  run: r,
  team,
  ops,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  mask = (text) => text,
  healthWaitMs = HEALTH_WAIT_MS,
  healthPollMs = HEALTH_POLL_MS,
  log = console.error,
  supervisorChanged = false,
  supervisorNotInstalled = false,
  restartPending = false,
  inLoop = false,
  drainPollMs = DRAIN_POLL_MS,
  resolves = new Map(),
  resolveSession,
  signal = new AbortController().signal,
}: OpsToolContext): OpsToolset {
  const client = teamClient(apiClient, team);
  const probe = teamClient(apiProbe, team);
  const action = r.opsAction;
  // runner in a project: the steps of the runner package, with no git and no compose.
  const projectRunner = isProject(team) && action === "runner";
  // The command for the tools: for pull and release, the command with and with no local commits.
  const command = projectRunner ? PROJECT_RUNNER_COMMAND : commandsText(action);
  let asked = false;
  let finished: OpsFinish | null = null;
  // True from the last refusal of op_finish until it sets finished: op_finish of a release awaits the end of the
  // release. In that time, op_execute and a second op_finish refuse as after op_finish.
  let finishing = false;
  let lastCheck: { blockers: string[] } | null = null;
  // The result of op_execute in this process. A restart of the supervisor loses it: the command then has no
  // result that the agent can report as done.
  let executed: Executed | null = null;
  // The reason when the steps of op_execute rejected in this turn, after its note. Null when they did not reject.
  // executed then stays null.
  let executeError: string | null = null;
  // The commit of the resolver session and the reason when the steps of op_resolve rejected in this turn, after the
  // session committed. Null when they did not reject. executed then keeps the result of op_execute, whose check
  // stopped the merge: the steps from the fast-forward on can have run in part, so no line of that result counts.
  // started: false when the note before the steps rejected, so no step ran.
  let resolveError: ResolveError | null = null;
  // The op_execute in progress, or the steps of op_resolve, null when none runs.
  let executing: Promise<void> | null = null;
  // The op_resolve in progress, null when none runs.
  let resolving: Promise<void> | null = null;
  let leaseBefore: RunnerLease | null = null;
  let healthSince: number | null = null;
  let lastHealth: OpsHealth | null = null;
  // release: the release row of the run, as op_execute read it before the steps. op_finish takes the PRs from its
  // prevSha. Null until op_execute reads it.
  let releaseRow: { prevSha: string | null } | null = null;
  // runner in a project: the contract that op_execute installs in this turn. Null until op_execute runs the steps. A
  // restart of the supervisor loses it, as executed.
  let installedContract: string | null = null;
  // True when op_execute drains before the restart: runner, up and release, unless the newest answer to the go-on
  // question of an older op is GO_ON.
  let drains = false;
  // How the drain of op_execute ended. Null when no drain ran: drains is false, or no step restarted the runner.
  let drained: OpsDrainEnd | null = null;
  // A restart by make up: the running runs of other teams after the drain, just before the restart. The drain waits only
  // for the runs of the team of the supervisor, so make up stops the turns of these runs. The summary names them.
  let notDrained: string[] = [];
  // A restart by make up: true when the list of the running runs of other teams after the drain failed. The summary then
  // says that the restart can stop runs that it does not name.
  let notDrainedUnknown = false;

  const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(maskStrings(value, mask)) }] });
  const refuse = (text: string): CallToolResult => ({ content: [{ type: "text", text: mask(text) }], isError: true });

  // Logs each unreadable running run once for this toolset. A run without an ID logs as null.
  const logUnreadable = logOnce(log);

  // The running runs other than this one. An unreadable run stays in the list with its raw fields. up and release list
  // the runs of each team, as make up restarts the shared api, and set drainWaits from the list of the team: the drain
  // waits for each non-ops run of the team, and this run is its only active ops run. A run without an ID gets null.
  const everyTeam = action === "up" || action === "release";
  const runningRuns = async (): Promise<RunningRun[]> => {
    const { runs, unreadable } = await (everyTeam ? apiClient : client).runs.listReadable({ status: "running" });
    const readable = runs
      .filter((x) => x.id !== r.id && x.status === "running")
      .map((x) => ({ id: x.id, kind: x.kind, issue: x.issue, watchId: x.watchId }));
    const others = unreadable.filter((err) => err.runId !== r.id);
    for (const err of others) {
      logUnreadable(err.runId, `ops run ${r.id}: ${unreadableLine(err)}. The check counts it as a running run.`);
    }
    const all: RunningRun[] = [...readable, ...others.map(rawRunning)];
    if (!everyTeam) return all;
    // The list of the team comes after the list of each team: in the other order, a run of the team that starts
    // between the two reads gets drainWaits false, as a run of another team.
    const mine = await client.runs.listReadable({ status: "running" });
    const ids = new Set([...mine.runs.map((x) => x.id), ...mine.unreadable.map((err) => err.runId)]);
    return all.map((x) => ({ ...x, drainWaits: x.id === null ? null : ids.has(x.id) }));
  };

  // A running run as the drain lines name it.
  const runLabel = (x: RunningRun) => `${x.id ?? "a run without an ID"} (${x.kind ?? "no kind"}, ${x.issue ?? "no issue"}${x.unreadable ? ", unreadable" : ""})`;

  // Why the pull must not run: another branch, changed tracked files, a merge in progress, or the index lock. Commits
  // that origin/main does not have are no blocker: the pull merges origin/main into them and pushes main (ADR 0035).
  const pulls = action === "pull" || action === "release";
  const pullBlockers = (c: CheckoutFacts): string[] => [
    ...(c.branch !== "main" ? [`The checkout is on ${c.branch}, not on main.`] : []),
    ...(c.changedFiles.length ? [`The checkout has changes to tracked files: ${c.changedFiles.join(", ")}.`] : []),
    ...(c.mergeInProgress ? ["The checkout has a merge in progress."] : []),
    ...indexLockBlockers(c.indexLock),
  ];

  // The newest answer to the go-on question of this run: a question of an op that started before WT-997. Null with no
  // answer. An answer to another question does not count.
  const goOnAnswer = async (): Promise<typeof GO_ON | typeof DRAIN | typeof STOP | null> => {
    const [newest] = (await client.questions.list({ runId: r.id, status: "answered" }))
      .flatMap((q) => (q.runId === r.id && q.answer && isGoOnQuestion(q) ? [q.answer] : []))
      .sort((a, b) => Date.parse(b.answeredAt) - Date.parse(a.answeredAt));
    const key = newest?.optionKey;
    return key === GO_ON || key === DRAIN || key === STOP ? key : null;
  };

  // The running runs of other teams: the runs with drainWaits false. A run with no ID has drainWaits null, so it is
  // not named.
  const otherTeamRuns = async (): Promise<string[]> => (await runningRuns()).filter((x) => x.drainWaits === false).map(runLabel);

  // The drain of the runner of the team, just before the restart step (WT-818). Its messages go to the timeline of this
  // run, in order. A drain that throws does not stop the restart. Only make up stops the runs of other teams: then the
  // timeline names them at the start of the drain and after it. make runner restarts only the runner of the team.
  // False when a person stopped the drain: then the restart does not run (WT-997).
  const drain = async (step: string): Promise<boolean> => {
    const stopsOthers = everyTeam && step === "make up";
    let said: Promise<void> = Promise.resolve();
    const say = (text: string) => {
      said = said
        .then(() => client.runs.addMessage(r.id, { text: mask(text), note: true }))
        .then(
          () => undefined,
          (err: Error) => log(`ops run ${r.id}: the message of the drain was not posted: ${err.message}`),
        );
    };
    // The running runs of other teams, or null when the list fails. A run can start or end during the drain, so the
    // list at the start of the drain is not the list of the restart.
    const listOthers = async (when: string): Promise<string[] | null> => {
      try {
        return await otherTeamRuns();
      } catch (err) {
        log(`ops run ${r.id}: the drain cannot list the running runs of other teams ${when}: ${(err as Error).message}`);
        return null;
      }
    };
    if (stopsOthers) {
      const atStart = await listOthers("at its start");
      if (atStart?.length) say(`The drain waits only for the runs of team ${team}. It does not wait for these running runs of other teams: ${atStart.join(", ")}.`);
    }
    // The question of up and release lists the runs of each team, so the end of the drain names the team, also before
    // make runner.
    const teamSay = everyTeam ? (text: string) => say(text.replace("no run is running", `no run of team ${team} is running`)) : say;
    try {
      drained = await drainRunner({ client, team, opsRunId: r.id, say: teamSay, pollMs: drainPollMs, now });
    } catch (err) {
      drained = { end: "failed", error: (err as Error).message };
      say(`The drain failed: ${sentence((err as Error).message)} The restart runs at once.`);
    }
    if (drained.end === "stopped") {
      await said;
      return false;
    }
    if (stopsOthers) {
      const after = await listOthers("after it");
      if (after === null) {
        notDrainedUnknown = true;
        say(OTHERS_UNKNOWN_LINE);
      }
      notDrained = after ?? [];
      if (notDrained.length) say(`The restart stops the turns of these running runs of other teams: ${notDrained.join(", ")}.`);
    }
    await said;
    return true;
  };

  // The text of the op_execute result about the drain: what the drain did, and what the agent says in its summary
  // (WT-997). Only make up stops the turns of runs of other teams.
  const drainNote = (d: OpsDrainEnd): string => {
    if (d.end === "stopped") {
      return `A person stopped the drain on the Ops page, so the restart and each step after it did not run (stopped true). Call op_finish with status failed and the summary "${STOPPED_SUMMARY}"`;
    }
    const lines = [
      `The drain asks the running runs of team ${team} to stop at a safe point, and waits for them at most 20 minutes before the restart. A run that is still in a turn then is cut. ${RESUME_AFTER_CUT}`,
      ...(everyTeam ? ["The drain does not wait for the runs of other teams: drainWaits false in op_check. make up stops their turns. make runner does not."] : []),
    ];
    return lines.join(" ");
  };

  // True when a turn of this run posted the note of the command, with or without local commits.
  const notes = [executeNote(action, 0, team), executeNote(action, 1, team)];
  const ranBefore = async () => (await client.watches.messages(r.watchId!)).some((m) => m.runId === r.id && notes.includes(m.text));

  // The contract version of the api, as GET /health gives it. Null when the api gives none, and the error when the
  // read fails.
  const apiContract = () =>
    probe.health({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      (h) => h.contract ?? null,
      (err: Error) => ({ error: err.message }),
    );

  const projectCheck = tool(
    OP_CHECK,
    "Read the state for the runner action: the running runs, the runner pid, the contract version of the api and the contract version of this supervisor. It changes nothing.",
    {},
    async () => {
      const running = await runningRuns();
      lastCheck = { blockers: [] };
      return ok({
        action,
        command,
        runningRuns: running,
        runnerPid: await ops.runnerPid(),
        apiContract: await apiContract(),
        supervisorContract: CONTRACT_VERSION,
      });
    },
  );

  const check = projectRunner ? projectCheck : tool(
    OP_CHECK,
    pulls
      ? `Fetch origin main, then read the state for the ${action} action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the index lock (git rev-parse --git-path index.lock), the compose services and the runner pid. It changes no file. command is the command that op_execute runs for this checkout.`
      : `Read the state for the ${action} action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the compose services and the runner pid. It changes nothing.`,
    {},
    async () => {
      const running = await runningRuns();
      // A pull counts the commits ahead against the origin/main of now, not of the last fetch.
      const fetchError = pulls ? await ops.fetch().then(() => null, (err: Error) => err.message) : null;
      // Only a pull and a release read the index lock.
      const checkout: GitFacts | { error: string } = await (pulls ? ops.pullCheckout() : ops.checkout()).catch((err: Error) => ({ error: err.message }));
      const services = await ops.services().catch((err: Error) => ({ error: err.message }));
      const blockers =
        pulls
          ? [
              ...(fetchError !== null ? [fetchReason(fetchError)] : []),
              ...("error" in checkout ? [checkoutReason(checkout.error)] : pullBlockers(checkout as CheckoutFacts)),
            ]
          : [];
      lastCheck = { blockers };
      return ok({
        action,
        // The commits ahead count against an old origin/main when the fetch failed, so the command is not known then.
        command: pulls ? (fetchError === null && !("error" in checkout) ? commandText(action, checkout.ahead) : commandsText(action)) : commandText(action),
        runningRuns: running,
        checkout,
        services,
        runnerPid: await ops.runnerPid(),
        ...(pulls ? { pullBlockers: blockers } : {}),
      });
    },
  );

  const execute = tool(
    OP_EXECUTE,
    `Run the one fixed command of the ${action} action: ${command}. It runs once in a run. It checks the conditions of the action again, and refuses when one fails.`,
    {},
    async () => {
      // executing is set before the first await, so a concurrent call refuses too.
      if (executing || resolving) return refuse(IN_PROGRESS);
      if (executed) return refuse(ONCE);
      // The summary of op_finish has no result of steps after it.
      if (finished || finishing) return refuse(AFTER_FINISH);
      let done!: () => void;
      executing = new Promise((resolve) => (done = resolve));
      // The commits of main that origin/main does not have, after the fetch of this call.
      let ahead = 0;
      try {
        if (await ranBefore()) return refuse(ONCE);
        // runner in a project installs the package at the contract version of the api. With no version, or a value
        // that is not one, nothing runs.
        let contract: string | null = null;
        if (projectRunner) {
          const read = await client.health().then(
            (h) => h.contract ?? null,
            (err: Error) => err,
          );
          if (read instanceof Error) return refuse(`${command} does not run: ${sentence(`the supervisor cannot read the contract version of the api: ${read.message}`)} Nothing ran.`);
          if (read === null || !CONTRACT_PATTERN.test(read)) {
            return refuse(
              `${command} does not run: ${read === null ? "the api gives no contract version" : `the contract version of the api, ${JSON.stringify(read)}, is not 64 lowercase hex characters`}. Nothing ran.`,
            );
          }
          contract = read;
        }
        // A release has the conditions of pull, then those of runner and up.
        if (pulls) {
          const name = action === "pull" ? "The pull" : "The release";
          const fetchError = await ops.fetch().then(() => null, (err: Error) => err.message);
          // lastCheck gets the reason too, so that the summary of op_finish has it.
          if (fetchError !== null) {
            lastCheck = { blockers: [fetchReason(fetchError)] };
            return refuse(`${name} does not run: ${fetchReason(fetchError)} Nothing ran.`);
          }
          const checkout = await ops.pullCheckout().catch((err: Error) => err);
          if (checkout instanceof Error) {
            lastCheck = { blockers: [checkoutReason(checkout.message)] };
            return refuse(`${name} does not run: ${checkoutReason(checkout.message)} Nothing ran.`);
          }
          const blockers = pullBlockers(checkout);
          if (blockers.length) {
            lastCheck = { blockers };
            return refuse(`${name} does not run. ${blockers.join(" ")} Nothing ran.`);
          }
          ahead = checkout.ahead;
        }
        if (action !== "pull") {
          // runner, up and release drain with no question (WT-997). An op that started before then keeps the answer
          // to its go-on question: go-on gives no drain, and stop ends the op. drainRunner lists the running runs just
          // before the restart, and skips the drain when none runs.
          const answer = await goOnAnswer();
          if (answer === STOP) {
            return refuse(`${opsCommandText(action, ahead, team)} does not run: the user answered ${STOP}. Call op_finish with status failed and the summary "${STOPPED_SUMMARY}" Nothing ran.`);
          }
          drains = answer !== GO_ON;
          if (action === "runner" || action === "release") leaseBefore = (await client.runner.get()).lease;
        }
        // The follow-up of a release comes from the files since the previous SHA of its row (ADR 0023). A row that
        // the supervisor cannot read is not a first release: the follow-up and the PRs would then be wrong.
        if (action === "release") {
          const row = await client.releases.list().then(
            (all) => all.find((x) => x.runId === r.id) ?? "The api has no release of this run.",
            (err: Error) => sentence(`The supervisor cannot read the release of the run: ${err.message}`),
          );
          if (typeof row === "string") {
            lastCheck = { blockers: [row] };
            return refuse(`The release does not run. ${row} Nothing ran.`);
          }
          releaseRow = { prevSha: row.prevSha };
        }
        await client.runs.addMessage(r.id, { text: executeNote(action, ahead, team), note: true });
        installedContract = contract;
        const beforeRestart = drains ? drain : undefined;
        try {
          executed = contract !== null ? await ops.executeProjectRunner(contract, beforeRestart) : await ops.execute(action, releaseRow?.prevSha ?? null, ahead, beforeRestart);
        } catch (err) {
          // The agent gets the rejection. The line of a failed release names it.
          executeError = (err as Error).message;
          throw err;
        }
      } finally {
        executing = null;
        done();
      }
      const followUp = action === "pull" ? finishFollowUp() : undefined;
      // A release whose check found a conflict: op_resolve takes the commits of the check (ADR 0041).
      const { conflictRefs, ...result } = executed;
      const check = executed.conflictCheck;
      const resolvable = action === "release" && !!conflictRefs && !!check && "conflicts" in check && check.conflicts.length > 0;
      if (resolvable) {
        resolves.set(r.id, { refs: conflictRefs, files: (check as { conflicts: string[] }).conflicts, ahead, conflictCheck: check, path: null, session: null, question: null, ended: false });
      }
      return ok({
        ...result,
        ...(followUp !== undefined ? { followUp } : {}),
        ...(drains ? { drain: drained } : {}),
        ...(drained ? { drainNote: drainNote(drained) } : {}),
        ...(resolvable ? { next: RESOLVE_NEXT } : {}),
      });
    },
  );

  const resolve = tool(
    OP_RESOLVE,
    "Release only, after op_execute found a conflict: a resolver session merges origin/main into main in a scratch worktree, resolves the conflict and commits the merge. The supervisor checks the commit, runs the tests of each conflicted package and the type check in the scratch worktree, moves the checkout to it with git merge --ff-only, then runs the push, make install and the follow-up. It has no input. It runs once in a run. When the session asks the user, the run waits for the answer: then call it again.",
    {},
    async () => {
      if (action !== "release") return refuse(`${OP_RESOLVE} resolves only the conflict of a release. Nothing ran.`);
      if (executing || resolving) return refuse(`Another ${OP_EXECUTE} or ${OP_RESOLVE} call is in progress. Nothing ran.`);
      if (finished || finishing) return refuse(`op_finish already ran in this run, so ${OP_RESOLVE} does not run. Nothing ran.`);
      const state = resolves.get(r.id);
      if (state?.ended) return refuse(`${OP_RESOLVE} already ran in this run. It runs once. Nothing ran.`);
      if (!state) {
        // A scratch worktree of a supervisor before a restart goes.
        await removeScratch();
        return refuse(`${OP_RESOLVE} has no conflict to resolve: ${OP_EXECUTE} of this run found none in this supervisor, or the supervisor restarted after it. Call op_finish with status failed. A new release runs the check again. Nothing ran.`);
      }
      if (!resolveSession) return refuse(`This supervisor has no resolver session, so ${OP_RESOLVE} does not run. Nothing ran.`);
      let done!: () => void;
      resolving = new Promise((res) => (done = res));
      try {
        return await resolveConflict(state, resolveSession);
      } finally {
        resolving = null;
        done();
      }
    },
  );

  // Removes the scratch worktree of the run and its branch. Each error goes in the log, and the caller gets them.
  async function removeScratch(): Promise<string[]> {
    const errors = await ops.removeScratch(r.id).catch((err: Error) => [err.message]);
    for (const e of errors) log(`ops run ${r.id}: the scratch worktree stays: ${e}`);
    return errors;
  }

  // The work of op_resolve: the scratch worktree, a turn of the resolver session, the check of its commit, the test
  // phase, the check of the checkout, then the steps from the fast-forward on (ADR 0041).
  async function resolveConflict(state: ResolveState, session: ResolveSession): Promise<CallToolResult> {
    const { refs, files } = state;
    // The runs of the test phase, as lines of the result.
    const tests: string[] = [];
    // The end of op_resolve with no fast-forward: the scratch worktree and its branch go, and the release fails at
    // op_resolve.
    const stopped = async (status: "asked-stop" | "failed", reason: string): Promise<CallToolResult> => {
      state.ended = true;
      const errors = await removeScratch();
      const result: ResolveResult = { status, files, ...(tests.length ? { tests } : {}), reason };
      const output = [reason, ...errors.map((e) => `The scratch worktree stays: ${e}`)].join("\n");
      executed = { exitCode: 1, outputTail: mask(tail(output)), failedStep: OP_RESOLVE, localCommits: state.ahead, conflictCheck: state.conflictCheck, resolve: result };
      return ok(result);
    };
    let prompt: ResolvePrompt;
    if (state.question) {
      const q = await client.questions.get(state.question);
      if (!q.answer) return refuse(`The question of the resolver session has no answer yet. The run waits for it. Nothing ran.`);
      if (q.answer.optionKey === RESOLVE_STOP) return stopped("asked-stop", "The user answered stop to the question of the resolver session, so the checkout did not move and nothing was pushed.");
      prompt = { answer: q };
      state.question = null;
    } else {
      if (state.path === null) {
        const path = await ops.addScratch(r.id, refs.head).catch((err: Error) => err);
        if (path instanceof Error) return stopped("failed", sentence(`The supervisor cannot make the scratch worktree: ${path.message}`));
        state.path = path;
      }
      prompt = { head: refs.head, origin: refs.origin, files, branch: scratchName(r.id) };
    }
    const end = await session({ runId: r.id, cwd: state.path!, prompt, resume: state.session, signal });
    state.session = end.sessionId;
    if (end.question) {
      // The run waits for the answer. The scratch worktree and the session stay for the turn of the answer.
      state.question = end.question;
      asked = true;
      return ok({ waiting: true, questionId: end.question, files, result: `The resolver session asked the user. The run waits for the answer. After the answer, call ${OP_RESOLVE} again.` });
    }
    if (signal.aborted) return stopped("failed", "The supervisor stopped, so it stopped the resolver session. The checkout did not move.");
    const commit = await ops.checkResolved(state.path!, refs);
    if ("reason" in commit) return stopped("failed", `${commit.reason}${end.error ? ` The session ended with: ${sentence(end.error)}` : ""} The checkout did not move.`);
    // The test phase: only the exit codes of the runs of the supervisor count, not the tests of the session.
    const deadline = now() + TEST_PHASE_TIMEOUT_MS;
    for (const command of await ops.testPhase(state.path!, files)) {
      const line = command.join(" ");
      // No command starts after a stop of the supervisor.
      if (signal.aborted) return stopped("failed", `The supervisor stopped before \`${line}\` of the test phase, so it did not run. The checkout did not move.`);
      // A timeout of 0 is no timeout: a command after the deadline gets 1 ms.
      const timeout = Math.max(1, deadline - now());
      const run = await ops.runTest(state.path!, command, { timeout, signal });
      if (signal.aborted) return stopped("failed", `The supervisor stopped, so it stopped \`${line}\` of the test phase. The checkout did not move.`);
      if (run.timedOut) {
        tests.push(`${line} (timed out after ${minutes(TEST_PHASE_TIMEOUT_MS)} min)`);
        return stopped("failed", `The test phase ran longer than ${minutes(TEST_PHASE_TIMEOUT_MS)} min, so the supervisor killed \`${line}\`. The checkout did not move.`);
      }
      tests.push(`${line} (exit ${run.exitCode})`);
      if (run.exitCode !== 0) {
        const output = mask(tail(run.output.trim(), TEST_FAILURE_TAIL)) || "no output";
        return stopped("failed", `\`${line}\` exited with ${run.exitCode} in the scratch worktree, so the supervisor does not take the commit ${commit.sha}. The checkout did not move. The end of its output: ${output}`);
      }
    }
    // The Bash of the session can write outside the scratch worktree: the supervisor aborts nothing, as it cannot tell
    // who made the change.
    const changes = await ops.checkoutChanges(refs.head);
    if (changes.length) {
      return stopped("failed", `The checkout changed during the resolver session, so the supervisor does not move it to ${commit.sha}: ${changes.join(" ")} The supervisor aborted and reset nothing: a person checks these changes.`);
    }
    // The steps of op_execute from the merge on, with the drain before the follow-up and the release row.
    const answer = await goOnAnswer();
    drains = answer !== GO_ON;
    leaseBefore = (await client.runner.get()).lease;
    const row = await client.releases.list().then(
      (all) => all.find((x) => x.runId === r.id) ?? "The api has no release of this run.",
      (err: Error) => sentence(`The supervisor cannot read the release of the run: ${err.message}`),
    );
    if (typeof row === "string") return stopped("failed", `${row} The checkout did not move.`);
    releaseRow = { prevSha: row.prevSha };
    const result: ResolveResult = { status: "resolved", sha: commit.sha, files, tests };
    // A stop of the supervisor during the reads above: no step runs. No await comes between this check and executing.
    if (signal.aborted) return stopped("failed", "The supervisor stopped before the fast-forward, so no step ran. The checkout did not move.");
    let done!: () => void;
    executing = new Promise((res) => (done = res));
    let started = false;
    try {
      await client.runs.addMessage(r.id, { text: `The supervisor runs \`${resolvedStep(commit.sha)} && ${PUSH_STEP} && make install\`, then the follow-up.`, note: true });
      started = true;
      executed = { ...(await ops.execute("release", row.prevSha, state.ahead, drains ? drain : undefined, commit.sha)), resolve: result };
    } catch (err) {
      // As for op_execute: the agent gets the rejection. The line of a failed release and the summary name it.
      resolveError = { sha: commit.sha, reason: (err as Error).message, started };
      throw err;
    } finally {
      // Also when the message or the steps throw: the scratch worktree and its branch go.
      state.ended = true;
      await removeScratch();
      executing = null;
      done();
    }
    return ok({
      ...result,
      ...executed,
      resolve: undefined,
      ...(drains ? { drain: drained } : {}),
      ...(drained ? { drainNote: drainNote(drained) } : {}),
    });
  }

  // One read of the health. healthy is null for pull.
  async function readHealth(): Promise<OpsHealth> {
    if (projectRunner) return readProjectHealth();
    const services = await ops.services().catch((err: Error) => ({ error: err.message }));
    const api = await probe.health({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      () => "answers" as const,
      () => "does not answer" as const,
    );
    const { lease, leaseError } = await readLease();
    const runnerPid = await ops.runnerPid();
    const stackProblem = () =>
      Array.isArray(services)
        ? services.map(serviceProblem).find((p) => p !== null) ?? (api === "answers" ? null : "The api does not answer GET /health.")
        : `docker compose ps failed: ${services.error}`;
    const leaseProblem = () => (isNew(lease) ? null : api === "answers" ? noNewLease(leaseError) : "The api does not answer, so the runner lease is not known.");
    let problem: string | null = null;
    if (action === "up") problem = stackProblem();
    else if (action === "runner") problem = leaseProblem();
    else if (action === "release") problem = stackProblem() ?? (executed?.followUp === "runner" ? leaseProblem() : null);
    return { healthy: action === "pull" ? null : problem === null, problem, services, api, lease, runnerPid };
  }

  // runner in a project: healthy when the api answers, a new runner lease of the team is live, and the runner reports
  // the contract that op_execute installed in this turn. A runner that reports no contract is not healthy. Before
  // op_execute there is no installed contract to compare, and the read does not count for op_finish. No compose.
  async function readProjectHealth(): Promise<OpsHealth> {
    const api = await probe.health({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      () => "answers" as const,
      () => "does not answer" as const,
    );
    const { lease, leaseError, contract } = await readLease();
    const problem =
      api !== "answers"
        ? "The api does not answer GET /health."
        : !isNew(lease)
          ? noNewLease(leaseError)
          : installedContract === null || contract === installedContract
            ? null
            : contract === null
              ? `The new runner reports no contract, not the installed contract ${installedContract}.`
              : `The new runner runs contract ${contract}, not the installed contract ${installedContract}.`;
    return { healthy: problem === null, problem, api, lease, runnerPid: await ops.runnerPid() };
  }

  // The runner lease of the team, and the contract of the last report of its runner. leaseError: the error of a read
  // that failed, then lease and contract are null.
  async function readLease(): Promise<{ lease: RunnerLease | null; leaseError: string | null; contract: string | null }> {
    return probe.runner.get({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      (s) => ({ lease: s.lease, leaseError: null, contract: s.report?.contract ?? null }),
      (err: Error) => ({ lease: null, leaseError: err.message, contract: null }),
    );
  }

  // True when a runner other than the runner before op_execute holds the lease, and the lease is live.
  const isNew = (lease: RunnerLease | null) => !!lease && Date.parse(lease.expiresAt) > now() && lease.runner !== leaseBefore?.runner;

  // The problem when no new lease is live: a read that failed is not a lease that no runner holds.
  const noNewLease = (leaseError: string | null) =>
    leaseError === null ? "No new runner holds the runner lease." : sentence(`The supervisor cannot read the runner lease: ${leaseError}`);

  const health = tool(
    OP_HEALTH,
    projectRunner
      ? `Read the health of the api (GET /health) and of the runner (the runner lease of the team and the contract of the runner). After op_execute it waits up to ${healthWaitMs.runner / 60_000} minute for a new runner lease and for the contract that op_execute installed.`
      : action === "release"
      ? `Read the health of the compose services, of the api (GET /health) and of the runner (the runner lease). After op_execute it waits up to ${healthWaitMs.release / 60_000} minutes for each service to be healthy, and after the follow-up runner also for a new runner lease.`
      : `Read the health of the compose services, of the api (GET /health) and of the runner (the runner lease). After op_execute of up it waits up to ${healthWaitMs.up / 60_000} minutes for each service to be healthy. After op_execute of runner it waits up to ${healthWaitMs.runner / 60_000} minute for a new runner lease.`,
    {},
    async () => {
      // A call before op_execute does not start the wait, and its read does not count for op_finish.
      const after = executed;
      const wait = after && after.exitCode === 0 ? healthWaitMs[action] : 0;
      const since = after ? (healthSince ??= now()) : now();
      let read = await readHealth();
      while (read.healthy === false && now() - since < wait) {
        await sleep(healthPollMs);
        read = await readHealth();
      }
      const runnerRan = action === "runner" || (action === "release" && after?.followUp === "runner");
      if (read.healthy === false && runnerRan) read = { ...read, runnerLogTail: await ops.runnerLogTail() };
      if (after) lastHealth = read;
      return ok(read);
    },
  );

  const finish = tool(
    OP_FINISH,
    "End the ops run: the status and a summary for the user. The run ends after this call.",
    FinishInput.shape,
    async (args) => {
      const parsed = FinishInput.safeParse(args);
      if (!parsed.success) return refuse(`Invalid input. ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
      if (finished || finishing) return refuse("op_finish already ran in this run.");
      // The summary and the report of a release need the result of the steps.
      if (executing || resolving) return refuse(FINISH_WAITS);
      const { status, summary } = parsed.data;
      if (status === "done") {
        if (!executed) return refuse("done needs a result of op_execute in this turn. Call op_finish with status failed and the reason.");
        if (resolveError) return refuse(`done needs a result of the steps. ${OP_RESOLVE} failed in this turn: ${sentence(resolveError.reason)} Use status failed.`);
        if (executed.stopped) return refuse(`A person stopped the drain, so \`${executed.stoppedStep}\` did not run. Use status failed with the summary "${STOPPED_SUMMARY}"`);
        if (executed.exitCode !== 0) return refuse(`done needs exit code 0. The command exited with ${executed.exitCode}. Use status failed.`);
        if (action !== "pull" && lastHealth?.healthy !== true) {
          return refuse(lastHealth ? `done needs a healthy op_health. ${lastHealth.problem} Use status failed.` : "Call op_health before done.");
        }
      }
      // A release after each step exited 0 fails only on a health that op_health read and that is not healthy: the
      // report then names op_health as the failed step.
      if (status === "failed" && action === "release" && executed?.exitCode === 0 && !executed.stopped) {
        if (!lastHealth) return refuse("Each step exited 0. Call op_health before failed: a failed release after the steps needs a health that is not healthy.");
        if (lastHealth.healthy === true) return refuse("Each step exited 0 and op_health is healthy, so the release succeeded. Call op_finish with status done.");
      }
      // Only a pull names a follow-up, from the files of its merge (ADR 0017, ADR 0023).
      const followUp = finishFollowUp();
      finishing = true;
      let release: ReleaseEnd | undefined;
      try {
        release = action === "release" ? await releaseEnd(status) : undefined;
      } catch (err) {
        // With no end of the release, op_finish did not run: a new call can end the run.
        finishing = false;
        throw err;
      }
      // A done release has a sha (ADR 0023). With no sha of HEAD there is no report, and the api ends the release
      // failed, so the run ends failed too, with the facts of a failed release.
      const end = status === "done" && release?.put === null ? "failed" : status;
      const lines = [summary, ...facts(end, followUp), ...(release !== undefined ? releaseFacts(release) : [])];
      if (end !== status) lines.push(NO_SHA_FAILED);
      // The line of a failed release comes first, so that the Ops page shows it.
      if (end === "failed" && release !== undefined) lines.unshift(failedLine(release));
      finished = { status: end, summary: mask(lines.join("\n\n")), followUp, ...(release !== undefined ? { release: release.put } : {}) };
      return ok({ status: end, followUp, result: "The run ends now." });
    },
  );

  // runner in a project: watchtower install is the first step, so it exited 0 when it is not the failed step.
  function installed(): boolean {
    return projectRunner && executed !== null && !executed.failedStep?.startsWith("watchtower install ");
  }

  // pull: the follow-up of the files of the merge. When git cannot read the files after the merge, whatever its exit
  // code, the follow-up is up, as for a release (ADR 0017). Null when the merge did not move HEAD. release: the
  // follow-up that did not run because a person stopped the drain before it (WT-997), so that the card of the release
  // shows its button. The checkout stays pulled.
  function finishFollowUp(): OpsFollowUp | null {
    if (action === "release" && executed?.stopped) return executed.followUp ?? null;
    if (action !== "pull" || !executed || !(executed.exitCode === 0 || executed.headMoved !== false)) return null;
    return executed.changedFiles ? pullFollowUp(executed.changedFiles) : "up";
  }

  // errors: the lines for the summary of what the supervisor cannot read.
  // ran: with no result of op_execute in this turn, whether a turn of this run ran op_execute. Null when the messages
  // of the watch cannot be read.
  type ReleaseEnd = { put: PutRelease | null; errors: string[]; ran: boolean | null };

  // The end of the release for PUT /runs/:id/release (ADR 0023): the sha of HEAD, the failed step, and the PRs and
  // the commits with no PR of the main line from the sha of the release before. The main line goes to the merge-base
  // of HEAD and origin/main, which is HEAD when origin/main has HEAD: so each commit of the list is on GitHub and in
  // HEAD. A PR list that the supervisor cannot read has no PRs and no commits, with the reason in the summary and in prsError, masked as the
  // summary. With no sha of HEAD there is no report, and the api ends the release failed at the end of the run.
  async function releaseEnd(status: OpsFinish["status"]): Promise<ReleaseEnd> {
    const sha = await ops.head().catch((err: Error) => err);
    if (sha instanceof Error) {
      return { put: null, errors: [`${sentence(`The supervisor cannot record the release: it cannot read the sha of HEAD: ${sha.message}`)} The api ends the release failed, with no sha and no failed step.`], ran: null };
    }
    let line: MainLine = { prs: [], commits: [] };
    let error: string | null = null;
    // op_execute read the row before the steps. Without op_execute in this process, op_finish reads it.
    const prevSha = releaseRow
      ? releaseRow.prevSha
      : await client.releases.list().then(
          (all) => all.find((x) => x.runId === r.id)?.prevSha ?? null,
          (err: Error) => {
            error = sentence(`The release has no PR list: the supervisor cannot read the release of the run: ${err.message}`);
            return null;
          },
        );
    if (prevSha) {
      try {
        line = await ops.mergedPrs(prevSha);
      } catch (err) {
        error = sentence(`The release has no PR list: the supervisor cannot read the PRs since ${prevSha.slice(0, 12)}: ${(err as Error).message}`);
      }
    }
    const errors = error ? [error] : [];
    let failedStep: string | null = null;
    let ran: boolean | null = false;
    if (status === "failed") {
      const step = await failedStepOf();
      failedStep = step.step;
      ran = step.ran;
      if (step.error) errors.push(step.error);
    }
    return { put: { status, sha, failedStep, ...line, prsError: error ? mask(error) : null }, errors, ran };
  }

  // The failed step of a failed release (ADR 0023): the step that did not exit 0. op_health: each step exited 0, and
  // the health was not healthy. op_finish: each step exited 0, and the turn ended with no op_finish. op_execute: this
  // turn has no result of the steps, and op_execute failed in this turn or ran in an earlier turn. op_resolve: the
  // resolver session did not resolve the conflict or the user stopped it, or the steps of op_resolve rejected in this
  // turn. Null when op_execute did not run. ran: whether a turn of this run ran op_execute. Null with error when the
  // messages cannot be read.
  async function failedStepOf(): Promise<{ step: string | null; ran: boolean | null; error?: string }> {
    if (resolveError) return { step: OP_RESOLVE, ran: true };
    if (executed) {
      if (executed.exitCode !== 0) return { step: executed.failedStep, ran: true };
      // A person stopped the drain: the follow-up did not run.
      if (executed.stopped) return { step: executed.stoppedStep ?? null, ran: true };
      return { step: lastHealth && lastHealth.healthy !== true ? "op_health" : "op_finish", ran: true };
    }
    if (executeError !== null) return { step: "op_execute", ran: true };
    try {
      const ran = await ranBefore();
      return { step: ran ? "op_execute" : null, ran };
    } catch (err) {
      return { step: null, ran: null, error: sentence(`The release has no failed step: the supervisor cannot tell whether op_execute ran: ${(err as Error).message}`) };
    }
  }

  // The first line of the summary of a failed release: the failed step, the cause and the next step (WT-1037). With
  // no failed step, the line names no next step. A null put has no sha of HEAD. noFinish: the turn ended with no op_finish.
  function failedLine({ put, ran }: ReleaseEnd, noFinish = false): string {
    const step = put?.failedStep ?? null;
    const { cause, next } = put ? failedCause(step, ran, noFinish) : { cause: "the supervisor cannot read the sha of HEAD", next: null };
    return failedReleaseLine(step, clause(cause), clause(next ?? NEW_RELEASE));
  }

  // The cause and the next step of a failed release, from the result of the steps and the health. A null next step
  // is NEW_RELEASE. ran: as in ReleaseEnd.
  function failedCause(failedStep: string | null, ran: boolean | null, noFinish: boolean): { cause: string; next: string | null } {
    if (failedStep === OP_RESOLVE && resolveError) {
      const when = resolveError.started ? "" : ", before the fast-forward";
      return { cause: `op_resolve failed in this turn after the resolver session committed ${resolveError.sha.slice(0, 12)}${when}: ${resolveError.reason}`, next: "fix the cause, then start a new release" };
    }
    if (!executed && failedStep === "op_execute" && executeError !== null) {
      return { cause: `op_execute failed in this turn: ${executeError}`, next: "fix the cause, then start a new release" };
    }
    if (!executed && failedStep === "op_execute") {
      return { cause: "this turn has no result of the steps: an earlier turn of the run or a supervisor before a restart ran them", next: "read the output of op_execute on the watch, then start a new release" };
    }
    if (!executed && ran === null) return { cause: "the supervisor cannot tell whether op_execute ran", next: null };
    if (!executed) return { cause: lastCheck?.blockers.length ? "op_check found a blocker, so the release did not run" : "op_execute did not run", next: null };
    if (executed.stopped) {
      const next = executed.followUp ? `start the follow-up ${executed.followUp} with its button on the Ops page` : null;
      return { cause: "a person stopped the drain", next };
    }
    const code = executed.exitCode;
    const step = executed.failedStep;
    if (code !== 0) {
      const exited = code === 124 ? "the step timed out" : `the step exited with ${code}`;
      if (step === OP_RESOLVE && executed.resolve) {
        const { status, files } = executed.resolve;
        const what = status === "asked-stop" ? "the user stopped the resolver session of" : "the resolver session did not resolve";
        return { cause: `${what} the conflict in ${files.join(", ")}`, next: "a person merges origin/main into main, resolves the conflict and pushes main, or starts a new release" };
      }
      if (executed.mergeNotRun) return { cause: "git cannot read MERGE_HEAD, so the merge did not run", next: null };
      // The check of git merge-tree stopped the merge step before the merge ran (ADR 0041). A new release runs the check again.
      if (step === MERGE_STEP && stoppedByCheck(executed)) {
        const check = executed.conflictCheck!;
        if ("error" in check) return { cause: "git merge-tree failed, so the merge did not run", next: null };
        // The supervisor has no result of op_resolve. With a resolver session, op_resolve of a new release can resolve
        // the conflict (ADR 0041).
        const person = "merges origin/main into main, resolves the conflict and pushes main";
        return {
          cause: `git merge-tree found a conflict of origin/main and the local commits in ${check.conflicts.join(", ")}, so the merge did not run`,
          next: action === "release" && resolveSession ? `a person starts a new release, whose ${OP_RESOLVE} can resolve the conflict, or ${person}` : `a person ${person}, then starts a new release`,
        };
      }
      if (step === MERGE_STEP && executed.aborted !== undefined) {
        const conflicts = executed.conflicts?.length ? `the merge of origin/main has a conflict in ${executed.conflicts.join(", ")}` : "the merge of origin/main stopped with a merge in progress";
        if (!executed.aborted) {
          const failed = executed.resetMerge === false ? "git merge --abort and git reset --merge failed" : "git merge --abort failed";
          return { cause: `${conflicts}, and ${failed}`, next: "a person ends the merge in the checkout, then starts a new release" };
        }
        const resolve = !executed.conflicts || executed.conflicts.length > 0;
        return { cause: conflicts, next: resolve ? "a person merges origin/main into main, resolves the conflict and pushes main, then starts a new release" : null };
      }
      if (isMerge(step) && executed.mergeRefused) {
        return { cause: "git refused the merge: a local change or an untracked file blocks it", next: "a person commits, stashes or removes it, then starts a new release" };
      }
      if (isMerge(step)) return { cause: exited, next: "read the output on the watch, then start a new release" };
      if (step === PUSH_STEP) return { cause: code === 124 ? "the push of main timed out" : "the push of main failed", next: "start a new release: it merges and pushes again" };
      return { cause: exited, next: "fix the cause in the output on the watch, then start a new release" };
    }
    if (lastHealth && lastHealth.healthy !== true) return { cause: lastHealth.problem ?? "the stack is not healthy", next: "fix the stack, then start a new release" };
    return { cause: noFinish ? "the ops agent ended the turn with no op_finish" : "the ops agent ended the release failed after each step exited 0", next: null };
  }

  function releaseFacts({ put, errors }: ReleaseEnd): string[] {
    const out = [...errors];
    if (!put) return out;
    const prs = put.prs.length ? `${count(put.prs.length, "PR")}: ${put.prs.map((pr) => `#${pr.number}`).join(", ")}` : "no PRs";
    const commits = put.commits?.length ? `, and ${count(put.commits.length, "commit")} with no PR: ${put.commits.map((c) => c.sha.slice(0, 12)).join(", ")}` : "";
    out.push(put.status === "done" ? `The release is at ${put.sha} with ${prs}${commits}.` : `The checkout stays at ${put.sha}. Nothing rolled back.`);
    return out;
  }

  // The facts that the summary of the run always has, also when the text of the agent leaves them out.
  function facts(status: OpsFinish["status"], followUp: OpsFollowUp | null): string[] {
    const out: string[] = [];
    if (status === "done") {
      if (executed?.resolve) out.push(resolveLine(executed.resolve, true));
      // When git cannot read the files of the pull, the line of the follow-up says so.
      if (pulls && executed?.localCommits) out.push(localLine(executed.localCommits, executed.headMoved !== false));
      if (action === "pull" && executed?.changedFiles) {
        const n = executed.changedFiles.length;
        const local = !!executed.localCommits;
        out.push(n ? `The ${local ? "merge" : "fast-forward"} changed ${count(n, "file")}.` : local ? "origin/main had no commits that main did not have, so the merge was a no-op." : "The checkout was at origin/main already.");
      }
      if (action === "release" && executed) out.push(releaseFilesLine(executed));
      if (action === "release" && executed?.followUp) out.push(`The release ran ${executed.followUp}, the follow-up of these files.`);
      if (executed) out.push(...pauseLines(executed));
      if (followUp) out.push(followUpLine(followUp));
      out.push(...drainLines());
      out.push(...supervisorLines());
      return out;
    }
    if (!executed) {
      if (pulls && lastCheck?.blockers.length) out.push(`The ${action} did not run. ${lastCheck.blockers.join(" ")}`);
      out.push(...supervisorLines());
      return out;
    }
    if (executed.stopped) {
      // A person stopped the drain (WT-997). Each step before the restart exited 0. A release keeps its pulled
      // checkout, and its follow-up waits for its button.
      if (action === "release" && executed.followUp) {
        out.push(`The pull and make install happened. The follow-up ${executed.followUp} did not run. Nothing was reset or rolled back. Start the follow-up with its button on the Ops page.`);
      }
      out.push(...pauseLines(executed));
      out.push(...drainLines());
      out.push(...supervisorLines());
      return out;
    }
    if (resolveError) {
      // The steps of op_resolve rejected after the session committed: the result of op_execute does not tell which
      // steps ran (ADR 0041). When the note before the steps rejected, no step ran.
      out.push(resolveErrorLine(resolveError));
      out.push(...drainLines());
      out.push(NEW_RELEASE_LINE);
      return out;
    }
    if (executed.resolve && executed.failedStep === OP_RESOLVE) {
      // op_resolve ended with no fast-forward: no step of the checkout ran after the check (ADR 0041).
      out.push(resolveLine(executed.resolve));
      out.push(...drainLines());
      out.push(NEW_RELEASE_LINE);
      return out;
    }
    if (executed.exitCode !== 0) {
      if (executed.resolve) out.push(resolveLine(executed.resolve, merged(executed) || (isMerge(executed.failedStep) && executed.headMoved === true)));
      // A merge step that failed before the merge ran: the read of MERGE_HEAD failed, or the check of git merge-tree
      // stopped it, so no command of the step exited.
      const checkStopped = pulls && executed.failedStep === MERGE_STEP && stoppedByCheck(executed);
      if (!executed.mergeNotRun && !checkStopped) out.push(`\`${executed.failedStep}\` exited with ${executed.exitCode}.`);
      // The removal of the lock runs first in the cleanup after the merge step, so its line comes first too.
      if (pulls && executed.lockCleanup) out.push(lockCleanupLine(executed.lockCleanup, executed.failedStep));
      const local = !!executed.localCommits;
      const mergeStep = executed.resolvedSha ? resolvedStep(executed.resolvedSha) : local ? MERGE_STEP : FF_MERGE_STEP;
      // The merge, as the summary names it.
      const merge = executed.resolvedSha ? "fast-forward to the merge commit of the resolver session" : local ? "merge of origin/main into the local commits" : "fast-forward to origin/main";
      // git merge updates the index and the work tree before it moves HEAD. So a merge that failed or timed out can
      // leave changes to tracked files, also when HEAD did not move (ADR 0017), for example a deleted file before
      // "unable to unlink".
      const leftChanges = `When the stopped merge left changes to tracked files, the new ${action} refuses until a person cleans them.`;
      // The steps of a new pull or release after a merge that moved HEAD: with local commits, main is not pushed yet.
      const again = local ? `A new ${action} pushes main and runs make install.` : `A new ${action} runs make install.`;
      if (pulls && executed.mergeNotRun) {
        out.push(
          `git cannot read MERGE_HEAD before \`${MERGE_STEP}\`: \`git rev-parse -q --verify MERGE_HEAD\` exited with ${executed.exitCode}. So the merge did not run, and nothing was pushed. Nothing was reset, stashed or forced.`,
        );
      } else if (checkStopped || (pulls && executed.failedStep === MERGE_STEP && executed.aborted !== undefined)) {
        // A merge that the check of git merge-tree stopped (ADR 0041), or a merge in progress that the supervisor
        // aborted, or tried to abort (ADR 0035).
        out.push(stoppedMergeLine(executed, action === "release" && !!resolveSession));
      } else if (pulls && executed.failedStep === mergeStep && executed.headMoved !== false) {
        // A merge that timed out can have moved HEAD (ADR 0017). Then git can fail to read HEAD or the diff after it.
        out.push(
          executed.headMoved === undefined
            ? `git cannot read HEAD after \`${mergeStep}\` stopped, so the ${merge} can have happened. Nothing was reset. ${again} ${leftChanges}`
            : `The ${merge} happened before \`${mergeStep}\` stopped. Nothing was reset. ${again} ${leftChanges}`,
        );
        if (action === "pull" && followUp) out.push(`After the install succeeds, run ${followUp}. ${executed.changedFiles ? FOLLOW_UP_WHY[followUp] : PULL_FILES_UNKNOWN}`);
        out.push(...supervisorLines());
      } else if (pulls && executed.failedStep === PUSH_STEP) {
        // The merge exited 0. Its commit stays: nothing resets it (ADR 0035).
        const done =
          executed.headMoved === false
            ? "origin/main had no commits that main did not have, so the merge was a no-op."
            : executed.headMoved
              ? "The merge commit of origin/main stays on main."
              : "The merge of origin/main exited 0, and git cannot read HEAD after it.";
        // A push that timed out can have sent the commits before it stopped: then origin/main has them.
        out.push(
          executed.exitCode === 124
            ? `${done} \`${PUSH_STEP}\` timed out, so origin/main can have the local commits. Nothing was reset. The next pull or release fetches origin/main and pushes what it does not have.`
            : `${done} \`${PUSH_STEP}\` failed, so origin/main does not have the local commits. Nothing was reset. The next pull or release merges and pushes again.`,
        );
        if (action === "pull" && followUp) out.push(`After the push and the install succeed, run ${followUp}. ${executed.changedFiles ? FOLLOW_UP_WHY[followUp] : PULL_FILES_UNKNOWN}`);
        out.push(...supervisorLines());
      } else if (action === "pull" && executed.headMoved !== false) {
        // The merge exited 0, so HEAD moved, also when git cannot read HEAD after it.
        out.push(
          local
            ? "The merge of origin/main into the local commits and the push of main happened, and make install failed. Nothing was reset. A new pull runs the install again."
            : "The fast-forward to origin/main happened, and make install failed. Nothing was reset. A new pull runs the install again.",
        );
        if (followUp) out.push(`After the install succeeds, run ${followUp}. ${executed.changedFiles ? FOLLOW_UP_WHY[followUp] : PULL_FILES_UNKNOWN}`);
        out.push(...supervisorLines());
      } else if (action === "pull" && local && executed.failedStep === "make install") {
        // The merge was a no-op, and the push happened: the install failed.
        out.push("The push of main happened, and make install failed. Nothing was reset. A new pull runs the install again.");
      } else if (action === "release" && merged(executed)) {
        const followUpFailed = !!executed.followUp && executed.failedStep === commandText(executed.followUp);
        // headMoved is none when git cannot read HEAD after the merge. The merge exited 0, so HEAD is at origin/main.
        const pull =
          executed.headMoved === undefined
            ? "The merge to origin/main"
            : executed.headMoved
              ? "The fast-forward to origin/main"
              : "The merge, a no-op at origin/main,";
        // The push failed in the branch before this one: here the push of local commits happened. A merge that was a
        // no-op made no merge commit, so only the push happened.
        const localSteps = [...(executed.headMoved === false ? [] : ["The merge of origin/main into the local commits"]), "the push of main", ...(followUpFailed ? ["make install"] : [])];
        const steps = local
          ? sentenceList(localSteps).replace(/^the/, "The")
          : followUpFailed
            ? `${pull} and make install`
            : pull;
        out.push(
          followUpFailed
            ? `${steps} happened, and the follow-up ${executed.followUp} failed. Nothing was reset or rolled back.`
            : `${steps} happened, and make install failed. Nothing was reset or rolled back.`,
        );
        out.push(...supervisorLines());
      } else if (pulls) {
        out.push("Nothing was reset, stashed or forced.");
        // Each failure of the merge step that reaches this branch did not move HEAD, and was not aborted.
        if (executed.failedStep === mergeStep) {
          out.push(
            executed.mergeRefused
              ? `git refused the merge, so it changed no file. A local change or an untracked file of a person blocks the merge. A person commits, stashes or removes it, then starts a new ${action}.`
              : (restoredLine(executed, action) ?? leftChanges),
          );
        }
      }
      if (pulls && isMerge(executed.failedStep) && UNLINK_FAILED.test(executed.outputTail)) out.push(unlinkLine(action));
      if (pulls && (executed.removedFiles || executed.keptFiles)) out.push(removedLine(executed));
      out.push(...pauseLines(executed));
      out.push(...drainLines());
      if (action === "release") out.push(NEW_RELEASE_LINE);
      out.push(block("The end of the output", executed.outputTail));
      return out;
    }
    if (lastHealth?.healthy === false) {
      out.push(lastHealth.problem!);
      if (lastHealth.runnerLogTail) out.push(block("The end of .data/runner.log", lastHealth.runnerLogTail));
    }
    out.push(...pauseLines(executed));
    if (followUp) out.push(followUpLine(followUp));
    out.push(...drainLines());
    out.push(...supervisorLines());
    if (action === "release") out.push(NEW_RELEASE_LINE);
    return out;
  }

  // How the drain of op_execute ended, for the summary. None when op_execute does not drain (pull, or the answer go-on of
  // an older op), or ran no steps. Only a drain before make up sets notDrained and notDrainedUnknown, so only make up
  // names the runs of other teams.
  function drainLines(): string[] {
    if (!drains || !executed) return [];
    if (!drained) return [NO_DRAIN_LINE];
    const others = notDrained.length ? [`The drain did not wait for these running runs of other teams, and the restart stopped their turns: ${notDrained.join(", ")}.`] : [];
    if (notDrainedUnknown) others.push(OTHERS_UNKNOWN_SUMMARY);
    return [drainEndLine(drained), ...others];
  }

  // Why the steps of this turn changed the code that the supervisor loads, or null. pull: the merge changed it,
  // or its files are not known after the merge. release: the files since the previous SHA change it, or they are not
  // known after the merge.
  function changeReason(): string | null {
    if (action === "pull") {
      if (!executed || executed.headMoved === false) return null;
      if (!executed.changedFiles) return PULL_FILES_REASON;
      return changesSupervisor(executed.changedFiles) ? PULL_REASON : null;
    }
    if (action !== "release" || !executed) return null;
    // A merge that failed after it moved HEAD, or that can have moved HEAD: the files since the previous SHA are not
    // read, so they are not known.
    if (isMerge(executed.failedStep) && executed.headMoved !== false) return RELEASE_FILES_REASON;
    if (!merged(executed)) return null;
    if (!executed.changedFiles) return RELEASE_FILES_REASON;
    return changesSupervisor(executed.changedFiles) ? RELEASE_REASON : null;
  }

  // True when make install of this turn exited 0: a pull that exited 0, or a release whose steps after make install
  // failed or exited 0. A merge that timed out, or a push that failed, runs no make install.
  function makeInstalled(): boolean {
    if (!executed || !pulls) return false;
    if (executed.exitCode === 0) return true;
    return action === "release" && merged(executed) && executed.failedStep !== PUSH_STEP && executed.failedStep !== "make install";
  }

  // The change to the supervisor and its reason. Without op_execute in this turn: installed when an earlier turn of
  // the run changed it with a make install that succeeded, and not-installed when an earlier turn of the run changed it
  // with a make install that did not succeed, or with a make install that succeeded before the make install of another
  // run that did not succeed (restartPending). A make install of this turn that succeeds also gives installed for a
  // change of an earlier run (restartPending).
  function change(): { state: Exclude<SupervisorChange, null>; reason: string } | null {
    // The steps of op_resolve rejected: as for op_execute that rejects, this turn has no result of the steps.
    if (!executed || resolveError) {
      if (supervisorChanged) return restartPending ? { state: "not-installed", reason: LATER_FAILED_REASON } : { state: "installed", reason: EARLIER_REASON };
      return supervisorNotInstalled ? { state: "not-installed", reason: EARLIER_REASON } : null;
    }
    const reason = changeReason();
    if (!makeInstalled()) return reason ? { state: "not-installed", reason } : null;
    if (reason) return { state: "installed", reason };
    return restartPending ? { state: "installed", reason: PENDING_REASON } : null;
  }

  // The line about the new start of the supervisor.
  function supervisorLines(): string[] {
    const c = change();
    if (!c) return [];
    const end = c.state === "installed" ? (inLoop ? SUPERVISOR_RESTART : NOT_IN_LOOP) : inLoop ? NOT_INSTALLED : NOT_INSTALLED_NOT_IN_LOOP;
    return [`${c.reason} ${end}`];
  }

  // release: the files since the previous SHA, and how they give the follow-up.
  function releaseFilesLine(e: ExecuteResult): string {
    if (!e.prevSha) return "This is the first release: there is no previous SHA, so the follow-up is up.";
    if (!e.changedFiles) return `git cannot read the files since ${e.prevSha.slice(0, 12)}, so the follow-up is up.`;
    return e.changedFiles.length
      ? `${count(e.changedFiles.length, "file")} changed since the previous release at ${e.prevSha.slice(0, 12)}.`
      : `No file changed since the previous release at ${e.prevSha.slice(0, 12)}.`;
  }

  // The follow-up of a pull, with the reason: the files that it changed, or that they are not known.
  function followUpLine(followUp: OpsFollowUp): string {
    return `Follow-up: ${followUp}. ${executed && !executed.changedFiles ? PULL_FILES_UNKNOWN : FOLLOW_UP_WHY[followUp]}`;
  }

  return {
    tools: [check, execute, resolve, health, askQuestionTool(client, r.id, () => (asked = true)), finish],
    asked: () => asked,
    finished: () => finished,
    executing: async () => {
      while (executing) await executing;
    },
    settled: async () => {
      while (executing || resolving) await (executing ?? resolving);
    },
    installed,
    failedRelease: async () => {
      const end = await releaseEnd("failed");
      return { release: end.put, first: mask(failedLine(end, true)), lines: end.errors.map(mask) };
    },
    supervisorChange: () => change()?.state ?? null,
    supervisorLines,
  };
}

// The supervisor cannot start again in a run: it exits after the end of the run, and scripts/supervisor-loop starts
// it again. So it is a fact, not a follow-up.
export const SUPERVISOR_RESTART = "The supervisor starts again on the new code after this run.";
// A new start on new code with the old dependencies can fail, and then the loop ends. So the old supervisor stays.
export const NOT_INSTALLED =
  "make install did not succeed, so the supervisor keeps its old code. It starts again on the new code after a pull or a release whose make install succeeds.";
export const NOT_IN_LOOP = "The supervisor is not in the loop of `make supervisor`, so it does not start again. Run `make supervisor` to load the new supervisor.";
const NOT_INSTALLED_NOT_IN_LOOP =
  "make install did not succeed, so the supervisor keeps its old code. After a pull or a release whose make install succeeds, run `make supervisor` to load the new supervisor.";
const PULL_REASON = "The pull changed the supervisor.";
const RELEASE_REASON = "The files since the previous release change the supervisor.";
const EARLIER_REASON = "The steps of this run changed the supervisor.";
const LATER_FAILED_REASON = "The steps of this run changed the supervisor, and the make install of a later run did not succeed.";
const PENDING_REASON = "An earlier pull or release changed the supervisor, and the make install of this run succeeded.";
const PULL_FILES_REASON = "The files of the pull are not known.";
const RELEASE_FILES_REASON = "The files since the previous release are not known.";
// A release names no follow-up (ADR 0023). The next release takes its follow-up from the newest done release.
const NEW_RELEASE_LINE = "After the fix, start a new release. It takes its follow-up and its PRs from the newest done release.";
const NO_SHA_FAILED = "The run ends failed, not done: a done release needs the sha of HEAD.";
const PULL_FILES_UNKNOWN = "git cannot read the files of the merge, so the follow-up is up.";

const FOLLOW_UP_WHY: Record<OpsFollowUp, string> = {
  up: "The pull changed the dependencies or the image of the stack. They take effect after up.",
  runner: "The pull changed the runner. The change and the new dependencies of the runner take effect after runner.",
};

// The next step of a failed release when the cause needs no other step.
const NEW_RELEASE = "start a new release";

// A cause or a next step as a part of a line after a colon: one line, with no end period, and with a small first
// letter for a word, not for a name such as watchtower-api or MERGE_HEAD.
function clause(text: string): string {
  const one = text.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  return /^[A-Z][a-z]/.test(one) ? one[0]!.toLowerCase() + one.slice(1) : one;
}

function block(title: string, text: string): string {
  return `${title}:\n\`\`\`\n${text.replaceAll("```", "'''")}\n\`\`\``;
}

// True for the merge step of a pull or a release: the fast-forward, the merge into local commits (ADR 0035), or the
// fast-forward to the merge commit of op_resolve (ADR 0041).
const isMerge = (step: string | null) => step === FF_MERGE_STEP || step === MERGE_STEP || isResolvedStep(step);

// True when the merge of a pull or a release exited 0: no step before it or at it failed. A release that failed at
// op_resolve did not move the checkout.
function merged(e: ExecuteResult): boolean {
  return e.failedStep !== FETCH_STEP && !isMerge(e.failedStep) && e.failedStep !== OP_RESOLVE;
}

// The most characters of the output of a failed command of the test phase in the reason of op_resolve: the end of
// the output, with the summary of the test runner.
export const TEST_FAILURE_TAIL = 2000;

// Milliseconds as minutes, with at most one decimal.
const minutes = (ms: number) => Math.round(ms / 6_000) / 10;

// The line of the summary about op_resolve (ADR 0041). moved: the fast-forward to the merge commit exited 0.
function resolveLine(r: ResolveResult, moved = false): string {
  const files = `the conflict in ${r.files.join(", ")}`;
  const tests = r.tests?.length ? ` Tests: ${r.tests.join("; ")}.` : "";
  if (r.status === "resolved") {
    const ff = moved ? ", and the supervisor fast-forwarded the checkout to it" : ". The checkout did not move to it";
    return `A resolver session resolved ${files} in a scratch worktree with the merge commit ${r.sha}${ff}.${tests}`;
  }
  const what = r.status === "asked-stop" ? "The user stopped the resolver session of" : "The resolver session did not resolve";
  return `${what} ${files}: ${r.reason} HEAD and the work tree did not move, and nothing was pushed. The scratch worktree is removed.${tests} A person merges origin/main into main, resolves the conflict and pushes main, or starts a new release.`;
}

// The line of a pull or a release with commits of main that origin/main did not have. After a no-op merge, HEAD did
// not move, so the line names only the push.
function localLine(n: number, moved: boolean): string {
  const one = n === 1;
  const steps = moved ? "the run merged origin/main into main and pushed main." : "the run pushed main.";
  return `main had ${count(n, "commit")} that origin/main did not have. The ${one ? "commit is" : "commits are"} on origin/main now: ${steps}`;
}

// The line of the steps of op_resolve that rejected after the resolver session committed sha (ADR 0041). started:
// false when the note before the steps rejected, so no step ran.
function resolveErrorLine({ sha, reason, started }: ResolveError): string {
  if (!started) {
    return `${OP_RESOLVE} failed after the resolver session committed ${sha}, before the fast-forward: ${sentence(reason)} No step ran, so the checkout did not move.`;
  }
  return `${OP_RESOLVE} failed after the resolver session committed ${sha}: ${sentence(reason)} The supervisor does not know which steps from the fast-forward on ran: read the output on the watch, and check HEAD and origin/main.`;
}

// The steps of op_resolve that rejected after the resolver session committed sha. started: whether ops.execute started.
type ResolveError = { sha: string; reason: string; started: boolean };

// True when the check of git merge-tree stopped the merge step before it ran: a conflict, or an error (ADR 0041).
function stoppedByCheck({ conflictCheck: check }: ExecuteResult): boolean {
  return !!check && ("error" in check || check.conflicts.length > 0);
}

// The line of a merge of origin/main into local commits that the check of git merge-tree stopped (ADR 0041), or that
// stopped with a merge in progress (ADR 0035). The ops agent resolves no conflict: a person does, or op_resolve of a new
// release when the supervisor has a resolver session (ADR 0041). No conflicts: git cannot read the files with a conflict,
// so the merge can have one.
function stoppedMergeLine(e: ExecuteResult, resolver: boolean): string {
  const check = `\`git merge-tree --write-tree origin/main HEAD\``;
  const resolve = " A person merges origin/main into main, resolves the conflict and pushes main. Then the next pull or release runs as usual.";
  // The same next step as the first line of the summary.
  const checkResolve = resolver
    ? ` A person starts a new release, whose ${OP_RESOLVE} can resolve the conflict, or merges origin/main into main, resolves the conflict and pushes main.`
    : resolve;
  if (e.conflictCheck && "error" in e.conflictCheck) {
    return `${check} failed before the merge of origin/main into the local commits, so the supervisor cannot tell whether the merge has a conflict. The merge did not run, and nothing in the checkout changed. Nothing was pushed. A new pull or release runs the check again.`;
  }
  if (e.conflictCheck?.conflicts.length) {
    return `${check} found a conflict of origin/main and the local commits in: ${e.conflictCheck.conflicts.join(", ")}. So the merge did not run, and HEAD and the work tree did not move. Nothing was pushed.${checkResolve}`;
  }
  const files = !e.conflicts
    ? " git cannot read the files with a conflict."
    : e.conflicts.length
      ? ` The merge has a conflict in: ${e.conflicts.join(", ")}.`
      : "";
  if (!e.aborted) {
    const failed = e.resetMerge === false ? "`git merge --abort` and `git reset --merge` failed" : "`git merge --abort` failed";
    return `The merge of origin/main into the local commits stopped with a merge in progress.${files} ${failed}, so the merge stays in progress. Nothing was pushed. A person ends the merge before the next pull or release: \`git update-index --refresh\`, then \`git merge --abort\` or \`git reset --merge\` in the checkout.`;
  }
  const how = e.resetMerge
    ? "`git merge --abort` failed, so the supervisor ran `git reset --merge`. HEAD and the work tree went back to HEAD."
    : "The supervisor ran `git merge --abort`, so HEAD and the work tree did not move.";
  return `The merge of origin/main into the local commits stopped with a merge in progress.${files} ${how} Nothing was pushed.${!e.conflicts || e.conflicts.length ? resolve : ""}`;
}

// The line of the cleanup after a failed merge that did not move HEAD: the untracked files of origin/main that the
// merge wrote, the ones that the supervisor removed, and the ones that stay. No removedFiles: git cannot read which
// files are untracked, so nothing was removed, and keptFiles has each new path.
function removedLine({ removedFiles: removed, keptFiles: kept = [] }: ExecuteResult): string {
  const them = (n: number) => (n === 1 ? "it" : "them");
  if (!removed) {
    const stay = kept.length === 1
      ? `This new path stays: ${kept[0]}. The next pull or release fails on it until a person removes it.`
      : `These new paths stay: ${kept.join(", ")}. The next pull or release fails on each untracked one of them until a person removes it.`;
    return `git cannot read which new paths of origin/main are untracked, so the supervisor removed no file. ${stay}`;
  }
  const written = removed.length + kept.length;
  if (!written) return "After the failed merge, the supervisor removed no untracked file of origin/main.";
  const wrote = `The failed merge wrote ${count(written, "new file")} of origin/main.`;
  if (!kept.length) return `${wrote} The supervisor removed ${them(written)}: ${removed.join(", ")}.`;
  const stay = `${kept.length === 1 ? "This file stays" : "These files stay"}: ${kept.join(", ")}. The next pull or release fails on ${them(kept.length)} until a person removes ${them(kept.length)}.`;
  return `${wrote} The supervisor removed ${removed.length} of ${written}${removed.length ? `: ${removed.join(", ")}` : ""}. ${stay}`;
}

// The output of a merge that git stopped on a file that it cannot unlink: "error: unable to unlink old '<path>':
// Permission denied".
const UNLINK_FAILED = /unable to unlink/;

// The most likely cause of "unable to unlink" is the race of WATCHERS. A file of root is the other cause (docs/stack.md).
function unlinkLine(action: OpsAction): string {
  return `git could not unlink a file of the checkout. The most likely cause is a process that had the file open: on the virtiofs mount of the Mac host, git cannot unlink such a file. The supervisor pauses the api and the web app of the stack for the merge. Change the file permissions only when \`ls -l\` shows that root owns the file. A new ${action} runs the merge again.`;
}

// The line of the restore of tracked files after a failed merge that did not move HEAD. Null when no restore ran, or
// when git cannot read the changed files after the merge: then the caller says that changes can stay.
function restoredLine({ restoredFiles: restored = [], changesLeft: left }: ExecuteResult, action: OpsAction): string | null {
  if (!left) return null;
  const them = (n: number) => (n === 1 ? "it" : "them");
  const changed = restored.length + left.length;
  if (!changed) return "The failed merge left no changes to tracked files.";
  const wrote = `The failed merge changed ${count(changed, "tracked file")}.`;
  if (!left.length) return `${wrote} The supervisor put ${them(changed)} back to HEAD: ${restored.join(", ")}.`;
  const back = restored.length ? ` The supervisor put ${restored.length} of ${changed} back to HEAD: ${restored.join(", ")}.` : "";
  return `${wrote}${back} git cannot restore ${left.length === 1 ? "this file" : "these files"}: ${left.join(", ")}. The new ${action} refuses until a person runs \`git --literal-pathspecs restore --source=HEAD --staged --worktree -- ${left.join(" ")}\` in the checkout.`;
}

// The lines of the pause of the watchers: the ones that docker compose unpause did not start again after the merge
// step, and an unpause at PAUSE_TIMER_MS before the merge step and its cleanup ended.
function pauseLines({ stillPaused: services, unpauseCommand, unpausedEarly }: ExecuteResult): string[] {
  const out: string[] = [];
  if (unpausedEarly) out.push(`The merge step and its cleanup ran longer than ${PAUSE_TIMER_MS / 1000} s, so the supervisor unpaused the api and the web app before they ended.`);
  if (services?.length) {
    const command = unpauseCommand ?? `docker compose unpause ${services.join(" ")}`;
    out.push(`docker compose unpause failed, so ${services.join(" and ")} ${services.length === 1 ? "stays" : "stay"} paused. A person runs \`${command}\` in the checkout.`);
  }
  return out;
}

// The items as a list in a sentence: "a", "a and b", or "a, b and c".
function sentenceList(items: string[]): string {
  return items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
