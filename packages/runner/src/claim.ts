import {
  ApiRequestError,
  atPrLimit,
  type BundleVersion,
  type Client,
  CONTRACT_STOP_LEAD,
  DEV_STATUSES,
  type HandoffConfig,
  type HeldByPaths,
  isClosed,
  type LinearCheck,
  type OpenPrs,
  prLimitReason,
  RELEASE_TEST_BRANCH,
  type Run,
  type RunnerDrain,
  RunKind,
  RunnerLease,
  SCOPED_STATUS,
  SIGHTING_DEV_STATUSES,
  type TargetRepo,
  type Team,
  UnreadableBodyError,
  UnreadableRunError,
  type Wakeup,
} from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { abortable, type SetupStep } from "./abort.ts";
import { contractReader } from "./contract-check.ts";
import { digestSection, withDigest } from "./digest.ts";
import { brief, isStopped, message, unparsed } from "./errors.ts";
import { failUnfailed as failUnreadable, unreadableSkipper } from "./unreadable.ts";
import type { GitHubPort, OpenPr } from "./github.ts";
import type { createHandoffShape } from "./handoff-shape.ts";
import { type AfterRound, afterRound, checkRange, reviewRange, staleRound } from "./review-range.ts";
import type { RunnerIdentity } from "./identity.ts";
import type { LinearPort } from "./linear.ts";
import type { MakeTargets } from "./makefile.ts";
import { OpenWorkReadError, type createOrder } from "./order.ts";
import {
  answerPrompt,
  chatPrompt,
  checkPrompt,
  handoffPrompt,
  issuePrompt,
  mergePrompt,
  prNumber,
  withUserMessage,
} from "./prompts.ts";
import { epicMember } from "./publish.ts";
import { openPrWatches } from "./pr-limit.ts";
import { masked } from "./run-env.ts";
import { type Outcome, STOPPED } from "./agent-turn.ts";
import type { StartInput } from "./turns.ts";
import type { Place, Slots } from "./slots.ts";
import type { TeamClient } from "./team.ts";

// The longest wait before a claim after a stop.
const CLAIM_RETRY_MAX_MS = 60 * 60_000;

// The claims in a row of a dev run whose read of the open work fails that put the run back in the queue (ADR 0042).
// The next such claim fails the run.
const OPEN_WORK_READ_RETRIES = 3;

// The reason of the claim stop when the contract of the runner is not the contract of the api. It has no
// period at its end, as the other reasons: the log and the web app add one.
export const CONTRACT_STOP =
  `${CONTRACT_STOP_LEAD} Restart the runner: make runner, or the runner action of the Ops page`;
// The same reason in a project devcontainer: it has no make runner, and its supervisor installs the runner package of
// the api by itself (ADR 0033, Runner package).
export const PROJECT_CONTRACT_STOP =
  `${CONTRACT_STOP_LEAD} The supervisor installs the runner package of the api when no run of the team runs, or run the runner action of the Ops page`;

// The reason of the abort of the setup of a claimed run at the stop of the runner. The run is not failed: the next
// runner handles it as a run that a restart cut.
export const SETUP_RUNNER_STOP = "The runner stopped during the setup of the run.";

// The reason of the contract stop of the runner of the team.
export const contractStop = (team: Team) => (team === "WT" ? CONTRACT_STOP : PROJECT_CONTRACT_STOP);

// A pause of the runner at a usage limit, in milliseconds by the clock of the runner. limit: the
// rateLimitType of the SDK, or null when the runner does not know it.
type Pause = { since: number; until: number; limit: string | null };

// The live statuses in which the dev run of Dev on a sighting starts: the sighting statuses, and DEV_STATUSES.
const SIGHTING_DEV_RUN_STATUSES = [...new Set([...SIGHTING_DEV_STATUSES, ...DEV_STATUSES])];
const KIND_FOR_STATUS: Record<string, "scoping" | "dev"> = {
  Scoping: "scoping",
  [SCOPED_STATUS]: "dev",
};

