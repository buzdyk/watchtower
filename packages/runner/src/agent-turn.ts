import { randomUUID } from "node:crypto";
import type { HookCallback, Options, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, type BundleVersion, type ChatBefore, type Client, type HandBack, type Run, type RunKind, samePr, STOPPED_BY_USER, type Team } from "@watchtower/contract";
import { type Bundles, NoBundleError, pluginSkill, type TurnBundle } from "./bundle.ts";
import { modelOptions, type RunnerSettings } from "./config.ts";
import { message } from "./errors.ts";
import { LINEAR_SERVER, pushGate } from "./gate.ts";
import { handoffSkills } from "./handoff/blocks.ts";
import type { GitHubPort, OpenPr } from "./github.ts";
import { HAND_BACK, SAVE_ISSUE_DOCUMENT } from "./issue-tools.ts";
import { LEASE_LAPSED } from "./lease.ts";
import type { LinearPort } from "./linear.ts";
import { type createLinearMcp, linearProxy } from "./linear-mcp.ts";
import { runServer, runToolNames, SERVER } from "./mcp-servers.ts";
import type { Notes } from "./notes.ts";
import type { createOrder } from "./order.ts";
import { retryPost } from "./post.ts";
import { checkSystemAppend, drainRequest, prNumber, skillPrompt, systemAppend } from "./prompts.ts";
import { masked, secretValues, sessionEnv } from "./run-env.ts";
import { addSubagents, assistantText, LINEAR_NOTES, linearNote, resultError, subagentOf } from "./turn-messages.ts";
import type { SamePrOfRepo } from "./same-pr.ts";
import type { WebSearch } from "./search.ts";
import type { Slots } from "./slots.ts";
import { activityLog } from "./tool-activity.ts";
import { ASK_QUESTION, DRAIN_STOP, type createToolset, type Toolset } from "./tools.ts";
import type { TeamClient } from "./team.ts";
import type { TestPrResult } from "./test-pr.ts";

// A run as the runner works on it. A handoff, merge or answer run that the runner just started has the PR that
// the start checked. A resumed run has none: the turn checks the PR of the watch again. bundle: the bundle version
// that the claim of a handoff run read for its shape and its first message: the turn loads it (ADR 0034).
export type Working = Run & { checkedPr?: string; bundle?: BundleVersion };

// The options of a turn of the agent. Names, not places, so that a new option cannot move another.
export type TurnOptions = {
  // The Agent SDK session that the turn resumes.
  resumeId?: string | null;
  // The acks of the wakeups of the turn. delivered: false when the turn ends before its agent starts, after a failed
  // PR check or bundle load. The agent then reads no chat message of the turn. True when the ack with delivered false
  // of a chat-reply wakeup failed: the API did not drop the exchange of the turn, so the end puts it back.
  onStart?: (delivered: boolean) => Promise<boolean | void>;
  // True for a chat or review turn of a run that waits, and for its restart, usage-limit or drained turn. The turn
  // leaves the run waiting, also when it fails. A turn with no error of a run that holds the draft and has no open
  // question goes on to the end of the draft: it can publish the draft, or end the run done.
  keepWaiting?: boolean;
  // True for a turn on a chat message, and for a restart, usage-limit or drained turn that completes a cut chat turn.
  // A chat turn on a run that handed back must not need a PR.
  chat?: boolean;
  // The status and the error of the run before the chat turn. Undefined when the run was not done, failed or
  // waiting, and for a turn that is not a chat turn. A review turn on a waiting run has the waiting status.
  chatBefore?: ChatBefore;
  // Runs after the agent ends the turn without an error, before the run gets its status.
  afterTurn?: () => Promise<void>;
  // Stops the beats of the run. The beats start before the turn, so a slow PR check does not stop them.
  stopBeats?: () => void;
  // The status and the error of the run before the lock of a resume turn. A stop before the turn starts puts
  // the run back to them. Undefined in the first turn of a claimed run.
  before?: { status: Run["status"]; error: string | null };
  // The message of the user at the end of the prompt of a chat-reply turn. The turn gives a /<name> of a skill of the
  // session at its start the name of the plugin, as it does for a prompt that starts with /<name>.
  message?: string;
};

// interrupted: the runner stopped before the turn ended, a Claude usage limit stopped it, or the agent stopped it for
// a drain. A runner-restarted, usage-limit or drained wakeup resumes the run.
export type Outcome = "done" | "waiting" | "interrupted" | "failed";

// How a turn ended. usageLimit: a Claude usage limit stopped the turn. resumeAt: the end of the pause, in
// milliseconds. limit: the rateLimitType of the SDK.
export type TurnEnd = {
  outcome: Outcome;
  error: string | null;
  usageLimit?: { resumeAt: number; limit: string | null };
  prUrl?: string;
  handedBack?: boolean;
  // The reason and the gap of the hand_back of the turn (Run.handBack). Only with handedBack.
  handBack?: HandBack;
  // True when stop() came before the turn started: the runner did not call onStart and query().
  stoppedBeforeStart?: boolean;
  // True when the user stopped the run (STOPPED_BY_USER). The api failed the run and locked it.
  stoppedByUser?: boolean;
  // The note of drain_stop: the agent stopped the turn at a safe point for a drain. The outcome is interrupted, and
  // the interrupt makes a drained wakeup.
  drained?: string;
  // The answer that each open question of the run gets from watchtower with the failed update (closeQuestions of
  // PATCH /runs/:id). The failed run reads no answer.
  closeQuestions?: string;
  // True when the agent did not start and the ack with delivered false of a chat-reply wakeup failed. The end of the
  // turn (waiting, done or failed, or the interrupt after a stop of the runner) carries putBack, so the API drops the
  // exchange that the change to running opened.
  // An ack that landed with a lost response dropped the exchange already: the put back then changes nothing.
  putBack?: boolean;
  // True when the abort deadline of the lease aborted the turn (LEASE_LAPSED), also when the end of the turn drops
  // the error, for example after ask_question or drain_stop, and when the lease is lapsed at the end of the turn, for
  // example after a lapse during the wait for the activity posts. Another runner can hold the run.
  leaseLapsed?: boolean;
  // True when the wait for the activity posts at the end of the turn timed out (ACTIVITY_FLUSH_MS). The end of the
  // turn (waiting, done or failed, or the interrupt) carries activityPartial: the facts of the exchange can miss
  // activity.
  activityPartial?: boolean;
};

