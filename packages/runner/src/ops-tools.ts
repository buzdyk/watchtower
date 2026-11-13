import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { type Client, type OpsAction, type OpsFollowUp, type PutRelease, type Run, type RunnerLease, type RunStackService, type Team, type UnreadableRunError } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { z } from "zod";
import {
  changesSupervisor,
  commandText,
  CONTRACT_PATTERN,
  type CheckoutFacts,
  type ExecuteResult,
  type OpsPort,
  PROJECT_RUNNER_COMMAND,
  pullFollowUp,
  serviceProblem,
} from "./ops.ts";
import { unreadableLine } from "./errors.ts";
import { maskStrings } from "./run-env.ts";
import { ASK_QUESTION, askQuestionTool } from "./tools.ts";
import { logOnce } from "./unreadable.ts";

export const OP_CHECK = "op_check";
export const OP_EXECUTE = "op_execute";
export const OP_HEALTH = "op_health";
export const OP_FINISH = "op_finish";
// The only tools of the ops agent (ADR 0017).
export const OPS_TOOLS = [OP_CHECK, OP_EXECUTE, OP_HEALTH, ASK_QUESTION, OP_FINISH] as const;

// The option keys of the question before runner or up while runs are running. Only an answer with GO_ON lets
// op_execute run.
export const GO_ON = "go-on";
export const STOP = "stop";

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
export const opsCommandText = (action: OpsAction, team: Team = "WT") =>
  isProject(team) && action === "runner" ? PROJECT_RUNNER_COMMAND : commandText(action);

// The message that the supervisor posts before it runs the command. A later turn of the run finds it, so the
// command runs at most once in a run, also after a restart of the supervisor. Only the whole text counts: a text
// of the agent can start with the same words.
export const executeNote = (action: OpsAction, team: Team = "WT") => `The supervisor runs \`${opsCommandText(action, team)}\`.`;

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
  // The team of the supervisor: the running runs and the runner lease are of this team. WT by default.
  team?: Team;
  ops: OpsPort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  mask?: (text: string) => string;
  healthWaitMs?: Record<OpsAction, number>;
  healthPollMs?: number;
  log?: (line: string) => void;
};

export type OpsToolset = {
  tools: SdkMcpToolDefinition<any>[];
  asked: () => boolean;
  // The input of op_finish, with the facts of the run in the summary. Null until the agent calls it.
  finished: () => OpsFinish | null;
  // Resolves when the op_execute in progress ends, at once when none runs.
  executing: () => Promise<void>;
  // runner in a project: true when watchtower install of op_execute in this process exited 0.
  installed: () => boolean;
  // release: the failed report and its summary lines when a turn ends with no op_finish. release is null when the
  // sha of HEAD cannot be read.
  failedRelease: () => Promise<{ release: PutRelease | null; lines: string[] }>;
};

// A running run as op_check shows it. unreadable: the contract cannot read the run, and the other fields are the
// raw fields, or null when they are not strings.
type RunningRun = { id: string | null; kind: string | null; issue: string | null; watchId: string | null; unreadable?: true };

