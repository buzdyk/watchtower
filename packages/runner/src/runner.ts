import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LEASE_TTL_MS, type Client, type Team } from "@watchtower/contract";
import { abortable, sleep } from "./abort.ts";
import { createAcks, STOP_JOBS_TIMEOUT_MS, STOP_RELEASE_TIMEOUT_MS } from "./acks.ts";
import { createAgentTurn } from "./agent-turn.ts";
import { type BundleFs, createBundles } from "./bundle.ts";
import { createLease, LEASE_LAPSED, LEASE_RENEW_MS, LEASE_TIMEOUT_MS } from "./lease.ts";
import type { CheckoutPort } from "./checkout.ts";
import { createCheckoutJob } from "./checkout-job.ts";
import { fixedSettings, type RunnerSettings, SETTINGS_TOPIC } from "./config.ts";
import { createClaim } from "./claim.ts";
import type { DiskPort } from "./disk.ts";
import { createDiskJob } from "./disk-job.ts";
import { createFetchQueue } from "./fetch-queue.ts";
import type { ChangeStream } from "./events.ts";
import type { GitHubPort } from "./github.ts";
import { createBranchFiles } from "./branch-files.ts";
import { teamHandoffShape } from "./handoff-shape.ts";
import { createHints } from "./hints.ts";
import { createTitles } from "./title.ts";
import type { JevPort } from "./jev.ts";
import { type LinearPort, ofTeam } from "./linear.ts";
import { createLinearMcp } from "./linear-mcp.ts";
import { createNotes } from "./notes.ts";
import { createPoll } from "./poll.ts";
import { createPrFlow } from "./pr-flow.ts";
import { createProcessPort, type ProcessPort } from "./processes.ts";
import { branchFilesOf, createOrder } from "./order.ts";
import type { RunnerIdentity } from "./identity.ts";
import type { RunnerRepos } from "./repos.ts";
import { createRunWorktree } from "./run-worktree.ts";
import { masked } from "./run-env.ts";
import { createSamePrOfRepo } from "./same-pr.ts";
import { createSyncJob } from "./sync-job.ts";
import { createWebSearch, type WebSearch } from "./search.ts";
import { createToolset } from "./tools.ts";
import type { StackReportPort } from "./stack-report.ts";
import type { StackSweepPort } from "./stacks.ts";
import { createSlots } from "./slots.ts";
import { createStacksJob } from "./stacks-job.ts";
import { createTestPr } from "./test-pr.ts";
import { isChecksTeam, teamClient } from "./team.ts";
import { createTurns } from "./turns.ts";
import { createWakeupActions } from "./wakeup-actions.ts";
import type { WorktreePort } from "./worktree.ts";
import { waited } from "./waited.ts";

export { LEASE_LAPSED, LEASE_RENEW_MS } from "./lease.ts";
export { STOP_ACK_TIMEOUT_MS, STOP_JOBS_TIMEOUT_MS, STOP_RELEASE_TIMEOUT_MS } from "./acks.ts";
export { ACTIVITY_FLUSH_MS, type Outcome, USAGE_LIMIT_DELAY_MS } from "./agent-turn.ts";
export { linearNote } from "./turn-messages.ts";
export { type StartInput } from "./turns.ts";
export { filingStatus } from "./wakeup-actions.ts";

