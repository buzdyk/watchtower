import type { OpsAction, OpsFollowUp } from "@watchtower/contract";
import { KILL_GRACE_MS } from "./ops-exec.ts";
import { MAKE_STATE } from "./run-env.ts";

export type Step = readonly [string, ...string[]];

export const FETCH_STEP = "git fetch origin main";
export const FF_MERGE_STEP = "git merge --ff-only origin/main";
export const MERGE_STEP = "git merge --no-edit origin/main";
export const PUSH_STEP = "git push origin main";
// The fast-forward of the checkout to the merge commit of the resolver session of op_resolve (ADR 0041). The sha comes
// from git, not from the agent: the supervisor reads it in the scratch worktree and checks it.
export const resolvedStep = (sha: string) => `git merge --ff-only ${sha}`;
export const isResolvedStep = (step: string | null) => step !== null && /^git merge --ff-only [0-9a-f]{40,64}$/.test(step);

export const step = (line: string) => line.split(" ") as unknown as Step;

const PULL_STEPS: readonly Step[] = [step(FETCH_STEP), step(FF_MERGE_STEP), ["make", "install"]];
// The steps of pull and release when main has commits that origin/main does not have (ADR 0035): a merge of
// origin/main into these commits, then the push of main.
const LOCAL_COMMITS_STEPS: readonly Step[] = [step(FETCH_STEP), step(MERGE_STEP), step(PUSH_STEP), ["make", "install"]];

// The fixed command of each ops action (ADR 0017, ADR 0023), as steps. A step runs only when the step before it
// exits 0, as with && in a shell. No input of the agent or of a route goes into a step. release: the steps of pull,
// then the steps of the follow-up that pullFollowUp names for the files since the previous release, when it names one.
// pull and release: the steps of a checkout with no local commits. actionSteps gives the steps for each checkout.
export const OPS_COMMANDS: Record<OpsAction, readonly Step[]> = {
  runner: [["make", "runner"]],
  pull: PULL_STEPS,
  up: [["make", "up"]],
  release: PULL_STEPS,
};

// The steps of the action for a checkout with ahead commits that origin/main does not have, after the fetch. Only
// pull and release have other steps when ahead is more than 0 (ADR 0035).
export function actionSteps(action: OpsAction, ahead = 0): readonly Step[] {
  return (action === "pull" || action === "release") && ahead > 0 ? LOCAL_COMMITS_STEPS : OPS_COMMANDS[action];
}

const stepsText = (steps: readonly Step[]) => steps.map((step) => step.join(" ")).join(" && ");

// The command of the action as one line, for the prompt and the messages. ahead: the commits of main that
// origin/main does not have, after the fetch.
export function commandText(action: OpsAction, ahead = 0): string {
  const text = stepsText(actionSteps(action, ahead));
  return action === "release"
    ? `${text}, then ${stepsText(OPS_COMMANDS.up)} or ${stepsText(OPS_COMMANDS.runner)} when the files since the previous release name it as the follow-up`
    : text;
}

// The contract version of the api, as GET /health gives it: the argument of watchtower install.
export const CONTRACT_PATTERN = /^[0-9a-f]{64}$/;

// The steps of runner in a project devcontainer, a team other than WT (ADR 0033, Ops and Runner package): the bin
// of the runner package installs the package again at the contract version of the api, then starts the runner
// again on it. No input of the agent goes into a step: the contract comes from the api and matches CONTRACT_PATTERN.
export const projectRunnerSteps = (contract: string): readonly Step[] => [
  ["watchtower", "install", contract],
  ["watchtower", "runner"],
];

// The command of runner in a project as one line, with <contract> for the version: the prompt, the messages and the
// note of op_execute have the same text for each version.
export const PROJECT_RUNNER_COMMAND = stepsText(projectRunnerSteps("<contract>"));

