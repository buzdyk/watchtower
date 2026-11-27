import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import {
  ApiRequestError,
  ApiTimeoutError,
  type Client,
  failedReleaseLine,
  OpsAction,
  type PutRelease,
  RELEASE_IS,
  type Run,
  type Team,
  UnreadableRunError,
  type Wakeup,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { sleep } from "./abort.ts";
import { type ApiHealth, healthReader } from "./contract-check.ts";
import { OPS_TOOL_NAMES, opsServer, SERVER } from "./mcp-servers.ts";
import { createOpsTools, isProject, OP_FINISH, OP_RESOLVE, OPS_TOOLS, type OpsToolset, projectRestartLine, type ResolveState } from "./ops-tools.ts";
import { CONTRACT_PATTERN, type ExecuteResult, type OpsPort, projectRunnerSteps, tail } from "./ops.ts";
import { noAnswer, retryPost } from "./post.ts";
import { answersPrompt, OPS_RESTART_PROMPT, opsPrompt, opsSystemPrompt } from "./prompts.ts";
import { rawKind } from "./errors.ts";
import { ACTIVITY_FLUSH_MS, type QueryFn } from "./runner.ts";
import { createResolveSession, type ResolveSession } from "./resolver.ts";
import { masked, sessionEnv } from "./run-env.ts";
import { teamClient } from "./team.ts";
import { activityLog } from "./tool-activity.ts";
import { ASK_QUESTION } from "./tools.ts";
import { failUnfailed as failUnreadable, unreadableSkipper } from "./unreadable.ts";
import { waited } from "./waited.ts";

export const SUPERVISOR_STOPPED = "The supervisor stopped before the turn ended.";
export const SUPERVISOR_NO_HEARTBEAT = "No heartbeat. The supervisor stopped without a clean shutdown.";
export const NO_FINISH = "The agent ended the turn without op_finish.";
// The error of a pull, up or release run that a supervisor of a team other than WT claims or resumes (ADR 0033,
// Ops). POST /ops makes such a run only for WT, so this is the second wall.
export const NOT_WT_ACTION = "Only the supervisor of WT runs pull, up and release.";
// The ops actions that only the supervisor of WT runs.
const WT_ACTIONS: readonly OpsAction[] = ["pull", "up", "release"];
export const RELEASE_NOT_DONE = "The run ends failed, not done: the api did not record the done release.";
// The first line of the summary of a done release that the api did not record as done: the Ops page shows it.
export const NOT_DONE_LINE = failedReleaseLine(null, "the api did not record the done release", "");
// The log line in WT when the contract of the supervisor is not the contract of the api. The runner action of WT
// does not restart the supervisor, so the supervisor claims the ops runs also with another contract.
export const SUPERVISOR_CONTRACT =
  "supervisor: the contract of this supervisor is not the contract of the api. Restart the supervisor: make supervisor";
// The same line in a project devcontainer: there the supervisor installs the package of the api itself, when no run
// of the team runs, and then starts again on it (ADR 0033, Runner package).
export const PROJECT_SUPERVISOR_CONTRACT =
  "supervisor: the contract of this supervisor is not the contract of the api. The supervisor installs the runner package of the api when no run of the team runs, and starts again on it";
// The line in a project for a supervisor that does not install the package itself: it does not run from a runner
// package, or it is not in the loop. There the runner action installs the new package, and the supervisor then starts
// again on it.
export const PROJECT_SUPERVISOR_CONTRACT_BY_HAND =
  "supervisor: the contract of this supervisor is not the contract of the api. Run the runner action of the Ops page: it installs the runner package of the api, and the supervisor starts again on it";
// After an install of the package of the api that failed, the supervisor tries the same contract and digest again only
// after this time. Another contract or digest of the api gets a try at once.
export const PACKAGE_RETRY_MS = 30 * 60_000;
// The package of the api: its contract, and its digest when the api gives one.
const packageOf = (contract: string, digest: string | null) => `contract ${contract}${digest ? ` with digest ${digest}` : ""}`;
// The log line when the api has another package and runs of the team are running. It logs once for each package.
export const packageWaits = (contract: string, digest: string | null, runs: string[]) =>
  `supervisor: the api has the runner package of ${packageOf(contract, digest)}. The supervisor installs it when no run of the team runs. Running: ${runs.join(", ")}.`;
// The log line before the install of the package of the api.
export const packageInstalls = (contract: string, digest: string | null) => {
  const [install, start] = projectRunnerSteps(contract).map((s) => s.join(" "));
  return `supervisor: the api has the runner package of ${packageOf(contract, digest)}. The supervisor runs ${install}, then ${start} when no run of the team runs.`;
};
// The log line after the install when runs of the team are running. watchtower runner waits for them, and the
// supervisor claims as usual. It logs once.
export const runnerWaits = (runs: string[]) =>
  `supervisor: the runner package of the api is installed. The supervisor runs watchtower runner when no run of the team runs. Running: ${runs.join(", ")}.`;
// The log line when a stop of the user comes after the install and before watchtower runner, and no runner run installed
// the package in that time. The runner keeps its package. The next supervisor runs on the new package, and starts the
// runner again on it (runnerRestarts).
export const RUNNER_NOT_RESTARTED =
  "supervisor: the stop came before watchtower runner, so the runner keeps its old package. The next supervisor starts the runner again on the new package when no run of the team runs";
// The log line before watchtower runner for a runner of another package than the package of this supervisor: a stop
// came after the install and before watchtower runner of the supervisor before this one.
export const runnerRestarts = (digest: string) =>
  `supervisor: the runner runs the runner package with digest ${digest}, not the package of this supervisor. The supervisor runs watchtower runner.`;
// The log line when such a runner waits for the running runs of the team. It logs once.
export const runnerRestartWaits = (digest: string, runs: string[]) =>
  `supervisor: the runner runs the runner package with digest ${digest}, not the package of this supervisor. The supervisor runs watchtower runner when no run of the team runs. Running: ${runs.join(", ")}.`;
// The log line when the supervisor cannot read the running runs of the team before an install or a watchtower runner.
// It logs once until a read succeeds. The claim goes on.
export const runsNotRead = (err: unknown) =>
  `supervisor: the supervisor cannot read the running runs of the team, so it installs no runner package and starts no runner now: ${err}`;
// The log line after an install that failed. The old package stays current.
export const packageNotInstalled = (output: string) =>
  `supervisor: the install of the runner package of the api failed, so the supervisor keeps its package. It tries again after ${PACKAGE_RETRY_MS / 60_000} minutes, or at once for another package of the api. The runner action of the Ops page installs it now. ${output}`;
// The log line after a watchtower runner that failed. After an install that exited 0, the supervisor still starts
// again on the new package.
export const runnerNotStarted = (output: string) =>
  `supervisor: watchtower runner failed. The runner action of the Ops page starts the runner again. ${output}`;
// The exit code of a supervisor that ends to start again: in a project after the end of a runner run, and in the loop
// of WT after the end of a run that changed the supervisor. The start script of the runner package, and
// scripts/supervisor-loop, start the supervisor again only for this code (WT-794, WT-800).
export const SUPERVISOR_RESTART_EXIT = 75;
// The log line before that exit, after a watchtower install that exited 0 in this process.
export const SUPERVISOR_RESTARTS = `supervisor: the runner action ended. The supervisor stops and exits with ${SUPERVISOR_RESTART_EXIT}, to start again on the new package`;
// The log line before that exit for each other runner run.
export const SUPERVISOR_RESTARTS_SAME = `supervisor: the runner action ended. The supervisor stops and exits with ${SUPERVISOR_RESTART_EXIT}, to start again`;
// The log line before that exit after an install of the package of the api with no ops run (installPackage).
export const SUPERVISOR_UPDATED = `supervisor: the supervisor installed the runner package of the api. It stops and exits with ${SUPERVISOR_RESTART_EXIT}, to start again on the new package`;
// The log line when a SIGINT or SIGTERM comes again while the stop waits. The stop also waits when no ops command
// runs: for the abort of the turn and the interrupt of its run.
export const SUPERVISOR_STOP_WAITS = "supervisor: the stop goes on. It waits for an ops command in progress and for the end of the turn";
// The missed heartbeats after which a running ops run that this supervisor does not run is interrupted, as in
// the runner.
const STALE_BEATS = 3;
// The time between two tries of an api call that got no answer.
export const API_RETRY_MS = 2_000;

export type SupervisorDeps = {
  // The api with retries: see patientClient.
  client: Client;
  // The api with no retries, for the reads of op_health.
  probe?: Client;
  query: QueryFn;
  ops: OpsPort;
  // The checkout of the stack. The agent runs there.
  cwd: string;
  // The team of this supervisor (ADR 0033), from teamFromEnv. It reports, claims, resumes and stale-checks only the
  // ops runs of the team: each call to a route of one team sends it (teamClient).
  team: Team;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  // The ID of this supervisor process, new for each process. The claim, the change to running, the end and the
  // interrupt of a turn carry it, so that a late end of a turn changes no turn of another process.
  id?: string;
  heartbeatMs?: number;
  pollMs?: number;
  reportMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  // For the tests: the ops tools of each turn.
  opsTools?: typeof createOpsTools;
  // True when scripts/supervisor-loop runs this supervisor (SUPERVISOR_LOOP=1). Only then does the supervisor stop
  // after a run that changed it: out of the loop, nothing starts it again.
  inLoop?: boolean;
  // The DIGEST of the runner package of this supervisor (readPackageDigest), null out of a package. A supervisor of a
  // project in the loop, with a digest, installs the package of the api when the api gives another contract or
  // another digest (installPackage).
  packageDigest?: string | null;
  // The resolver session of op_resolve (ADR 0041). Default: a session of query.
  resolveSession?: ResolveSession;
};

type OpsRun = Run & { opsAction: OpsAction };

// The supervisor claims the ops runs and their wakeups, one run at a time, and runs the ops agent (ADR 0017).
export function createSupervisor({
  client: apiClient,
  probe: apiProbe = apiClient,
  query,
  ops,
  cwd,
  team,
  env = process.env,
  pid = process.pid,
  id = randomUUID(),
  heartbeatMs = 30_000,
  pollMs = 5_000,
  reportMs = 60_000,
  now = Date.now,
  log = console.error,
  opsTools = createOpsTools,
  inLoop = false,
  packageDigest = null,
  resolveSession,
}: SupervisorDeps) {
  // Each call of the supervisor to a route of one team sends the team of the supervisor.
  const client = teamClient(apiClient, team);
  const probe = teamClient(apiProbe, team);
  // The work on the one ops run of this process: a start or a resume.
  let busy: Promise<void> | null = null;
  let current: string | null = null;
  // The controller of each turn in progress, with the ops tools of the turn.
  const controllers = new Map<AbortController, OpsToolset>();
  let stopped = false;
  // True after a call of stop(): a stop of the user. serve then gives "stopped", also after the end of a runner run.
  let stopCalled = false;
  const mask = (text: string) => masked(text, env);
  const resolver = resolveSession ?? createResolveSession({ query, client: apiClient, env, mask, log });
  // The state of op_resolve of each run, from the check of op_execute to the end of the run (ADR 0041). A turn after an
  // answer to the resolver session reads it. A restart of the supervisor loses it.
  const resolves = new Map<string, ResolveState>();
  // The claimed runs that the supervisor cannot read and did not fail yet: the ID and the error.
  const unfailed = new Map<string, string>();
  const skipUnreadable = unreadableSkipper(log, "supervisor");
  // A failed fail tries again at the next tick.
  const failUnfailed = () => failUnreadable(client, unfailed, log, "supervisor", "tick");
  // The IDs of the runs whose resume found them unreadable. nextWakeup skips their wakeups, and reads each such
  // run again at each tick: a run that now reads leaves the set, and its wakeups go on.
  const unreadableSkipped = new Set<string>();
  // The log line of the last failed stale check, until a check succeeds. The same failure at each poll logs once.
  let staleError: string | null = null;
  // IDs of the wakeups whose turn started, and whose ack failed. The prompt of the turn has them, so a tick acks
  // them and starts no turn.
  const delivered = new Set<string>();
  // The contract version of the api and the digest of its runner package, before each ops claim. It reads through
  // probe: patientClient tries again while the api is down.
  const apiHealth = healthReader(
    probe,
    log,
    (err) => `supervisor: the supervisor cannot read the contract version of the api, so it claims without the check: ${err}`,
  );
  // True after a read of another contract version, until a read of the same version. The line logs once.
  let otherContract = false;
  // True when this supervisor installs the package of the api itself: a supervisor of a project, in the loop, that runs
  // from a runner package. The supervisor of WT runs from its checkout, which has no DIGEST.
  const installs = isProject(team) && inLoop && packageDigest !== null;
  // The package of the api whose install failed last ("<contract>.<digest>"), and the time of the failure.
  let failedPackage: { key: string; at: number } | null = null;
  // The package of the api, or the runner, whose wait for the running runs logged last.
  let waitLogged: string | null = null;
  // The log line of the last failed read of the running runs, until a read succeeds.
  let runsError: string | null = null;
  // The digests of the packages of the runners that this supervisor started again (restartRunner), and of the package
  // of the runner after each such start: one try for each.
  const restartedRunners = new Set<string>();
  // True after a watchtower install of installPackage that exited 0, until watchtower runner starts. The supervisor
  // claims as usual in that time. A runner run whose op_execute ran watchtower install sets it to false: that run
  // starts the runner itself.
  let pendingStart = false;
  // The IDs of the runs whose op_execute in this process changed the code that the supervisor loads, with a make
  // install that succeeded. A run that waits for an answer keeps its ID here, and the later turn that ends the run
  // gets supervisorChanged. A make install that succeeds moves the IDs of notInstalled here.
  const changedSupervisor = new Set<string>();
  // The IDs of the runs whose op_execute in this process changed the code that the supervisor loads, with a make
  // install that did not succeed. The later turn that ends the run gets supervisorNotInstalled.
  const notInstalled = new Set<string>();
  // True after an op_execute that changed the code that the supervisor loads, and whose make install did not succeed.
  // The supervisor keeps its old code: a new start on the old dependencies can fail. The next pull or release whose
  // make install succeeds then gives installed, also when it changes no file.
  let restartPending = false;
  // Aborts after the end of a runner run of a project, after an install of the package of the api (installPackage), or
  // after the end of a run that changed the supervisor in the loop: serve then stops, and gives "restart".
  const restart = new AbortController();

  // One tick: the heartbeat check, then one wakeup or one claim when no run is in progress.
  // An error of the heartbeat check does not stop the wakeups and the claim.
  async function tick(): Promise<void> {
    try {
      await interruptStale();
      staleError = null;
    } catch (err) {
      const line = `interrupt stale: ${err}`;
      if (line !== staleError) log(line);
      staleError = line;
    }
    await failUnfailed();
    if (busy || stopped) return;
    // A stop can come while the tick waits on the api. The tick then starts no run: stop() does not wait for it.
    const next = await nextWakeup();
    if (stopped) return;
    if (next) return track(next.runId, () => resume(next));
    const health = await apiHealth();
    checkContract(health);
    if (stopped) return;
    if (await installPackage(health)) return;
    if (stopped) return;
    let r: Run | null;
    try {
      r = await client.runs.claim({ kind: "ops", runner: id });
    } catch (err) {
      // The api set the run running, and the supervisor cannot read it. It fails the run by its ID, as the runner
      // does, so that the run does not block the ops runs. The next tick claims again.
      if (!(err instanceof UnreadableRunError) || err.runId === null) throw err;
      log(`claim: ${err.message}`);
      unfailed.set(err.runId, err.message);
      await failUnfailed();
      return;
    }
    if (r) return track(r.id, () => start(r));
  }

  // The check of the contract version before an ops claim. Another version logs SUPERVISOR_CONTRACT and the
  // claim goes on: the ops runs restart the stack, and a stop of the claim would block them. An unknown version
  // keeps the state.
  // In a project, the line says that the supervisor installs only when installPackage installs the package of the api.
  function checkContract(health: ApiHealth | null): void {
    const contract = health?.contract ?? null;
    if (contract === null) return;
    const other = contract !== CONTRACT_VERSION;
    const line = !isProject(team) ? SUPERVISOR_CONTRACT : installs && apiPackage(health) ? PROJECT_SUPERVISOR_CONTRACT : PROJECT_SUPERVISOR_CONTRACT_BY_HAND;
    if (other && !otherContract) log(line);
    otherContract = other;
  }

  // The steps of the runner action of a project with no ops run and no agent turn, when the api gives another package
  // and no run of the team runs (docs/supervisor.md). One try of a package each PACKAGE_RETRY_MS. True when a step
  // starts: the tick then claims no run. With pendingStart, only watchtower runner runs.
  async function installPackage(health: ApiHealth | null): Promise<boolean> {
    if (!installs) return false;
    if (pendingStart) {
      if (!(await teamIdle("runner", runnerWaits))) return false;
      if (stopped) return true;
      busy = startThenRestart()
        .catch((err) => log(`supervisor: watchtower runner: ${err}`))
        .finally(() => {
          busy = null;
        });
      return true;
    }
    const other = apiPackage(health);
    if (!other) return restartRunner();
    const { contract, digest } = other;
    const key = `${contract}.${digest ?? ""}`;
    if (failedPackage?.key === key && !waited(now(), failedPackage.at, PACKAGE_RETRY_MS)) return false;
    if (!(await teamIdle(key, (ids) => packageWaits(contract, digest, ids)))) return false;
    if (stopped) return true;
    log(packageInstalls(contract, digest));
    busy = installThenStart(contract, key)
      .catch((err) => log(`supervisor: the install of the runner package: ${err}`))
      .finally(() => {
        busy = null;
      });
    return true;
  }

  // The package of the api when it is not the package of this supervisor, else null. The same digest is the same
  // package, also with another contract: CONTRACT_VERSION is of the code that runs, and an install of the same package
  // changes nothing. An api that gives no digest has no package of its contract, or is older: only the contract counts,
  // as in watchtower start.
  function apiPackage(health: ApiHealth | null): { contract: string; digest: string | null } | null {
    if (health?.contract == null || !CONTRACT_PATTERN.test(health.contract)) return null;
    const { contract, digest } = health;
    if (digest !== null && digest === packageDigest) return null;
    if (contract === CONTRACT_VERSION && digest === null) return null;
    return { contract, digest };
  }

  // True when no run of the team runs. Else the line of waits logs once for the key. A failed read logs once until a
  // read succeeds, and gives false: the claim goes on.
  async function teamIdle(key: string, waits: (ids: string[]) => string): Promise<boolean> {
    let ids: string[];
    try {
      ids = await runningRuns();
      runsError = null;
    } catch (err) {
      const line = runsNotRead(err);
      if (line !== runsError) log(line);
      runsError = line;
      return false;
    }
    if (ids.length > 0) {
      if (waitLogged !== key) log(waits(ids));
      waitLogged = key;
      return false;
    }
    waitLogged = null;
    return true;
  }

  // The IDs of the running runs of the team, also of the runs that the contract cannot read.
  async function runningRuns(): Promise<string[]> {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
    return [...runs.filter((r) => r.status === "running").map((r) => r.id), ...unreadable.map((err) => err.runId ?? "a run without an ID")];
  }

  // watchtower install at once, then watchtower runner only when no run of the team runs: the runner can claim a run
  // during the install. Else the start is pending (pendingStart), and the supervisor claims as usual. After watchtower
  // runner, serve gives "restart", and the loop starts the supervisor on the new package.
  async function installThenStart(contract: string, key: string): Promise<void> {
    const install = projectRunnerSteps(contract)[0]!.join(" ");
    const installed = await ops.executeProjectInstall(contract).catch((err: Error) => failed(err, install));
    if (installed.exitCode !== 0) {
      failedPackage = { key, at: now() };
      log(packageNotInstalled(mask(tail(installed.outputTail.trim(), 1000))));
      return;
    }
    failedPackage = null;
    pendingStart = true;
    // The first try at once. The supervisor is busy here, so no ops run starts between the read and watchtower runner.
    if (stopped || !(await teamIdle("runner", runnerWaits)) || stopped) return;
    await startThenRestart();
  }

  // watchtower runner of a pending start, then the stop of the supervisor, and serve gives "restart". A stop of the
  // user wins, as after a runner run. The caller is busy, so no ops run starts before it ends.
  async function startThenRestart(): Promise<void> {
    pendingStart = false;
    await startRunner();
    if (stopped) return;
    stopped = true;
    log(SUPERVISOR_UPDATED);
    restart.abort();
  }

  // watchtower runner. A failure logs, and the runner action of the Ops page starts the runner again.
  async function startRunner(): Promise<void> {
    const start = projectRunnerSteps("")[1]!.join(" ");
    const started = await ops.executeProjectStart().catch((err: Error) => failed(err, start));
    if (started.exitCode !== 0) log(runnerNotStarted(mask(tail(started.outputTail.trim(), 1000))));
  }

  const failed = (err: Error, step: string): ExecuteResult => ({ exitCode: 1, outputTail: err.message, failedStep: step });

  // watchtower runner, when the runner runs another package than this supervisor and no run of the team runs, for
  // example after a stop while a start was pending. One try for each package of the runner, also the package after the
  // start, so a watchtower install by hand does not restart the runner at each poll. True when watchtower runner starts.
  async function restartRunner(): Promise<boolean> {
    const digest = await ops.runnerPackageDigest().catch(() => null);
    if (digest === null || digest === packageDigest || restartedRunners.has(digest)) return false;
    if (!(await teamIdle(`runner.${digest}`, (ids) => runnerRestartWaits(digest, ids)))) return false;
    if (stopped) return true;
    restartedRunners.add(digest);
    log(runnerRestarts(digest));
    busy = startRunner()
      .then(async () => {
        const after = await ops.runnerPackageDigest().catch(() => null);
        if (after !== null) restartedRunners.add(after);
      })
      .catch((err) => log(`supervisor: watchtower runner: ${err}`))
      .finally(() => {
        busy = null;
      });
    return true;
  }

  function track(runId: string, task: () => Promise<void>): void {
    current = runId;
    busy = task()
      .catch((err) => log(`ops run ${runId}: ${err}`))
      .finally(() => {
        busy = null;
        current = null;
      });
  }

  // A crash of the supervisor leaves its ops run running. The run is interrupted after STALE_BEATS heartbeats
  // with no sign of life, and its runner-restarted wakeup resumes it. stop() does not wait for the tick, so after
  // each await the check returns when the stop came: another supervisor can resume the run and run its turn.
  async function interruptStale(): Promise<void> {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
    if (stopped) return;
    // The runner checks each run that is not an ops run, also a run of a kind that the supervisor does not know.
    // A run in unfailed is a run that the supervisor fails later. Neither logs.
    for (const err of unreadable) {
      if ((err.runId !== null && unfailed.has(err.runId)) || rawKind(err) !== "ops") continue;
      skipUnreadable("interrupt stale", err);
    }
    for (const r of runs) {
      if (r.kind !== "ops" || r.id === current) continue;
      const alive = r.lastHeartbeatAt ?? r.claimedAt;
      if (alive === null || now() - Date.parse(alive) <= STALE_BEATS * heartbeatMs) continue;
      // An interrupt before this one awaits. The stop can come in that time.
      if (stopped) return;
      try {
        await client.runs.interrupt(r.id, SUPERVISOR_NO_HEARTBEAT);
        log(`ops run ${r.id}: ${SUPERVISOR_NO_HEARTBEAT}`);
      } catch (err) {
        if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      }
    }
  }

  // The wakeup that resumes a run now: a runner-restarted wakeup first, then an answer to a run with no open
  // question. A chat message goes back: the ops agent reads only its answers. The other reasons need no turn.
  // The wakeups of a run that the supervisor cannot read stay pending, and the next wakeup or the claim goes on.
  async function nextWakeup(): Promise<Wakeup | null> {
    const all = await client.wakeups.pending({ kind: "ops" });
    const ids = new Set(all.map((w) => w.id));
    for (const id of delivered) if (!ids.has(id)) delivered.delete(id);
    // A wakeup that this tick acks is not pending: all was read before the ack.
    const acked = new Set<string>();
    for (const w of all.filter((w) => delivered.has(w.id))) {
      try {
        await client.wakeups.ack(w.id);
        delivered.delete(w.id);
        acked.add(w.id);
      } catch (err) {
        log(`ack ${w.reason} ${w.refId}: ${err}`);
      }
    }
    // A run that reads, or another error, leaves the set: resume then reads the run, as for each wakeup.
    for (const runId of unreadableSkipped) {
      if (!all.some((w) => w.runId === runId)) continue;
      const err = await client.runs.get(runId).then(() => null, (e: unknown) => e);
      if (!(err instanceof UnreadableRunError)) unreadableSkipped.delete(runId);
    }
    const pending = all.filter((w) => !delivered.has(w.id) && !acked.has(w.id) && !unreadableSkipped.has(w.runId));
    for (const w of pending) {
      if (w.reason === "chat-reply") await client.wakeups.ack(w.id, { delivered: false });
      else if (w.reason !== "runner-restarted" && w.reason !== "question-answered") await client.wakeups.ack(w.id);
    }
    const restart = pending.find((w) => w.reason === "runner-restarted");
    if (restart) return restart;
    for (const w of pending.filter((w) => w.reason === "question-answered")) {
      if ((await client.questions.list({ runId: w.runId, status: "open" })).length === 0) return w;
    }
    return null;
  }

  // True when the action is of WT only and this supervisor is of another team.
  const notOfTeam = (action: OpsAction) => team !== "WT" && WT_ACTIONS.includes(action);

  async function failNotOfTeam(runId: string, action: OpsAction): Promise<void> {
    await client.runs.update(runId, { status: "failed", error: NOT_WT_ACTION, summary: NOT_WT_ACTION, runner: id });
    log(`ops run ${runId}: ${action} failed: ${NOT_WT_ACTION}`);
  }

  async function start(claimed: Run): Promise<void> {
    const action = OpsAction.safeParse(claimed.opsAction);
    if (claimed.kind !== "ops" || !action.success) {
      await client.runs.update(claimed.id, { status: "failed", error: "The supervisor runs only ops runs with an action.", runner: id });
      return;
    }
    if (notOfTeam(action.data)) {
      await failNotOfTeam(claimed.id, action.data);
      return;
    }
    const r: OpsRun = { ...claimed, opsAction: action.data };
    await client.runs.heartbeat(r.id);
    await turn(r, opsPrompt(r.opsAction, team), null);
  }

  async function resume(w: Wakeup): Promise<void> {
    let found: Run;
    try {
      found = await client.runs.get(w.runId);
    } catch (err) {
      // No turn and no ack: the wakeup stays pending, and nextWakeup skips it until the run reads.
      if (!(err instanceof UnreadableRunError)) throw err;
      skipUnreadable("resume", err, w.runId);
      unreadableSkipped.add(w.runId);
      return;
    }
    const action = OpsAction.safeParse(found.opsAction);
    const restart = w.reason === "runner-restarted";
    // One turn gets each pending answer of the run, and at least the answer of this wakeup. A restart turn also
    // gets them: nextWakeup gives it first, and an answer can come while the run is running with no turn, for
    // example when the change to waiting failed.
    const answers = (await client.wakeups.pending({ kind: "ops" })).filter(
      (x) => x.runId === w.runId && x.reason === "question-answered" && !delivered.has(x.id),
    );
    const others = answers.filter((x) => x.id !== w.id);
    // Only an interrupted run has a turn to resume after a stop. The answers of a restart that ends here stay
    // pending: their own wakeups resume the run.
    if ((restart && found.status !== "interrupted") || found.kind !== "ops" || !action.success) {
      for (const x of restart ? [w] : [w, ...others]) await client.wakeups.ack(x.id);
      return;
    }
    // The stop came after a question of the agent and before the change to waiting. A restart turn does not
    // know of the question and asks again, so the run waits with no turn, and the answer resumes it. Its answer
    // turn then gets all the answers.
    const asked = restart && (await client.questions.list({ runId: found.id, status: "open" })).length > 0;
    const wakeups = restart && asked ? [w] : !restart && answers.some((x) => x.id === w.id) ? answers : [w, ...others];
    const given = wakeups.filter((x) => x.reason === "question-answered");
    const answered = given.length > 0 ? answersPrompt(await Promise.all(given.map((x) => client.questions.get(x.refId)))) : null;
    // A run with no Agent SDK session gets a new turn with the ops prompt. Example: patientClient tried a claim
    // again after the api claimed the run, and no turn started. The note check of op_execute keeps the command
    // to one run.
    const first = found.sdkSessionId ? (restart ? [OPS_RESTART_PROMPT] : []) : [opsPrompt(action.data, team)];
    const prompt = [...first, ...(answered ? [answered] : [])].join("\n\n");
    // patientClient sends the change again after a lost response: the api gives the run as it is for the same
    // wakeup and runner. wakeupIds: the batch, for the input of the exchange.
    try {
      await client.runs.update(found.id, {
        status: "running",
        error: null,
        wakeupId: wakeups[0]!.id,
        wakeupIds: wakeups.map((x) => x.id),
        runner: id,
      });
    } catch (err) {
      // Another process acked the wakeup. No turn and no ack: the next tick does not read the wakeup.
      if (err instanceof ApiRequestError && err.status === 409 && err.message === WAKEUP_NOT_PENDING) {
        const x = wakeups[0]!;
        log(`${x.reason} ${x.refId}: ${err.message}. Run ${found.id} does not resume for it.`);
        return;
      }
      // The run is running, or another ops run is active. The wakeup stays, and a later tick tries again.
      if (err instanceof ApiRequestError && err.status === 409) {
        log(`ops run ${found.id}: ${err.message}. It resumes later.`);
        return;
      }
      throw err;
    }
    // The change to running comes first: it is the lock of the run, and the api refuses a change with a runner of an
    // interrupted run. The run fails, so each answer of the run is acked: no later turn reads it. A failed ack does
    // not stop the other acks.
    if (notOfTeam(action.data)) {
      await failNotOfTeam(found.id, action.data);
      const failed = [...new Set([...wakeups, ...others])];
      const acks = await Promise.allSettled(failed.map((x) => client.wakeups.ack(x.id)));
      acks.forEach((ack, i) => {
        if (ack.status === "fulfilled") return;
        const x = failed[i]!;
        delivered.add(x.id);
        log(`ack ${x.reason} ${x.refId}: ${ack.reason}. A later tick acks it.`);
      });
      return;
    }
    // Only a running run can wait.
    if (asked) {
      await client.runs.update(found.id, { status: "waiting", runner: id }).catch((err) => log(`wait run ${found.id}: ${err}`));
      for (const x of wakeups) await client.wakeups.ack(x.id);
      return;
    }
    // The prompt has each wakeup, so a failed ack does not fail the turn: a later tick acks the wakeup and
    // starts no turn.
    await turn({ ...found, opsAction: action.data }, prompt, found.sdkSessionId ?? null, async () => {
      const acks = await Promise.allSettled(wakeups.map((x) => client.wakeups.ack(x.id)));
      acks.forEach((ack, i) => {
        if (ack.status === "fulfilled") return;
        const x = wakeups[i]!;
        delivered.add(x.id);
        log(`ack ${x.reason} ${x.refId}: ${ack.reason}. A later tick acks it.`);
      });
    });
  }

  // A turn of the ops agent, then the run ends with the report of op_finish, waits for an answer, or is
  // interrupted. When a runner run of a project ends, done or failed, the supervisor stops, and serve gives
  // "restart". A run that waits or is interrupted does not.
  async function turn(r: OpsRun, prompt: string, resumeId: string | null, onStart?: () => Promise<void>): Promise<void> {
    const ended = await runTurn(r, prompt, resumeId, onStart);
    if (!ended || !isProject(team) || r.opsAction !== "runner") return;
    // A stop that came before the end of the turn wins: the start script must not start a supervisor that the user
    // stopped.
    if (stopped) return;
    // No tick claims or resumes a run after this: stopped is set before the turn returns.
    stopped = true;
    log(ended.installed() ? SUPERVISOR_RESTARTS : SUPERVISOR_RESTARTS_SAME);
    restart.abort();
  }

  // The turn, and the end of its run. The ops tools of the turn when the run ended done or failed, else null.
  async function runTurn(r: OpsRun, prompt: string, resumeId: string | null, onStart?: () => Promise<void>): Promise<OpsToolset | null> {
    const abortController = new AbortController();
    const beats = beat(r.id, abortController.signal);
    const tools: OpsToolset = opsTools({
      client: apiClient,
      probe: apiProbe,
      run: r,
      team,
      ops,
      mask,
      log,
      supervisorChanged: changedSupervisor.has(r.id),
      supervisorNotInstalled: notInstalled.has(r.id),
      restartPending,
      inLoop,
      resolves,
      resolveSession: resolver,
      signal: abortController.signal,
    });
    controllers.set(abortController, tools);
    // A stop can come after the stop checks of tick and before the turn is in controllers. The turn then runs no
    // query, and its run is interrupted.
    if (stopped) abortController.abort();
    const activity = activityLog({ client, runId: r.id, mask, log });
    const stopAfter: HookCallback = async () =>
      tools.asked() ? { continue: false, stopReason: "Waiting for an answer in Watch Tower." } : tools.finished() ? { continue: false, stopReason: "The ops run ended." } : {};
    // The second wall after the tool list: a call of any other tool is denied.
    const onlyOps: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse" || OPS_TOOL_NAMES.includes(input.tool_name)) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `The ops agent has only ${OPS_TOOLS.join(", ")}.`,
        },
      };
    };
    const options: Options = {
      cwd,
      abortController,
      env: sessionEnv(env, "ops"),
      // No built-in tool: no Bash, Read, Edit, Write, Agent or Skill.
      tools: [],
      settingSources: [],
      mcpServers: { [SERVER]: opsServer(tools.tools) },
      // Only the server above. A server of a user or project config would give the agent more tools.
      strictMcpConfig: true,
      allowedTools: OPS_TOOL_NAMES,
      systemPrompt: opsSystemPrompt(),
      hooks: {
        ...activity.hooks,
        PreToolUse: [{ hooks: [activity.gate(onlyOps)] }],
        PostToolUse: [
          { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfter] },
          { matcher: `mcp__${SERVER}__${OP_FINISH}`, hooks: [stopAfter] },
          { matcher: `mcp__${SERVER}__${OP_RESOLVE}`, hooks: [stopAfter] },
          ...activity.hooks.PostToolUse,
        ],
      },
      ...(resumeId ? { resume: resumeId } : {}),
    };
    let error: string | null = null;
    let sdkSessionId = resumeId;
    // True from the call of query(). A turn with no query gets no stop activity.
    let queried = false;
    try {
      abortController.signal.throwIfAborted();
      const messages = query({ prompt, options });
      queried = true;
      await onStart?.();
      for await (const message of messages) {
        if (message.type === "system" && message.subtype === "init" && message.session_id !== sdkSessionId) {
          sdkSessionId = message.session_id;
          await client.runs.update(r.id, { sdkSessionId });
        } else if (message.type === "assistant" && message.parent_tool_use_id === null && !message.error) {
          const text = mask(
            message.message.content
              .flatMap((b) => (b.type === "text" ? [b.text.trim()] : []))
              .filter((t) => t !== "")
              .join("\n\n"),
          );
          if (text) await retryPost((o) => client.runs.addMessage(r.id, { text }, o)).catch((err) => log(`message ${r.id}: ${err}`));
        } else if (message.type === "result") {
          activity.usage("ops", message.modelUsage, message.session_id);
          error = message.subtype === "success" ? (message.is_error ? message.result || "error" : null) : message.subtype;
        }
      }
    } catch (err) {
      error = abortController.signal.aborted ? SUPERVISOR_STOPPED : mask(err instanceof Error ? err.message : String(err));
    } finally {
      beats.abort();
      controllers.delete(abortController);
    }
    // The SDK fires no Stop or StopFailure hook for a turn that stopAfter ends with continue: false (after
    // ask_question or op_finish), for an aborted query, or for a query that throws, so the supervisor posts the stop
    // of a turn whose query started. stop() posts nothing when the last activity of the run is a stop of the agent.
    if (queried) activity.stop();
    // As in the runner: an api that does not answer does not hold the status of the run.
    const flushWait = new AbortController();
    await Promise.race([activity.flush(), sleep(ACTIVITY_FLUSH_MS, flushWait.signal)]);
    flushWait.abort();
    // A query that throws can leave op_execute or op_resolve running, and their steps can still change the supervisor.
    // op_finish refuses while they run, and they refuse after op_finish.
    await tools.settled();
    // The watchtower install of a runner run of a project exited 0, so the run started the runner: the pending start of
    // installPackage ends. Also when a stop aborted the turn after op_execute.
    if (isProject(team) && r.opsAction === "runner" && tools.installed()) pendingStart = false;
    const change = tools.supervisorChange();
    if (change === "installed") {
      changedSupervisor.add(r.id);
      restartPending = false;
      // The make install that succeeded installed the code of the runs that wait with a make install that did not
      // succeed, so their later turns get supervisorChanged.
      for (const other of notInstalled) changedSupervisor.add(other);
      notInstalled.clear();
    } else if (change === "not-installed") {
      notInstalled.add(r.id);
      restartPending = true;
    }
    // The restart line of a runner run of a project. turn() restarts the supervisor only when no stop came, so the
    // line goes in only when no stop came. A stop after this check still wins: the summary then has the line, and
    // the supervisor exits 0. When the change of the status fails after the message, turn() does not restart, and
    // the run stays running: a later tick interrupts it with no heartbeat, and the turn of its resume ends it and
    // restarts the supervisor.
    const restartLine = () => (isProject(team) && r.opsAction === "runner" && !stopped ? projectRestartLine(tools.installed()) : null);
    const finished = tools.finished();
    if (finished) {
      // The report of the release goes out once, at the end of the turn of op_finish, and before the end of the
      // run. A report that fails adds a line to the summary. A run that ends done has a done release: when the api
      // does not record the done release, the run ends failed.
      const report = finished.release ? await reportRelease(r.id, finished.release) : null;
      const status = finished.status === "done" && report?.notDone ? "failed" : finished.status;
      const notDone = status !== finished.status;
      // The line of the failed release comes first, so that the Ops page shows it.
      const lines = [notDone ? NOT_DONE_LINE : null, finished.summary, report?.line ?? null, notDone ? RELEASE_NOT_DONE : null, restartLine()];
      const summary = lines.filter((l) => l !== null).join("\n\n");
      await retryPost((o) => client.runs.addMessage(r.id, { text: summary, note: true }, o)).catch((err) => log(`message ${r.id}: ${err}`));
      await client.runs.update(r.id, {
        status,
        summary,
        opsFollowUp: finished.followUp,
        error: status === "failed" ? summary : null,
        runner: id,
      });
      log(`ops run ${r.id}: ${r.opsAction} ${status}${finished.followUp ? `, follow-up ${finished.followUp}` : ""}`);
      await restartAfter(r.id, r.opsAction);
      return tools;
    }
    // The run waits for the answer only after the turn, so an answer during the turn starts no second turn.
    if (tools.asked()) {
      await client.runs.update(r.id, { status: "waiting", runner: id }).catch((err) => log(`wait run ${r.id}: ${err}`));
      return null;
    }
    if (abortController.signal.aborted) {
      await client.runs.interrupt(r.id, SUPERVISOR_STOPPED, { runner: id }).catch((err) => log(`interrupt ${r.id}: ${err}`));
      return null;
    }
    const lines = [mask(error ? `${error.replace(/\.+$/, "")}. ${NO_FINISH}` : NO_FINISH)];
    // The turn waited for the op_execute in progress above, so the line has the result of the install.
    const line = restartLine();
    if (line) lines.push(line);
    // A release that ends with no op_finish ends failed, so its report goes out now, once, before the end of the run.
    // The turn waited for the op_execute in progress above, so the report has the result of the steps, as stop() does.
    // An error here does not hold the end of the run: the summary has it, and the run ends failed.
    if (r.opsAction === "release") {
      try {
        const end = await tools.failedRelease();
        // The line of the failed release comes first, so that the Ops page shows it.
        lines.unshift(end.first);
        lines.push(...end.lines);
        // The run ends failed here, so notDone changes nothing: only the line counts.
        const report = end.release ? await reportRelease(r.id, end.release) : null;
        if (report?.line) lines.push(report.line);
      } catch (err) {
        log(`ops run ${r.id}: the supervisor cannot report the release: ${err}`);
        lines.push(notRecorded(err));
      }
    }
    lines.push(...tools.supervisorLines().map(mask));
    const reason = lines.join("\n\n");
    await client.runs.update(r.id, { status: "failed", error: reason, summary: reason, runner: id });
    await restartAfter(r.id, r.opsAction);
    return tools;
  }

  // After the end of a run that changed the code that the supervisor loads, with a make install that succeeded: the
  // supervisor in the loop claims no other run, and serve stops and gives "restart". A run that waits for an
  // answer does not end, so it does not get here. Out of the loop, the supervisor goes on with its old code. After a
  // make install that did not succeed (restartPending), it goes on with its old code too: a new start can fail on the
  // dependencies of that install. The removal of the scratch worktree ends before the restart, so a restart does not
  // cut it.
  async function restartAfter(runId: string, action: OpsAction): Promise<void> {
    // The run ends, so no later turn reads its ID.
    notInstalled.delete(runId);
    await endResolve(runId, action);
    if (!changedSupervisor.delete(runId) || restartPending || stopped || !inLoop) return;
    log(`ops run ${runId}: the run changed the supervisor. The supervisor stops and starts again on the new code.`);
    stopped = true;
    restart.abort();
  }

  // The end of a release run whose op_resolve did not end, for example a run that ended with op_finish after a question
  // of the resolver session: its scratch worktree and its branch go (ADR 0041). A release run with no state goes the
  // same way: a supervisor that stopped during a resolver session can leave them, and the turn after the restart ends
  // the run with no op_resolve. With no scratch worktree and no branch, the removal changes nothing. It gives no error:
  // each error goes in the log.
  async function endResolve(runId: string, action: OpsAction): Promise<void> {
    const state = resolves.get(runId);
    resolves.delete(runId);
    if (state?.ended || (!state && action !== "release")) return;
    await ops
      .removeScratch(runId)
      .then((errors) => errors.forEach((e) => log(`ops run ${runId}: the scratch worktree stays: ${e}`)))
      .catch((err) => log(`ops run ${runId}: the removal of the scratch worktree: ${err}`));
  }

  // PUT /runs/:id/release, with a timeout on each try (retryPost): the api answers a retry of a PUT that it wrote with
  // the stored release. The line goes in the summary, and the log has the error. A 409 RELEASE_IS is the
  // report from before a restart: a stored status that is not the status of the report gives a line, "not running"
  // (the race of the write) gives none. A 409 "the run is …" is a failure. notDone is true when the api has no done
  // release after the report: a failure, or a 409 of a failed release.
  async function reportRelease(runId: string, release: PutRelease): Promise<{ line: string | null; notDone: boolean }> {
    try {
      const done = await retryPost((o) => client.releases.finish(runId, release, o));
      const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
      const commits = done.commits.length ? `, ${count(done.commits.length, "commit")} with no PR` : "";
      log(`ops run ${runId}: release ${done.status} at ${done.sha}, ${count(done.prs.length, "PR")}${commits}`);
      return { line: null, notDone: done.status !== "done" };
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409 && err.message.startsWith(RELEASE_IS)) {
        const status = err.message.slice(RELEASE_IS.length);
        log(`ops run ${runId}: the release has its report already: it is ${status}`);
        const line = (status === "done" || status === "failed") && status !== release.status ? `The release has its report already: it is ${status}.` : null;
        return { line, notDone: status === "failed" };
      }
      log(`ops run ${runId}: the supervisor cannot report the release: ${err}`);
      return { line: notRecorded(err), notDone: true };
    }
  }

  const notRecorded = (err: unknown) =>
    mask(`The supervisor could not record the release: ${err instanceof Error ? err.message : String(err)}`.replace(/\.*$/, "."));

  // A heartbeat of the run each heartbeatMs, until the signal. One beat at a time: a beat that waits for the api
  // does not stack up.
  function beat(runId: string, until: AbortSignal): AbortController {
    const stop = new AbortController();
    const signal = AbortSignal.any([until, stop.signal]);
    void (async () => {
      while (!signal.aborted) {
        await sleep(heartbeatMs, signal);
        if (signal.aborted) return;
        await client.runs.heartbeat(runId).catch((err) => log(`heartbeat ${runId}: ${err}`));
      }
    })();
    return stop;
  }

  // PUT /supervisor at once, then each reportMs, until the signal.
  async function report(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await client.supervisor.report({ pid }).catch((err) => log(`supervisor report: ${err}`));
      await sleep(reportMs, signal);
    }
  }

  // Serves until the signal, then gives "stopped". After the end of a runner run of a project, or of a run that
  // changed the supervisor in the loop, it stops the supervisor and gives "restart".
  async function serve(signal: AbortSignal): Promise<"stopped" | "restart"> {
    const until = AbortSignal.any([signal, restart.signal]);
    const reporting = report(until);
    while (!until.aborted) {
      await tick().catch((err) => log(`tick: ${err}`));
      await sleep(pollMs, until);
    }
    await reporting;
    // A stop of the user wins: the start script must not start a supervisor that the user stopped.
    const userStop = () => signal.aborted || stopCalled;
    if (userStop() || !restart.signal.aborted) return "stopped";
    await halt();
    return userStop() ? "stopped" : "restart";
  }

  async function idle(): Promise<void> {
    while (busy) await busy;
  }

  // The stop of the user, as halt. serve then gives "stopped". halt waits for the install and the turn in progress, so
  // the log line of a pending start comes after them.
  async function stop(): Promise<void> {
    stopCalled = true;
    await halt();
    if (pendingStart) log(RUNNER_NOT_RESTARTED);
  }

  // Stops the turn in progress. Its run is interrupted, and the next supervisor resumes it. An op_execute in
  // progress ends first: an abort does not stop its command, and a SIGKILL of the supervisor can stop make up
  // between the stop and the start of the runner. The heartbeat goes on until the abort.
  async function halt(): Promise<void> {
    stopped = true;
    await Promise.all([...controllers.values()].map((tools) => tools.executing()));
    for (const c of controllers.keys()) c.abort();
    await idle();
  }

  return { tick, serve, idle, stop, interruptStale, restarting: () => restart.signal.aborted };
}