export const STOPPED = "The runner stopped before the turn ended.";
// The longest time that the end of a turn waits for the activity posts. An API that does not answer does
// not hold the status of the run.
export const ACTIVITY_FLUSH_MS = 30_000;

// The pause at a Claude usage limit when the SDK gives no reset time, or a reset time that is less than
// USAGE_LIMIT_MIN_MS ahead.
export const USAGE_LIMIT_DELAY_MS = 15 * 60_000;
const USAGE_LIMIT_MIN_MS = 60_000;

// The start of the note of a failed turn in the messages of the watch. A turn that put text of the agent in
// the messages replied, so the note does not say that the agent could not reply.
function failedTurn(replied: boolean): string {
  return replied ? "The turn of the agent failed" : "The agent could not reply";
}

// The wakeups that start no agent turn.
export const NO_TURN = new Set<string>(["scoping-complete", "file-extraction", "send-replies", "run-stopped"]);
const BASE_TOOLS = ["Read", "Glob", "Grep"];
const DEV_TOOLS = [...BASE_TOOLS, "Edit", "Write", "Bash"];
// A handoff run starts subagents and runs the skills that the steps of its shape call (ADR 0009, ADR 0031).
// SendMessage: the main agent sends the reviewer agent of a light review the fixes for its verdicts.
const HANDOFF_TOOLS = [...DEV_TOOLS, "Agent", "SendMessage", "Skill"];
// The skills of a handoff run with no stored shape: it started with /handoff-pr before the runner picked shapes, and
// keeps them on each resume (ADR 0009, ADR 0031). The names in the lists of skills are of skills of the bundle
// (ADR 0034).
export const HANDOFF_PR_SKILLS = ["handoff-pr", "grill-pr", "grill-pr-review", "proof-pr"];
// An answer run has the tools of a handoff run, and only the skills of /wt:answer-pr (ADR 0025).
export const ANSWER_SKILLS = ["answer-pr", "grill-pr"];
// A chat reads the checkout and writes nothing to it (ADR 0019). The disallow list is a second check on the tools list.
const CHAT_TOOLS = BASE_TOOLS;
// A chat reads the web only through search_web (ADR 0030).
const CHAT_DISALLOWED = ["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"];
// A chat loads the setup of a normal Claude Code session (ADR 0011).
const CHAT_SETTINGS: NonNullable<Options["settingSources"]> = ["user", "project", "local"];