// The commands of the action as one line: for pull and release, the command with no local commits and the command
// with local commits. For the tools of the ops agent, before the agent reads the checkout.
export function commandsText(action: OpsAction): string {
  if (action !== "pull" && action !== "release") return commandText(action);
  return `${commandText(action)}. When main has commits that origin/main does not have: ${commandText(action, 1)}`;
}

// The services of the stack, as SERVICES of the Makefile.
export const SERVICES = ["watchtower-db", "watchtower-api", "watchtower-web", "watchtower-browser"] as const;
// The services that watch the files of the checkout: tsx watch of the api and the dev server of Vite read a file when
// it changes. On the virtiofs mount of a Mac host, git cannot unlink a file that a process has open, and the merge
// fails with "unable to unlink". So the supervisor pauses these services for the merge step and its cleanup.
export const WATCHERS: readonly string[] = ["watchtower-api", "watchtower-web"];
// The most tries of each command of the cleanup after a failed merge: the remove of an untracked file, the restore of
// the tracked files, and the unpause of the watchers. retryMs of createOps is the wait between two tries.
export const CLEANUP_TRIES = 3;
// The wait between two tries of a command of the cleanup, retryMs of createOps. The unpause waits at most this time.
export const RETRY_MS = 1_000;
// The most time that a watcher stays paused, from the first pause to the end of the unpause. The paused api answers
// no call, so this time stays below the timeout of the calls of the api client (DEFAULT_TIMEOUT_MS) and the lease of
// the runner (LEASE_TTL_MS). It is the sum of the timers and the timeouts of the pause, not a bound of the wall clock:
// a timer that fires late and the read of .env before the unpause add their time, some milliseconds. The timeout of
// the calls and the lease are 5 s and more above PAUSE_MAX_MS, so this time does not change them.
export const PAUSE_MAX_MS = 25_000;
// The most time that each docker compose pause and unpause of the pause of the watchers runs, before its SIGTERM.
export const DOCKER_TIMEOUT_MS = 3_000;
// The most time of the docker compose ps before the pause of the watchers. It runs before the first pause, so it is not
// in PAUSE_MAX_MS. A cold Docker Desktop can take more than DOCKER_TIMEOUT_MS, and a ps that times out pauses no
// watcher.
export const DOCKER_PS_TIMEOUT_MS = 10_000;
// The output of docker compose unpause on a container that is not paused: "Container <id> is not paused".
export const NOT_PAUSED = /is not paused/;