// The claim of the runs: the claim, the hold check of the queue, the setup of a claimed run, the claim stop with
// its retry, the pause at a usage limit and the unreadable runs. The setup starts the turn through startRun.
export function createClaim({
  client,
  linear,
  github,
  order,
  slots,
  root,
  prBase,
  env,
  runner,
  team = "WT",
  repo = () => null,
  identity,
  claimRetryMs,
  leaseGone,
  runnerStopped = () => false,
  diskHeld,
  updateCheckout,
  fetchOrigin,
  ensureWorktree,
  targets,
  targetRepo,
  linearCheck,
  watchPr,
  mergeBaseError,
  handoffShape,
  handoffBundle,
  maxHandoffRounds,
  beat,
  startRun,
  prLimit,
  now,
  log,
}: {
  client: TeamClient;
  linear: LinearPort;
  github: GitHubPort;
  order: ReturnType<typeof createOrder>;
  slots: Slots;
  // The primary checkout: a chat, a check run and a scoping run work there.
  root: string;
  prBase: string;
  env: NodeJS.ProcessEnv;
  // The ID of this runner process.
  runner: string;
  // The team of the runner (ADR 0033). It selects the reason of the contract stop.
  team?: Team;
  // The GitHub repo of WATCHTOWER_REPO for the runner report, read at each report: a pass can read a new name.
  // Null when the runner cannot read it.
  repo?: () => string | null;
  // The host and the code version of the runner for the runner report. Without it, the report has neither.
  identity?: RunnerIdentity;
  claimRetryMs: number;
  // True after the abort deadline of the lease, or after a lost lease: the runner claims no run.
  leaseGone: () => boolean;
  // True after stop() of the runner: a claim that ends after it makes no API call and claims no run.
  runnerStopped?: () => boolean;
  diskHeld: () => Promise<boolean>;
  updateCheckout: (force?: boolean) => Promise<void>;
  // signal: the stop of the setup. fetchOrigin and ensureWorktree reject after their git or make exits. onStep: called
  // at the start of each wait and of each process of them.
  fetchOrigin: (cwd: string, signal?: AbortSignal, onStep?: (step: SetupStep) => void) => Promise<void>;
  ensureWorktree: (input: {
    key: string;
    branch: string;
    base?: string;
    runId?: string;
    signal?: AbortSignal;
    onStep?: (step: SetupStep) => void;
  }) => Promise<string>;
  // The make targets of the target repo. The prompt of a dev run names make install only for a repo that has it.
  targets: () => Promise<MakeTargets>;
  // The state of the target repo for the runner report, read again at each report (docs/target-repo.md). Without it,
  // the report has none.
  targetRepo?: () => Promise<TargetRepo>;
  // The last check of the Linear team with LINEAR_TOKEN for the runner report (sync-job.ts). Null before the first
  // answer of Linear. Without it, the report has none.
  linearCheck?: () => LinearCheck | null;
  watchPr: (watchId: string, cwd: string, branch: string, kind: RunKind) => Promise<OpenPr>;
  mergeBaseError: (open: { url: string; base: string }) => string | null;
  // Picks the shape of a handoff run (ADR 0031).
  handoffShape: ReturnType<typeof createHandoffShape>;
  // The current version of the bundle of the team, with its handoff files (ADR 0034): the pick of the shape and the
  // first message of a handoff run read them, and the turn loads the same version. Without it, the default handoff
  // files, and the turn reads the version.
  handoffBundle?: () => Promise<{ version: BundleVersion; config: HandoffConfig }>;
  // The maxHandoffRounds of the current settings of the team: the round cap of a run whose stored shape has no cap, a
  // shape from before WT-921.
  maxHandoffRounds: () => number;
  // Starts the beats of the run, and returns their stop.
  beat: (runId: string) => () => void;
  // Starts the agent of a claimed run.
  startRun: (claimed: Run, input: StartInput, stopBeats?: () => void) => Promise<Outcome>;
  // The limit of the open PRs of the team (pr-limit.ts). Without it, the team has no limit.
  prLimit?: {
    // max_open_prs of the settings of the team, read at each claim. Null: no limit.
    max: () => number | null;
    // True when the merged check saw the PR of the watch closed with no merge.
    closed: (watchId: string, prUrl: string) => boolean;
    // The claim reads the open watches at most once each everyMs. The end of a dev run of this runner starts a read at
    // the next claim.
    everyMs: number;
  };
  now: () => number;
  log: (message: string) => void;
}) {
  // The last line of the hold check of each queued dev run. The same line logs once.
  const holdLines = new Map<string, string>();
  // Run ID to the count of the claims in a row of the run whose read of the open work failed. A read that succeeds
  // and the failure of the run drop the entry.
  const openWorkMisses = new Map<string, number>();
  // The stop of the runner: abortSetups aborts it, and with it the setup of each claimed run.
  const runnerStop = new AbortController();
  // Set when the runner stops claiming: a claimed run has no readable ID, the claim body cannot be read, or the
  // api has another contract version. The runner claims again after a wait. delay: the wait of this stop. A
  // readable run or no run clears it. The same version on GET /health also clears a version stop. ofSlots: a claim of a
  // slot made the stop. The chat claim does not clear such a stop: its answer does not show that the runner can read
  // the claim of a slot.
  let claimStop: { reason: string; since: number; retryAt: number; delay: number; ofSlots: boolean } | null = null;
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
  // The drain record of the team from the last read that succeeded (WT-818), or null when it has none or the
  // first read failed. Undefined before the first read.
  let drain: RunnerDrain | null | undefined;
  // The end of the drain that the runner logged last, or null when it logged no drain or the end of one.
  let loggedDrain: string | null = null;
  // True after a read of the drain record that failed. The runner logs the failure once, until a read succeeds.
  let drainUnread = false;
  // The IDs of the watches that count as open PRs, from the last read of the open watches that succeeded. A read that
  // fails keeps the last value.
  let prWatches = new Set<string>();
  // Run ID to the watch ID of each dev run that this runner claimed and that has its work in progress. The claim counts
  // each one at once as an open PR, so the next claim of the same tick sees it.
  const devRuns = new Map<string, string>();
  // The watch ID of each dev run of this runner that ended after the start of the last read that succeeded. Its PR can
  // be absent from that read, so the count keeps it until a read that starts after its end.
  const endedDevRuns = new Set<string>();
  // The time of the start of the last read of the open watches, also of a read that failed, or null when the next claim
  // reads them.
  let prsReadAt: number | null = null;
  // The count of the ends of the dev runs of this runner. A read during which a dev run ended does not stop the next read.
  let devRunEnds = 0;
  // True after a read of the open watches that succeeded. Before it, the runner has no count: at a limit, it claims no
  // dev run that is not forced.
  let prsRead = false;
  // The open PRs of the team and the limit, or null when the team has no limit or the runner has no count.
  let prs: OpenPrs | null = null;
  // The last line of the hold of the dev runs at the limit of the open PRs, or null when the runner does not hold them.
  let prLine: string | null = null;
  // The last error of the read of the open PRs, or null after a read that succeeded.
  let prReadError: string | null = null;
  // Run ID to the error of each claimed run that this runner cannot read and did not fail yet: the PATCH
  // failed. Nothing else ends such a run. The API does not claim a running run again. interruptStale skips an
  // unreadable run, so the run stays running until failUnfailed fails it. Each claim tries the PATCH again.
  const unfailed = new Map<string, string>();
  const skipUnreadable = unreadableSkipper(log, "runner");
  const failUnfailed = (stopped: () => boolean) => failUnreadable(client, unfailed, log, "runner", "claim", stopped);

  // Moves the branch to origin/<branch>. A branch that is only ahead keeps its commits. A diverged branch is an error,
  // apart from the branch of the test PR (ADR 0027): the runner owns it and force-pushes a new commit to it for each
  // new test PR, so the branch moves to origin/<branch> and its local commits go.
  async function fastForward(cwd: string, branch: string): Promise<void> {
    const { ahead, behind } = await github.fastForward({ cwd, branch });
    if (ahead > 0 && behind > 0 && branch === RELEASE_TEST_BRANCH) {
      await github.resetToOrigin({ cwd, branch });
      log(`${branch}: the local branch in ${cwd} and origin diverged. The runner owns the branch, so it moved to origin/${branch}.`);
      return;
    }
    if (ahead > 0 && behind > 0) {
      throw new Error(
        `${branch} and origin/${branch} diverged: ${ahead} local commits are not on origin, and ` +
          `origin has ${behind} commits that the branch does not have. Merge or rebase the branch in ${cwd}, then start the run again.`,
      );
    }
  }

  // signal: the stop of the run by the user. It and the stop of the runner (abortSetups) end the setup step that awaits:
  // the Linear read, the worktree, the fetch or the checkout update. make worktree and git fetch get the signal of the
  // setup, and the work waits for the exit of their process, so the claim task and idle() wait for it too. No turn
  // starts. At a stop by the user, the work writes no status: the api failed the run. At a stop of the runner, the work
  // interrupts the run with STOPPED, and the next runner handles it.
  async function work(r: Run, stopBeats: () => void, signal: AbortSignal): Promise<void> {
    const setup = AbortSignal.any([signal, runnerStop.signal]);
    // The step of the setup that runs, for the log line of a runner stop. step(name, promise) sets it before its await.
    let at: SetupStep = { name: "the start", signal: null };
    const onStep = (next: SetupStep) => {
      at = next;
    };
    const step = <T>(name: string, promise: Promise<T>) => {
      at = { name, signal: null };
      return abortable(promise, setup);
    };
    // fetchOrigin waits in the queue of the fetches, then runs git fetch.
    const fetched = (cwd: string) => {
      at = { name: "the wait for git fetch", signal: null };
      return fetchOrigin(cwd, setup, onStep);
    };
    const worktreeOf = (input: { key: string; branch: string; base?: string }) => {
      at = { name: "the wait for make worktree", signal: null };
      return ensureWorktree({ ...input, runId: r.id, signal: setup, onStep });
    };
    // True from the start of the turn: an error after it is not an error of the setup.
    let started = false;
    const start: typeof startRun = (...args) => {
      started = true;
      return startRun(...args);
    };
    // The prompt of the steps of the kind with the digest of the watch after it (WT-948): the facts of the runs of the
    // watch before this run. A read that fails logs one line, and the run starts with no digest.
    const withEarlier = async (kind: RunKind, prompt: string): Promise<string> => {
      const digest = await step("the read of the digest of the watch", client.watches.digest(r.watchId!, { before: r.id })).catch((err: unknown) => {
        if (setup.aborted || isStopped(err)) throw err;
        log(`run ${r.id}: the read of the digest of the watch failed: ${masked(message(err), env)}. The run starts with no digest.`);
        return null;
      });
      return withDigest(prompt, digest && digestSection(kind, digest.items));
    };
    try {
      if (r.kind === "review") throw new Error("The runner does not start a review run.");
      if (r.kind === "chat") {
        // A chat works in the primary checkout, on main, and has no issue (ADR 0011, ADR 0037, ADR 0038).
        await step("the update of the checkout", updateCheckout(true));
        await start(r, { kind: "chat", prompt: chatPrompt(r.prompt), cwd: root, branch: null, worktree: null }, stopBeats);
        return;
      }
      if (r.kind === "check") {
        // A check run reads the primary checkout and the live api, and writes nothing (ADR 0024).
        await step("the update of the checkout", updateCheckout(true));
        const prompt = withUserMessage(await step("the read of the checks", checkRunPrompt(r)), r.prompt);
        await start(r, { kind: "check", prompt, cwd: root, branch: null, worktree: null }, stopBeats);
        return;
      }
      // Each watch has an issue apart from an ops or a check watch (ADR 0038), and the supervisor claims the ops runs.
      if (!r.issue) throw new Error(`The ${r.kind} run has no issue.`);
      const issue = await step("the Linear read of the issue", linear.getIssue(r.issue));
      // The API queues a handoff, merge or answer run with no check of the issue, and its store can be one sync old.
      // The live issue decides, as for a scoping or dev run: a closed issue gets no worktree, no fetch and no turn.
      if ((r.kind === "handoff" || r.kind === "merge" || r.kind === "answer") && isClosed(issue)) {
        throw new Error(`${issue.key} is ${issue.status || "closed"}. A ${r.kind} run needs an open issue.`);
      }
      // Linear derives the branch name from the title, so a new title after the dev run gives another name. The
      // branch of the newest run of the watch that has one wins: the dev run made it, and its PR is on it.
      const watch = await step("the read of the watch", client.watches.get(r.watchId!));
      const branch = watch.runs.findLast((run) => run.branch)?.branch ?? issue.branch;
      if (r.kind === "handoff") {
        // The run works on the PR of the watch, in the worktree of the issue. The issue stays in its status.
        // The runner fetches origin for it: step 0 of its steps compares origin/main with origin/<base>.
        // The PR check reads GitHub from the root checkout, before the worktree: a PR that merged or closed gets no
        // worktree, no fetch and no turn (WT-970).
        const { url: prUrl, base } = await step("the read of the PR", watchPr(r.watchId!, root, branch, r.kind));
        const cwd = await worktreeOf({ key: issue.key, branch: branch });
        await fetched(cwd);
        // The pick and the turn read the files of HEAD (ADR 0031), so the branch moves to origin/<branch> first, also
        // for a run with a stored shape, as for an answer run (ADR 0025).
        await step("the fast-forward of the branch", fastForward(cwd, branch));
        // The blocks and the shape table of the turn: of the current version of the bundle, read at each claim, so that
        // a new version applies with no restart of the runner. A run that has its shape keeps it (below).
        const pinned = handoffBundle ? await step("the read of the instruction bundle", handoffBundle()) : undefined;
        // A run that has its shape keeps it, and Jev gets no second call (ADR 0031), apart from a run with no Agent SDK
        // session whose stored range, or skim of the size rule with no range, is from before HEAD: the shape misses the
        // commits of a push after the pick, and the agent did not run on it. The claim then picks again, also when it
        // cannot read HEAD, or when the skim has no head of the pick.
        let shape = r.handoffShape;
        let repick: string | null = null;
        const readHead = () =>
          step("the read of HEAD", github.head({ cwd, ref: "HEAD" })).catch((err: unknown) => {
            if (setup.aborted || isStopped(err)) throw err;
            return new Error(message(err));
          });
        if (shape && !r.sdkSessionId && (shape.range || shape.reviewReason === "size")) {
          const at = shape.range?.to ?? shape.head;
          const stored = !at
            ? "the stored skim of the size rule has no head of the pick"
            : shape.range
              ? `the stored handoff range ends at ${at.slice(0, 7)}`
              : `the stored skim of the size rule is of ${at.slice(0, 7)}`;
          const head = await readHead();
          if (head instanceof Error || head === null) {
            repick = `${stored}, and the runner cannot read HEAD (${head === null ? "no commit" : head.message}), so the claim picks the shape again`;
          } else if (head !== at) {
            repick = `${stored}, and HEAD is ${head.slice(0, 7)}, so the claim picks the shape again`;
          }
          if (repick) shape = null;
        }
        if (!shape) {
          // After a closed round, the pick and the review read only the commits with changes of their own after the
          // newest closed round: after a merge run, a Fix here, an answer run or another push. A failed read logs one
          // line, and the run reads the branch against its base. A hand back after the round, or a reviewer run of
          // another watch, drops the range with one line (staleRound).
          const fromRound = (after: AfterRound) => {
            const range = reviewRange(after);
            const stale = range && staleRound(after, watch.runs);
            if (!stale) return range;
            log(`run ${r.id}: ${stale}. The handoff reads the branch against ${base}.`);
            return undefined;
          };
          let range =
            !watch.fullHandoff
              ? await step("the read of the commits after the newest round", afterRound({ rounds: client.reviews.list, github, cwd, prUrl, head: "HEAD", base })).then(fromRound, (err: unknown) => {
                  if (setup.aborted || isStopped(err)) throw err;
                  log(`run ${r.id}: the commits after the newest round: ${message(err)}. The handoff reads the branch against ${base}.`);
                  return undefined;
                })
              : undefined;
          // checkRange drops a range that hides code: the run then reads the whole branch.
          if (range) {
            const checked = await step("the check of the range", checkRange({ range, github, cwd, branch, base }));
            if (checked.dropped) log(`run ${r.id}: ${checked.dropped}. The handoff reads the branch against ${base}.`);
            range = checked.range;
          }
          const input = { fullHandoff: watch.fullHandoff, worktree: cwd, base: `origin/${base}`, title: issue.title, description: issue.description, range, ...(pinned ? { table: pinned.config.table } : {}) };
          let picked = await step("the pick of the handoff shape", handoffShape(r.id, input, setup));
          // A skim of the size rule with no range keeps the HEAD that it read, for the compare of a later claim.
          if (picked.reviewReason === "size" && !picked.range) {
            const head = await readHead();
            if (typeof head === "string") picked = { ...picked, head };
          }
          // The error names the failed write (ADR 0031). A stop stays as it is, so that the catch below sees it.
          await step("the write of the handoff shape", client.runs.update(r.id, { handoffShape: picked, runner })).catch((err: unknown) => {
            if (setup.aborted || isStopped(err)) throw err;
            throw new Error(`the write of the handoff shape failed: ${message(err)}`);
          });
          const of = picked.range ? ` of ${picked.range.from.slice(0, 7)}..${picked.range.to.slice(0, 7)}` : "";
          const line = `the handoff shape is ${picked.proof} (${picked.proofReason}) and ${picked.review} (${picked.reviewReason})${of}, at most ${picked.maxRounds} review rounds`;
          log(`run ${r.id}: ${repick ? `${repick}: ${line}` : line}`);
          shape = picked;
        }
        // A stored shape from before WT-921 has no round cap, and a run that goes back to the queue keeps it. The first
        // message then gets the maxHandoffRounds of the current settings, so that a cap of 0 is 0 also for this run. The
        // stored shape keeps null.
        let maxRounds = shape.maxRounds;
        if (maxRounds === null) {
          maxRounds = maxHandoffRounds();
          log(`run ${r.id}: the stored handoff shape has no round cap, so the cap comes from max_handoff_rounds of the settings: at most ${maxRounds} review rounds`);
        }
        // The shape gives the steps of the first message, and the turn gives the skills and the lines of the shape. The
        // claimed run has no shape on a first start: the run gets the picked shape, so that the blocks and the stored
        // shape agree.
        const prompt = withUserMessage(await withEarlier("handoff", handoffPrompt(prNumber(prUrl), { ...shape, maxRounds }, pinned?.config)), r.prompt);
        const input = { kind: "handoff", prompt, cwd, branch: branch, worktree: cwd, prUrl, ...(pinned ? { bundle: pinned.version } : {}) } as const;
        await start({ ...r, handoffShape: shape }, input, stopBeats);
        return;
      }
      if (r.kind === "answer") {
        // The run answers the review threads of the PR of the watch, in the worktree of the issue, as a handoff
        // run does (ADR 0025). The runner fetches origin for it and moves the branch to origin/<branch>, so that
        // /answer-pr pins the head of the PR. A branch that is only ahead keeps its commits: the fix commits of an
        // earlier round that the user did not send. The issue keeps its status.
        // The PR check comes before the worktree, as for a handoff run.
        const { url: prUrl } = await step("the read of the PR", watchPr(r.watchId!, root, branch, r.kind));
        const cwd = await worktreeOf({ key: issue.key, branch: branch });
        await fetched(cwd);
        await step("the fast-forward of the branch", fastForward(cwd, branch));
        const prompt = withUserMessage(await withEarlier("answer", answerPrompt(prNumber(prUrl))), r.prompt);
        await start(r, { kind: "answer", prompt, cwd, branch: branch, worktree: cwd, prUrl }, stopBeats);
        return;
      }
      if (r.kind === "merge") {
        // The run merges the base into the PR of the watch, in the worktree of the issue (ADR 0013).
        // The agent has no token, so the runner fetches the base for it. The issue stays in its status.
        // The PR check and the check of the base come before the worktree, as for a handoff run.
        const open = await step("the read of the PR", watchPr(r.watchId!, root, branch, r.kind));
        const baseError = mergeBaseError(open);
        if (baseError) throw new Error(baseError);
        const cwd = await worktreeOf({ key: issue.key, branch: branch });
        const prUrl = open.url;
        await fetched(cwd);
        // The turn merges the base onto HEAD and pushes the branch, so the branch moves to origin/<branch> first, as
        // for an answer run (ADR 0025). A merge on an old HEAD gives a push that is not a fast-forward.
        await step("the fast-forward of the branch", fastForward(cwd, branch));
        // The runner queues no second merge run on this commit.
        const baseSha = (await step("the read of the base", github.head({ cwd, ref: `origin/${prBase}` }))) ?? undefined;
        const prompt = withUserMessage(await withEarlier("merge", mergePrompt(prNumber(prUrl), prBase)), r.prompt);
        await start(r, { kind: "merge", prompt, cwd, branch: branch, worktree: cwd, prUrl, baseSha }, stopBeats);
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
        const children = await step("the Linear read of the children", linear.children(issue.key));
        const prompt = withUserMessage(await withEarlier(kind, issuePrompt(kind, issue, { children })), r.prompt);
        const epic = [issue, ...children].map(epicMember);
        await step("the update of the checkout", updateCheckout(true));
        await start(r, { kind, prompt, cwd: root, branch: null, worktree: null, epic }, stopBeats);
        return;
      }
      // The API gates a dev run on its issue store, which can be up to one sync old. The live status decides.
      // fromSighting picks the statuses: only the dev run of Dev on a sighting also accepts Backlog and Scoping.
      // Each other dev run needs DEV_STATUSES (ADR 0003).
      const devStatuses = r.fromSighting ? SIGHTING_DEV_RUN_STATUSES : DEV_STATUSES;
      if (kind === "dev" && !devStatuses.includes(issue.status)) {
        throw new Error(`${issue.key} has status ${issue.status || "unknown"}. A dev run needs ${devStatuses.join(", ")}.`);
      }
      let ordered;
      try {
        ordered = await step("the read of the blockers and the open work", order.of(r, { atClaim: true, description: issue.description }));
      } catch (err) {
        if (!(err instanceof OpenWorkReadError) || signal.aborted || runnerStop.signal.aborted) throw err;
        // A read of the open work failed (ADR 0042). The run goes back to the queue as it is, as the check of the
        // queue leaves a run whose check failed, and the next poll checks it again. After OPEN_WORK_READ_RETRIES
        // such claims in a row, the next one fails the run with the error of the read. A read of the blockers that
        // fails still fails the run.
        const misses = (openWorkMisses.get(r.id) ?? 0) + 1;
        if (misses > OPEN_WORK_READ_RETRIES) {
          openWorkMisses.delete(r.id);
          throw err;
        }
        openWorkMisses.set(r.id, misses);
        await step("the write of the queue", client.runs.update(r.id, { status: "queued" }));
        log(`run ${r.id}: the read of the open work failed, so the run goes back to the queue: ${masked(err.message, env)}`);
        return;
      }
      openWorkMisses.delete(r.id);
      const { base, heldBy, heldByPaths } = ordered;
      if (heldBy.length || heldByPaths.length) {
        // Linear has an open blocker with an active dev run and no branch on origin, or two or more open blockers
        // with a branch, or open work of the team changes a path of the Paths: line of the issue (ADR 0042). The run
        // waits in the queue again, and the claim skips it until a check of the queue frees it.
        await step("the write of the hold", client.runs.update(r.id, { status: "queued", heldBy, heldByPaths }));
        holdLine(r.id, waitLine(heldBy, heldByPaths));
        return;
      }
      // A Makefile that does not read fails the run here with the error of the read: make worktree would fail too.
      const { install } = await step("the read of the Makefile", targets());
      const prompt = withUserMessage(await withEarlier(kind, issuePrompt(kind, issue, { install })), r.prompt);
      // The run keeps its branch and its base before make worktree makes the branch. make does not move an existing
      // branch to a new base, so a later dev run of the issue takes this base also when this run fails.
      await step("the write of the branch", client.runs.update(r.id, { branch: branch, base }));
      // A run with one open blocker that has a branch is stacked on that branch. Its PR goes into that branch.
      const from = base ? { base: `origin/${base}` } : {};
      const cwd = await worktreeOf({ key: issue.key, branch: branch, ...from });
      if (issue.status !== "In Progress") await step("the Linear write of the status", linear.setStatus(issue.key, "In Progress"));
      await start(r, { kind, prompt, cwd, branch: branch, worktree: cwd, ...(base ? { base } : {}) }, stopBeats);
    } catch (err) {
      if (signal.aborted || isStopped(err)) {
        log(`run ${r.id}: the user stopped the run before its turn. The runner starts no turn.`);
        return;
      }
      // As at a stop before a resume turn: the interrupt gives the run a runner-restarted wakeup, and the next runner
      // puts it back in the queue. A 409 RUN_IS_STOPPED is the stop by the user. The line names the step and the
      // signal that its process got: "abort" for a step whose process the stop does not signal.
      if (!started && runnerStop.signal.aborted) {
        log(
          `run ${r.id}: the runner stopped during ${at.name} of the setup (${at.signal ?? "abort"}). ` +
            "The runner interrupts the run, and the next runner puts it back in the queue.",
        );
        await client.runs.interrupt(r.id, STOPPED, { runner: runner }).catch((stopErr: unknown) => {
          if (isStopped(stopErr)) log(`run ${r.id}: the user stopped the run before its turn. The runner starts no turn.`);
          else log(`interrupt run ${r.id}: ${stopErr}`);
        });
        return;
      }
      // The error of gh can hold a secret value, as the other run errors can. The user can stop the run after the
      // step failed and before this write: the write then gets 409 RUN_IS_STOPPED, and that is the stop.
      try {
        await client.runs.update(r.id, { status: "failed", error: masked(message(err), env), runner: runner });
      } catch (failErr) {
        if (!isStopped(failErr)) throw failErr;
        log(`run ${r.id}: the user stopped the run before its turn. The runner starts no turn.`);
      }
    }
  }

  // The first message of a check run: the sha of its release, and each check of the run with the PR of its watch.
  async function checkRunPrompt(r: Run): Promise<string> {
    const checks = (await client.watches.checks(r.watchId!)).filter((c) => c.checkRunId === r.id);
    if (checks.length === 0) throw new Error("The check run has no checks.");
    const release = checks[0]!.releaseId ? await client.releases.get(checks[0]!.releaseId) : null;
    const withPr = await Promise.all(
      checks.map(async (c) => ({ id: c.id, title: c.title, body: c.body, prUrl: (await client.watches.get(c.watchId)).prUrl })),
    );
    return checkPrompt(release?.sha ?? null, withPr);
  }

  // signal: aborts at the signal of serve or at a lost lease. After each await, the claim returns when the signal
  // aborted or stop() came. Serve does not wait for a claim at the stop or at a lost lease, so the claim can end
  // after them: then it makes no API call and claims no run. A run that runs.claim gave after them gets no work and
  // no beats: the heartbeat check of the next runner, or of the runner that holds the lease, interrupts it, and its
  // poll resumes it.
  async function claim(signal?: AbortSignal): Promise<void> {
    const stopped = () => runnerStopped() || signal?.aborted === true;
    await failUnfailed(stopped);
    if (stopped()) return;
    // A new runner can claim before its first poll. A poll reads the wakeups before each claim of serve.
    if (storedPause === undefined) {
      const pending = await client.wakeups.pending();
      if (stopped()) return;
      storedPause = pauseOf(pending);
    }
    if (drain === undefined) await readDrain();
    if (stopped()) return;
    await readOpenPrs();
    if (stopped()) return;
    const paused = usagePaused();
    const draining = drained();
    await reportClaim(stopped);
    if (stopped()) return;
    // The check of the queue reads only the API and origin, so it runs also when the runner claims no run.
    await holdQueued(stopped, signal);
    if (stopped()) return;
    // The disk check also reports the disks, so it runs also during a pause.
    const diskFull = await diskHeld();
    if (stopped()) return;
    if (paused || draining || diskFull) return;
    if (claimStop && now() < claimStop.retryAt) return;
    const contract = await apiContract();
    if (stopped()) return;
    if (contract !== null && contract !== CONTRACT_VERSION) {
      await stopClaim(contractStop(team), stopped);
      return;
    }
    if (claimStop?.reason === contractStop(team) && contract === CONTRACT_VERSION) {
      log("claim: the contract of the api is the contract of this runner. The runner claims runs again.");
      claimStop = null;
      await reportClaim(stopped);
      if (stopped()) return;
    }
    await claimRuns(stopped);
    if (stopped()) return;
    // The claims above can change the turns of the slots. The report shows them now, not at the next claim.
    await reportClaim(stopped);
  }

  // Claims each queued chat run, then runs into the free slots of maxRuns, then a forced run into the forced slot.
  async function claimRuns(stopped: () => boolean): Promise<void> {
    // A chat run takes no slot (ADR 0038): a person waits for its reply. The runner claims each queued chat run, also
    // when no slot is free or a wakeup waits for one.
    while (!leaseGone() && !stopped()) {
      const before = claimStop;
      if (await claimOne("chat", stopped)) continue;
      // The chat claim stopped the claims: the runner claims no more runs in this tick.
      if (claimStop && claimStop !== before) return;
      break;
    }
    // The awaits of claim can free a slot. A wakeup that waits for a slot gets it before a queued run. The api gives
    // the forced runs first.
    while (slots.free() && !slots.waiting() && !leaseGone() && !stopped()) {
      if (!(await claimOne("maxRuns", stopped))) return;
    }
    // Each slot of maxRuns is taken, or a wakeup waits for one: a forced run takes the forced slot. The wakeup keeps
    // its wait for a slot of maxRuns.
    while (slots.forcedFree() && (!slots.free() || slots.waiting()) && !leaseGone() && !stopped()) {
      if (!(await claimOne("forced", stopped))) return;
    }
  }

  // Claims one run, and starts its work in a slot. place: maxRuns, a run that is not a chat run, in a slot of maxRuns;
  // forced, only a forced run, in the forced slot; chat, only a chat run, in no slot. False when the claim gave no run,
  // stopped, or the chat claim gave a run that is not a chat run: the runner claims no more runs of the place in this
  // tick.
  async function claimOne(place: Place, stopped: () => boolean): Promise<boolean> {
    const inForced = place === "forced";
    let r: Run | null;
    try {
      // At the limit of the open PRs, or with a limit and no count, the claim skips each dev run that is not forced. A
      // forced run, in either slot, does not wait for the limit. The chat claim gives only chat runs.
      r = await client.runs.claim(
        inForced
          ? { runner: runner, forced: true }
          : place === "chat"
            ? { runner: runner, chat: true }
            : { runner: runner, ...(holdsDev() && { skipDev: true }) },
      );
    } catch (err) {
      // After the stop or a lost lease, an unreadable run does not go into unfailed, and this runner does not fail
      // it. The heartbeat check skips a run that it cannot read, so the run stays running until a runner that reads
      // it, or the user, ends it.
      if (stopped()) return false;
      if (err instanceof UnreadableBodyError) {
        await stopClaim(`The claim response body cannot be read as JSON: ${message(err.cause)}`, stopped, place !== "chat");
        return false;
      }
      if (!(err instanceof UnreadableRunError)) throw err;
      await unreadable(err, stopped, place !== "chat");
      return false;
    }
    // A run that the claim gave after the stop or a lost lease gets no slot, no beats and no work. It has claimedAt
    // and no heartbeat, so the heartbeat check of the next runner, or of the runner that holds the lease, interrupts
    // it.
    if (stopped()) return false;
    if (claimStop && !(place === "chat" && claimStop.ofSlots)) {
      log("claim: the claim gave a readable run or no run. The runner claims runs again.");
      claimStop = null;
      await reportClaim(stopped);
      if (stopped()) return false;
    }
    if (!r) return false;
    // An api from before the chat claim (WT-929) does not read the chat key, and gives any queued run. The claim set
    // the run running, so it must run: it takes a slot of maxRuns, also when no slot is free. The chat claims of this
    // tick stop, so that the other queued runs do not go past maxRuns.
    const notChat = place === "chat" && r.kind !== "chat";
    if (notChat) log(`run ${r.id}: the chat claim gave a run of kind ${r.kind ?? "none"}. The run takes a slot of max_runs.`);
    const at: Place = notChat ? "maxRuns" : place;
    const key = r.issue ?? r.watchId ?? r.chatId!;
    if (slots.working(key)) {
      // 409 RUN_IS_STOPPED: the user stopped the run after the claim, and the api failed it.
      await client.runs
        .update(r.id, { status: "failed", error: `${r.issue ?? "The watch"} already has a run in progress in this runner.` })
        .catch((err) => {
          if (!isStopped(err)) throw err;
        });
      return !notChat;
    }
    if (inForced) log(`run ${r.id}: the run is forced, and takes the forced slot: max_runs is ${slots.maxRuns()}.`);
    // The claim set the run running. The beats start now, not at the turn: the Linear read can last up to its
    // timeout, the worktree and the checkout update have no time limit, and the heartbeat check of another runner
    // must not find the run stale. The turn of startRun takes these beats and stops them at its end, before the flush.
    const stopBeats = beat(r.id);
    const claimed = r;
    if (r.kind === "dev") {
      devRuns.set(r.id, r.watchId ?? r.id);
      countPrs();
    }
    slots.claim(
      key,
      r.id,
      (signal) =>
        work(claimed, stopBeats, signal)
          .catch((err) => log(`run ${claimed.id}: ${err}`))
          .finally(() => devRunEnded(claimed.id)),
      stopBeats,
      at,
    );
    return !notChat;
  }

  // Reads the open PRs of the team (pr-limit.ts) when the team has a limit. A failed read keeps the last value, and
  // logs once until a read succeeds. A read that fails also counts against everyMs: GET /in-progress is heavy, so
  // a failing api gets at most one read each everyMs.
  async function readOpenPrs(): Promise<void> {
    if (prLimit?.max() == null) {
      countPrs();
      return;
    }
    if (prsReadAt !== null && now() - prsReadAt < prLimit.everyMs) {
      countPrs();
      return;
    }
    const at = now();
    const ends = devRunEnds;
    const ended = [...endedDevRuns];
    try {
      const watches = await client.inProgress.list();
      prWatches = openPrWatches(watches, { team, closed: prLimit.closed });
      prsRead = true;
      for (const id of ended) endedDevRuns.delete(id);
    } catch (err) {
      const line = prsRead
        ? `claim: the runner cannot read the open PRs, so it keeps the last count: ${err}`
        : `claim: the runner cannot read the open PRs and has no count, so it claims no dev run that is not forced: ${err}`;
      if (line !== prReadError) log(line);
      prReadError = line;
      countPrs();
      return;
    } finally {
      // A dev run that ended during the read starts a read at the next claim.
      if (devRunEnds === ends) prsReadAt = at;
    }
    prReadError = null;
    countPrs();
  }

  // True when the claim skips each dev run that is not forced: the team is at its limit, or has a limit and the runner
  // has no count yet.
  function holdsDev(): boolean {
    return prLimit?.max() != null && (!prsRead || atPrLimit(prs));
  }

  // A dev run of this runner ended: it counts until a read that starts after its end, and the next claim reads.
  function devRunEnded(runId: string): void {
    const watchId = devRuns.get(runId);
    if (watchId === undefined) return;
    devRuns.delete(runId);
    endedDevRuns.add(watchId);
    devRunEnds += 1;
    prsReadAt = null;
  }

  // Counts the open PRs: the watches of the last read, and the dev runs of this runner that run or that ended after the
  // start of that read. The runner logs the start and the end of the hold of the dev runs, and each change of the count
  // during the hold.
  function countPrs(): void {
    const limit = prLimit?.max() ?? null;
    prs = limit === null || !prsRead ? null : { count: new Set([...prWatches, ...devRuns.values(), ...endedDevRuns]).size, limit };
    const line = atPrLimit(prs) ? `claim: ${prLimitReason(prs!)}, so the runner claims no dev run that is not forced.` : null;
    if (line !== null && line !== prLine) log(line);
    if (line === null && prLine !== null) log("claim: the open PRs are under the limit, so the runner claims dev runs again.");
    prLine = line;
  }

  // Holds each queued dev run with an open blocker that has an active dev run and no branch on origin, or with two
  // or more open blockers that have a branch, or while open work of its team changes a path of the Paths: line of
  // its issue (ADR 0042). Frees each held run that has none of them. The claim skips a held run, so
  // the claim after this check gets a free run. A check that fails leaves the run as it is, and the next poll checks
  // it again. The check skips a queued run that the runner cannot read: it cannot read its hold. A newer runner
  // holds it, or the claim of this runner fails it. The signal of the claim and the stop of the runner abort the check.
  async function holdQueued(stopped: () => boolean, signal: AbortSignal | undefined): Promise<void> {
    let queued: Run[];
    try {
      ({ runs: queued } = await client.runs.listReadable({ status: "queued" }));
    } catch (err) {
      if (stopped()) return;
      log(`hold check: the runner cannot list the queued runs: ${err}`);
      return;
    }
    if (stopped()) return;
    const dev = queued.filter((r) => r.kind === "dev" && !r.worktree);
    for (const id of holdLines.keys()) if (!dev.some((r) => r.id === id)) holdLines.delete(id);
    const check = order.check(AbortSignal.any(signal ? [signal, runnerStop.signal] : [runnerStop.signal]));
    for (const r of dev) {
      try {
        const { heldBy, heldByPaths } = await check(r);
        if (stopped()) return;
        if (heldBy.join() === r.heldBy.join() && JSON.stringify(heldByPaths) === JSON.stringify(r.heldByPaths)) continue;
        await client.runs.update(r.id, { heldBy, heldByPaths });
        if (stopped()) return;
        const free = r.heldBy.length === 0 && r.heldByPaths.length > 0 ? "waits for no open work with the same paths" : "waits for no blocker";
        holdLine(r.id, heldBy.length || heldByPaths.length ? waitLine(heldBy, heldByPaths) : free);
      } catch (err) {
        // A read that fails after the stop or a lost lease logs no line, and the check of the next run does not start.
        if (stopped()) return;
        holdLine(r.id, `the hold check failed: ${masked(message(err), env)}`);
      }
    }
  }

  // The line of a hold: the blockers, else each issue of open work with the same paths, for example
  // "waits for WT-993 (same paths: docs/team-tokens.md)".
  function waitLine(heldBy: string[], heldByPaths: HeldByPaths[]): string {
    if (heldBy.length) return `waits for ${heldBy.join(", ")}`;
    return `waits for ${heldByPaths.map((h) => `${h.issue} (same paths: ${h.paths.join(", ")})`).join(", ")}`;
  }

  function holdLine(runId: string, line: string): void {
    if (holdLines.get(runId) === line) return;
    holdLines.set(runId, line);
    log(`run ${runId}: ${line}`);
  }

  // The API set the run running, and this runner cannot read it. The runner fails it by its ID, so that
  // it does not block its watch and its issue. The next tick claims again. ofSlots: a claim of a slot gave the run.
  async function unreadable(err: UnreadableRunError, stopped: () => boolean, ofSlots: boolean): Promise<void> {
    if (stopped()) return;
    if (err.runId === null) {
      await stopClaim(unparsed(err), stopped, ofSlots);
      return;
    }
    const raw = err.raw as { kind?: unknown };
    const error =
      typeof raw.kind === "string" && !RunKind.safeParse(raw.kind).success
        ? `This runner does not know the kind ${raw.kind}. Restart the runner.`
        : err.message;
    log(`claim: ${err.message}`);
    unfailed.set(err.runId, error);
    await failUnfailed(stopped);
  }

  // The contract version of the api, before each claim. Null: the claim goes on, and a version stop stays until
  // the claim clears it.
  const apiContract = contractReader(
    client,
    log,
    (err) => `claim: the runner cannot read the contract version of the api, so it claims without the check: ${err}`,
  );

  // The runner stops claiming, and backs off with each stop in a row. A version stop and a stop for an
  // unreadable claim each have their own series. ofSlots: a claim of a slot made the stop, not the chat claim and not
  // the version check.
  async function stopClaim(reason: string, stopped: () => boolean, ofSlots = false): Promise<void> {
    const stop = contractStop(team);
    if (claimStop && (claimStop.reason === stop) !== (reason === stop)) claimStop = null;
    const delay = claimStop ? Math.min(claimStop.delay * 2, CLAIM_RETRY_MAX_MS) : claimRetryMs;
    const at = now();
    claimStop = { reason: brief(reason), since: claimStop?.since ?? at, retryAt: at + delay, delay, ofSlots };
    log(`claim: ${claimStop.reason}. The runner stops claiming runs until ${new Date(claimStop.retryAt).toISOString()}.`);
    await reportClaim(stopped);
  }

  // Tells the API the state of the claim, the pause at a usage limit and the turns of the slots, with the repo, the
  // contract version, the host and the code version of the runner, when the API does not have it yet. Each claim
  // sends the report at its start and at its end, when the turns, the repo, the state of the target repo or the check of
  // the Linear team changed.
  // A failed report logs, and the next claim tries again. A 409 log gives the pid of the holder and the end of its
  // lease. A runner that lost the lease sends no report. The state of the claim still changes.
  async function reportClaim(stopped: () => boolean): Promise<void> {
    if (leaseGone() || stopped()) return;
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
    const turns = slots.counts();
    const target = repo();
    // Each report reads the Makefile again, so a change of the Makefile or a new worktree failure sends a report.
    const targetState = targetRepo
      ? await targetRepo().catch((err: unknown) => {
          log(`claim: the runner cannot read the state of the target repo: ${message(err)}`);
          return null;
        })
      : null;
    if (leaseGone() || stopped()) return;
    // A new answer of the same check sends no report: only a change of the key or the problem does.
    const linear = linearCheck?.() ?? null;
    const json = JSON.stringify([claimStopReport, usageLimit, turns, target, prs, targetState, linear && [linear.key, linear.problem]]);
    if (json === reportedClaim) return;
    try {
      await client.runner.report({
        claimStop: claimStopReport,
        usageLimit,
        repo: target,
        contract: CONTRACT_VERSION,
        slots: turns,
        host: identity?.host ?? null,
        code: identity?.code ?? null,
        runner,
        openPrs: prs,
        targetRepo: targetState,
        linear,
      });
      reportedClaim = json;
    } catch (err) {
      const holder = err instanceof ApiRequestError && err.status === 409 ? RunnerLease.safeParse(err.raw) : undefined;
      if (holder?.success) {
        log(
          `claim: the runner cannot report the state of its claim. The runner with pid ${holder.data.pid} holds the lease until ${holder.data.expiresAt}, and the api did not store the report. The next claim tries again.`,
        );
        return;
      }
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

  // Reads the drain record of the team. A read that fails keeps the record of the last read that succeeded, and
  // drained ends its hold at its until. When no read succeeded yet, a read that fails gives no record, and the
  // runner claims as usual. The runner logs the failure once, until a read succeeds.
  async function readDrain(): Promise<void> {
    try {
      drain = (await client.runner.get()).drain;
      drainUnread = false;
    } catch (err) {
      if (drain === undefined) drain = null;
      if (!drainUnread) {
        log(
          drain
            ? `drain: the runner cannot read the drain record, so it keeps the drain record of the last read: ${err}`
            : `drain: the runner cannot read the drain record, so it claims and resumes runs as usual: ${err}`,
        );
      }
      drainUnread = true;
    }
  }

  // True while the drain record names this runner and its until has not passed. Logs the start, each new until,
  // and the end once. After a read that failed, the record of the last read that succeeded stays.
  function drained(): boolean {
    const until = drain && drain.runner === runner && Date.parse(drain.until) > now() ? drain.until : null;
    if (until && until !== loggedDrain) {
      log(`drain: the runner claims no run and resumes no run until ${until}. The runs in progress go on.`);
    } else if (!until && loggedDrain !== null) {
      log("drain: the drain ended. The runner claims and resumes runs again.");
    }
    loggedDrain = until;
    return until !== null;
  }

  // A turn hit a usage limit. A pause that holds keeps its start, and ends at the later end.
  function holdUsage(until: number, limit: string | null): void {
    const at = now();
    const held = usageHit && usageHit.until > at ? usageHit : null;
    usageHit = { since: held?.since ?? at, until: Math.max(until, held?.until ?? 0), limit: limit ?? held?.limit ?? null };
  }

  return {
    claim,
    // Aborts the setup of each claimed run, and of each later one, with SETUP_RUNNER_STOP: make worktree gets its
    // SIGTERM at once. A turn that started goes on. The claim task ends after make or git exits.
    abortSetups: () => runnerStop.abort(SETUP_RUNNER_STOP),
    // Reads the pause of the pending wakeups.
    readPause: (pending: Wakeup[]) => {
      storedPause = pauseOf(pending);
    },
    usagePaused,
    readDrain,
    drained,
    holdUsage,
    skipUnreadable,
    // True when the claim failed to fail the unreadable run, and tries again.
    unfailed: (runId: string) => unfailed.has(runId),
    // The poll resumes a run. A dev run counts as an open PR at once, until devRunEnded at the end of the resume.
    devRunResumed: (r: Run) => {
      if (r.kind !== "dev") return;
      devRuns.set(r.id, r.watchId ?? r.id);
      countPrs();
    },
    devRunEnded,
  };
}