export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export type RunnerDeps = {
  client: Client;
  // The Watch Tower team of the runner (ADR 0033), from teamFromEnv. The runner claims, syncs, hints and runs the PR flow
  // only for this team, and sends it on each route that keeps one state for each team (teamClient). Only the WT
  // runner records release checks, starts check runs and runs the publish check. Each turn loads the bundle of this
  // team (ADR 0034).
  team: Team;
  query: QueryFn;
  linear: LinearPort;
  github: GitHubPort;
  worktrees: WorktreePort;
  // The branch that dev PRs go into.
  prBase?: string;
  // The runner env. Agents get it without the secrets.
  env?: NodeJS.ProcessEnv;
  // Gives each agent the read tools of the Linear MCP server, through a proxy in the runner.
  // The token stays in the runner process. An agent gets neither the token nor the remote server.
  linearToken?: string;
  linearMcp?: typeof createLinearMcp;
  // The GitHub repo of WATCHTOWER_REPO. The runner report sends it, and the merged-PR poll of the WT runner drops the
  // waiting checks of a PR in another repo. Without it, the report has no repo and the poll drops no check of another
  // repo.
  repos?: RunnerRepos;
  // The host and the code version of the runner, for the runner report. Without it, the report has neither.
  identity?: RunnerIdentity;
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
  // The least time between two rounds of hints, and between two rounds of chat titles.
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
  // Reports the stack of each worktree to the newest run of that worktree (WT-158), and sends a snapshot of all the
  // worktree stacks of the host to PUT /stacks (ADR 0032). Without it, the runner reports no stack and sends no
  // snapshot. The report only reads Docker.
  stacksReport?: StackReportPort;
  // The least time between two passes of the report of the stacks. The first tick reports.
  stackReportMs?: number;
  // The wait after a claim stops on a run with no readable ID, before the runner claims again. Each stop in
  // a row doubles the wait, up to CLAIM_RETRY_MAX_MS (claim.ts).
  claimRetryMs?: number;
  // The least time between two checks for open PRs that are behind origin/<prBase>, between two checks
  // for merged PRs, and between two merge checks.
  mergeMs?: number;
  // The most merge runs that are active at a time, so that a busy base does not fill maxRuns. The
  // runner queues no merge run while this many are active. 0: the runner queues no merge run.
  maxMergeRuns?: number;
  // The runner settings of the team (ADR 0036, config.ts): merge_main, handoff_after_dev, dev_after_scoping,
  // auto_merge, merge_hold_paths, full_review_paths, release_check_writes and max_runs. The next decision of each job
  // reads the current value. serve reads them again on each ready of changes and on each change of SETTINGS_TOPIC.
  // Without it, the defaults, with no read.
  settings?: RunnerSettings;
  // The checkout that gh of the publish check runs in: the checkout of the runner cli, not WATCHTOWER_REPO (ADR 0026).
  // Without it, the runner publishes no release.
  publishCwd?: string;
  // The time in milliseconds, as Date.now gives it.
  now?: () => number;
  log?: (message: string) => void;
  // The ID and the pid of this runner process for the runner lease. The ID is new for each process.
  lease?: { runner: string; pid: number };
  // Kills the processes of a run that the user stopped, and the processes that a turn leaves, by the env marker of the
  // run. Without it, the port on /proc.
  processes?: ProcessPort;
  // The bundle root: the plugin directory of each turn goes in it, and the runner removes each directory that is left in
  // it when it first holds the lease. Without it, a new directory under the OS temp directory for this runner.
  bundleRoot?: string;
  // The file system of the bundle root. Without it, the node file system.
  bundleFs?: BundleFs;
};

// How serve ended: the signal stopped it, or another runner took the lease.
export type ServeEnd = "stopped" | "lost";

// A claim needs a renew that is newer than this age. A take that the API answered after this age can be
// near its end, and another runner can hold the lease then.
const LEASE_CLAIM_AGE_MS = LEASE_TTL_MS - LEASE_TIMEOUT_MS;

// The topics of the store that can give the runner work: a queued run, or a pending wakeup.
export const WAKE_TOPICS: ReadonlySet<string> = new Set(["runs", "wakeups"]);