// The most time of one docker compose pause or unpause: its timeout, then the time to exit after the SIGTERM.
export const DOCKER_MAX_MS = DOCKER_TIMEOUT_MS + KILL_GRACE_MS;
// The most time of the unpause of a watcher: CLEANUP_TRIES tries, with RETRY_MS between two tries. The watchers
// unpause at the same time, each with its own tries.
export const UNPAUSE_MAX_MS = CLEANUP_TRIES * DOCKER_MAX_MS + (CLEANUP_TRIES - 1) * RETRY_MS;
// The time from the first pause to the start of the unpause, when the merge step and its cleanup run longer. Then the
// unpause ends by PAUSE_MAX_MS. The pauses run at the same time, so they end by DOCKER_MAX_MS, before this time.
export const PAUSE_TIMER_MS = PAUSE_MAX_MS - UNPAUSE_MAX_MS;
// The most time that git fetch origin main of op_check and op_execute runs, as the fetches of checkout.ts and github.ts.
export const FETCH_TIMEOUT_MS = 60_000;
// The most time that the merge of a pull runs: git merge --ff-only origin/main, or git merge --no-edit origin/main.
export const MERGE_TIMEOUT_MS = 60_000;
// The most time that git push origin main of a pull runs.
export const PUSH_TIMEOUT_MS = 120_000;
// The most time of each git command of the removal of the scratch worktree of op_resolve. A git command that hangs
// does not hold the turn of the ops agent, the idle and the halt of the supervisor: after the timeout it exits with a
// code other than 0, and the removal goes on.
export const SCRATCH_GIT_TIMEOUT_MS = 30_000;
// The most time of the test phase of op_resolve (ADR 0041): the install, the tests of each conflicted package and the
// type check, from the start of the first command to the end of the last.
export const TEST_PHASE_TIMEOUT_MS = 20 * 60_000;
// The end of the test phase that the tests of the packages do not get: the time of the type check after them. Each test
// command ends at the latest this time before the deadline of the phase (WT-1154).
export const TYPECHECK_RESERVE_MS = 5 * 60_000;
// The least time of a test command over TYPECHECK_RESERVE_MS. With less, the command does not start: a test that the
// supervisor kills at once tells nothing about the tests (WT-1154).
export const TEST_MIN_MS = 60_000;
// The install of the dependencies of a scratch worktree, when the repo has it: one install at a time.
export const INSTALL_DEPS = "scripts/install-deps";
// The most time that make install of a pull runs, and watchtower install of runner in a project.
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
// The timeout of each step of a pull (ADR 0017, ADR 0035), by its line. A step that runs longer exits 124, and the
// steps after it do not run. make up and make runner have no timeout.
export const STEP_TIMEOUTS: Readonly<Record<string, number>> = {
  [FETCH_STEP]: FETCH_TIMEOUT_MS,
  [FF_MERGE_STEP]: MERGE_TIMEOUT_MS,
  [MERGE_STEP]: MERGE_TIMEOUT_MS,
  [PUSH_STEP]: PUSH_TIMEOUT_MS,
  "make install": INSTALL_TIMEOUT_MS,
};
// The reads of the file lists of git. With -z, git gives each path as it is, with no quotes, also a path with a
// character that is not ASCII, and ends each path with NUL. core.quotePath=false also stops these quotes.
const NO_QUOTES = ["-c", "core.quotePath=false"];
// The read of the files that changed between two revisions: git diff --name-only -z --no-renames <from> <to>. With
// --no-renames, git gives a renamed file as the delete of the old path and the add of the new path, so the list has
// both paths.
export const FILES_READ = [...NO_QUOTES, "diff", "--name-only", "-z", "--no-renames"];
// The read of the newest commit that both HEAD and origin/main have: the end of the range of the main line of a
// release.
export const MERGE_BASE_READ = ["merge-base", "HEAD", "origin/main"];
// The read of the files with a conflict of a merge in progress.
export const CONFLICTS_READ = [...FILES_READ, "--diff-filter=U"];
// The read of the paths that origin/main adds to HEAD, before the merge step: a failed merge can write them as
// untracked files. With --no-renames, the new path of a renamed file is an added path too.
export const ADDED_READ = [...FILES_READ, "--diff-filter=A", "HEAD", "origin/main"];
// The same read for the commit that the merge step moves HEAD to: origin/main, or the merge commit of op_resolve.
export const addedRead = (target: string) => [...FILES_READ, "--diff-filter=A", "HEAD", target];
// The read of each path that the merge changes, before the merge step: the tracked files that a failed merge can leave
// changed.
export const CHANGED_READ = [...FILES_READ, "HEAD", "origin/main"];
export const changedRead = (target: string) => [...FILES_READ, "HEAD", target];
// The restore of the paths that follow it to HEAD, in the index and in the work tree. A path that is in the index and
// not in HEAD goes from both.
// The paths are literal, not patterns: a path "a[b].ts" does not also match "ab.ts".
export const RESTORE = ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--"];
// The output of a merge that git refused before it changed a file: a local change or an untracked file is in the way.
// Then no cleanup runs: each changed or untracked file is of a person.
export const MERGE_REFUSED = /would be overwritten by merge/;
// The read of the untracked files among the paths that follow it. The paths are literal, not patterns. Without
// --exclude-standard, an ignored file is untracked too.
export const UNTRACKED_READ = ["--literal-pathspecs", ...NO_QUOTES, "ls-files", "-z", "--others", "--"];
// The read of the changed tracked files of the checkout.
export const STATUS_READ = [...NO_QUOTES, "status", "--porcelain", "-z", "--untracked-files=no"];
// The check of the merge of origin/main into the local commits, before the merge step (ADR 0041). It does not touch
// the index or the work tree. It exits 0 with no conflict, and 1 with a conflict or on some errors: parseMergeTree
// tells them apart.
export const MERGE_TREE_READ = ["merge-tree", "--write-tree", "--name-only", "-z", "origin/main", "HEAD"];
// The refresh of the stat data of the index before git merge --abort: a stale entry of a file that the merge changed
// makes the abort fail with "not uptodate" (ADR 0041). With a file with a conflict, it exits 1.
export const REFRESH = ["update-index", "--refresh"];
// The fallback when git merge --abort fails.
export const RESET_MERGE = ["reset", "--merge"];
// The read of the sha of origin/main just before the check of git merge-tree: op_resolve merges this commit.
export const ORIGIN_READ = ["rev-parse", "--verify", "origin/main^{commit}"];
// The scratch worktree of the resolver session of op_resolve, in the .worktrees directory of the checkout, and its
// branch (ADR 0041). Each ops run has its own.
export const scratchName = (runId: string) => `release-merge-${runId}`;
// The read of the parents of a commit: the commit, then each parent.
export const PARENTS_READ = ["rev-list", "--parents", "-n", "1"];
// The read of the changes of the scratch worktree: tracked and untracked files, not the ignored ones.
export const CLEAN_READ = [...NO_QUOTES, "status", "--porcelain", "-z"];
// The read of MERGE_HEAD: exit 0 when a merge is in progress, 1 when it is not.
export const MERGE_HEAD_READ = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
// The read of the full sha of HEAD.
export const HEAD_READ = ["rev-parse", "HEAD"];
// The steps that restart the runner. Their env has DRAIN=0: the supervisor drains in op_execute, so make does not drain
// a second time, or after the answer go-on of an older op (WT-818, WT-997). The drain hook of execute and
// executeProjectRunner runs just before each of these steps.
export const RESTART_STEPS = ["make runner", "make up", "watchtower runner"];

