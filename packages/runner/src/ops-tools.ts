import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { type Client, type Run, type RunnerLease, type RunStackService, type UnreadableRunError } from "@watchtower/contract";
import { z } from "zod";
import { changesSupervisor, commandText, type SupervisorAction, type CheckoutFacts, type ExecuteResult, type OpsPort, pullFollowUp, serviceProblem } from "./ops.ts";
import { unreadableLine } from "./runner.ts";
import { maskStrings } from "./run-env.ts";
import { ASK_QUESTION, askQuestionTool } from "./tools.ts";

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

// The longest wait of op_health for a healthy stack after up, and for a new runner lease after runner. The wait
// starts at the first op_health call after op_execute.
export const HEALTH_WAIT_MS: Record<SupervisorAction, number> = { up: 3 * 60_000, runner: 60_000, pull: 0 };
// The time between two reads of op_health while it waits.
export const HEALTH_POLL_MS = 5_000;
// The longest wait for an answer of the api in op_health. A read that does not answer is a fact, not an error.
const PROBE_TIMEOUT_MS = 5_000;

// The message that the supervisor posts before it runs the command. A later turn of the run finds it, so the
// command runs at most once in a run, also after a restart of the supervisor. Only the whole text counts: a text
// of the agent can start with the same words.
export const executeNote = (action: SupervisorAction) => `The supervisor runs \`${commandText(action)}\`.`;

export type OpsFinish = { status: "done" | "failed"; summary: string; followUp: SupervisorAction | null };