// Serves until the signal, then exits: with SUPERVISOR_RESTART_EXIT when serve gives "restart", else with 0. The
// start script of the runner package, and scripts/supervisor-loop in WT, start the supervisor again only after
// SUPERVISOR_RESTART_EXIT. A poll call can still be in flight, so the exit does not wait for the event loop.
export async function superviseThenExit(
  supervisor: { serve: (signal: AbortSignal) => Promise<"stopped" | "restart"> },
  signal: AbortSignal,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  const end = await supervisor.serve(signal);
  exit(end === "restart" ? SUPERVISOR_RESTART_EXIT : 0);
}

// The first SIGINT or SIGTERM calls stop. Each next signal only logs: with a listener, the signal does not get the
// default action, which kills the supervisor and its ops command at once.
export function stopOnSignals(signals: Pick<NodeJS.EventEmitter, "on">, stop: () => void, log: (line: string) => void = console.error): void {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    signals.on(signal, () => {
      if (stopping) return log(SUPERVISOR_STOP_WAITS);
      stopping = true;
      stop();
    });
  }
}

type SupervisorProcess = Pick<ReturnType<typeof createSupervisor>, "serve" | "stop">;

// Creates the supervisor with inLoop from SUPERVISOR_LOOP of the env: scripts/supervisor-loop sets it to 1. Out of the
// loop, no exit with SUPERVISOR_RESTART_EXIT: nothing starts the supervisor again. The first SIGINT or SIGTERM stops
// the supervisor, then aborts shutdown. Then it serves with superviseThenExit.
export async function superviseFromEnv(
  deps: Omit<SupervisorDeps, "inLoop">,
  shutdown: AbortController,
  {
    env = process.env,
    signals = process,
    create = createSupervisor,
    exit,
    log = console.error,
  }: {
    env?: NodeJS.ProcessEnv;
    signals?: Pick<NodeJS.EventEmitter, "on">;
    create?: (deps: SupervisorDeps) => SupervisorProcess;
    exit?: (code: number) => void;
    log?: (line: string) => void;
  } = {},
): Promise<void> {
  const supervisor = create({ ...deps, inLoop: env.SUPERVISOR_LOOP === "1" });
  stopOnSignals(signals, () => void supervisor.stop().then(() => shutdown.abort()), log);
  await superviseThenExit(supervisor, shutdown.signal, exit);
}