// The drain hook of execute and executeProjectRunner: runs just before a step of RESTART_STEPS, with that step. False
// skips that step and each step after it: a person stopped the drain (WT-997). The result then has stopped true.
export type BeforeRestart = (step: string) => Promise<boolean>;
export const RESTART_ENV = { DRAIN: "0" };

// The env of the push: git asks for no user name or password. The push uses the git credentials of the checkout.
export const PUSH_ENV = { GIT_TERMINAL_PROMPT: "0" };

// mergeInProgress: MERGE_HEAD exists, for example the merge of a person that is not committed yet. A merge with its
// conflicts resolved has no changed tracked files in git status, so changedFiles does not show it.
export type GitFacts = { branch: string; changedFiles: string[]; ahead: number; behind: number; mergeInProgress: boolean };

// The lock of the index of the checkout, at the path that git rev-parse --git-path index.lock gives: .git/index.lock,
// or in a worktree a path in the .git directory of the main checkout. A git that gets SIGKILL, as a step that times out
// does (WT-580), leaves it, and the next merge then fails with exit 128. stale: no git process of this container runs
// in the checkout. The scan does not see a git on the host. held: these git processes run in the checkout, or have a
// cwd that cannot be read. unknown: git cannot give the path of the lock, or the scan of /proc failed.
export type IndexLock = { state: "none" } | { state: "stale" } | { state: "held"; pids: number[] } | { state: "unknown"; error: string };

// The facts of a pull and a release: runner and up do not read the lock.
export type CheckoutFacts = GitFacts & { indexLock: IndexLock };

// The read of the path of the lock. A relative path is relative to the cwd of git, the checkout.
export const INDEX_LOCK_READ = ["rev-parse", "--git-path", "index.lock"];