export type OpsHealth = {
  // null for pull: the pull has no health condition.
  healthy: boolean | null;
  problem: string | null;
  services: RunStackService[] | { error: string };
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
  run: Run & { opsAction: SupervisorAction };
  ops: OpsPort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  mask?: (text: string) => string;
  healthWaitMs?: Record<SupervisorAction, number>;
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
  ops,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  mask = (text) => text,
  healthWaitMs = HEALTH_WAIT_MS,
  healthPollMs = HEALTH_POLL_MS,
  log = console.error,
}: OpsToolContext): OpsToolset {
  const action = r.opsAction;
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

  const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(maskStrings(value, mask)) }] });
  const refuse = (text: string): CallToolResult => ({ content: [{ type: "text", text: mask(text) }], isError: true });

  // The IDs of the unreadable running runs that this toolset logged: each logs once. Null for a run without an ID.
  const unreadableLogged = new Set<string | null>();

  // The running runs other than this one. A run that the contract cannot read stays in the list with the raw
  // fields that it has, so that op_execute still refuses while it runs: a newer runner can run it.
  const runningRuns = async (): Promise<RunningRun[]> => {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
    const readable = runs
      .filter((x) => x.id !== r.id && x.status === "running")
      .map((x) => ({ id: x.id, kind: x.kind, issue: x.issue, watchId: x.watchId }));
    const others = unreadable.filter((err) => err.runId !== r.id);
    for (const err of others) {
      if (unreadableLogged.has(err.runId)) continue;
      unreadableLogged.add(err.runId);
      log(`ops run ${r.id}: ${unreadableLine(err)}. The check counts it as a running run.`);
    }
    return [...readable, ...others.map(rawRunning)];
  };

  // Why the pull must not run: another branch, changed tracked files, or commits that origin/main does not have.
  // fetched false: the fetch failed, so ahead counts against an old origin/main, and no blocker comes from it.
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
    (await client.watches.messages(r.watchId)).some((m) => m.runId === r.id && m.text === executeNote(action));

  const check = tool(
    OP_CHECK,
    action === "pull"
      ? "Fetch origin main, then read the state for the pull action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the compose services and the runner pid. It changes no file."
      : `Read the state for the ${action} action: the running runs, the branch, the changed tracked files, the commits ahead of and behind origin/main, the compose services and the runner pid. It changes nothing.`,
    {},
    async () => {
      const running = await runningRuns();
      // A pull counts the commits ahead against the origin/main of now, not of the last fetch.
      const fetchError = action === "pull" ? await ops.fetch().then(() => null, (err: Error) => err.message) : null;
      const checkout = await ops.checkout().catch((err: Error) => ({ error: err.message }));
      const services = await ops.services().catch((err: Error) => ({ error: err.message }));
      const blockers =
        action === "pull"
          ? [
              ...(fetchError !== null ? [fetchReason(fetchError)] : []),
              ...("error" in checkout ? [checkoutReason(checkout.error)] : pullBlockers(checkout, fetchError === null)),
            ]
          : [];
      lastCheck = { blockers };
      return ok({
        action,
        command: commandText(action),
        runningRuns: running,
        checkout,
        services,
        runnerPid: await ops.runnerPid(),
        ...(action === "pull" ? { pullBlockers: blockers } : {}),
      });
    },
  );

  const execute = tool(
    OP_EXECUTE,
    `Run the one fixed command of the ${action} action: ${commandText(action)}. It runs once in a run. It checks the conditions of the action again, and refuses when one fails.`,
    {},
    async () => {
      // executing is set before the first await, so a concurrent call refuses too.
      if (executing) return refuse(IN_PROGRESS);
      if (executed) return refuse(ONCE);
      let done!: () => void;
      executing = new Promise((resolve) => (done = resolve));
      try {
        if (await ranBefore()) return refuse(ONCE);
        if (action === "pull") {
          const fetchError = await ops.fetch().then(() => null, (err: Error) => err.message);
          // lastCheck gets the reason too, so that the summary of op_finish has it.
          if (fetchError !== null) {
            lastCheck = { blockers: [fetchReason(fetchError)] };
            return refuse(`The pull does not run: ${fetchReason(fetchError)} Nothing ran.`);
          }
          const checkout = await ops.checkout().catch((err: Error) => err);
          if (checkout instanceof Error) {
            lastCheck = { blockers: [checkoutReason(checkout.message)] };
            return refuse(`The pull does not run: ${checkoutReason(checkout.message)} Nothing ran.`);
          }
          const blockers = pullBlockers(checkout);
          if (blockers.length) {
            lastCheck = { blockers };
            return refuse(`The pull does not run. ${blockers.join(" ")} Nothing ran.`);
          }
        } else {
          const running = await runningRuns();
          if (running.length && !(await approved())) {
            const list = running.map((x) => `${x.id ?? "a run without an ID"} (${x.kind ?? "no kind"}, ${x.issue ?? "no issue"}${x.unreadable ? ", unreadable" : ""})`).join(", ");
            return refuse(
              `${commandText(action)} does not run: these runs are running: ${list}. Ask the user with the options ${GO_ON} and ${STOP} first. Nothing ran.`,
            );
          }
          if (action === "runner") leaseBefore = (await client.runner.get()).lease;
        }
        await client.runs.addMessage(r.id, { text: executeNote(action) });
        executed = await ops.execute(action);
      } finally {
        executing = null;
        done();
      }
      const followUp = action === "pull" && (executed.exitCode === 0 || executed.fastForwarded) ? pullFollowUp(executed.changedFiles ?? []) : undefined;
      return ok({ ...executed, ...(followUp !== undefined ? { followUp } : {}) });
    },
  );

  // One read of the health. healthy is null for pull.
  async function readHealth(): Promise<OpsHealth> {
    const services = await ops.services().catch((err: Error) => ({ error: err.message }));
    const api = await probe.health({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      () => "answers" as const,
      () => "does not answer" as const,
    );
    const lease = await probe.runner.get({ timeoutMs: PROBE_TIMEOUT_MS }).then(
      (s) => s.lease,
      () => null,
    );
    const runnerPid = await ops.runnerPid();
    let problem: string | null = null;
    if (action === "up") {
      problem = Array.isArray(services)
        ? services.map(serviceProblem).find((p) => p !== null) ?? (api === "answers" ? null : "The api does not answer GET /health.")
        : `docker compose ps failed: ${services.error}`;
    } else if (action === "runner") {
      const live = lease && Date.parse(lease.expiresAt) > now() && lease.runner !== leaseBefore?.runner;
      problem = live ? null : api === "answers" ? "No new runner holds the runner lease." : "The api does not answer, so the runner lease is not known.";
    }
    return { healthy: action === "pull" ? null : problem === null, problem, services, api, lease, runnerPid };
  }

  const health = tool(
    OP_HEALTH,
    `Read the health of the compose services, of the api (GET /health) and of the runner (the runner lease). After op_execute of up it waits up to ${healthWaitMs.up / 60_000} minutes for each service to be healthy. After op_execute of runner it waits up to ${healthWaitMs.runner / 60_000} minute for a new runner lease.`,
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
      if (read.healthy === false && action === "runner") read = { ...read, runnerLogTail: await ops.runnerLogTail() };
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
      // Only a pull names a follow-up, from the files of the fast-forward. A failed pull that did not move HEAD
      // names none. After a fast-forward, a later pull is a no-op that names no follow-up, so this run names it.
      // runner and up name none: the agent does not name a follow-up.
      const followUp =
        action === "pull" && executed && (executed.exitCode === 0 || executed.fastForwarded) ? pullFollowUp(executed.changedFiles ?? []) : null;
      finished = { status, summary: mask([summary, ...facts(status, followUp)].join("\n\n")), followUp };
      return ok({ status, followUp, result: "The run ends now." });
    },
  );

  // The facts that the summary of the run always has, also when the text of the agent leaves them out.
  function facts(status: OpsFinish["status"], followUp: SupervisorAction | null): string[] {
    const out: string[] = [];
    if (status === "done") {
      if (action === "pull") {
        const n = executed?.changedFiles?.length ?? 0;
        out.push(n ? `The fast-forward changed ${n} files.` : "The checkout was at origin/main already.");
      }
      if (followUp) out.push(followUpLine(followUp));
      if (supervisorChanged()) out.push(SUPERVISOR_LINE);
      return out;
    }
    if (!executed) {
      if (action === "pull" && lastCheck?.blockers.length) out.push(`The pull did not run. ${lastCheck.blockers.join(" ")}`);
      return out;
    }
    if (executed.exitCode !== 0) {
      out.push(`\`${executed.failedStep}\` exited with ${executed.exitCode}.`);
      if (action === "pull" && executed.fastForwarded) {
        out.push("The fast-forward to origin/main happened, and make install failed. Nothing was reset. A new pull runs the install again.");
        if (followUp) out.push(`After the install succeeds, run ${followUp}. ${FOLLOW_UP_WHY[followUp]}`);
        if (supervisorChanged()) out.push(SUPERVISOR_LINE);
      } else if (action === "pull") {
        out.push("Nothing was reset, stashed or forced.");
      }
      out.push(block("The end of the output", executed.outputTail));
      return out;
    }
    if (lastHealth?.healthy === false) {
      out.push(lastHealth.problem!);
      if (lastHealth.runnerLogTail) out.push(block("The end of .data/runner.log", lastHealth.runnerLogTail));
    }
    if (followUp) out.push(followUpLine(followUp));
    return out;
  }

  // True when the fast-forward of this run changed the code that the supervisor loads.
  function supervisorChanged(): boolean {
    return action === "pull" && !!executed?.fastForwarded && changesSupervisor(executed.changedFiles ?? []);
  }

  // The follow-up of a pull, with the reason: the files that it changed.
  function followUpLine(followUp: SupervisorAction): string {
    return `Follow-up: ${followUp}. ${FOLLOW_UP_WHY[followUp]}`;
  }

  return {
    tools: [check, execute, health, askQuestionTool(client, r.id, () => (asked = true)), finish],
    asked: () => asked,
    finished: () => finished,
    executing: async () => {
      while (executing) await executing;
    },
  };
}

// make supervisor is not an ops action: the supervisor cannot restart itself in a run. So it is a fact, not a follow-up.
const SUPERVISOR_LINE = "The pull changed the supervisor. Run `make supervisor` to load the new supervisor.";

const FOLLOW_UP_WHY: Record<SupervisorAction, string> = {
  up: "The pull changed the dependencies or the image of the stack. They take effect after up.",
  runner: "The pull changed the runner. The change and the new dependencies of the runner take effect after runner.",
  pull: "",
};

function block(title: string, text: string): string {
  return `${title}:\n\`\`\`\n${text.replaceAll("```", "'''")}\n\`\`\``;
}