function rawRunning(err: UnreadableRunError): RunningRun {
  const raw = (err.raw !== null && typeof err.raw === "object" ? err.raw : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return { id: err.runId, kind: text(raw.kind), issue: text(raw.issue), watchId: text(raw.watchId), unreadable: true };
}

// The text as one sentence: with a period at the end, but not a second one after the period of git output.
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const fetchReason = (error: string) => sentence(`git cannot fetch origin main: ${error}`);
const checkoutReason = (error: string) => sentence(`git cannot read the checkout: ${error}`);

const ONCE = "op_execute already ran in this run. It runs once. Nothing ran.";
// A call while another call runs: the first call can still refuse, so this call does not say that it ran.
const IN_PROGRESS = "Another op_execute call is in progress. Nothing ran.";

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

const FinishInput = z.object({
  status: z.enum(["done", "failed"]),
  summary: z.string().trim().min(1).max(2000),
});

export function createOpsTools({
  client,
  probe,
  run: r,
  team = "WT",
  ops,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  mask = (text) => text,
  healthWaitMs = HEALTH_WAIT_MS,
  healthPollMs = HEALTH_POLL_MS,
  log = console.error,
}: OpsToolContext): OpsToolset {
  const action = r.opsAction;
  // runner in a project: the steps of the runner package, with no git and no compose.
  const projectRunner = isProject(team) && action === "runner";
  const command = opsCommandText(action, team);
  let asked = false;
  let finished: OpsFinish | null = null;
  let lastCheck: { blockers: string[] } | null = null;
  // The result of op_execute in this process. A restart of the supervisor loses it: the command then has no
  // result that the agent can report as done.
  let executed: ExecuteResult | null = null;
  // The op_execute in progress, null when none runs.
  let executing: Promise<void> | null = null;
  let leaseBefore: RunnerLease | null = null;
  let healthSince: number | null = null;
  let lastHealth: OpsHealth | null = null;
  // release: the release row of the run, as op_execute read it before the steps. op_finish takes the PRs from its
  // prevSha. Null until op_execute reads it.
  let releaseRow: { prevSha: string | null } | null = null;
  // runner in a project: the contract that op_execute installs in this turn. Null until op_execute runs the steps. A
  // restart of the supervisor loses it, as executed.
  let installedContract: string | null = null;

  const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(maskStrings(value, mask)) }] });
  const refuse = (text: string): CallToolResult => ({ content: [{ type: "text", text: mask(text) }], isError: true });

  // Logs each unreadable running run once for this toolset. A run without an ID logs as null.
  const logUnreadable = logOnce(log);

  // The running runs other than this one. A run that the contract cannot read stays in the list with the raw
  // fields that it has, so that op_execute still refuses while it runs: a newer runner can run it.
  const runningRuns = async (): Promise<RunningRun[]> => {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running", team });
    const readable = runs
      .filter((x) => x.id !== r.id && x.status === "running")
      .map((x) => ({ id: x.id, kind: x.kind, issue: x.issue, watchId: x.watchId }));
    const others = unreadable.filter((err) => err.runId !== r.id);
    for (const err of others) {
      logUnreadable(err.runId, `ops run ${r.id}: ${unreadableLine(err)}. The check counts it as a running run.`);
    }
    return [...readable, ...others.map(rawRunning)];
  };

  // Why the pull must not run: another branch, changed tracked files, or commits that origin/main does not have.
  // fetched false: the fetch failed, so ahead counts against an old origin/main, and no blocker comes from it.
  const pulls = action === "pull" || action === "release";
  const pullBlockers = (c: CheckoutFacts, fetched = true): string[] => [
    ...(c.branch !== "main" ? [`The checkout is on ${c.branch}, not on main.`] : []),
    ...(c.changedFiles.length ? [`The checkout has changes to tracked files: ${c.changedFiles.join(", ")}.`] : []),
    ...(fetched && c.ahead > 0 ? [`The checkout has ${c.ahead} commits that origin/main does not have.`] : []),
  ];

  // True when the user answered GO_ON to a question of this run.
  const approved = async () =>
    (await client.questions.list({ runId: r.id, status: "answered" })).some((q) => q.runId === r.id && q.answer?.optionKey === GO_ON);

  // True when a turn of this run posted the note of the command.
  const ranBefore = async () =>
    (await client.watches.messages(r.watchId)).some((m) => m.runId === r.id && m.text === executeNote(action, team));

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
      ? `Fetch origin main, then read the state for the ${action} action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the compose services and the runner pid. It changes no file.`
      : `Read the state for the ${action} action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the compose services and the runner pid. It changes nothing.`,
    {},
    async () => {
      const running = await runningRuns();
      // A pull counts the commits ahead against the origin/main of now, not of the last fetch.
      const fetchError = pulls ? await ops.fetch().then(() => null, (err: Error) => err.message) : null;
      const checkout = await ops.checkout().catch((err: Error) => ({ error: err.message }));
      const services = await ops.services().catch((err: Error) => ({ error: err.message }));
      const blockers =
        pulls
          ? [
              ...(fetchError !== null ? [fetchReason(fetchError)] : []),
              ...("error" in checkout ? [checkoutReason(checkout.error)] : pullBlockers(checkout, fetchError === null)),
            ]
          : [];
      lastCheck = { blockers };
      return ok({
        action,
        command,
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
      if (executing) return refuse(IN_PROGRESS);
      if (executed) return refuse(ONCE);
      let done!: () => void;
      executing = new Promise((resolve) => (done = resolve));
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
          const checkout = await ops.checkout().catch((err: Error) => err);
          if (checkout instanceof Error) {
            lastCheck = { blockers: [checkoutReason(checkout.message)] };
            return refuse(`${name} does not run: ${checkoutReason(checkout.message)} Nothing ran.`);
          }
          const blockers = pullBlockers(checkout);
          if (blockers.length) {
            lastCheck = { blockers };
            return refuse(`${name} does not run. ${blockers.join(" ")} Nothing ran.`);
          }
        }
        if (action !== "pull") {
          const running = await runningRuns();
          if (running.length && !(await approved())) {
            const list = running.map((x) => `${x.id ?? "a run without an ID"} (${x.kind ?? "no kind"}, ${x.issue ?? "no issue"}${x.unreadable ? ", unreadable" : ""})`).join(", ");
            return refuse(
              `${command} does not run: these runs are running: ${list}. Ask the user with the options ${GO_ON} and ${STOP} first. Nothing ran.`,
            );
          }
          if (action === "runner" || action === "release") leaseBefore = (await client.runner.get({ team })).lease;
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
        await client.runs.addMessage(r.id, { text: executeNote(action, team) });
        installedContract = contract;
        executed = contract !== null ? await ops.executeProjectRunner(contract) : await ops.execute(action, releaseRow?.prevSha ?? null);
      } finally {
        executing = null;
        done();
      }
      const followUp = action === "pull" ? finishFollowUp() : undefined;
      return ok({ ...executed, ...(followUp !== undefined ? { followUp } : {}) });
    },
  );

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
    return probe.runner.get({ team, timeoutMs: PROBE_TIMEOUT_MS }).then(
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
      if (finished) return refuse("op_finish already ran in this run.");
      const { status, summary } = parsed.data;
      if (status === "done") {
        if (!executed) return refuse("done needs a result of op_execute in this turn. Call op_finish with status failed and the reason.");
        if (executed.exitCode !== 0) return refuse(`done needs exit code 0. The command exited with ${executed.exitCode}. Use status failed.`);
        if (action !== "pull" && lastHealth?.healthy !== true) {
          return refuse(lastHealth ? `done needs a healthy op_health. ${lastHealth.problem} Use status failed.` : "Call op_health before done.");
        }
      }
      // A release after each step exited 0 fails only on a health that op_health read and that is not healthy: the
      // report then names op_health as the failed step.
      if (status === "failed" && action === "release" && executed?.exitCode === 0) {
        if (!lastHealth) return refuse("Each step exited 0. Call op_health before failed: a failed release after the steps needs a health that is not healthy.");
        if (lastHealth.healthy === true) return refuse("Each step exited 0 and op_health is healthy, so the release succeeded. Call op_finish with status done.");
      }
      // Only a pull names a follow-up, from the files of its fast-forward (ADR 0017, ADR 0023).
      const followUp = finishFollowUp();
      const release = action === "release" ? await releaseEnd(status) : undefined;
      // A done release has a sha (ADR 0023). With no sha of HEAD there is no report, and the api ends the release
      // failed, so the run ends failed too, with the facts of a failed release.
      const end = status === "done" && release?.put === null ? "failed" : status;
      const lines = [summary, ...facts(end, followUp), ...(release !== undefined ? releaseFacts(release) : [])];
      if (end !== status) lines.push(NO_SHA_FAILED);
      finished = { status: end, summary: mask(lines.join("\n\n")), followUp, ...(release !== undefined ? { release: release.put } : {}) };
      return ok({ status: end, followUp, result: "The run ends now." });
    },
  );

  // runner in a project: watchtower install is the first step, so it exited 0 when it is not the failed step.
  function installed(): boolean {
    return projectRunner && executed !== null && !executed.failedStep?.startsWith("watchtower install ");
  }

  // pull: the follow-up of the files of the fast-forward. When git cannot read the files after the merge, whatever
  // its exit code, the follow-up is up, as for a release (ADR 0017). Null when no fast-forward happened.
  function finishFollowUp(): OpsFollowUp | null {
    if (action !== "pull" || !executed || !(executed.exitCode === 0 || executed.fastForwarded !== false)) return null;
    return executed.changedFiles ? pullFollowUp(executed.changedFiles) : "up";
  }

  // errors: the lines for the summary of what the supervisor cannot read.
  type ReleaseEnd = { put: PutRelease | null; errors: string[] };

  // The end of the release for PUT /runs/:id/release (ADR 0023): the sha of HEAD, the failed step and the PRs
  // from the sha of the release before. A PR list that the supervisor cannot read is empty, with the reason in the
  // summary and in prsError, masked as the summary. With no sha of HEAD there is no report, and the api ends the
  // release failed at the end of the run.
  async function releaseEnd(status: OpsFinish["status"]): Promise<ReleaseEnd> {
    const sha = await ops.head().catch((err: Error) => err);
    if (sha instanceof Error) {
      return { put: null, errors: [`${sentence(`The supervisor cannot record the release: it cannot read the sha of HEAD: ${sha.message}`)} The api ends the release failed, with no sha and no failed step.`] };
    }
    let prs: PutRelease["prs"] = [];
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
        prs = await ops.mergedPrs(prevSha);
      } catch (err) {
        error = sentence(`The release has no PR list: git cannot read the PRs since ${prevSha.slice(0, 12)}: ${(err as Error).message}`);
      }
    }
    const errors = error ? [error] : [];
    let failedStep: string | null = null;
    if (status === "failed") {
      const step = await failedStepOf();
      failedStep = step.step;
      if (step.error) errors.push(step.error);
    }
    return { put: { status, sha, failedStep, prs, prsError: error ? mask(error) : null }, errors };
  }

  // The failed step of a failed release (ADR 0023): the step that did not exit 0. op_health: each step exited 0, and
  // the health was not healthy. op_finish: each step exited 0, the health was healthy or not read, and the turn
  // ended with no op_finish. op_execute: a restart of the supervisor lost the result of the steps. Null when
  // op_execute did not run. When the messages of the watch cannot be read, the step is null, and error has the reason.
  async function failedStepOf(): Promise<{ step: string | null; error?: string }> {
    if (executed) {
      if (executed.exitCode !== 0) return { step: executed.failedStep };
      return { step: lastHealth && lastHealth.healthy !== true ? "op_health" : "op_finish" };
    }
    try {
      return { step: (await ranBefore()) ? "op_execute" : null };
    } catch (err) {
      return { step: null, error: sentence(`The release has no failed step: the supervisor cannot tell whether op_execute ran: ${(err as Error).message}`) };
    }
  }

  function releaseFacts({ put, errors }: ReleaseEnd): string[] {
    const out = [...errors];
    if (!put) return out;
    const prs = put.prs.length ? `${put.prs.length} PRs: ${put.prs.map((pr) => `#${pr.number}`).join(", ")}` : "no PRs";
    out.push(put.status === "done" ? `The release is at ${put.sha} with ${prs}.` : `The checkout stays at ${put.sha}. Nothing rolled back.`);
    return out;
  }

  // The facts that the summary of the run always has, also when the text of the agent leaves them out.
  function facts(status: OpsFinish["status"], followUp: OpsFollowUp | null): string[] {
    const out: string[] = [];
    if (status === "done") {
      // When git cannot read the files of the pull, the line of the follow-up says so.
      if (action === "pull" && executed?.changedFiles) {
        const n = executed.changedFiles.length;
        out.push(n ? `The fast-forward changed ${n} files.` : "The checkout was at origin/main already.");
      }
      if (action === "release" && executed) out.push(releaseFilesLine(executed));
      if (action === "release" && executed?.followUp) out.push(`The release ran ${executed.followUp}, the follow-up of these files.`);
      if (followUp) out.push(followUpLine(followUp));
      out.push(...maybe(supervisorLine()));
      return out;
    }
    if (!executed) {
      if (pulls && lastCheck?.blockers.length) out.push(`The ${action} did not run. ${lastCheck.blockers.join(" ")}`);
      return out;
    }
    if (executed.exitCode !== 0) {
      out.push(`\`${executed.failedStep}\` exited with ${executed.exitCode}.`);
      // git merge --ff-only updates the index and the work tree before it moves HEAD. So a merge that timed out can
      // leave changes to tracked files, also when HEAD did not move (ADR 0017).
      const leftChanges = `When the stopped merge left changes to tracked files, the new ${action} refuses until a person cleans them.`;
      if (pulls && executed.failedStep === MERGE && executed.fastForwarded !== false) {
        // A merge that timed out can have moved HEAD (ADR 0017). Then git can fail to read HEAD or the diff after it.
        out.push(
          executed.fastForwarded === undefined
            ? `git cannot read HEAD after \`${MERGE}\` stopped, so the fast-forward to origin/main can have happened. Nothing was reset. A new ${action} runs make install. ${leftChanges}`
            : `The fast-forward to origin/main happened before \`${MERGE}\` stopped. Nothing was reset. A new ${action} runs make install. ${leftChanges}`,
        );
        if (action === "pull" && followUp) out.push(`After the install succeeds, run ${followUp}. ${executed.changedFiles ? FOLLOW_UP_WHY[followUp] : PULL_FILES_UNKNOWN}`);
        out.push(...maybe(supervisorLine()));
      } else if (action === "pull" && executed.fastForwarded !== false) {
        // The merge exited 0, so the fast-forward happened, also when git cannot read HEAD after it.
        out.push("The fast-forward to origin/main happened, and make install failed. Nothing was reset. A new pull runs the install again.");
        if (followUp) out.push(`After the install succeeds, run ${followUp}. ${executed.changedFiles ? FOLLOW_UP_WHY[followUp] : PULL_FILES_UNKNOWN}`);
        out.push(...maybe(supervisorLine()));
      } else if (action === "release" && merged(executed)) {
        const followUpFailed = !!executed.followUp && executed.failedStep === commandText(executed.followUp);
        // fastForwarded is none when git cannot read HEAD after the merge. The merge exited 0, so HEAD is at origin/main.
        const pull =
          executed.fastForwarded === undefined
            ? "The merge to origin/main"
            : executed.fastForwarded
              ? "The fast-forward to origin/main"
              : "The merge, a no-op at origin/main,";
        out.push(
          followUpFailed
            ? `${pull} and make install happened, and the follow-up ${executed.followUp} failed. Nothing was reset or rolled back.`
            : `${pull} happened, and make install failed. Nothing was reset or rolled back.`,
        );
        out.push(...maybe(supervisorLine()));
      } else if (pulls) {
        out.push("Nothing was reset, stashed or forced.");
        if (executed.failedStep === MERGE && executed.exitCode === 124) out.push(leftChanges);
      }
      if (action === "release") out.push(NEW_RELEASE_LINE);
      out.push(block("The end of the output", executed.outputTail));
      return out;
    }
    if (lastHealth?.healthy === false) {
      out.push(lastHealth.problem!);
      if (lastHealth.runnerLogTail) out.push(block("The end of .data/runner.log", lastHealth.runnerLogTail));
    }
    if (followUp) out.push(followUpLine(followUp));
    if (action === "release") out.push(...maybe(supervisorLine()), NEW_RELEASE_LINE);
    return out;
  }

  // The line that says to run make supervisor, or null. pull: when the fast-forward of this run changed the code
  // that the supervisor loads, or when its files are not known after the merge. release: when the files since the
  // previous SHA change it, or when they are not known after the merge.
  function supervisorLine(): string | null {
    if (action === "pull") {
      if (!executed || executed.fastForwarded === false) return null;
      if (!executed.changedFiles) return PULL_SUPERVISOR_UNKNOWN;
      return changesSupervisor(executed.changedFiles) ? SUPERVISOR_LINE : null;
    }
    if (action !== "release" || !executed) return null;
    // A merge that failed after it moved HEAD, or that can have moved HEAD: the files since the previous SHA are not
    // read, so they are not known.
    if (executed.failedStep === MERGE && executed.fastForwarded !== false) return RELEASE_SUPERVISOR_UNKNOWN;
    if (!merged(executed)) return null;
    if (!executed.changedFiles) return RELEASE_SUPERVISOR_UNKNOWN;
    return changesSupervisor(executed.changedFiles) ? RELEASE_SUPERVISOR_LINE : null;
  }

  // release: the files since the previous SHA, and how they give the follow-up.
  function releaseFilesLine(e: ExecuteResult): string {
    if (!e.prevSha) return "This is the first release: there is no previous SHA, so the follow-up is up.";
    if (!e.changedFiles) return `git cannot read the files since ${e.prevSha.slice(0, 12)}, so the follow-up is up.`;
    return e.changedFiles.length
      ? `${e.changedFiles.length} files changed since the previous release at ${e.prevSha.slice(0, 12)}.`
      : `No file changed since the previous release at ${e.prevSha.slice(0, 12)}.`;
  }

  // The follow-up of a pull, with the reason: the files that it changed, or that they are not known.
  function followUpLine(followUp: OpsFollowUp): string {
    return `Follow-up: ${followUp}. ${executed && !executed.changedFiles ? PULL_FILES_UNKNOWN : FOLLOW_UP_WHY[followUp]}`;
  }

  return {
    tools: [check, execute, health, askQuestionTool(client, r.id, () => (asked = true)), finish],
    asked: () => asked,
    finished: () => finished,
    executing: async () => {
      while (executing) await executing;
    },
    installed,
    failedRelease: async () => {
      const end = await releaseEnd("failed");
      return { release: end.put, lines: end.errors.map(mask) };
    },
  };
}