// The exit code of a step that timed out: spawnExec gives it after the SIGTERM of the timeout, or after its SIGKILL.
export const TIMEOUT_EXIT = 124;

// The wait between two scans of /proc, while the git of a merge step that got SIGKILL still runs. The scans stop
// after KILL_GRACE_MS.
export const LOCK_SCAN_MS = 100;

// The removal of the index lock after a merge step that timed out (ADR 0017, docs/supervisor.md). reason: the
// condition that kept the lock. lock: the state of the lock after the merge step. error: the error of the removal.
export type LockCleanup =
  | { removed: true }
  | { removed: false; reason: "existed" | "not-killed" | "held" | "unknown" | "rm-failed"; lock: IndexLock; error?: string };


// The read of git merge-tree before the merge step: the files with a conflict, empty for none, or the error when git
// cannot do the check.
export type ConflictCheck = { conflicts: string[] } | { error: string };

// The commits of a check of git merge-tree that found a conflict: HEAD and origin/main as the check read them. A
// resolver session merges origin into head (ADR 0041).
export type ConflictRefs = { head: string; origin: string };

export type ExecuteResult = {
  exitCode: number;
  outputTail: string;
  // The step that failed, as one line. Null when each step exited 0.
  failedStep: string | null;
  // pull: the files that the merge changed: the fast-forward, or the merge commit of origin/main into the local
  // commits. Empty for a merge that was a no-op. None when git cannot read HEAD or the diff after the merge, also
  // after a merge that exited 0: then the files are not known. release: the files that changed between the previous
  // SHA and HEAD after the pull (ADR 0023). A release has none when the previous SHA is null, when git cannot read
  // the diff, or when the merge failed.
  changedFiles?: string[];
  // pull and release: true when the merge moved HEAD, also when the merge then timed out. None when git cannot read
  // HEAD after the merge: then the merge can have moved HEAD.
  headMoved?: boolean;
  // pull and release: the commits of main that origin/main did not have after the fetch. More than 0: the steps
  // merge origin/main into them and push main (ADR 0035).
  localCommits?: number;
  // pull and release: the files with a conflict of a merge that stopped with a merge in progress (MERGE_HEAD), as git
  // gave them before git merge --abort. None when git cannot read them: then aborted is set, and the files are not
  // known. None also when the supervisor ran no git merge --abort, as for aborted.
  conflicts?: string[];
  // pull and release: true when git merge --abort of a merge in progress exited 0, or git reset --merge after it did,
  // false when both failed. None when the supervisor ran no git merge --abort: no merge was in progress after the
  // merge, MERGE_HEAD existed before the merge step, or the merge did not run. The supervisor aborts only the merge of
  // the run.
  aborted?: boolean;
  // pull and release: true when git merge --abort failed and git reset --merge after it exited 0, false when it failed
  // too. None when the supervisor ran no git reset --merge.
  resetMerge?: boolean;
  // pull and release with local commits: the read of git merge-tree before the merge step (ADR 0041). With a
  // conflict or an error, no pause and no merge step ran, the merge step failed, and nothing in the checkout changed.
  // None when the check did not run: no local commits, or a step before it failed.
  conflictCheck?: ConflictCheck;
  // release with a conflict in conflictCheck: the commits of the check, for op_resolve. None when git cannot read
  // origin/main before the check.
  conflictRefs?: ConflictRefs;
  // release of op_resolve: the merge commit of the resolver session. The steps start with the fast-forward of the
  // checkout to it (resolvedStep), with no fetch and no check.
  resolvedSha?: string;
  // pull and release: true when git cannot read MERGE_HEAD before the merge step. Then the merge did not run, the
  // merge step failed with the exit code of the read, and the output has the read.
  mergeNotRun?: true;
  // pull and release: true when git refused the merge because a local change or an untracked file of a person is in
  // the way (MERGE_REFUSED). Then git changed no file, and no cleanup ran.
  mergeRefused?: true;
  // pull and release: the paths that the supervisor removed after a failed merge. They are untracked files
  // that origin/main adds, and that did not exist before the merge step. None when no cleanup ran, or when git cannot
  // read which of these paths are untracked: then nothing is removed, and keptFiles has each of them.
  removedFiles?: string[];
  // pull and release: the paths of origin/main that the failed merge wrote, and that stay after the cleanup: the
  // untracked files that the supervisor cannot remove. When git cannot read which paths are untracked, each path
  // that origin/main adds and that did not exist before the merge step. None when no cleanup ran.
  keptFiles?: string[];
  // pull and release: the tracked files that the failed merge changed and that the supervisor put back to HEAD. None
  // when no restore ran: the merge moved HEAD, git refused the merge, a merge stays in progress, or git cannot read the
  // paths of the merge. None also when git cannot read the changed files after the merge: then changesLeft is null.
  restoredFiles?: string[];
  // pull and release: the tracked files that keep changes of the failed merge after the restore. Null when git cannot
  // read the changed files after the merge. None when no restore ran, as for restoredFiles.
  changesLeft?: string[] | null;
  // pull and release: the removal of the index lock after a merge step that timed out. None when the merge step did
  // not time out, or no lock exists after it.
  lockCleanup?: LockCleanup;
  // pull and release: the watchers that the supervisor paused for the merge step, and that docker compose unpause
  // did not start again. None when each one runs again.
  stillPaused?: string[];
  // pull and release: the command that unpauses stillPaused, with the project of the checkout. None with no stillPaused.
  unpauseCommand?: string;
  // pull and release: true when the merge step and its cleanup ran longer than PAUSE_TIMER_MS, so the supervisor
  // unpaused the watchers before they ended.
  unpausedEarly?: true;
  // release: the previous SHA, the SHA of the newest done release. Null for the first release.
  prevSha?: string | null;
  // release: the follow-up of the files since the previous SHA, up when the files are not known, null for none. It
  // ran when each step before it exited 0, and a person did not stop the drain before it.
  followUp?: OpsFollowUp | null;
  // True when a person stopped the drain before the restart step (WT-997): that step and each step after it did not
  // run. exitCode is then 0 and failedStep null: each step that ran exited 0. stoppedStep is the step that did not run.
  stopped?: true;
  stoppedStep?: string;
};