// Denies each Skill call whose skill is not on the skills list of the session. The SDK filter holds for the main
// agent only: a subagent can run a skill of the target repo. The hook also runs for each tool call of a subagent.
export function skillGate(skills: readonly string[]): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Skill") return {};
    const raw = String((input.tool_input as { skill?: unknown } | undefined)?.skill ?? "");
    // Claude Code trims the name and removes a first "/" before it finds the skill. A name with no plugin stays denied.
    const skill = raw.trim().replace(/^\//, "");
    if (skills.includes(skill)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Skill ${skill} is not a skill of this run. The skills of this run: ${skills.join(", ") || "none"}.`,
      },
    };
  };
}

// The drain request (WT-847): while a drain record names the runner, the next tool result of the main agent gets the
// request of the kind of the run in additionalContext, once per turn. A tool call of a subagent gets none: only the
// main agent calls drain_stop. A new hook for each turn.
export function drainHook(draining: () => boolean, kind: RunKind | null): HookCallback {
  let sent = false;
  return async (input) => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
    // The SDK sets agent_id only for the tool calls of a subagent.
    if (sent || input.agent_id !== undefined || !draining()) return {};
    sent = true;
    return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: drainRequest(kind) } };
  };
}

// The agent turn of a run: the toolset and the options of the SDK, the query, and the end of the turn as a TurnEnd.
// It owns the controllers of the turns, and the documents that each run created.
export function createAgentTurn({
  client,
  team,
  query,
  linear,
  github,
  queued,
  samePrOfRepo,
  root,
  prBase,
  env,
  order,
  linearRemote,
  toolset,
  checks,
  testPr,
  settings,
  search,
  bundles,
  runner,
  checkout,
  slots,
  notes,
  delivered,
  leaseLapsed,
  runnerStopped,
  draining = () => false,
  now,
  log,
}: {
  client: TeamClient;
  // The team of the runner. record_extraction takes it also when GET /runners fails.
  team: Team;
  query: (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;
  linear: LinearPort;
  github: GitHubPort;
  // The port with its pushes in the queue of the fetches, and with the check of the signal of the turn (fetch-queue.ts).
  queued: (port: GitHubPort, signal?: AbortSignal) => GitHubPort;
  // True when the open PR of a branch is the PR of the watch, by the current repo name and the number (same-pr.ts).
  samePrOfRepo: SamePrOfRepo;
  // The primary checkout.
  root: string;
  prBase: string;
  env: NodeJS.ProcessEnv;
  order: ReturnType<typeof createOrder>;
  // The connection to the Linear MCP server, or undefined without a Linear token.
  linearRemote: ReturnType<typeof createLinearMcp> | undefined;
  toolset: typeof createToolset;
  // True when the runs get record_check (ADR 0024).
  checks: boolean;
  // The test PR of the check runs (ADR 0027): found or opened, the error of the step that failed, or null when the check
  // runs only read. Each turn of a check run calls it, after releaseCheckWrites of the settings.
  testPr: () => Promise<TestPrResult | null>;
  // The runner settings of the team (ADR 0036). Each turn reads run_models and the id of the settings version.
  settings: Pick<RunnerSettings, "current" | "versionId">;
  search: WebSearch;
  // The bundle of the team of the runner: each turn loads it (ADR 0034).
  bundles: Bundles;
  // The ID of this runner process: the turn records its bundle version as the runner of the turn.
  runner: string;
  // The turns in the primary checkout and the update of the checkout (checkout-job.ts).
  checkout: { enter: (runId: string) => void; leave: (runId: string) => void; running: () => Promise<void> | undefined };
  slots: Slots;
  notes: Notes;
  // True when the turn of the wakeup started, and its ack failed (acks.ts).
  delivered: (wakeupId: string) => boolean;
  // True after the abort deadline of the lease.
  leaseLapsed: () => boolean;
  // True after stop().
  runnerStopped: () => boolean;
  // True while a drain record names this runner (claim.ts drained). The turns get the drain request and
  // drain_stop.
  draining?: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  const controllers = new Set<AbortController>();
  // Run ID to the documents that save_issue_document created in the run. Each turn gets a new toolset, so the set
  // lives here: a save with the id in a later turn, after a record that failed, still records "created". The end
  // of the run, done or failed, clears its entry. A restart of the runner loses the sets.
  const createdDocuments = new Map<string, Set<string>>();

  // The documents that save_issue_document created in the run.
  function createdOf(runId: string): Set<string> {
    let set = createdDocuments.get(runId);
    if (!set) createdDocuments.set(runId, (set = new Set()));
    return set;
  }

  // The issue tools need a dev, a handoff, a merge or an answer run with a branch and a worktree. The PR of
  // a dev run goes into the base of the run: the branch of its blocker for a stacked run, else prBase. When
  // origin does not have that branch at open_pr, the PR goes into prBase.
  function workFor(r: Run, signal: AbortSignal): Parameters<typeof toolset>[0]["work"] {
    if (r.kind !== "dev" && r.kind !== "handoff" && r.kind !== "merge" && r.kind !== "answer") return undefined;
    if (!r.branch || !r.worktree) return undefined;
    return {
      // A run with a branch is a run of a watch.
      run: { id: r.id, watchId: r.watchId!, branch: r.branch, worktree: r.worktree, createdAt: r.createdAt, runner },
      linear,
      github: queued(github, signal),
      base: () => prBaseOf(r),
      samePrOfRepo,
      created: createdOf(r.id),
    };
  }

  // The teams of record_extraction: each team with a runner report (GET /runners, ADR 0033), and the team of this
  // runner, also when the list fails.
  async function runnerTeams(runId: string): Promise<Team[]> {
    const listed = await client.runner.list().then(
      (runners) => runners.map((r) => r.team),
      (err) => {
        log(`run ${runId}: the runner cannot list the runners, so record_extraction takes only ${team}: ${err}`);
        return [];
      },
    );
    return [...new Set([...listed, team])].sort();
  }

  // The base of the PR of a run: the base of a dev run when origin has that branch, else prBase.
  async function prBaseOf(r: Run): Promise<string> {
    return (r.kind === "dev" ? await order.onOrigin(r.base) : null) ?? prBase;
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
      before,
      message: userMessage,
    }: TurnOptions = {},
  ): Promise<TurnEnd> {
    const scoping = r.kind === "scoping";
    // A chat turn on a failed dev run that opens no PR, does not hand back and saves no document leaves
    // the run failed, with its earlier error.
    const failed = chatBefore?.status === "failed" ? { error: chatBefore.error } : undefined;
    // A chat: the setup of a normal Claude Code session, with no push gate (ADR 0011).
    const chatRun = r.kind === "chat";
    // A check run reads the checkout and the live api, as a chat reads the checkout, with the Linear read tools of
    // the proxy (ADR 0024).
    const checkRun = r.kind === "check";
    // One value for the whole turn: the tools and the prompt name the same PR. A failed setup gives the prompt its error,
    // and no test tools.
    const testSetup = checkRun ? await testPr() : null;
    const test = testSetup && "pr" in testSetup ? testSetup : null;
    // One settings version for the whole turn: the model and the effort of the kind of the run (run_models), for the
    // query and for the search session. The turn records the id with its bundle version.
    const settingsVersionId = settings.versionId();
    const models = modelOptions(settings.current().runModels, r.kind);
    // A merge run works on its PR as a handoff run does, with only push_branch (ADR 0013). An answer run works on
    // its PR with save_replies, and pushes nothing (ADR 0025).
    const onPr = r.kind === "handoff" || r.kind === "merge" || r.kind === "answer";
    // stop() aborts the controllers, and its flag aborts a resume turn that begins later. A first turn after
    // stop() runs, and stop() waits for it. runPr gives a first turn the PR of its start at once. After the
    // abort deadline of the lease, each turn that begins is aborted, also a first turn.
    const abortController = new AbortController();
    controllers.add(abortController);
    if (leaseLapsed()) abortController.abort(LEASE_LAPSED);
    else if (runnerStopped() && before) abortController.abort();
    // The stop of the run by the user aborts the turn with STOPPED_BY_USER, also when it came before the turn.
    const userStop = slots.stopSignal(r.id);
    const stopTurn = () => abortController.abort(STOPPED_BY_USER);
    if (userStop?.aborted) stopTurn();
    else userStop?.addEventListener("abort", stopTurn, { once: true });
    // True when the user stopped the run: in the turn, or after the query ended. The end of the turn then writes
    // nothing to the run and does not move its issue: the api failed the run.
    const stoppedByUser = () => abortController.signal.reason === STOPPED_BY_USER || userStop?.reason === STOPPED_BY_USER;
    // A note of the runner at the end of the turn. A run that the user stopped gets none.
    const endMessage = async (text: string) => {
      if (stoppedByUser()) return;
      await retryPost((o) => client.runs.addMessage(r.id, { text, note: true }, o)).catch((err) => log(`message ${r.id}: ${err}`));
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
    const stopAfterDrain: HookCallback = async () =>
      tools.drained() !== null ? { continue: false, stopReason: "Stopped for a drain of the runner." } : {};
    // The kind of a run from before the kinds: a dev run has a branch.
    const drainRequest = { hooks: [drainHook(draining, r.kind ?? (r.branch ? "dev" : "scoping"))] };

    // Before the toolset. Without the proxy, the agent runs without Linear: no server, no allow rule and no prompt
    // lines.
    // A chat uses the linear server of .mcp.json, with LINEAR_TOKEN of the devcontainer, not the proxy.
    const linearServer = linearRemote && !chatRun
      ? await linearProxy(linearRemote, (text) => masked(text, env)).catch((err) => {
          log(`Linear MCP for run ${r.id}: ${err}. The agent runs without Linear.`);
          return undefined;
        })
      : undefined;
    const withLinear = linearServer !== undefined;
    const drafting = scoping && r.issue !== null && (await holdsDraft(r.issue, r.id));
    const teams = await runnerTeams(r.id);
    // The hooks record the tool calls, the ends of the turns and the subagents of the run. They also run for
    // each tool call of a subagent. The log also posts the usage of each query of the turn and of its searches.
    const activity = activityLog({ client, runId: r.id, mask: (text) => masked(text, env), log });
    const tools = toolset({
      client,
      runId: r.id,
      // A tool makes no call after the abort of the turn: a stop by the user, a lapsed lease or a stop of the runner.
      signal: abortController.signal,
      draining,
      log,
      chatId: r.chatId,
      issue: r.issue,
      readsLinear: withLinear || chatRun,
      linear,
      work: workFor(r, abortController.signal),
      ...(handoff ? { handoff: { prUrl: handoff.prUrl, merge: handoff.merge, answer: handoff.answer } } : {}),
      secrets: secretValues(env),
      mask: (text) => masked(text, env),
      kind: r.kind,
      checks,
      teams,
      // Only a check run gets the test tools (ADR 0027). The runner posts with its own token, in the primary checkout.
      ...(test ? { test: { ...test, github, cwd: root } } : {}),
      // fix_extraction reads the PR of the watch on GitHub before it marks an extraction fixed (WT-595).
      ...(r.watchId ? { prCheck: { watchId: r.watchId, github, cwd: root } } : {}),
      // Only a scoping run that holds the draft of its issue gets the draft tools. Each query call is a new turn.
      ...(drafting ? { scoping: { turn: randomUUID() } } : {}),
      // A scoping run and a chat search the web through a search session (ADR 0030).
      ...(scoping || chatRun ? { search: (question: string, signal?: AbortSignal) => search.ask({ id: r.id, watchId: r.watchId, chatId: r.chatId, ...models }, question, signal, (usage, sessionId) => activity.usage("search", usage, sessionId)) } : {}),
    });

    let sdkSessionId = r.sdkSessionId;
    let error: string | null = null;
    // True when the agent did not start: the run on a PR has no PR to work on.
    let notStarted = false;
    // True when the messages of the watch have text of the agent from this turn. Text of a subagent does not count.
    let replied = false;
    // A turn in the primary checkout waits for an update that runs, and no update starts during the turn.
    const inCheckout = cwd === root;
    if (inCheckout) checkout.enter(r.id);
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
    // True from the call of query(), or of onStart after a failed PR check or bundle load: the wakeups of the turn
    // have their acks. A stop before it is a stop before the turn started.
    let started = false;
    // The answer to the open questions of the run when the PR check refused the turn (prRefusal).
    let refusedPr: string | undefined;
    // True when the give-back ack of a chat-reply wakeup of a refused turn failed (TurnEnd.putBack).
    let putBack = false;
    // True from the call of query(). A turn with no query gets no stop activity.
    let queried = false;
    // The plugin directory of the turn. The end of the turn removes it.
    let bundle: TurnBundle | undefined;
    try {
      const update = inCheckout ? checkout.running() : undefined;
      if (update) await update;
      if (pr && "error" in pr) {
        if (abortController.signal.aborted) throw new Error(STOPPED);
        // The agent does not start. The ack ends the wakeup, so the run does not resume again. No agent read a chat
        // message of the turn.
        started = true;
        putBack = (await onStart?.(false)) === true;
        refusedPr = masked(prRefusal(pr), env);
        throw new TurnError(pr.error);
      }
      // The instructions of the turn (ADR 0034). With no bundle the agent does not start: no fallback to the checkout.
      // A handoff run lists the skills of its shape, a run with no shape those of /wt:handoff-pr, an answer run those
      // of /wt:answer-pr, each other run all skills.
      // The skills of a shape are in the table of the version that the turn loads: the claim's version, or on a resume
      // the version that the run recorded (ADR 0031).
      let runSkills: readonly string[];
      try {
        const pinned = r.bundle ?? (r.kind === "handoff" && r.handoffShape && r.bundleVersion ? await bundles.version(r.bundleVersion) : undefined);
        bundle = await bundles.load(r.id, pinned);
        const { versionId, number } = bundle;
        const listed =
          r.kind === "handoff" ? (r.handoffShape ? handoffSkills(r.handoffShape, bundle.handoff) : HANDOFF_PR_SKILLS) : r.kind === "answer" ? ANSWER_SKILLS : null;
        runSkills = listed ?? bundle.skills;
        // A version with no skill of the list cannot run the steps of the run.
        const missing = runSkills.find((name) => !bundle!.skills.includes(name));
        if (missing) throw new NoBundleError(`No instruction bundle for team ${bundles.team}: version ${number} has no skill ${missing}.`);
        // A stop during the load: the turn does not record the version and does not start.
        if (abortController.signal.aborted) throw new Error(STOPPED);
        await retryPost((o) => client.runs.setBundle(r.id, { bundleVersionId: versionId, settingsVersionId, runner }, o));
      } catch (err) {
        if (abortController.signal.aborted) throw new Error(STOPPED);
        started = true;
        putBack = (await onStart?.(false)) === true;
        throw new TurnError(err instanceof NoBundleError ? err.message : `The runner could not record the bundle version and the settings version of the turn: ${message(err)}`);
      }
      // The skills of the session, by their names in the plugin. The skill gate denies the other skills, also in a
      // subagent.
      const skills = runSkills.map(pluginSkill);
      // The skills and the commands of the target repo are off: a prompt /<name> of one of them does not run it.
      const repoSkills = await bundles.repoSkills(cwd);
      const plugin = {
        plugins: [{ type: "local" as const, path: bundle.dir }],
        skills,
        settings: { skillOverrides: Object.fromEntries(repoSkills.map((name) => [name, "off" as const])) },
      };
      const gateSkills = { matcher: "Skill", hooks: [activity.gate(skillGate(skills))] };
      // A handoff, a merge and an answer run write to their worktree as a dev run does.
      const implementing = r.kind === "dev" || onPr;
      const writeTools = r.kind === "handoff" || r.kind === "answer" ? HANDOFF_TOOLS : DEV_TOOLS;
      const options: Options = chatRun
        ? {
            cwd,
            abortController,
            env: sessionEnv(env, r.kind, r.id),
            ...models,
            // The user, project and local settings: AGENTS.md, the skills, the hooks, the deny rules and
            // the MCP servers of .mcp.json. The runner adds only its own server.
            settingSources: CHAT_SETTINGS,
            ...plugin,
            mcpServers: { [SERVER]: runServer(tools.tools) },
            // No strictMcpConfig: a chat also loads the MCP servers of the settings, of plugins and of the claude.ai
            // connectors, because a person leads it (ADR 0019).
            tools: CHAT_TOOLS,
            disallowedTools: CHAT_DISALLOWED,
            allowedTools: runToolNames(tools.tools),
            // No terminal is there to answer a permission prompt.
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: systemAppend(true, false, undefined, true, true, true, bundle.dir),
            },
            // The activity hooks, the skill gate, the drain request and the stop after ask_question and drain_stop. No
            // push gate. The hooks of the settings run too.
            hooks: {
              ...activity.hooks,
              PreToolUse: [gateSkills],
              PostToolUse: [
                { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfterQuestion] },
                { matcher: `mcp__${SERVER}__${DRAIN_STOP}`, hooks: [stopAfterDrain] },
                drainRequest,
                ...activity.hooks.PostToolUse,
              ],
              PostToolUseFailure: [...activity.hooks.PostToolUseFailure, drainRequest],
            },
            ...(resumeId ? { resume: resumeId } : {}),
          }
        : {
            cwd,
            abortController,
            env: sessionEnv(env, r.kind, r.id),
            ...models,
            mcpServers: {
              [SERVER]: runServer(tools.tools),
              ...(linearServer ? { [LINEAR_SERVER]: linearServer } : {}),
            },
            // Only the servers above. A Linear server from a user or project config would skip the read-only rule.
            strictMcpConfig: true,
            // The proxy gives only the Linear read tools. The push gate also denies every Linear tool that does not read.
            allowedTools: [
              ...(implementing ? writeTools : BASE_TOOLS),
              ...runToolNames(tools.tools),
              ...(withLinear ? [`mcp__${LINEAR_SERVER}`] : []),
            ],
            ...(implementing
              ? {
                  tools: writeTools,
                  permissionMode: "bypassPermissions",
                  allowDangerouslySkipPermissions: true,
                }
              : {}),
            // The plugin of the bundle and the skills of the session. The SDK limits the skills of the main agent,
            // and the skill gate limits them in each subagent. No agents option: its skills field preloads the
            // skills into each subagent, and does not limit them.
            ...plugin,
            // A scoping agent reads the repo and writes only to Watch Tower. A check run too, and the disallow list is a
            // second check, as in a chat.
            ...(scoping ? { tools: BASE_TOOLS } : {}),
            ...(checkRun ? { tools: BASE_TOOLS, disallowedTools: CHAT_DISALLOWED } : {}),
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: checkRun
                ? checkSystemAppend(withLinear, test ? test.pr : testSetup && "error" in testSetup ? testSetup : null, bundle.dir)
                : systemAppend(
                    withLinear,
                    r.issue !== null,
                    handoff && { pr: handoff.pr, merge: handoff.merge, answer: handoff.answer, shape: r.handoffShape },
                    false,
                    checks,
                    scoping,
                    bundle.dir,
                    implementing,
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
                        bundle: bundle.dir,
                      }),
                    ),
                  ],
                },
                gateSkills,
              ],
              // Only a toolset with hand_back gets its hook. A merge and an answer run have no hand_back.
              PostToolUse: [
                { matcher: `mcp__${SERVER}__${ASK_QUESTION}`, hooks: [stopAfterQuestion] },
                ...(tools.tools.some((t) => t.name === HAND_BACK)
                  ? [{ matcher: `mcp__${SERVER}__${HAND_BACK}`, hooks: [stopAfterHandBack] }]
                  : []),
                { matcher: `mcp__${SERVER}__${DRAIN_STOP}`, hooks: [stopAfterDrain] },
                drainRequest,
                ...activity.hooks.PostToolUse,
              ],
              PostToolUseFailure: [...activity.hooks.PostToolUseFailure, drainRequest],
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
      // A chat message /<name> of a skill of the session runs /wt:<name>: the first message of a chat, and the message
      // of the user at the end of the prompt of a chat-reply turn.
      const head = userMessage !== undefined && prompt.endsWith(userMessage) ? prompt.slice(0, prompt.length - userMessage.length) : prompt;
      const sent = head === prompt ? skillPrompt(prompt, runSkills) : `${head}${skillPrompt(userMessage!, runSkills)}`;
      const messages = query({ prompt: sent, options });
      queried = true;
      await onStart?.(true);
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
            if (note) await notes.noteOnce(r.id, r, note, LINEAR_NOTES);
          }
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
          // A result with success or with an error: the tokens of the query are spent.
          activity.usage("turn", message.modelUsage, message.session_id);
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
      checkout.leave(r.id);
      // The turn ended: done, failed, waiting, interrupted or stopped.
      await bundle?.remove();
    }
    // The SDK fires no Stop or StopFailure hook for a turn that a PostToolUse hook ends with continue: false
    // (stopAfterQuestion, stopAfterHandBack, stopAfterDrain), for an aborted query, or for a query that throws, so the
    // runner posts the stop of a turn whose query started. stop() posts nothing when the last activity of the run is a
    // stop of the agent.
    if (queried) activity.stop();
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
    // Each end of the turn says when the lease lapse aborted it, or when the lease is lapsed at the end. The controller
    // of the turn left controllers before the wait for the activity posts, so a lapse during that wait does not abort
    // it. The lease stays lapsed until the next held renew, and a turn that begins during a lapse gets the abort at
    // once: a lapse at the end thus came in this turn.
    const end = (ended: TurnEnd): TurnEnd => ({
      ...ended,
      ...(abortController.signal.reason === LEASE_LAPSED || leaseLapsed() ? { leaseLapsed: true } : {}),
      ...(putBack ? { putBack: true } : {}),
      ...(flushed ? {} : { activityPartial: true }),
    });
    // The user stopped the run: the api failed it. The end of the turn writes nothing to it.
    if (stoppedByUser()) return end({ outcome: "failed", error: STOPPED_BY_USER, stoppedByUser: true });
    if (error === null && !stopped) await afterTurn?.();
    if (stopped && !started) return end({ outcome: "interrupted", error, stoppedBeforeStart: true });

    // A stop after the question is a normal pause: run() sets the run waiting.
    if (tools.asked()) return end({ outcome: "waiting", error: null });
    // The agent stopped at a safe point for a drain, also when the stop of the runner came after the call. The note
    // goes to the messages, and the interrupt makes a drained wakeup: the run resumes with the note. A hand back in
    // the same turn wins: the run ends, as after a hand back with no drain.
    const drainNote = tools.drained();
    if (drainNote !== null && !tools.handedBack()) {
      await endMessage(masked(`The agent stopped at a safe point for a drain of the runner. Note: ${drainNote}`, env));
      return end({ outcome: "interrupted", error: null, drained: drainNote });
    }
    // A hand back ends the run, also when the stop comes before the turn ends.
    if (stopped && !tools.handedBack()) return end({ outcome: "interrupted", error });
    // A Claude usage limit stopped the turn. The run is interrupted, also in a chat turn on a waiting run, and
    // resumes after the reset. A query that goes on after a rejected event (for example on overage) and ends
    // with no error is a normal turn.
    if (error && (rejected || rateLimited) && !tools.handedBack()) {
      const resumeAt = resumeTime(rejected?.resetsAt);
      const limit = rejected?.rateLimitType ?? null;
      const text = `The turn stopped at a Claude usage limit: ${error.replace(/\.+$/, "")}. The run resumes at ${new Date(resumeAt).toISOString()}.`;
      return end({ outcome: "interrupted", error: text, usageLimit: { resumeAt, limit } });
    }
    // The run waits again, also after a failed chat turn: for the answer to its question, for the turn of an
    // answer, or for the publish of its draft. A hand back ends the run. A turn with no error of the run that holds
    // the draft and has no open question goes on to the end of the draft below, whatever woke it: a chat message, or
    // the restart, usage-limit or drained turn of a cut chat turn. A run with an open question waits for its answer.
    if (keepWaiting && !tools.handedBack() && (error || !drafting || (await asking(r.id)))) {
      if (error) {
        log(`turn of run ${r.id}: ${error}. The run waits again.`);
        // The user sees in the messages that the turn failed, and what the run waits for. A run can wait
        // with no question open: for the turn of an answer, or for the publish of the draft of a scoping run
        // on an issue. For example, the user answered while the run was interrupted, and the restart turn
        // failed.
        const wait = (await asking(r.id))
          ? " It still waits for your answer."
          : scoping && r.issue
            ? await draftWait(r.issue, r.id)
            : await answerWait(r.id);
        await endMessage(masked(`${failedTurn(replied)}: ${error.replace(/\.+$/, "")}.${wait}`, env));
      }
      return end({ outcome: "waiting", error: null });
    }
    // A chat message to a done or failed handoff run whose PR merged or closed. The run keeps its status,
    // a failed run keeps its earlier error, and a message tells the user that the agent did not reply.
    if (chat && notStarted && (chatBefore?.status === "done" || failed) && error) {
      await endMessage(masked(`The agent could not reply: ${error.replace(/\.+$/, "")}.`, env));
      if (failed) return end({ outcome: "failed", error: failed.error });
      return end({ outcome: "done", error: null });
    }
    // The chat turn did not fix the failed run: it opened no PR, did not hand back and saved no document. A failed
    // open_pr call gives its own error below. A save that Linear refused or that the api did not record does not
    // count. A document of the turn ends the run as at the end of a first turn: missingPr decides (ADR 0028). A
    // document counts only for a run with no PR: a PR of the run needs the open_pr call that pushes the branch, so a
    // document does not clear its earlier error. A chat turn does not fix a failed handoff or merge run. It fixes a
    // failed answer run when its last save_replies call saved the round.
    const saved = tools.replies();
    let documented =
      r.kind === "dev" && failed !== undefined && tools.documented() && !tools.handedBack() && tools.pr() === null;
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
      (r.kind === "dev" && (tools.handedBack() || tools.pr() !== null || documented)) ||
      (r.kind === "handoff" && tools.handedBack()) ||
      (r.kind === "answer" && saved !== null && "roundId" in saved);
    // An answer run whose last save_replies call failed has no round of its last replies. A later call that saves
    // clears the error.
    const unsaved = r.kind === "answer" && saved && "error" in saved ? `The last save_replies call failed: ${saved.error}` : null;
    if (!error && unsaved) error = unsaved;
    // The new error goes to the log and to the messages, so the user sees that the turn failed. A failed
    // save_replies call gives the run its new error.
    if (failed && (r.kind === "dev" || onPr) && !fixed) {
      const kept = error !== null && error === unsaved ? error : failed.error;
      if (error) {
        const said = error.replace(/\.+$/, "");
        log(`turn of run ${r.id}: ${said}. The run stays failed${kept === error ? "" : " with its earlier error"}.`);
        await endMessage(masked(`${failedTurn(replied)}: ${said}.`, env));
      }
      return end({ outcome: "failed", error: kept });
    }
    // A dev run ends with a PR, a document or a hand back. An earlier turn can have opened the PR. A chat
    // turn that fixes a failed run with a document gets the checks of a first turn.
    if (!error && r.kind === "dev" && !tools.handedBack()) error = await missingPr(r, tools, cwd, chat && !documented, stoppedByUser);
    if (error && !tools.handedBack()) {
      // A chat turn on a failed run that ends with a new error: the user sees the new error in the messages. For example,
      // the turn saved a document and its branch has work, or its open_pr call failed.
      if (failed && (r.kind === "dev" || onPr)) {
        const said = error.replace(/\.+$/, "");
        log(`turn of run ${r.id}: ${said}. The run stays failed.`);
        await endMessage(masked(`${failedTurn(replied)}: ${said}.`, env));
      }
      // A run that the PR check fails answers its open questions in the same write. Else they block Mark done.
      return end({ outcome: "failed", error, ...(refusedPr !== undefined ? { closeQuestions: refusedPr } : {}) });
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
        return end({ outcome: "waiting", error: null });
      }
    }
    // The PR that open_pr gave in the turn, and the hand back of the turn, for the handoff run after a dev run.
    // A call that failed after the push gives no PR here: the handoff reads the PR of the run from the watch.
    const opened = tools.pr();
    const prUrl = opened && "url" in opened ? { prUrl: opened.url } : {};
    const handBack = tools.handBack();
    return end({ outcome: "done", error: null, handedBack: tools.handedBack(), ...(handBack ? { handBack } : {}), ...prUrl });
  }

  // True when the run has an open question. A failed read gives true: the run waits.
  async function asking(runId: string): Promise<boolean> {
    return client.questions.list({ runId, status: "open" }).then((q) => q.length > 0, () => true);
  }

  // The sentence in the messages after a failed chat turn of a scoping run with no open question. The sentence
  // of answerWait comes first: the publish waits for the turn of the answer. A draft that is complete, out of
  // date or that publishes does not wait for Scoping complete: the web shows no Scoping complete. When the
  // read of the draft fails, the sentence is empty.
  async function draftWait(issue: string, runId: string): Promise<string> {
    const answered = await answerWait(runId);
    if (answered) return answered;
    const draft = await client.drafts.get(issue).catch((err) => {
      log(`read draft ${issue}: ${err}`);
      return null;
    });
    return draft && !draft.completedAt && !draft.outdated && !draft.publishing ? " The draft waits for Scoping complete." : "";
  }

  // The sentence in the messages after a failed chat turn of a waiting run with no open question: an answer
  // whose wakeup is pending resumes the run next. Else the sentence is empty. When the read of the wakeups
  // fails, the sentence is empty. A delivered answer gets no turn.
  async function answerWait(runId: string): Promise<string> {
    const answered = await client.wakeups.pending().then(
      (pending) => pending.some((w) => w.runId === runId && w.reason === "question-answered" && !delivered(w.id)),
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
  async function autoPublish(issue: string, runId: string): Promise<void> {
    try {
      const pending = await client.wakeups.pending();
      // A delivered wakeup gets no turn.
      if (pending.some((w) => w.runId === runId && !NO_TURN.has(w.reason) && !delivered(w.id))) return;
      await client.drafts.complete(issue);
    } catch (err) {
      log(`auto-publish ${issue}: ${err}`);
    }
  }

  // True when the run holds the draft of the issue. A failed load other than a 404 gives true: the
  // draft tools then tell the error to the agent.
  async function holdsDraft(issue: string, runId: string): Promise<boolean> {
    return client.drafts.get(issue).then(
      (draft) => draft.runId === runId,
      (err: unknown) => !(err instanceof ApiRequestError && err.status === 404),
    );
  }

  // The open PR of the branch, when it is the PR of the watch. A watch with no PR takes the open PR of the
  // branch, for example a PR that a user opened. Throws when the branch has no open PR, or another one.
  // The watch takes the time that the PR opened on GitHub, not the time of the run.
  // After a rename or a move of the repo, gh gives the PR a new URL. The run works on that URL, and the watch
  // keeps its URL and the time of the open: GitHub redirects the old URL. A failed read of the repo name throws.
  // kind: the kind of the run, for the error of a PR that merged or closed.
  // The write to a watch with no PR sends expectedPrUrl: null. A PR that another writer set after the read stays, and
  // samePrOfRepo checks that PR.
  async function watchPr(watchId: string, cwd: string, branch: string, kind: RunKind): Promise<OpenPr> {
    const open = await github.findOpenPr({ cwd, branch });
    if (!open) throw await noOpenPr(watchId, cwd, branch, kind);
    let { prUrl } = await client.watches.get(watchId);
    if (!prUrl) {
      ({ prUrl } = await client.watches.setPr(watchId, { prUrl: open.url, openedAt: open.createdAt, expectedPrUrl: null }));
      if (!prUrl) throw new Error(`The watch did not take the open PR ${open.url} of ${branch}.`);
    }
    if (!(await samePrOfRepo(open.url, prUrl))) throw new Error(`The open PR of ${branch} changed from ${prUrl} to ${open.url}.`);
    return open;
  }

  // The error of a branch with no open PR. When the PR of the watch merged or closed, the error names the PR and its state
  // (WT-970). With no PR of the watch, an OPEN state, or a failed read of the watch or of the state, it names the branch.
  // A failed read logs one line.
  async function noOpenPr(watchId: string, cwd: string, branch: string, kind: RunKind): Promise<NoOpenPrError> {
    const fallback = `${branch} has no open PR.`;
    let prUrl: string | null;
    try {
      prUrl = (await client.watches.get(watchId)).prUrl;
    } catch (err) {
      log(`watch ${watchId}: ${fallback} The read of the watch failed: ${masked(message(err), env)}`);
      return new NoOpenPrError(fallback, null, null);
    }
    if (!prUrl) return new NoOpenPrError(fallback, null, null);
    try {
      const { state } = await github.prState({ cwd, url: prUrl });
      if (state === "MERGED" || state === "CLOSED") {
        const closed = state === "MERGED" ? "merged" : "closed";
        return new NoOpenPrError(`${prUrl} is ${closed}. A ${kind} run needs an open PR.`, prUrl, closed);
      }
    } catch (err) {
      log(`watch ${watchId}: ${fallback} The read of the state of ${prUrl} failed: ${masked(message(err), env)}`);
    }
    return new NoOpenPrError(fallback, prUrl, null);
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
  // closed: the PR of the watch when the branch has no open PR, else null. A failed read of the watch gives null.
  // state: merged or closed when the read of the state of that PR gave it, else null.
  async function runPr(
    r: Working,
    cwd: string,
  ): Promise<{ url: string } | { error: string; closed: string | null; state: "merged" | "closed" | null }> {
    if (r.checkedPr) return { url: r.checkedPr };
    if (!r.branch) return { error: `A ${r.kind} run has no branch.`, closed: null, state: null };
    try {
      const open = await watchPr(r.watchId!, cwd, r.branch, r.kind!);
      const error = r.kind === "merge" ? mergeBaseError(open) : null;
      return error ? { error, closed: null, state: null } : { url: open.url };
    } catch (err) {
      return err instanceof NoOpenPrError
        ? { error: message(err), closed: err.prUrl, state: err.state }
        : { error: message(err), closed: null, state: null };
    }
  }

  // The answer to the open questions of a run that the PR check fails: it names the PR of the run, and its state when the
  // runner read it. With no PR of the watch, the error of the check names what failed.
  function prRefusal({ error, closed, state }: { error: string; closed: string | null; state: "merged" | "closed" | null }): string {
    const why = closed ? `${closed} is ${state ?? "no longer open"}.` : /[.!?]$/.test(error) ? error : `${error}.`;
    return `The run failed: ${why} No run reads this answer.`;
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

  // The end of a pause: the reset time of the SDK in epoch seconds, or USAGE_LIMIT_DELAY_MS from now when the
  // SDK gives none, or one that is less than USAGE_LIMIT_MIN_MS ahead.
  function resumeTime(resetsAt: number | undefined): number {
    const at = now();
    const reset = resetsAt === undefined ? NaN : resetsAt * 1000;
    return reset - at >= USAGE_LIMIT_MIN_MS ? reset : at + USAGE_LIMIT_DELAY_MS;
  }

  return {
    turn,
    watchPr,
    mergeBaseError,
    // Forgets the documents that the run created.
    dropDocuments: (runId: string) => void createdDocuments.delete(runId),
    // Aborts each turn in progress with the reason.
    abortAll(reason?: unknown): void {
      for (const controller of controllers) controller.abort(reason);
    },
  };
}

// The reason that a turn ends before its agent starts. Its message is the error of the run.
class TurnError extends Error {}

// The branch of a run has no open PR: the PR of the run merged or closed, or the branch never had one. prUrl: the PR of
// the watch, when the runner read it. state: merged or closed, when the runner read it.
class NoOpenPrError extends Error {
  constructor(
    msg: string,
    readonly prUrl: string | null,
    readonly state: "merged" | "closed" | null,
  ) {
    super(msg);
  }
}