// make supervisor is not an ops action: the supervisor cannot restart itself in a run. So it is a fact, not a follow-up.
const SUPERVISOR_LINE = "The pull changed the supervisor. Run `make supervisor` to load the new supervisor.";
const RELEASE_SUPERVISOR_LINE = "The files since the previous release change the supervisor. Run `make supervisor` to load the new supervisor.";
// A release names no follow-up (ADR 0023). The next release takes its follow-up from the newest done release.
const NEW_RELEASE_LINE = "After the fix, start a new release. It takes its follow-up and its PRs from the newest done release.";
const NO_SHA_FAILED = "The run ends failed, not done: a done release needs the sha of HEAD.";
const RELEASE_SUPERVISOR_UNKNOWN = "The files since the previous release are not known. Run `make supervisor` to load the new supervisor.";
const PULL_SUPERVISOR_UNKNOWN = "The files of the pull are not known. Run `make supervisor` to load the new supervisor.";
const PULL_FILES_UNKNOWN = "git cannot read the files of the fast-forward, so the follow-up is up.";

const FOLLOW_UP_WHY: Record<OpsFollowUp, string> = {
  up: "The pull changed the dependencies or the image of the stack. They take effect after up.",
  runner: "The pull changed the runner. The change and the new dependencies of the runner take effect after runner.",
};

function block(title: string, text: string): string {
  return `${title}:\n\`\`\`\n${text.replaceAll("```", "'''")}\n\`\`\``;
}

const MERGE = "git merge --ff-only origin/main";

// True when the merge of a pull or a release exited 0: no step before it or at it failed.
function merged(e: ExecuteResult): boolean {
  return e.failedStep !== "git fetch origin main" && e.failedStep !== MERGE;
}

// The line in a list, or an empty list for null.
function maybe(line: string | null): string[] {
  return line ? [line] : [];
}