// The env of a command has no WATCHTOWER_RUN: with it, make up starts no runner and make runner fails. The
// state of make (MAKE_STATE) goes too, as in the start of the runner by the Makefile. WORKTREE_RUNNER
// stays: the Makefile gives it to a supervisor in a worktree, so that make up there starts a runner again.
// SUPERVISOR_LOOP marks a supervisor of scripts/supervisor-loop. It goes too: a runner is not in the loop.
const NOT_IN_COMMAND_ENV = ["WATCHTOWER_RUN", "INIT_CWD", "SUPERVISOR_LOOP", ...MAKE_STATE.filter((key) => key !== "WORKTREE_RUNNER")];
// The state of the pnpm script that started the supervisor goes too. With npm_lifecycle_event=start and
// PNPM_SCRIPT_SRC_DIR of the runner package, the pnpm start of make runner skips that package as a
// recursion: "None of the selected packages has a start script", and no runner starts.
const PNPM_SCRIPT_STATE = /^(npm|pnpm)_/i;

export function commandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of NOT_IN_COMMAND_ENV) delete out[key];
  for (const key of Object.keys(out)) if (PNPM_SCRIPT_STATE.test(key)) delete out[key];
  return out;
}

// The env of the commands of the supervisor: commandEnv, with DRAIN=0, also over a DRAIN of the shell. make runner
// and make up of an ops run, and of the follow-up of a release, do not drain: op_execute drains before the command
// (WT-822, WT-997). commandEnv passes a DRAIN of its env on unchanged.
export function opsEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...commandEnv(env), DRAIN: "0" };
}