export function createRunner({
  client: apiClient,
  team,
  query,
  linear: linearPort,
  github,
  worktrees,
  prBase = "main",
  env = process.env,
  linearToken,
  linearMcp = createLinearMcp,
  repos,
  identity,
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
  settings = fixedSettings(team),
  publishCwd,
  now = Date.now,
  log = console.error,
  lease = { runner: randomUUID(), pid: process.pid },
  processes = createProcessPort(),
  bundleRoot = join(tmpdir(), "watchtower-bundles", `runner-${lease.runner}`),
  bundleFs,
}: RunnerDeps) {
  // Each call of the runner to a route of one team sends the team of the runner.
  const client = teamClient(apiClient, team);
  // Each new issue of the team goes to the Linear team of the settings of the team, and in its Linear project when it
  // has one.
  const linear = ofTeam(linearPort, team, () => settings.current());
  // True when the runs get record_check and the runner runs the checks and the publish (ADR 0033).
  const checks = isChecksTeam(team);
  const search = webSearch ?? createWebSearch({ query, client, env, log, jev });
  if (repos && repos.target() === null) {
    // Without the repo, the report has no repo, and the merged-PR poll cannot compare a PR with it.
    const because = repos.why ? ` (${repos.why})` : "";
    const poll = checks ? ", and the poll drops no check of another repo" : "";
    log(`repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO${because}, so until a later read works the runner report has no repo${poll}`);
  }
  // The check runs write to the test PR (ADR 0027) when releaseCheckWrites of the settings is on. Without the target
  // repo, the gate cannot tell the test PR from a PR of another repo, so a check run gets no test tools.
  const logTestPr = () => {
    if (checks && settings.current().releaseCheckWrites && !repos?.target()) {
      log("release_check_writes: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools until a later read works");
    }
  };
  logTestPr();
  // True after stop(). A resume turn that begins later is aborted at once: stop() came during an await of its
  // resume. The background jobs stop on their own stop(). The work of the background jobs that is not a Job (the
  // ports, the loops in a job) reads it.
  let runnerStopped = false;
  // The runner lease. At its abort deadline the runner aborts each turn in progress, as stop() does.
  const leasing = createLease({
    client,
    lease,
    log,
    onLapse: () => agentTurn.abortAll(LEASE_LAPSED),
  });
  // The base or the hold of each dev run, from its blockers and the open work with the same paths.
  // The open work of the overlap hold reads the closed PRs of the merged check (prFlow below), as the open PRs do.
  const order = createOrder({ client, team, linear, github, root: worktrees.root, prBase, closed: (watchId, prUrl) => prFlow.closedPr(watchId, prUrl), log });
  // The count of the "runs" changes and the ready events of the stream of serve. A block keeps the count at
  // the start of its resume. streamed: serve reads the stream, so the count follows the changes of the runs.
  // A lost event of the stream sets streamed to false until the next ready.
  let runsSeen = 0;
  let streamed = false;
  // The acks of the delivered wakeups at the first stop(). A later stop() awaits them.
  let stopAcks: Promise<void> | undefined;
  // The bounded wait for the background jobs, from the first stop(). A later stop() awaits it.
  let stopJobs: Promise<void> | undefined;
  // Starts a tick of serve at once. serve sets it.
  let wakeServe: () => void = () => {};
  // The slots of maxRuns: the claimed runs and the resume turns, with the stop of each run by the user.
  const slots = createSlots({ maxRuns: settings.current().maxRuns, wake: () => wakeServe() });
  // A new max_runs applies to the next claim and resume: a lower one stops no turn. A new release_check_writes logs
  // again when a check run cannot get its test tools.
  settings.onChange((next, prev) => {
    if (next.maxRuns !== prev.maxRuns) slots.setMaxRuns(next.maxRuns);
    if (next.releaseCheckWrites !== prev.releaseCheckWrites) logTestPr();
  });
  // One connection to the Linear MCP server for all the agents.
  const linearRemote = linearToken ? linearMcp(linearToken) : undefined;
  const hints = jev
    ? createHints({ client, jev, branchFiles: branchFilesOf(createBranchFiles({ base: `origin/${prBase}`, log }), order, prBase), log })
    : undefined;
  // The summary titles of the chats of the team, on the period of the hints.
  const titles = createTitles({ client, query, env, log });
  // The sync of the Linear issues with its resync, the Jev hints and the chat titles.
  const syncing = createSyncJob({
    client,
    team,
    linearTeam: () => settings.current().linearTeam,
    project: () => settings.current().linearProject,
    linear,
    syncMs,
    hints,
    hintMs,
    titles,
    mask: (text) => masked(text, env),
    now,
    log,
  });
  // The fetches and pushes of the runner and the updates and checks of the checkout, one at a time.
  const fetchQueue = createFetchQueue(github);
  const { inFetchQueue, fetchOrigin, queuedGithub } = fetchQueue;
  // The update of the primary checkout, its skip, its check during a turn there and its report.
  const checkoutJob = createCheckoutJob({ client, port: checkout, root: worktrees.root, checkoutMs, queue: fetchQueue, env, leaseGone: () => leasing.lapsed() || leasing.lost(), now, log });
  // The check of the disks, its report, the hold of the runs and the prune.
  const diskJob = disk && createDiskJob({ client, port: disk, diskReportMs, leaseGone: () => leasing.lapsed() || leasing.lost(), now, log });
  // The sweep and the report of the stacks.
  const stacksJob = createStacksJob({
    stacks,
    stackSweepMs,
    stacksReport,
    stackReportMs,
    leaseGone: () => leasing.lapsed() || leasing.lost(),
    now,
    log,
  });
  // The match of the open PR of a branch to the PR of the watch, with one cache of the repo names for the merge check
  // and the turns (same-pr.ts).
  const samePrOfRepo = createSamePrOfRepo({ github, cwd: worktrees.root });
  // The PR flow (pr-flow.ts).
  const prFlow = createPrFlow({
    client,
    team,
    github,
    linear,
    root: worktrees.root,
    queue: fetchQueue,
    prBase,
    repos,
    samePrOfRepo,
    mergeMs,
    maxMergeRuns,
    settings: settings.current,
    // Only the WT runner publishes (ADR 0033).
    publishCwd: checks ? publishCwd : undefined,
    stopped: () => runnerStopped,
    leaseGone: () => leasing.lapsed() || leasing.lost(),
    now,
    log,
  });
  const { queueMerges, checkMergedPrs, checkMergeVerdicts, checkPublishes, checkUnsettledPrs } = prFlow;
  // The acks of the delivered wakeups, and the notes of the runner in the messages of a watch.
  const acks = createAcks({ client, log });
  const notes = createNotes({ client, log });
  // The worktree of a run.
  const { liveWorktree, ensureWorktree } = createRunWorktree({ client, worktrees, stacks, fetchOrigin, env, log });
  // The test PR of the check runs (ADR 0027): each turn of a check run finds it, or opens it with its issue and its
  // watch. Only the WT runner starts check runs (ADR 0033).
  const testPrs = createTestPr({ client, team, github: queuedGithub, linear, root: worktrees.root, prBase, target: () => repos?.target() ?? null, fetchOrigin: (cwd) => fetchOrigin(cwd), now, log });
  const testPr = async () => (checks && settings.current().releaseCheckWrites ? await testPrs.ensure() : null);
  // The bundle of the team, for each turn (ADR 0034). When this runner first holds the lease, it removes the
  // directories that an earlier runner left in the root.
  const bundles = createBundles({ client, team, root: bundleRoot, ...(bundleFs && { fs: bundleFs }), log });
  // The agent turn of a run, with the controllers of the turns.
  const agentTurn = createAgentTurn({
    client,
    team,
    query,
    linear,
    github,
    queued: fetchQueue.queued,
    samePrOfRepo,
    root: worktrees.root,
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
    runner: lease.runner,
    checkout: checkoutJob,
    slots,
    notes,
    delivered: acks.has,
    leaseLapsed: () => leasing.lapsed(),
    runnerStopped: () => runnerStopped,
    // The claim comes after the agent turn, and reads the drain record on each poll.
    draining: () => claiming.drained(),
    now,
    log,
  });
  // The start of a claimed run, the end of each turn and the handoff after it. The claim and the poll come after it,
  // so the usage limit and the stop of a run go in as functions.
  const turns = createTurns({
    client,
    linear,
    github,
    root: worktrees.root,
    runner: lease.runner,
    handoffAfterDev: () => settings.current().handoffAfterDev,
    heartbeatMs,
    slots,
    agentTurn,
    holdUsage: (until, limit) => claiming.holdUsage(until, limit),
    halt: (runId) => polling.halt(runId),
    processes,
    log,
  });
  const claiming = createClaim({
    client,
    linear,
    github,
    order,
    slots,
    root: worktrees.root,
    prBase,
    env,
    runner: lease.runner,
    team,
    repo: () => repos?.target() ?? null,
    identity,
    claimRetryMs,
    leaseGone: () => leasing.lapsed() || leasing.lost(),
    runnerStopped: () => runnerStopped,
    diskHeld,
    updateCheckout,
    fetchOrigin,
    ensureWorktree,
    targets: worktrees.targets,
    targetRepo: worktrees.targetRepo,
    linearCheck: syncing.linear,
    watchPr: agentTurn.watchPr,
    mergeBaseError: agentTurn.mergeBaseError,
    handoffShape: teamHandoffShape({ jev, settings: settings.current, log }),
    handoffBundle: bundles.handoff,
    maxHandoffRounds: () => settings.current().maxHandoffRounds,
    beat: turns.beat,
    startRun: turns.startRun,
    prLimit: {
      max: () => settings.current().maxOpenPrs,
      closed: prFlow.closedPr,
      everyMs: mergeMs,
    },
    now,
    log,
  });
  const { claim } = claiming;
  // The filings, the sends of the reply rounds and the publishes: the wakeups with no agent turn.
  const actions = createWakeupActions({
    client,
    linear,
    github,
    queuedGithub,
    env,
    fileGiveUpMs,
    devAfterScoping: () => settings.current().devAfterScoping,
    liveWorktree,
    syncIssues,
    stopped: () => runnerStopped,
    now,
    log,
  });
  // The poll of the wakeups, the resumes, the interrupt of the stale runs and the stop of a run.
  const polling = createPoll({
    client,
    linear,
    github,
    root: worktrees.root,
    runner: lease.runner,
    env,
    pollMs,
    heartbeatMs,
    processes,
    slots,
    turns,
    actions,
    acks,
    notes,
    claiming,
    liveWorktree,
    inFetchQueue,
    diskHeld,
    leaseGone: () => leasing.lapsed() || leasing.lost(),
    runnerStopped: () => runnerStopped,
    runsSeen: () => (streamed ? runsSeen : null),
    wake: () => wakeServe(),
    now,
    log,
  });
  const { startRun } = turns;
  const { poll } = polling;

  function syncIssues(force = false): Promise<boolean> {
    return syncing.syncIssues(force);
  }

  function updateCheckout(force = false): Promise<void> {
    return checkoutJob.updateCheckout(force);
  }

  // True when a disk has less free space than the limit: the runner starts no agent turn (disk-job.ts).
  async function diskHeld(): Promise<boolean> {
    return diskJob ? diskJob.held() : false;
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
          // A ready can follow a missed change of the settings too. A failed read keeps the last values.
          if (event.kind === "ready" || event.topic === SETTINGS_TOPIC) void settings.refresh();
          if (event.kind === "ready" || WAKE_TOPICS.has(event.topic)) {
            changed = true;
            waker.wake();
            // A release of the lease changes the runner report. A runner that waits for the lease takes it at
            // once. A runner that holds the lease does not wake on its own renews.
          } else if (event.topic === "runner_report" && !leasing.held()) waker.wake();
        }, streamSignal).catch((err) => log(`events: ${err}`))
      : Promise.resolve();
    const endLost = async (): Promise<ServeEnd> => {
      lost.abort();
      await streaming;
      streamed = false;
      return "lost";
    };
    while (!signal.aborted) {
      const held = await leasing.renewLease();
      if (held === "lost") return endLost();
      // The clear runs once. A runner that waits for the lease does not clear: the turns of the holder use the root.
      if (held === "held") void bundles.clear();
      if (held === "held" && !signal.aborted && (changed || waited(now(), workedAt, pollMs))) {
        changed = false;
        void syncIssues();
        void syncing.hint();
        void syncing.title();
        void updateCheckout();
        void queueMerges();
        void checkMergedPrs();
        // Once for each start of the runner (pr-flow.ts).
        void checkUnsettledPrs();
        void checkMergeVerdicts();
        void checkPublishes();
        stacksJob.kick();
        await leasing.renewDuring(async () => {
          // At the signal or a lost lease, serve stops waiting for the poll, so a poll call that hangs does not hold
          // the stop. The poll ends in the background and starts no work. The claim does not run.
          const pollSignal = AbortSignal.any([signal, leasing.lostSignal]);
          const polled = poll(pollSignal).catch((err) => log(`poll: ${err}`));
          await abortable(polled, pollSignal).catch(() => {});
          // The renews of the poll can fail, and then another runner can hold the lease: this runner does not
          // claim. The next tick renews the lease or stops this runner.
          if (!signal.aborted && !leasing.lost() && leasing.heldAge() < LEASE_CLAIM_AGE_MS) {
            // At the signal or a lost lease, serve stops waiting for the claim too, so a claim call that hangs does
            // not hold the stop. The claim ends in the background, makes no API call and claims no run. A run that a
            // cut runs.claim set running has claimedAt and no heartbeat: the heartbeat check of the next runner, or
            // of the runner that holds the lease, interrupts it, and its poll resumes it.
            const claimed = claim(pollSignal).catch((err) => log(`claim: ${err}`));
            await abortable(claimed, pollSignal).catch(() => {});
          }
        }, signal);
        workedAt = now();
        if (leasing.lost()) return endLost();
      }
      // A last work in the future means that the clock stepped back. The next work is then due at once.
      const sinceWork = now() - workedAt;
      const due = held !== "held" ? pollMs : sinceWork < 0 ? 0 : Math.max(0, pollMs - sinceWork);
      await waker.wait(Math.min(LEASE_RENEW_MS, due), signal);
    }
    await streaming;
    streamed = false;
    return "stopped";
  }

  // Removes the lease after stop(), so that the next runner takes it at once. The lease stays when another
  // runner holds it. A release that fails leaves the lease until it expires.
  async function release(): Promise<void> {
    await client.runner.release({ runner: lease.runner }, { timeoutMs: STOP_RELEASE_TIMEOUT_MS }).catch((err) => log(`lease: release: ${err}`));
  }

  // The work in progress: the agent turns, publishes and sends of replies, the claimed runs, the filings and the
  // stops of the runs.
  const working = () => [...turns.tasks(), ...slots.claimTasks(), ...actions.tasks(), ...polling.tasks()];

  async function idle(): Promise<void> {
    while (working().length) await Promise.allSettled(working());
  }

  // Stops the background jobs, and waits for them STOP_JOBS_TIMEOUT_MS at most. A job call that hangs (an api call
  // with the 30 s timeout of the client, a git or gh command) then does not hold the stop past STOP_TIMEOUT of make
  // runner. Work of the job in the process ends with the exit of the process. A git or gh command can go on after the
  // exit, until the SIGKILL of the stop of make at STOP_TIMEOUT (see docs/runner.md). A job that rejects before the
  // bound rejects the wait.
  async function stopBackgroundJobs(): Promise<void> {
    const left = new Set<string>();
    // Each stop() of a job aborts it at once, before it stops the commands of its ports.
    const jobs = Object.entries({ sync: syncing, checkout: checkoutJob, "pr flow": prFlow, disk: diskJob, stacks: stacksJob }).flatMap(
      ([name, job]) => {
        if (!job) return [];
        left.add(name);
        return [job.stop().finally(() => left.delete(name))];
      },
    );
    const timer = new AbortController();
    const ended = await Promise.race([Promise.all(jobs).then(() => true), sleep(STOP_JOBS_TIMEOUT_MS, timer.signal).then(() => false)]).finally(
      () => timer.abort(),
    );
    if (!ended) log(`stop: jobs still running after ${STOP_JOBS_TIMEOUT_MS} ms: ${[...left].join(", ")}`);
  }

  async function stop(): Promise<void> {
    runnerStopped = true;
    agentTurn.abortAll();
    // make worktree gets its SIGTERM now, not only the SIGKILL of the session from make runner after STOP_TIMEOUT: its
    // undo can then run. idle() waits for the exit of make.
    claiming.abortSetups();
    // A SIGTERM runs stop() two times. The wait for the jobs and the acks start at the first stop only, so that
    // both stops end by the same deadline, and a failed ack or the line of the jobs is sent and logged once.
    stopJobs ??= stopBackgroundJobs();
    stopAcks ??= acks.ackAtStop(idle);
    await Promise.all([idle(), stopJobs, stopAcks]);
    // The deadline stays until here: stop() can wait for a first turn, and the lapse must still abort it.
    leasing.clearDeadline();
  }

  return { startRun, poll, claim, serve, idle, stop, release, updateCheckout, queueMerges, checkMergedPrs, checkMergeVerdicts, checkPublishes, checkUnsettledPrs };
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

// Exits the process with the code of serveUntilStop, also when the code is 0. A poll or a claim call can still
// be in flight after the stop, and its fetch holds the event loop until the timeout of the client. That poll or
// claim starts no work, so the exit does not wait for it.
export async function serveThenExit(
  runner: Pick<ReturnType<typeof createRunner>, "serve" | "stop" | "release">,
  signal: AbortSignal,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  exit(await serveUntilStop(runner, signal));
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