// The DIGEST of the runner package of this code: the file at the root of the package, which scripts/runner-package
// writes. This module is packages/runner/src/supervisor.ts of the package.
export const PACKAGE_DIGEST_FILE = fileURLToPath(new URL("../../../DIGEST", import.meta.url));

// The DIGEST of the runner package of this code (PACKAGE_DIGEST_FILE). Null when the file does not exist or is not 64
// lowercase hex characters: a checkout, such as the checkout of WT, has no DIGEST.
export function readPackageDigest(path = PACKAGE_DIGEST_FILE): string | null {
  try {
    const digest = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

// The time between two reads of the running runs in waitOpsIdle.
export const WAIT_OPS_IDLE_MS = 5_000;

// Resolves when no ops run is running: a run of kind ops, or a run that the contract cannot read with the raw kind
// ops. It reads GET /runs?status=running each pollMs. An api that does not answer, or that answers with an error,
// gets a new read after pollMs. No time limit.
export async function waitOpsIdle({
  client,
  pollMs = WAIT_OPS_IDLE_MS,
  signal = new AbortController().signal,
  log = console.error,
}: { client: Client; pollMs?: number; signal?: AbortSignal; log?: (line: string) => void }): Promise<void> {
  let last: string | null = null;
  const say = (line: string) => {
    if (line !== last) log(line);
    last = line;
  };
  for (;;) {
    signal.throwIfAborted();
    try {
      const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
      const ops = [
        ...runs.filter((r) => r.kind === "ops" && r.status === "running").map((r) => r.id),
        ...unreadable.filter((err) => rawKind(err) === "ops").map((err) => err.runId ?? "without an ID"),
      ];
      if (ops.length === 0) return;
      say(`wait-ops-idle: the ops run ${ops.join(", ")} is running. A new read each ${pollMs / 1000} s.`);
    } catch (err) {
      say(`wait-ops-idle: no list of the running runs (${err}). A new read each ${pollMs / 1000} s.`);
    }
    await sleep(pollMs, signal);
  }
}

// The client with each call tried again, each retryMs, until the api answers. make up recreates the api, and
// tsx watch restarts it after a pull. An answer with an error is no retry. The signal ends the tries. A call
// with a timeoutMs that times out is no retry: the api can be slow and can have written the row. The caller
// decides on a retry. A call with no timeoutMs that gets the default timeout of the client is no answer: it is tried
// again.
export function patientClient(
  client: Client,
  { retryMs = API_RETRY_MS, signal, log = console.error }: { retryMs?: number; signal?: AbortSignal; log?: (line: string) => void } = {},
): Client {
  let down = false;
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, key) {
        const value = Reflect.get(t, key);
        if (typeof value === "function") {
          return async (...args: unknown[]) => {
            for (;;) {
              try {
                const result = await value.apply(t, args);
                if (down) log("api: the api answers again.");
                down = false;
                return result;
              } catch (err) {
                if (!noAnswer(err) || signal?.aborted) throw err;
                if (err instanceof ApiTimeoutError && hasTimeout(args)) throw err;
                if (!down) log(`api: no answer (${err}). The supervisor tries again each ${retryMs / 1000} s.`);
                down = true;
                await sleep(retryMs, signal ?? new AbortController().signal);
              }
            }
          };
        }
        return value && typeof value === "object" ? wrap(value) : value;
      },
    });
  return wrap(client);
}

// True when the last argument of the call is request options with a timeoutMs.
function hasTimeout(args: unknown[]): boolean {
  const last = args.at(-1);
  return typeof last === "object" && last !== null && typeof (last as { timeoutMs?: unknown }).timeoutMs === "number";
}
