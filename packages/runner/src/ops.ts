import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, rm, rmdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { OpsAction, OpsFollowUp, ReleaseCommit, ReleasePr, RunStackService } from "@watchtower/contract";
import { envValue } from "./dotenv.ts";
import { type OriginRead, readOrigin } from "./repos.ts";
import { MAKE_STATE, sessionEnv } from "./run-env.ts";

// The result of a command: its exit code, and its stdout and stderr in the order that they came. stdout and stderr:
// each stream on its own, for a caller that parses stdout. A fake exec can give only output. killed: after a timeout,
// true when the command still ran at the SIGKILL of the timeout, false when it exited on the SIGTERM. pid: after a
// timeout, the pid of the command. None with no timeout.
export type ExecResult = { exitCode: number; output: string; stdout?: string; stderr?: string; killed?: boolean; pid?: number };
// timeout: the most milliseconds that the command runs. After it, the command is killed and the result is not 0.
// An abort of the signal kills the process group of the command, and the result settles at once. With inSession, the
// command stays in the session of the caller, and an abort kills it as the timeout does: see StreamsOptions. whole: the
// result keeps all of the output, for a caller that parses it. Without it, the result can keep only the end of the
// output.
export type Exec = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; whole?: boolean; inSession?: boolean; killGrace?: number },
) => Promise<ExecResult>;

type Step = readonly [string, ...string[]];

export const FETCH_STEP = "git fetch origin main";
export const FF_MERGE_STEP = "git merge --ff-only origin/main";
export const MERGE_STEP = "git merge --no-edit origin/main";
export const PUSH_STEP = "git push origin main";
// The fast-forward of the checkout to the merge commit of the resolver session of op_resolve (ADR 0041). The sha comes
// from git, not from the agent: the supervisor reads it in the scratch worktree and checks it.
export const resolvedStep = (sha: string) => `git merge --ff-only ${sha}`;
export const isResolvedStep = (step: string | null) => step !== null && /^git merge --ff-only [0-9a-f]{40,64}$/.test(step);

const step = (line: string) => line.split(" ") as unknown as Step;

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

// The most characters of output that a result keeps: the end of the output.
export const OUTPUT_TAIL = 4000;
// The most characters of output that spawnExec keeps without whole: the end of the output.
export const EXEC_OUTPUT_MAX = 4 * OUTPUT_TAIL;
// The most lines of .data/runner.log that a result keeps.
const LOG_LINES = 40;
// The most time that a command of spawnExec has to exit after the SIGTERM of its timeout. After it, the command
// gets SIGKILL.
export const KILL_GRACE_MS = 2_000;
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
const addedRead = (target: string) => [...FILES_READ, "--diff-filter=A", "HEAD", target];
// The read of each path that the merge changes, before the merge step: the tracked files that a failed merge can leave
// changed.
export const CHANGED_READ = [...FILES_READ, "HEAD", "origin/main"];
const changedRead = (target: string) => [...FILES_READ, "HEAD", target];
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
const PARENTS_READ = ["rev-list", "--parents", "-n", "1"];
// The read of the changes of the scratch worktree: tracked and untracked files, not the ignored ones.
const CLEAN_READ = [...NO_QUOTES, "status", "--porcelain", "-z"];
// The read of MERGE_HEAD: exit 0 when a merge is in progress, 1 when it is not.
const MERGE_HEAD_READ = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
// The read of the full sha of HEAD.
const HEAD_READ = ["rev-parse", "HEAD"];
// The steps that restart the runner. Their env has DRAIN=0: the supervisor drains in op_execute, so make does not drain
// a second time, or after the answer go-on of an older op (WT-818, WT-997). The drain hook of execute and
// executeProjectRunner runs just before each of these steps.
const RESTART_STEPS = ["make runner", "make up", "watchtower runner"];

// The drain hook of execute and executeProjectRunner: runs just before a step of RESTART_STEPS, with that step. False
// skips that step and each step after it: a person stopped the drain (WT-997). The result then has stopped true.
export type BeforeRestart = (step: string) => Promise<boolean>;
export const RESTART_ENV = { DRAIN: "0" };

// The env of the push: git asks for no user name or password. The push uses the git credentials of the checkout.
const PUSH_ENV = { GIT_TERMINAL_PROMPT: "0" };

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

export type OpsPort = ReturnType<typeof createOps>;

// One command of the test phase of op_resolve, as its file and arguments.
export type TestCommand = readonly [string, ...string[]];

// The result of one command of the test phase. timedOut: the timeout killed the command.
export type TestPhaseRun = { exitCode: number; output: string; timedOut: boolean };

// The packages of the conflicted files (packages/<pkg>/...), each once, in sorted order.
export function conflictedPackages(files: string[]): string[] {
  return [...new Set(files.flatMap((f) => /^packages\/([^/]+)\/./.exec(f)?.[1] ?? []))].toSorted();
}

// The commands of the test phase of op_resolve (ADR 0041), in order: the install of the dependencies, the tests of each
// package in packages (conflictedPackages) in sorted order, then the type check. installDeps: the repo has
// scripts/install-deps, else the install is pnpm install --frozen-lockfile. With --fail-if-no-match, a filter that
// matches no package exits 1: pnpm exits 0 without it, and a test that did not run does not count as a pass.
export function testPhaseCommands(packages: string[], installDeps: boolean): TestCommand[] {
  return [
    installDeps ? [INSTALL_DEPS] : ["pnpm", "install", "--frozen-lockfile"],
    ...packages.toSorted().map((p): TestCommand => ["pnpm", "--filter", `@watchtower/${p}`, "--fail-if-no-match", "test"]),
    ["pnpm", "typecheck"],
  ];
}

// The paths that origin/main adds to HEAD, read before the merge step. existed: the paths and the directories of the
// paths that existed in the work tree then.
type Added = { paths: string[]; existed: Set<string> };
// The paths that the merge changes, and the changed tracked files of the checkout, both read before the merge step.
// The restore after a failed merge puts back only a path of paths that was not changed before.
type Touched = { paths: Set<string>; changed: Set<string> };

// The directories of a path of git, the deepest first: "a/b/c.txt" gives "a/b" and "a".
function parents(path: string): string[] {
  const out: string[] = [];
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) out.push(path.slice(0, i));
  return out;
}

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

// The reads and the fixed commands of the supervisor, in the checkout at cwd. Each call runs exec with a
// fixed file and fixed arguments.
// retryMs: the wait between two tries of a command of the cleanup after a failed merge (CLEANUP_TRIES). log: the
// stderr of the supervisor, for a watcher that stays paused: the summary goes out through the api, which can be paused.
export function createOps({
  exec,
  cwd,
  env = process.env,
  retryMs = RETRY_MS,
  log = console.error,
  proc = "/proc",
  self = process.pid,
  origin = readOrigin,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  killGrace = KILL_GRACE_MS,
}: {
  exec: Exec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  retryMs?: number;
  log?: (line: string) => void;
  // The /proc of the scan for the git processes of the checkout, and the pid of the supervisor, which the scan skips.
  proc?: string;
  self?: number;
  // The GitHub repo of the origin of the checkout by its current name (readOrigin), for the URLs of mergedPrs.
  origin?: (cwd: string) => Promise<OriginRead>;
  // The wait between two scans of /proc for the git of a merge step that got SIGKILL (LOCK_SCAN_MS).
  sleep?: (ms: number) => Promise<void>;
  // The milliseconds from the SIGTERM to the SIGKILL of a command of the test phase (runTest), KILL_GRACE_MS.
  killGrace?: number;
}) {
  const options = { cwd, env: opsEnv(env) };
  const run = (file: string, ...args: string[]) => exec(file, args, options);
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, retryMs));

  // The stdout of a git read, trimmed. Throws with the output when git fails.
  async function git(...args: string[]): Promise<string> {
    return (await gitOutput(args)).trim();
  }

  // The stdout of a git read, not trimmed: git status --porcelain starts a line with a space. whole: the output
  // keeps all of the lines, for a read that parses each line. A warning of git on stderr is not in the value: warn
  // gets the result of a read that exits 0, for its stderr.
  async function gitOutput(args: string[], whole = false, warn?: (read: ExecResult) => void): Promise<string> {
    const read = await exec("git", args, { ...options, ...(whole ? { whole } : {}) });
    if (read.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited with ${read.exitCode}: ${tail(read.output.trim(), 500) || "no output"}`);
    warn?.(read);
    return stdoutOf(read);
  }

  // Fetches origin main, so that the counts of checkout() are against the origin/main of now. Throws with the
  // tail of the git output when git fails.
  async function fetch(): Promise<void> {
    const { exitCode, output } = await exec("git", ["fetch", "origin", "main"], { ...options, timeout: FETCH_TIMEOUT_MS });
    if (exitCode !== 0) throw new Error(tail(output.trim(), 500) || `git exited with ${exitCode}`);
  }

  async function checkout(): Promise<GitFacts> {
    const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    const changedFiles = parseStatus(await gitOutput(STATUS_READ, true));
    const [ahead = 0, behind = 0] = (await git("rev-list", "--left-right", "--count", "HEAD...origin/main")).split(/\s+/).map(Number);
    return { branch, changedFiles, ahead, behind, mergeInProgress: await mergeHead() };
  }

  // The facts of a pull and a release: checkout(), the path of the lock, then the lock. The scan comes after the git
  // reads, so that they do not count in it.
  async function pullCheckout(): Promise<CheckoutFacts> {
    const facts = await checkout();
    const path = await lockPath().catch((err: Error) => err);
    return { ...facts, indexLock: path instanceof Error ? { state: "unknown", error: path.message } : await indexLock(path) };
  }

  // The absolute path of the lock. Throws when git cannot give it.
  async function lockPath(): Promise<string> {
    const path = await git(...INDEX_LOCK_READ);
    return isAbsolute(path) ? path : join(cwd, path);
  }

  // True when the lock at path exists. Throws when the supervisor cannot read whether it exists. ENOTDIR: a directory
  // of the path is a file, so the lock cannot exist.
  async function lockExists(path: string): Promise<boolean> {
    return lstat(path).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
        throw new Error(`cannot read ${path}: ${err.message}`);
      },
    );
  }

  // The state of the lock at path. Throws when the supervisor cannot read whether the lock exists.
  async function indexLock(path: string): Promise<IndexLock> {
    if (!(await lockExists(path))) return { state: "none" };
    return lockHolders();
  }

  // The state of a lock that exists, from the scan of /proc: stale, held, or unknown when /proc cannot be read.
  async function lockHolders(): Promise<IndexLock> {
    try {
      const pids = await gitPids();
      return pids.length ? { state: "held", pids } : { state: "stale" };
    } catch (err) {
      return { state: "unknown", error: (err as Error).message };
    }
  }

  // The pids of the processes with comm git that run in the checkout, other than the supervisor. A process runs in the
  // checkout when its cwd is the checkout or a path in it, and no directory between the cwd and the checkout has a .git
  // entry: a path in a nested repo or worktree does not count. A zombie (state Z or X) does not count. A live git
  // process whose cwd cannot be read counts: it can run in the checkout. A process that ends during the scan has no
  // comm or no stat, and the scan skips it. Throws when /proc cannot be read.
  async function gitPids(): Promise<number[]> {
    const root = await realpath(cwd).catch(() => cwd);
    const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const found: number[] = [];
    for (const pid of pids) {
      if (pid === self) continue;
      const comm = await readFile(join(proc, String(pid), "comm"), "utf8").catch(() => null);
      if (comm?.trim() !== "git") continue;
      const stat = await readFile(join(proc, String(pid), "stat"), "utf8").catch(() => null);
      if (stat === null) continue;
      // The state is the field after the ")" of comm. comm can have a ")", so the parse starts after the last one.
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state === "Z" || state === "X") continue;
      const dir = await readlink(join(proc, String(pid), "cwd")).catch(() => null);
      if (dir === null || (await inCheckout(root, dir))) found.push(pid);
    }
    return found;
  }

  // True when dir is root, or a path in root with no .git entry in dir or in a directory between dir and root.
  async function inCheckout(root: string, dir: string): Promise<boolean> {
    if (dir !== root && !dir.startsWith(`${root}/`)) return false;
    for (let d = dir; d !== root; d = dirname(d)) {
      if (await lstat(join(d, ".git")).then(() => true, () => false)) return false;
    }
    return true;
  }

  // True when MERGE_HEAD exists. git rev-parse -q --verify exits 1 when it does not exist. Throws on each other exit
  // code: then git cannot read the checkout.
  async function mergeHead(): Promise<boolean> {
    const { exitCode, output } = await run("git", ...MERGE_HEAD_READ);
    if (exitCode === 0) return true;
    if (exitCode === 1) return false;
    throw new Error(`git ${MERGE_HEAD_READ.join(" ")} exited with ${exitCode}: ${tail(output.trim(), 500) || "no output"}`);
  }

  // The project name of .env wins over the shell, as in the Makefile.
  async function project(): Promise<string | null> {
    return envValue(await readFile(join(cwd, ".env"), "utf8").catch(() => ""), "COMPOSE_PROJECT_NAME");
  }

  // The arguments of docker compose for the project of the checkout.
  async function compose(...args: string[]): Promise<string[]> {
    const name = await project();
    return ["compose", ...(name ? ["-p", name] : []), ...args];
  }

  // The services of the stack, with a missing service as state "missing". timeout: the most time of docker compose ps.
  async function services(timeout?: number): Promise<RunStackService[]> {
    const args = await compose("ps", "--all", "--format", "json", ...SERVICES);
    const { exitCode, output } = await exec("docker", args, { ...options, ...(timeout ? { timeout } : {}) });
    if (exitCode !== 0) throw new Error(`docker compose ps exited with ${exitCode}: ${tail(output, 500)}`);
    const found = parseComposePs(output);
    return SERVICES.map((s) => found.find((f) => f.name === s) ?? { name: s, state: "missing", health: null });
  }

  const runnerPid = () => runnerPidOf(cwd);

  async function runnerLogTail(): Promise<string> {
    const file = await open(join(cwd, ".data", "runner.log")).catch(() => null);
    if (!file) return "";
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 16_384);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
      return lines(buffer.toString("utf8")).slice(-LOG_LINES).join("\n");
    } finally {
      await file.close();
    }
  }

  // Runs the fixed command of the action, step by step. Only pull and release read git around their steps. A
  // release runs the steps of the follow-up after the steps of the pull. prevSha: the previous SHA of a release.
  // ahead: the commits of main that origin/main does not have, after the fetch. With more than 0, the steps merge
  // origin/main into them and push main (ADR 0035).
  // beforeRestart: runs just before the step that restarts the runner, with that step. A release calls it only before
  // its follow-up, after the pull and make install. When it gives false, the steps end there (BeforeRestart).
  // resolved: release only, the merge commit of the resolver session of op_resolve (ADR 0041). The steps are then the
  // fast-forward to it, the push and make install, then the follow-up: no fetch, and no check of git merge-tree.
  async function execute(action: OpsAction, prevSha: string | null = null, ahead = 0, beforeRestart?: BeforeRestart, resolved?: string): Promise<ExecuteResult> {
    const pulls = action === "pull" || action === "release";
    if (resolved !== undefined && (action !== "release" || !FULL_SHA.test(resolved))) throw new Error(`the supervisor fast-forwards only a release to a full sha, not ${JSON.stringify(resolved)}`);
    // The commit that the merge step moves HEAD to.
    const target = resolved ?? "origin/main";
    let output = "";
    // A parsed git read that exits 0 with a warning on stderr: its command line and the warning go in the output.
    // line: the command line after "git".
    const warned = (line: string) => (read: ExecResult) => {
      if (read.exitCode === 0 && read.stderr) output += `$ git ${line}\n${read.stderr}${read.stderr.endsWith("\n") ? "" : "\n"}`;
    };
    // The full sha of HEAD. A warning of git on stderr goes in the output.
    const headSha = async () => (await gitOutput(HEAD_READ, false, warned(HEAD_READ.join(" ")))).trim();
    const before = pulls ? await headSha() : null;
    // HEAD after the merge, whatever its exit code: a merge that timed out can have moved HEAD. Null when the merge
    // did not run, or when git cannot read HEAD after the merge.
    let after: string | null = null;
    let merged = false;
    // True when git cannot read HEAD after the merge.
    let headUnknown = false;
    let followUp: OpsFollowUp | null = null;
    // The restart step that did not run: a person stopped the drain before it. Null when no stop.
    let stoppedStep: string | null = null;
    let stopped: Pick<ExecuteResult, "conflicts" | "aborted" | "resetMerge"> = {};
    // The read of git merge-tree before the merge step. Null when it did not run.
    let conflictCheck: ConflictCheck | null = null;
    // The commits of a check with a conflict. Null when there is no conflict, or git cannot read origin/main.
    let conflictRefs: ConflictRefs | null = null;
    // True when MERGE_HEAD did not exist before the merge step. Only then is a merge in progress after a failed merge
    // the merge of this run, which the supervisor aborts. A merge of a person stays.
    let mergeOfRun = false;
    // True when git cannot read MERGE_HEAD before the merge step: then the merge did not run.
    let mergeNotRun = false;
    // True when git refused the merge: it changed no file.
    let mergeRefused = false;
    // The paths that origin/main adds, read before the merge step, with the ones that existed in the work tree then.
    // Null when git cannot read them: then no cleanup runs after a failed merge.
    let added: Added | null = null;
    // The cleanup after a failed merge that did not move HEAD. None when no cleanup ran.
    let cleaned: Pick<ExecuteResult, "removedFiles" | "keptFiles"> = {};
    // The paths of the merge, read before the merge step. Null when git cannot read them: then no restore runs.
    let touched: Touched | null = null;
    // The restore of the tracked files after a failed merge that did not move HEAD. None when no restore ran.
    let restored: Pick<ExecuteResult, "restoredFiles" | "changesLeft"> = {};
    // The watchers that stay paused after the merge step.
    let stillPaused: string[] = [];
    // True when the timer of PAUSE_TIMER_MS unpaused the watchers before the merge step and its cleanup ended.
    let unpausedEarly = false;
    // Whether the index lock existed just before the merge step, or the error when the supervisor cannot read it.
    let lockBefore: { exists: boolean } | { error: string } = { error: "the merge step did not run" };
    // The removal of the index lock after a merge step that timed out. None when it did not time out, or no lock exists:
    // also a lock that goes before its removal.
    let lockCleanup: LockCleanup | undefined;
    const steps = async (list: readonly Step[]): Promise<ExecResult & { step: string | null }> => {
      for (const [file, ...args] of list) {
        const step = [file, ...args].join(" ");
        const env = step === PUSH_STEP ? { ...options.env, ...PUSH_ENV } : RESTART_STEPS.includes(step) ? { ...options.env, ...RESTART_ENV } : options.env;
        if (beforeRestart && RESTART_STEPS.includes(step) && !(await beforeRestart(step))) {
          output += `$ ${step}\nA person stopped the drain, so ${step} did not run.\n`;
          stoppedStep = step;
          return { exitCode: 0, output: "", step: null };
        }
        if (pulls && step === MERGE_STEP) {
          // git rev-parse -q --verify exits 1 when MERGE_HEAD does not exist. Each other exit code that is not 0: git
          // cannot read the checkout. Then the merge does not run, and the merge step fails with the output of the read.
          const read = await run("git", ...MERGE_HEAD_READ);
          if (read.exitCode !== 0 && read.exitCode !== 1) {
            output += `$ git ${MERGE_HEAD_READ.join(" ")}\n${read.output}git ${MERGE_HEAD_READ.join(" ")} exited with ${read.exitCode}, so ${MERGE_STEP} did not run.\n`;
            mergeNotRun = true;
            return { exitCode: read.exitCode, output: read.output, step };
          }
          mergeOfRun = read.exitCode === 1;
          // The check runs before the pause, while the api and the web app still run. With a conflict or an error,
          // the merge step fails and does not run, so nothing touches the work tree (ADR 0041).
          const originSha = action === "release" ? await originHead() : null;
          const check = await checkMerge();
          conflictCheck = check.result;
          if (before !== null && originSha !== null && "conflicts" in check.result && check.result.conflicts.length) conflictRefs = { head: before, origin: originSha };
          if (check.exitCode !== 0) return { exitCode: check.exitCode, output: "", step };
        }
        const merging = pulls && (step === FF_MERGE_STEP || step === MERGE_STEP || (resolved !== undefined && step === resolvedStep(resolved)));
        // The watchers pause for the merge step and its cleanup. The reads of the paths come after the pause, just
        // before the merge, so that the cleanup sees the changes of a person up to the merge.
        const paused = merging ? await pause() : null;
        if (merging) {
          added = await addedPaths();
          touched = await touchedPaths();
          lockBefore = await lockPath().then(lockExists).then(
            (exists) => ({ exists }),
            (err: Error) => ({ error: err.message }),
          );
        }
        let result: ExecResult;
        try {
          result = await exec(file, args, { ...options, env, timeout: STEP_TIMEOUTS[step] ?? (merging ? MERGE_TIMEOUT_MS : undefined) });
          output += `$ ${step}\n${result.output}`;
          if (merging) {
            merged = result.exitCode === 0;
            // A git that got SIGKILL leaves the index lock, and git merge --abort and git restore fail on it. So
            // the removal of the lock of the merge step comes first in the cleanup, whether HEAD moved or not.
            if (result.exitCode === TIMEOUT_EXIT) lockCleanup = await cleanLock(result.killed === true, result.pid);
            // A merge of origin/main into local commits that fails or times out can leave a merge in progress. The
            // supervisor aborts it: HEAD and the work tree go back to where they were (ADR 0035).
            if (step === MERGE_STEP && !merged && mergeOfRun) stopped = await abortMerge();
            // An error of git does not hide the exit code of the merge, and does not stop the steps: it goes in the
            // output. Then the facts of the pull are not known (ADR 0017).
            after = await headSha().catch((err: Error) => {
              output += `${err.message}\n`;
              headUnknown = true;
              return null;
            });
            // A merge that failed and did not move HEAD can leave the new files of origin/main as untracked files,
            // and changes to the tracked files that it changes. When HEAD moved, or git cannot read it, the files
            // can be in HEAD: they stay. A merge that git refused changed no file: each change is of a person.
            mergeRefused = !merged && MERGE_REFUSED.test(result.output);
            if (!merged && after !== null && after === before && !mergeRefused) {
              if (added) cleaned = await removeAdded(added);
              if (touched && (await noMergeInProgress())) restored = await restoreTouched(touched);
            }
          }
        } finally {
          if (paused) stillPaused = await paused.end();
        }
        if (result.exitCode !== 0) return { ...result, step };
      }
      return { exitCode: 0, output: "", step: null };
    };
    const first: readonly Step[] = resolved !== undefined ? [step(resolvedStep(resolved)), step(PUSH_STEP), ["make", "install"]] : pulls ? actionSteps(action, ahead) : OPS_COMMANDS[action];
    let end = await steps(first);
    const { changedFiles: mergeFiles, ...facts } = {
      ...(await pulled()),
      ...(pulls ? { localCommits: ahead, ...(lockCleanup ? { lockCleanup } : {}), ...stopped, ...cleaned, ...restored } : {}),
      ...(stillPaused.length ? { stillPaused, unpauseCommand: `docker ${(await compose("unpause", ...stillPaused)).join(" ")}` } : {}),
      ...(unpausedEarly ? { unpausedEarly: true as const } : {}),
      ...(mergeNotRun ? { mergeNotRun } : {}),
      ...(conflictCheck ? { conflictCheck } : {}),
      ...(conflictRefs ? { conflictRefs } : {}),
      ...(resolved !== undefined ? { resolvedSha: resolved } : {}),
      ...(mergeRefused ? { mergeRefused: true as const } : {}),
    };
    const release = action === "release" ? await sinceRelease() : {};
    if (action === "release" && end.exitCode === 0) {
      // No files: the previous SHA is null, or git cannot read the diff. Then up, which also restarts the runner.
      followUp = release.changedFiles ? pullFollowUp(release.changedFiles) : "up";
      if (followUp) end = await steps(OPS_COMMANDS[followUp]);
    }
    return {
      exitCode: end.exitCode,
      outputTail: tail(output),
      failedStep: end.step,
      ...(stoppedStep !== null ? { stopped: true as const, stoppedStep } : {}),
      // The files of a release are the files since prevSha, not the files of the merge.
      ...(action === "release" ? { ...facts, ...release, prevSha, followUp } : { ...facts, ...(mergeFiles ? { changedFiles: mergeFiles } : {}) }),
    };

    // After a merge step that timed out: removes the index lock when the git of the merge step left it. That is so
    // when the lock did not exist before the merge step, the git of the merge step got the SIGKILL of the timeout
    // (killed), and the scan of /proc finds no git process in the checkout. A git that exits on SIGTERM removes its
    // own lock, so a lock after it is of another git, for example a git on the host. Each other lock stays, and the
    // output says why. None when no lock exists, also when the lock goes before its removal. pid: the pid of the git of
    // the merge step.
    async function cleanLock(killed: boolean, pid: number | undefined): Promise<LockCleanup | undefined> {
      const keep = (reason: Exclude<LockCleanup, { removed: true }>["reason"], lock: IndexLock, why: string): LockCleanup => {
        output += `The supervisor did not remove the index lock: ${why}.\n`;
        return { removed: false, reason, lock };
      };
      const path = await lockPath().catch((err: Error) => err);
      if (path instanceof Error) return keep("unknown", { state: "unknown", error: path.message }, path.message);
      const exists = await lockExists(path).catch((err: Error) => err);
      if (exists instanceof Error) return keep("unknown", { state: "unknown", error: exists.message }, exists.message);
      if (!exists) return undefined;
      let lock = await lockHolders();
      if ("error" in lockBefore) return keep("existed", lock, `the supervisor cannot read whether it existed before the merge step: ${lockBefore.error}`);
      if (lockBefore.exists) return keep("existed", lock, "it existed before the merge step");
      if (!killed) return keep("not-killed", lock, "the merge step exited on the SIGTERM of its timeout, and git then removes its own lock, so the lock is of another git");
      // The git of the merge step can still run after the result of the timeout: in state D on a slow disk, it does
      // not exit on the SIGKILL, and the result comes KILL_GRACE_MS after the SIGKILL. While it is the only git in the checkout, the scan runs again, for up to KILL_GRACE_MS.
      // Only its pid counts: another git, also a child process of it, can hold the lock, and the lock then stays.
      const mergeGit = (l: IndexLock) => pid !== undefined && l.state === "held" && l.pids.every((p) => p === pid);
      for (let waited = 0; mergeGit(lock) && waited < KILL_GRACE_MS; waited += LOCK_SCAN_MS) {
        await sleep(LOCK_SCAN_MS);
        lock = await lockHolders();
      }
      if (lock.state === "held") return keep("held", lock, `git processes run in the checkout: pids ${lock.pids.join(", ")}`);
      if (lock.state === "unknown") return keep("unknown", lock, lock.error);
      // No force: a lock that goes before its removal, during the scans or just before it, is no removal of the
      // supervisor. Then no lock exists after the merge step, as when the merge step left none.
      try {
        await rm(path);
        output += `removed ${path}: the index lock that the merge step left when it timed out.\n`;
        return { removed: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          output += `${path} went before its removal.\n`;
          return undefined;
        }
        const error = (err as Error).message;
        output += `cannot remove ${path}: ${error}\n`;
        return { removed: false, reason: "rm-failed", lock, error };
      }
    }

    // The full sha of origin/main, or null when git cannot read it: the read goes in the output, and the check runs.
    async function originHead(): Promise<string | null> {
      const read = await exec("git", ORIGIN_READ, options);
      const sha = stdoutOf(read).trim();
      if (read.exitCode === 0 && FULL_SHA.test(sha)) return sha;
      output += `$ git ${ORIGIN_READ.join(" ")}\n${read.output}git exited with ${read.exitCode}, so op_resolve cannot resolve a conflict of this check.\n`;
      return null;
    }

    // Runs git merge-tree for the merge of origin/main into HEAD. exitCode: 0 with no conflict. With a conflict, 1,
    // and result has the files. With an error, the exit code of git, or 1 when git exits 0 or 1 with no tree, or 1
    // with a tree and no file, and result has the output. The command and its warnings go in the output, with the
    // files and the messages of a conflict.
    async function checkMerge(): Promise<{ exitCode: number; result: ConflictCheck }> {
      const line = `git ${MERGE_TREE_READ.join(" ")}`;
      // A merge driver of .gitattributes runs in the check too, so the check has the timeout of the merge step.
      const read = await exec("git", MERGE_TREE_READ, { ...options, whole: true, timeout: MERGE_TIMEOUT_MS });
      const parsed = read.exitCode === 0 || read.exitCode === 1 ? parseMergeTree(stdoutOf(read)) : null;
      // A warning of git on stderr goes in the output, as in warned.
      const stderr = read.stderr ? `${read.stderr}${read.stderr.endsWith("\n") ? "" : "\n"}` : "";
      if (parsed && read.exitCode === 0) {
        output += `$ ${line}\n${stderr}`;
        return { exitCode: 0, result: { conflicts: [] } };
      }
      if (parsed && parsed.conflicts.length) {
        output += `$ ${line}\n${stderr}${parsed.messages}${line} exited with 1: a conflict in ${parsed.conflicts.join(", ")}, so ${MERGE_STEP} did not run.\n`;
        return { exitCode: 1, result: { conflicts: parsed.conflicts } };
      }
      const exitCode = read.exitCode === 0 ? 1 : read.exitCode;
      const error = read.output.trim() || `${line} exited with ${read.exitCode} and gave no output.`;
      const shown = read.output && !read.output.endsWith("\n") ? `${read.output}\n` : read.output;
      output += `$ ${line}\n${shown}${line} exited with ${read.exitCode}, so ${MERGE_STEP} did not run.\n`;
      return { exitCode, result: { error } };
    }

    // With a merge in progress (MERGE_HEAD), reads the files with a conflict, then runs git update-index --refresh and
    // git merge --abort. When the abort fails, runs git reset --merge (ADR 0041). The exit code of the refresh does not
    // stop the abort. Each command goes in the output. No merge in progress: nothing to abort. When git cannot read the
    // files, conflicts is none, and the abort runs all the same.
    async function abortMerge(): Promise<Pick<ExecuteResult, "conflicts" | "aborted" | "resetMerge">> {
      const inProgress = await run("git", ...MERGE_HEAD_READ);
      if (inProgress.exitCode !== 0) return {};
      const unmerged = await exec("git", CONFLICTS_READ, { ...options, whole: true });
      if (unmerged.exitCode !== 0) output += `$ git ${CONFLICTS_READ.join(" ")}\n${unmerged.output}`;
      warned(CONFLICTS_READ.join(" "))(unmerged);
      const conflicts = unmerged.exitCode === 0 ? { conflicts: nulList(stdoutOf(unmerged)) } : {};
      const logged = async (args: string[]) => {
        const result = await run("git", ...args);
        const line = `git ${args.join(" ")}`;
        output += `$ ${line}\n${result.output}${result.exitCode !== 0 ? `${line} exited with ${result.exitCode}.\n` : ""}`;
        return result.exitCode === 0;
      };
      await logged(REFRESH);
      if (await logged(["merge", "--abort"])) return { ...conflicts, aborted: true };
      const reset = await logged(RESET_MERGE);
      return { ...conflicts, aborted: reset, resetMerge: reset };
    }

    // The paths that origin/main adds to HEAD, and the ones of them and of their directories that exist in the work
    // tree now. Null when git cannot read them: the read goes in the output, and the merge runs all the same.
    async function addedPaths(): Promise<Added | null> {
      const args = addedRead(target);
      const read = await exec("git", args, { ...options, whole: true });
      if (read.exitCode !== 0) {
        output += `$ git ${args.join(" ")}\n${read.output}git exited with ${read.exitCode}, so no cleanup runs after a failed merge.\n`;
        return null;
      }
      warned(args.join(" "))(read);
      const paths = nulList(stdoutOf(read));
      const existed = new Set<string>();
      for (const path of paths) {
        if (await exists(path)) existed.add(path);
        for (const dir of parents(path)) if (!existed.has(dir) && (await exists(dir))) existed.add(dir);
      }
      return { paths, existed };
    }

    // Removes each added path that is untracked now and did not exist before the merge step, then the new directories
    // that this leaves empty. A tracked file is not removed: the restore after it puts the file back. A failed remove
    // goes in the output, and the path goes in keptFiles. When git cannot read which paths are untracked, nothing is
    // removed, and each path goes in keptFiles.
    async function removeAdded({ paths, existed }: Added): Promise<Pick<ExecuteResult, "removedFiles" | "keptFiles">> {
      const written: string[] = [];
      for (const path of paths) if (!existed.has(path) && (await exists(path))) written.push(path);
      if (!written.length) return { removedFiles: [], keptFiles: [] };
      const args = [...UNTRACKED_READ, ...written];
      const read = await exec("git", args, { ...options, whole: true });
      if (read.exitCode !== 0) {
        output += `$ git ${UNTRACKED_READ.join(" ")} <${written.length} paths>\n${read.output}git exited with ${read.exitCode}, so the supervisor removed no file.\n`;
        return { keptFiles: written };
      }
      warned(`${UNTRACKED_READ.join(" ")} <${written.length} paths>`)(read);
      const untracked = new Set(nulList(stdoutOf(read)));
      const removedFiles: string[] = [];
      const keptFiles: string[] = [];
      for (const path of written) {
        if (!untracked.has(path)) continue;
        try {
          await retried(() => rm(join(cwd, path)));
          removedFiles.push(path);
          output += `removed ${path}: an untracked file of origin/main that the failed merge wrote.\n`;
        } catch (err) {
          keptFiles.push(path);
          output += `cannot remove ${path}: ${(err as Error).message}\n`;
        }
      }
      // The deepest directory first. rmdir fails on a directory that is not empty: it stays.
      const dirs = [...new Set(removedFiles.flatMap(parents))].filter((dir) => !existed.has(dir));
      dirs.sort((a, b) => b.length - a.length);
      for (const dir of dirs) await rmdir(join(cwd, dir)).catch(() => {});
      return { removedFiles, keptFiles };
    }

    // Pauses each watcher that runs, all at the same time. A watcher that is paused already, for example after an unpause
    // that gave up, gets no pause, and gets the unpause too: docker compose up cannot start a paused container. A
    // failed read or pause goes in the output, and the merge runs all the same. A watcher whose pause failed gets the
    // unpause too: its state is not known. Null when no watcher gets an unpause.
    // end: unpauses them, and gives the ones that stay paused. After PAUSE_TIMER_MS from the first pause, a timer runs
    // end, also when the merge or its cleanup still runs. So no watcher stays paused longer than PAUSE_MAX_MS. Each
    // call of end gives the same unpause.
    async function pause(): Promise<{ end: () => Promise<string[]> } | null> {
      const watchers = await services(DOCKER_PS_TIMEOUT_MS).then(
        (list) => list.filter((s) => WATCHERS.includes(s.name)),
        (err: Error) => {
          output += `${err.message}\nSo the supervisor paused no service for the merge.\n`;
          return [];
        },
      );
      const toUnpause = watchers.filter((s) => s.state === "paused").map((s) => s.name);
      if (toUnpause.length) output += `${toUnpause.join(" and ")} ${toUnpause.length === 1 ? "was" : "were"} paused before the merge step, so the supervisor unpauses ${toUnpause.length === 1 ? "it" : "them"} after it.\n`;
      const start = Date.now();
      const running = watchers.filter((s) => s.state === "running").map((s) => s.name);
      const argsOf = await Promise.all(running.map((service) => compose("pause", service)));
      const results = await Promise.all(argsOf.map((args) => exec("docker", args, { ...options, timeout: DOCKER_TIMEOUT_MS })));
      running.forEach((service, i) => {
        output += `$ docker ${argsOf[i]!.join(" ")}\n${results[i]!.output}`;
        // A pause that did not exit 0, for example after its timeout, can have paused the service all the same: the
        // service gets the unpause too. The unpause of a service that is not paused passes.
        toUnpause.push(service);
        if (results[i]!.exitCode !== 0) output += `docker compose pause exited with ${results[i]!.exitCode}, so the state of ${service} is not known. The merge runs, and the supervisor unpauses ${service} after it.\n`;
      });
      if (!toUnpause.length) return null;
      let ended: Promise<string[]> | null = null;
      const end = () => (ended ??= unpause(toUnpause));
      const timer = setTimeout(
        () => {
          unpausedEarly = true;
          output += `The merge step and its cleanup ran longer than ${PAUSE_TIMER_MS / 1000} s, so the supervisor unpauses ${toUnpause.join(" and ")} now.\n`;
          // The end of the step awaits the same unpause, and gets its error.
          end().catch(() => {});
        },
        Math.max(0, PAUSE_TIMER_MS - (Date.now() - start)),
      );
      return {
        end: () => {
          clearTimeout(timer);
          return end();
        },
      };
    }

    // Unpauses the watchers, all at the same time. Each watcher gets a new try after retryMs (at most RETRY_MS), up to
    // CLEANUP_TRIES tries, so its unpause ends by UNPAUSE_MAX_MS. Gives the ones that stay paused, and writes them to
    // log.
    async function unpause(paused: string[]): Promise<string[]> {
      const argsOf = await Promise.all(paused.map((service) => compose("unpause", service)));
      const stays = await Promise.all(paused.map((service, i) => unpauseOne(service, argsOf[i]!)));
      const failed = paused.filter((_, i) => stays[i]);
      const left = failed.length ? await pausedOf(failed) : [];
      if (left.length) log(`ops: docker compose unpause failed, so ${left.join(" and ")} ${left.length === 1 ? "stays" : "stay"} paused. Run \`docker ${(await compose("unpause", ...left)).join(" ")}\` in ${cwd}.`);
      return left;
    }

    // Of the watchers whose unpause failed, the ones that docker compose ps gives as paused. A pause can fail because
    // the container exited or was removed after the ps before the pause. Then the unpause fails with another output
    // than "is not paused", and the service is not paused. When docker compose ps fails, each of them can be paused,
    // so each stays in the list. The ps comes after the tries of the unpause, so it does not make a pause longer.
    async function pausedOf(failed: string[]): Promise<string[]> {
      const list = await services(DOCKER_PS_TIMEOUT_MS).catch((err: Error) => {
        output += `${err.message}\nSo the state of ${failed.join(" and ")} is not known, and the supervisor gives ${failed.length === 1 ? "it" : "them"} as paused.\n`;
        return null;
      });
      if (!list) return failed;
      const left: string[] = [];
      for (const service of failed) {
        const state = list.find((s) => s.name === service)?.state ?? "missing";
        if (state === "paused") left.push(service);
        else output += `docker compose ps gives ${service} as ${state}, so it is not paused.\n`;
      }
      return left;
    }

    // The tries of the unpause of one watcher. True when it stays paused.
    async function unpauseOne(service: string, args: string[]): Promise<boolean> {
      for (let tries = 1; tries <= CLEANUP_TRIES; tries++) {
        if (tries > 1) await new Promise<void>((resolve) => setTimeout(resolve, Math.min(retryMs, RETRY_MS)));
        const result = await exec("docker", args, { ...options, timeout: DOCKER_TIMEOUT_MS });
        output += `$ docker ${args.join(" ")}\n${result.output}`;
        if (result.exitCode === 0) return false;
        // An unpause that timed out after it took effect, or the unpause of a service whose pause did not take
        // effect: docker says that the container is not paused. Then the service runs.
        if (NOT_PAUSED.test(result.output)) {
          output += `${service} is not paused, so it runs.\n`;
          return false;
        }
        output += `docker compose unpause exited with ${result.exitCode}.\n`;
      }
      return true;
    }

    // The paths that the merge changes, and the changed tracked files of the checkout now. Null when git cannot read
    // them: the read goes in the output, and the merge runs all the same.
    async function touchedPaths(): Promise<Touched | null> {
      const reads: string[] = [];
      for (const args of [changedRead(target), STATUS_READ]) {
        const read = await exec("git", args, { ...options, whole: true });
        if (read.exitCode !== 0) {
          output += `$ git ${args.join(" ")}\n${read.output}git exited with ${read.exitCode}, so no restore of tracked files runs after a failed merge.\n`;
          return null;
        }
        warned(args.join(" "))(read);
        reads.push(stdoutOf(read));
      }
      return { paths: new Set(nulList(reads[0]!)), changed: new Set(parseStatus(reads[1]!)) };
    }

    // True when no merge is in progress. A merge in progress that stays, of a person or after a failed abort, keeps
    // its changes: the restore does not run.
    async function noMergeInProgress(): Promise<boolean> {
      return (await run("git", ...MERGE_HEAD_READ)).exitCode === 1;
    }

    // Puts back to HEAD each tracked file that the failed merge changed: a path of the merge that is changed now and
    // was not changed before the merge step. A file that git cannot restore gets a new try after retryMs, up to
    // CLEANUP_TRIES restores. Each command goes in the output.
    async function restoreTouched({ paths, changed }: Touched): Promise<Pick<ExecuteResult, "restoredFiles" | "changesLeft">> {
      let first: string[] | null = null;
      for (let tries = 1; ; tries++) {
        if (tries > 1) await wait();
        const read = await exec("git", STATUS_READ, { ...options, whole: true });
        if (read.exitCode !== 0) {
          output += `$ git ${STATUS_READ.join(" ")}\n${read.output}git exited with ${read.exitCode}, so the changes to tracked files after the failed merge are not known.\n`;
          // The files that an earlier try restored are not known.
          return { changesLeft: null };
        }
        warned(STATUS_READ.join(" "))(read);
        const left = parseStatus(stdoutOf(read)).filter((path) => paths.has(path) && !changed.has(path));
        first ??= left;
        const restoredFiles = first.filter((path) => !left.includes(path));
        if (!left.length || tries > CLEANUP_TRIES) return { restoredFiles, changesLeft: left };
        const restore = await exec("git", [...RESTORE, ...left], options);
        output += `$ git ${RESTORE.join(" ")} <${left.length} paths>\n${restore.output}${restore.exitCode !== 0 ? `git restore exited with ${restore.exitCode}.\n` : ""}`;
      }
    }

    async function pulled(): Promise<Pick<ExecuteResult, "changedFiles" | "headMoved">> {
      if (before === null) return {};
      // The merge can have moved HEAD, so neither the move nor its files are known.
      if (headUnknown) return {};
      if (after === null) return { changedFiles: [], headMoved: false };
      // A release takes its files from the previous SHA, not from the merge.
      if (action === "release") return { headMoved: before !== after };
      // An error of git goes in the output, as for HEAD. Then the files are not known.
      const args = [...FILES_READ, before, after];
      const diff = before === after ? "" : await gitOutput(args, true, warned(args.join(" "))).catch((err: Error) => {
        output += `${err.message}\n`;
        return null;
      });
      return { ...(diff !== null ? { changedFiles: nulList(diff) } : {}), headMoved: before !== after };
    }

    // The files between the previous SHA and HEAD after the pull (ADR 0023), also when the merge was a
    // no-op. None when the merge failed, or when the previous SHA is null. An error of git goes in the output.
    async function sinceRelease(): Promise<Pick<ExecuteResult, "changedFiles">> {
      if (!merged || prevSha === null) return {};
      const args = [...FILES_READ, prevSha, "HEAD"];
      const result = await exec("git", args, { ...options, whole: true });
      warned(args.join(" "))(result);
      if (result.exitCode === 0) return { changedFiles: nulList(stdoutOf(result)) };
      output += `$ git ${args.join(" ")}\n${result.output}git exited with ${result.exitCode}, so the follow-up is up.\n`;
      return {};
    }
  }

  // Runs fn, and runs it again after retryMs when it throws, up to CLEANUP_TRIES runs. Throws the last error.
  async function retried(fn: () => Promise<void>): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await fn();
      } catch (err) {
        if (tries >= CLEANUP_TRIES) throw err;
        await wait();
      }
    }
  }

  // True when the path exists in the work tree, also as a broken symlink. Only ENOENT and ENOTDIR give false. Each
  // other error, as EACCES, gives true: before the merge step, the path then stays; after it, a path that git cannot
  // read is not in the untracked list, so it stays.
  async function exists(path: string): Promise<boolean> {
    return lstat(join(cwd, path)).then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code !== "ENOENT" && err.code !== "ENOTDIR",
    );
  }

  // Runs the steps of runner in a project, step by step, as execute does. Throws, and runs nothing, for a contract
  // that does not match CONTRACT_PATTERN.
  // beforeRestart: runs after the install and before watchtower runner, with that step. When it gives false,
  // watchtower runner does not run (BeforeRestart).
  async function executeProjectRunner(contract: string, beforeRestart?: BeforeRestart): Promise<ExecuteResult> {
    checkContract(contract);
    return runSteps(projectRunnerSteps(contract), beforeRestart);
  }

  // Only the first step of runner in a project: watchtower install <contract>. The supervisor runs it for the install
  // of the package of the api with no ops run, and starts the runner later with executeProjectStart. Throws, and runs
  // nothing, for a contract that does not match CONTRACT_PATTERN.
  async function executeProjectInstall(contract: string): Promise<ExecuteResult> {
    checkContract(contract);
    return runSteps(projectRunnerSteps(contract).slice(0, 1));
  }

  // Only the last step of runner in a project: watchtower runner.
  async function executeProjectStart(): Promise<ExecuteResult> {
    // That step has no contract.
    return runSteps(projectRunnerSteps("").slice(1));
  }

  function checkContract(contract: string): void {
    if (!CONTRACT_PATTERN.test(contract)) throw new Error(`the contract version ${JSON.stringify(contract)} is not 64 lowercase hex characters`);
  }

  // The steps of runner in a project, or a part of them, one after the other. The first step that fails ends them.
  async function runSteps(steps: readonly Step[], beforeRestart?: BeforeRestart): Promise<ExecuteResult> {
    let output = "";
    for (const [file, ...args] of steps) {
      const step = [file, ...args].join(" ");
      // The line of the install has the contract, so STEP_TIMEOUTS has no key for it. watchtower runner has no
      // timeout, as make runner.
      const install = file === "watchtower" && args[0] === "install";
      if (beforeRestart && RESTART_STEPS.includes(step) && !(await beforeRestart(step))) {
        output += `$ ${step}\nA person stopped the drain, so ${step} did not run.\n`;
        return { exitCode: 0, outputTail: tail(output), failedStep: null, stopped: true, stoppedStep: step };
      }
      const result = await exec(file, args, install ? { ...options, timeout: INSTALL_TIMEOUT_MS } : { ...options, env: { ...options.env, ...RESTART_ENV } });
      output += `$ ${step}\n${result.output}`;
      if (result.exitCode !== 0) return { exitCode: result.exitCode, outputTail: tail(output), failedStep: step };
    }
    return { exitCode: 0, outputTail: tail(output), failedStep: null };
  }

  // The DIGEST of the runner package of the runner of .data/runner.pid: the bin starts the runner with the cwd
  // packages/runner of its package. Null when no runner runs, or when the package of the runner has no DIGEST that is
  // 64 lowercase hex characters.
  async function runnerPackageDigest(): Promise<string | null> {
    const pid = await runnerPid();
    if (pid === null) return null;
    const dir = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (dir === null) return null;
    const digest = (await readFile(join(dir, "..", "..", "DIGEST"), "utf8").catch(() => "")).trim();
    return CONTRACT_PATTERN.test(digest) ? digest : null;
  }

  // The full sha of HEAD.
  async function head(): Promise<string> {
    return git("rev-parse", "HEAD");
  }

  // The PRs and the commits with no PR of the main line from prevSha to the end of the range (ADR 0023), oldest
  // first. The URLs are on the GitHub repo of origin (readOrigin): the URLs with the current name, as the poll writes
  // them on a done watch (ADR 0024). The end of the range is the newest commit that both HEAD and origin/main have:
  // HEAD when origin/main has HEAD. So the list has no commit that only HEAD has (GitHub has no page for it), and no
  // commit of origin/main that the release did not merge into HEAD.
  async function mergedPrs(prevSha: string): Promise<MainLine> {
    const { gitHubName, why } = await origin(cwd);
    if (!gitHubName) throw new Error(`the supervisor cannot read the GitHub repo of the origin of the checkout: ${why}`);
    const log = await gitOutput(["log", "--date-order", "--reverse", MAIN_LINE_FORMAT, `${prevSha}..${await rangeEnd()}`], true);
    return parseMainLine(log, gitHubName);
  }

  // The full sha of the newest commit that both HEAD and origin/main have. Throws on each exit code of git other
  // than 0, for example 1 when the two have no common commit, or 128 for a checkout with no origin/main. The sha comes
  // from stdout: a warning of git on stderr with exit 0 is not in the sha.
  async function rangeEnd(): Promise<string> {
    const read = await exec("git", MERGE_BASE_READ, options);
    const sha = stdoutOf(read).trim();
    if (read.exitCode === 0 && FULL_SHA.test(sha)) return sha;
    throw new Error(`git ${MERGE_BASE_READ.join(" ")} exited with ${read.exitCode}: ${tail(read.output.trim(), 500) || "no output"}`);
  }

  // The path of the scratch worktree of op_resolve for the run.
  const scratchPath = (runId: string) => join(cwd, ".worktrees", scratchName(runId));

  // Makes the scratch worktree of op_resolve at head, on its own branch (ADR 0041). A scratch worktree of an earlier
  // try of the run goes first. Throws with the output when git fails. Gives the path.
  async function addScratch(runId: string, head: string): Promise<string> {
    await removeScratch(runId);
    const path = scratchPath(runId);
    const read = await exec("git", ["worktree", "add", "-q", "-b", scratchName(runId), path, head], options);
    if (read.exitCode !== 0) throw new Error(`git worktree add exited with ${read.exitCode}: ${tail(read.output.trim(), 500) || "no output"}`);
    return path;
  }

  // Removes the scratch worktree of op_resolve and its branch. Each command runs, also after a failure of the one
  // before it. Gives the errors, empty when each part is gone.
  async function removeScratch(runId: string): Promise<string[]> {
    const path = scratchPath(runId);
    const errors: string[] = [];
    const gitRun = (...args: string[]) => exec("git", args, { ...options, timeout: SCRATCH_GIT_TIMEOUT_MS });
    if (await lstat(path).then(() => true, () => false)) {
      const removed = await gitRun("worktree", "remove", "--force", "--force", path);
      // A directory that git does not know as a worktree, for example after a failed git worktree add, goes too.
      if (removed.exitCode !== 0) await rm(path, { recursive: true, force: true }).catch((err: Error) => errors.push(`cannot remove ${path}: ${err.message}`));
    }
    await gitRun("worktree", "prune");
    const branch = await gitRun("rev-parse", "-q", "--verify", `refs/heads/${scratchName(runId)}`);
    // git rev-parse -q --verify exits 1 for a branch that is not there. Another code, for example after the timeout, is an
    // error: the branch can stay.
    if (branch.exitCode !== 0 && branch.exitCode !== 1) errors.push(`git rev-parse of the branch ${scratchName(runId)} exited with ${branch.exitCode}: ${tail(branch.output.trim(), 500) || "no output"}`);
    if (branch.exitCode === 0) {
      const deleted = await gitRun("branch", "-D", scratchName(runId));
      if (deleted.exitCode !== 0) errors.push(`git branch -D ${scratchName(runId)} exited with ${deleted.exitCode}: ${tail(deleted.output.trim(), 500)}`);
    }
    return errors;
  }

  // The check of the commit of the resolver session in the scratch worktree at path (ADR 0041): a merge commit of
  // head and origin, in this order, with no merge in progress and a clean tree. Gives the sha, or the reason when the
  // check fails. sha in a reason: the commit that the session made.
  async function checkResolved(path: string, { head, origin: originSha }: ConflictRefs): Promise<{ sha: string } | { reason: string }> {
    const at = { ...options, cwd: path };
    const read = async (args: string[]) => {
      const result = await exec("git", args, { ...at, whole: true });
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited with ${result.exitCode}: ${tail(result.output.trim(), 500) || "no output"}`);
      return stdoutOf(result);
    };
    try {
      const sha = (await read(HEAD_READ)).trim();
      const inProgress = await exec("git", MERGE_HEAD_READ, at);
      if (inProgress.exitCode === 0) return { reason: "The session ended with a merge in progress and no merge commit." };
      if (sha === head) return { reason: "The session ended with no commit." };
      const parents = (await read([...PARENTS_READ, sha])).trim().split(" ").slice(1);
      if (parents.length !== 2 || parents[0] !== head || parents[1] !== originSha) {
        return { reason: `The commit ${sha} of the session does not have the parents ${head} (HEAD) and ${originSha} (origin/main): it has ${parents.join(", ") || "none"}.` };
      }
      const dirty = parseStatus(await read(CLEAN_READ));
      if (dirty.length) return { reason: `The scratch worktree has changes after the commit ${sha}: ${dirty.join(", ")}.` };
      return { sha };
    } catch (err) {
      return { reason: sentenceOf(`git cannot read the commit of the session: ${(err as Error).message}`) };
    }
  }

  // The commands of the test phase of op_resolve in the scratch worktree at path for the conflicted files
  // (testPhaseCommands). A package with no packages/<pkg>/package.json in the scratch worktree is not in the phase:
  // the merge deleted it, and it has no tests to run.
  async function testPhase(path: string, files: string[]): Promise<TestCommand[]> {
    const isFile = (file: string) => stat(join(path, file)).then((s) => s.isFile(), () => false);
    const installDeps = await isFile(INSTALL_DEPS);
    const packages: string[] = [];
    for (const p of conflictedPackages(files)) if (await isFile(join("packages", p, "package.json"))) packages.push(p);
    return testPhaseCommands(packages, installDeps);
  }

  // Runs one command of the test phase of op_resolve in the scratch worktree at path, with the env of the resolver
  // session: no token (sessionEnv "merge"). After timeout, the command and its child processes are killed, and
  // timedOut is true. The command stays in the session of the supervisor (inSession), so the SIGKILL of make
  // supervisor-stop reaches it. An abort of the signal kills it as the timeout does: SIGTERM to the command and to its
  // child processes, SIGKILL killGrace later. The result settles after the kill, so op_resolve removes the scratch
  // worktree only after the command stopped. A signal that aborted before the call starts no command. A process that
  // left the tree of the command before the kill does not stop: see the limit of inSession in StreamsOptions.
  async function runTest(path: string, [file, ...args]: TestCommand, { timeout, signal }: { timeout: number; signal: AbortSignal }): Promise<TestPhaseRun> {
    const result = await exec(file, args, { cwd: path, env: sessionEnv(env, "merge"), timeout, signal, inSession: true, killGrace });
    // spawnExec gives killed only after a timeout.
    return { exitCode: result.exitCode, output: result.output, timedOut: result.killed !== undefined };
  }

  // The changes to the checkout since the check of op_execute (ADR 0041): HEAD that is not head, MERGE_HEAD, or a
  // changed tracked file. op_execute ran only on a checkout with no merge in progress and no changed tracked files.
  // Empty when nothing changed. A read that fails is a change: the state of the checkout is not known.
  async function checkoutChanges(head: string): Promise<string[]> {
    const out: string[] = [];
    const now = await git(...HEAD_READ).catch((err: Error) => err);
    if (now instanceof Error) out.push(sentenceOf(`git cannot read HEAD: ${now.message}`));
    else if (now !== head) out.push(`HEAD moved from ${head} to ${now}.`);
    const merging = await mergeHead().catch((err: Error) => err);
    if (merging instanceof Error) out.push(sentenceOf(merging.message));
    else if (merging) out.push("A merge is in progress (MERGE_HEAD).");
    const changed = await gitOutput(STATUS_READ, true).then(parseStatus, (err: Error) => err);
    if (changed instanceof Error) out.push(sentenceOf(changed.message));
    else if (changed.length) out.push(`These tracked files changed: ${changed.join(", ")}.`);
    return out;
  }

  return {
    fetch,
    checkout,
    pullCheckout,
    addScratch,
    removeScratch,
    checkResolved,
    testPhase,
    runTest,
    checkoutChanges,
    services,
    runnerPid,
    runnerPackageDigest,
    runnerLogTail,
    execute,
    executeProjectRunner,
    executeProjectInstall,
    executeProjectStart,
    head,
    mergedPrs,
  };
}

// The pid of <dir>/.data/runner.pid when that process is alive and started at or before the mtime of the file
// plus 1 s (the 1 s resolution of btime and the mtime), as runner_pid_file of the Makefile. Else null: after
// an exit, the system can give the pid to a new process (WT-495). Without the start time (no /proc), null.
export async function runnerPidOf(dir: string): Promise<number | null> {
  const file = join(dir, ".data", "runner.pid");
  const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as { code?: string }).code !== "EPERM") return null;
  }
  const started = startSeconds(pid);
  const mtime = await stat(file).then((s) => Math.floor(s.mtimeMs / 1000), () => null);
  return started !== null && mtime !== null && started <= mtime + 1 ? pid : null;
}

// Linux gives the start time of /proc/<pid>/stat in USER_HZ ticks, and USER_HZ is 100 on each architecture.
const CLK_TCK = 100;

// The start time of a process in seconds since the epoch: btime of /proc/stat plus the ticks of startTime.
function startSeconds(pid: number): number | null {
  const ticks = Number(startTime(pid) ?? NaN);
  let btime = NaN;
  try {
    btime = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  } catch {}
  return Number.isInteger(ticks) && Number.isInteger(btime) ? btime + Math.floor(ticks / CLK_TCK) : null;
}

// The follow-up of a pull from the files that it changed (ADR 0017). A change to the image or the
// dependencies of the stack takes effect after up. A change to the runner (and the contract that it loads)
// takes effect after runner: the pull installed the dependencies of the runner. up also starts the runner again. The
// runner settings are in the store (ADR 0036): no file of them gives a follow-up. The api and the web app reload the
// rest on their own.
export function pullFollowUp(files: string[]): OpsFollowUp | null {
  const up = (f: string) => {
    const base = f.split("/").at(-1)!;
    if (base === "package.json") return !f.startsWith("packages/runner/");
    if (base === "Dockerfile" || base.startsWith("Dockerfile.") || base.endsWith(".Dockerfile")) return true;
    // The api applies its migrations at its start.
    if (f.startsWith("packages/api/migrations/")) return true;
    return ["pnpm-lock.yaml", "pnpm-workspace.yaml", "compose.yaml"].includes(f) || f.split("/").includes("drizzle");
  };
  if (files.some(up)) return "up";
  const runner = (f: string) => f.startsWith("packages/runner/") || f.startsWith("packages/contract/");
  if (files.some(runner)) return "runner";
  return null;
}

// The supervisor loads the code of the runner package, the contract and their dependencies at its start, and tsx reads
// the tsconfig.json of the runner package and the tsconfig.base.json that it extends. The loop reads scripts/supervisor-loop again before it starts the supervisor
// again. A change to them takes effect after a new start of the supervisor: after a run that changes them and whose make
// install succeeds, the supervisor in the loop exits with SUPERVISOR_RESTART_EXIT, and the loop starts it again. The
// Makefile is not in the list: each make command reads it again.
export function changesSupervisor(files: string[]): boolean {
  return files.some(
    (f) =>
      f.startsWith("packages/runner/src/") ||
      f.startsWith("packages/contract/") ||
      ["packages/runner/package.json", "packages/runner/tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml", "scripts/supervisor-loop"].includes(f),
  );
}

// The subject of a merge commit of a GitHub PR. A squash commit does not count as a PR. The runner merges with
// gh pr merge --merge.
const MERGE_SUBJECT = /^Merge pull request #(\d+) from \S/;

// The PRs and the commits with no PR of a release, each oldest first.
export type MainLine = { prs: Omit<ReleasePr, "issue">[]; commits: ReleaseCommit[] };

// A full sha of git, as the Sha of the contract.
const FULL_SHA = /^[0-9a-f]{40}$/;

// The text as one sentence: with a period at the end, but not a second one after the period of git output.
const sentenceOf = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

// The format of the git log of mergedPrs: the sha, the parents, the subject and the body of each commit.
export const MAIN_LINE_FORMAT = "--format=%H%x1f%P%x1f%s%x1f%b%x1e";

// The main line of a git log --date-order --reverse with MAIN_LINE_FORMAT of prevSha..<the end of the range>
// (ADR 0023): the last entry is the end of the range. The walk follows first parents from the end of the range, and
// also each other parent of a merge that is not a PR merge. A PR merge goes in prs, with the first line of its body
// as the title (GitHub writes it there). A commit that is not a merge goes in commits. Throws on an entry with no
// full sha.
export function parseMainLine(log: string, repo: string): MainLine {
  const entries = log.split("\x1e").flatMap((entry) => {
    const text = entry.replace(/^\n+/, "");
    if (text === "") return [];
    const [sha = "", parents = "", subject = "", body = ""] = text.split("\x1f");
    const shas = [sha.trim(), ...parents.split(" ").filter(Boolean)];
    if (!shas.every((x) => FULL_SHA.test(x))) throw new Error(`git log gave an entry with no full sha: ${tail(`${sha} ${parents}`.trim(), 200)}`);
    const pr = MERGE_SUBJECT.exec(subject.trim());
    return [{ sha: shas[0]!, parents: shas.slice(1), subject: subject.trim(), body, pr: pr ? Number(pr[1]) : null }];
  });
  const bySha = new Map(entries.map((e) => [e.sha, e]));
  const onLine = new Set<string>();
  const starts = entries.length ? [entries.at(-1)!.sha] : [];
  while (starts.length) {
    for (let e = bySha.get(starts.pop()!); e && !onLine.has(e.sha); e = bySha.get(e.parents[0] ?? "")) {
      onLine.add(e.sha);
      if (e.pr === null) starts.push(...e.parents.slice(1));
    }
  }
  const line: MainLine = { prs: [], commits: [] };
  for (const e of entries) {
    if (!onLine.has(e.sha)) continue;
    if (e.pr !== null) {
      const title = e.body.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
      line.prs.push({ number: e.pr, title, url: `https://github.com/${repo}/pull/${e.pr}` });
    } else if (e.parents.length < 2) {
      line.commits.push({ sha: e.sha, subject: e.subject, url: `https://github.com/${repo}/commit/${e.sha}` });
    }
  }
  return line;
}

// owner/name of a GitHub remote URL (https, ssh or scp form), or null.
export function githubRepo(url: string): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

// The JSON lines of the output of a docker compose command, the lines that start with { or [. The output has stderr
// too, so a warning of Docker, for example a config file that does not parse, is not JSON and does not go to the parse.
export function composeJson(output: string): string {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") || l.startsWith("["))
    .join("\n");
}

// The services of docker compose ps --format json: a JSON array, or one JSON object for each line.
export function parseComposePs(output: string): RunStackService[] {
  const text = composeJson(output);
  if (text === "") return [];
  const rows: unknown[] = text.startsWith("[") ? JSON.parse(text) : lines(text).map((l) => JSON.parse(l));
  return rows.map((row) => {
    const { Service, State, Health } = row as { Service?: unknown; State?: unknown; Health?: unknown };
    return {
      name: String(Service ?? ""),
      state: String(State || "unknown"),
      health: typeof Health === "string" && Health !== "" ? Health : null,
    };
  });
}

// The problem of a service, or null when it is running and healthy, or running with no healthcheck.
export function serviceProblem(s: RunStackService): string | null {
  if (s.state === "running" && (s.health === null || s.health === "healthy")) return null;
  return `${s.name} is ${s.state}${s.health ? ` (${s.health})` : ""}`;
}

export function tail(text: string, max = OUTPUT_TAIL): string {
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
}

// The text that a parsed read parses: stdout, without a warning of stderr. A fake exec with no stdout gives output.
function stdoutOf(read: ExecResult): string {
  return read.stdout ?? read.output;
}

// The stdout of git merge-tree --write-tree --name-only -z: the tree, NUL, each path with a conflict and a NUL, then one
// more NUL and the messages. Each message is the count of its paths, the paths, the type and the text, each with a
// NUL. Null when stdout does not start with a tree, as for git that exits 1 on a ref that it cannot read.
export function parseMergeTree(text: string): { conflicts: string[]; messages: string } | null {
  const fields = text.split("\0");
  if (!/^[0-9a-f]{40,64}$/.test(fields[0] ?? "")) return null;
  const end = fields.indexOf("", 1);
  const conflicts = fields.slice(1, end === -1 ? fields.length : end);
  let messages = "";
  for (let i = end + 1; end !== -1 && i < fields.length; ) {
    const count = Number(fields[i]);
    if (!Number.isInteger(count) || fields[i] === "") break;
    const text = fields[i + count + 2];
    if (text === undefined) break;
    messages += text.endsWith("\n") ? text : `${text}\n`;
    i += count + 3;
  }
  return { conflicts, messages };
}

// The paths of a list of git with -z: each path ends with NUL.
function nulList(text: string): string[] {
  return text.split("\0").filter((f) => f !== "");
}

// The paths of git status --porcelain -z: each entry is "XY <path>" and ends with NUL. A rename or a copy (R or C in X
// or Y) has the path before the rename as one more field after it. That field is skipped: the list has the new path.
export function parseStatus(text: string): string[] {
  const fields = text.split("\0");
  const out: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry === "") continue;
    out.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return out;
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");
}

// The child processes of a command, at each depth, as /proc gives them. Each pid has its start time (field 22 of
// /proc/<pid>/stat), so that a signal does not go to a new process with a reused pid. Without /proc, the tree is
// empty.
type Tree = Map<number, string>;

function startTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function childPids(pid: number): number[] {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((tid) =>
      readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ").filter(Boolean).map(Number),
    );
  } catch {
    return [];
  }
}

// Adds each pid and its child processes, at each depth, to tree. A pid that is not alive, or that has a start time
// that is not its start time in tree, is not added.
function collect(tree: Tree, pids: number[]): Tree {
  const queue = [...pids];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    const start = startTime(pid);
    if (start === null || (tree.has(pid) && tree.get(pid) !== start)) continue;
    tree.set(pid, start);
    queue.push(...childPids(pid).filter((c) => !tree.has(c)));
  }
  return tree;
}

// Sends the signal to each process of the tree that still has its start time. A pid that is not a positive integer
// would signal a process group. An error of the kill is not thrown: it comes from a timer, and it would stop the
// supervisor. ESRCH: the process is gone.
function signalTree(tree: Tree, sig: NodeJS.Signals): void {
  for (const [pid, start] of tree) {
    if (!Number.isInteger(pid) || pid <= 0 || startTime(pid) !== start) continue;
    try {
      process.kill(pid, sig);
    } catch {
      // The process is gone.
    }
  }
}

// Runs a command with no shell, and keeps the end of its output, or all of it with whole. A command that does not
// start exits 127. A command that runs longer than its timeout gets SIGTERM, as with the timeout of execFile: git
// then removes its lock files before it exits. Each signal of a timeout goes to the command and to its child processes: a helper of git,
// as git-remote-https or ssh, then stops with git. KILL_GRACE_MS after SIGTERM, each of these processes that did
// not exit gets SIGKILL, also when the command exited: a helper that does not exit on SIGTERM then stops too. With
// no signal, the command stays in the session of the caller: the stop of make supervisor waits for the session, and
// its SIGKILL goes to the session. The result of a timeout is exit 124 with a "timed out" line at the end. After a
// timeout, the result does not wait for close: a child process of the command can keep the pipes open.
// With a signal, the command runs in its own session and process group. An abort sends SIGTERM to the group, and
// the result settles at once with exit code 127 and the abort error. A child that keeps the pipes open does not keep
// this process alive. spawnStreams with inSession keeps the command in the session of the caller: see there.
// After a timeout, killed is true when the command still ran KILL_GRACE_MS after the SIGTERM, and got SIGKILL, and pid
// is the pid of the command. The result comes when the command exits after the SIGKILL, or KILL_GRACE_MS after the
// SIGKILL when it does not exit: only then can the command still run after the result.
export const spawnExec: Exec = (file, args, options) =>
  spawnStreams(file, args, options).then(({ exitCode, output, stdout, stderr, timedOut, killed, pid }) => ({
    exitCode,
    output,
    stdout,
    stderr,
    ...(timedOut ? { killed, ...(pid !== undefined ? { pid } : {}) } : {}),
  }));

// The result of spawnStreams: the result of spawnExec, with stdout and stderr always set, and timedOut when the
// timeout killed the command. killed: the command still ran at the SIGKILL of a kill, of the timeout or of an abort in
// the session of the caller. The line of a timeout or of an error is at the end of stderr too.
export type StreamsResult = ExecResult & { stdout: string; stderr: string; timedOut: boolean; killed: boolean };

// The options of spawnStreams. killGrace: the milliseconds from the SIGTERM to the SIGKILL, KILL_GRACE_MS by default.
// inSession: with a signal, the command stays in the session and the process group of the caller, so that a SIGKILL of
// that session reaches it. An abort then kills the command as the timeout does: SIGTERM to the command and to its child
// processes, SIGKILL killGrace later. The result settles when the command exits, with exit code 127 and the abort
// line: a command that does not exit on the SIGKILL gives it killGrace after the SIGKILL. A signal that aborted before
// the call starts no command.
// Limit: the kill reaches only the processes that are in the tree of the command in /proc (the children files of
// /proc/<pid>/task/*) at the SIGTERM. A process that left the tree before the SIGTERM does not get the kill: for
// example a process that a script starts with & before the script exits. Its new parent is not the command. It runs
// until the SIGKILL of the session of the caller, and that SIGKILL can come after the caller removed the cwd of the
// command. A process that starts its own session (setsid) also stays out of the SIGKILL of the session. A cgroup or a
// subreaper would close this gap. The test tools of the repo start no such process.
export type StreamsOptions = Parameters<Exec>[2] & { killGrace?: number; inSession?: boolean };

// spawnExec, with timedOut. Its timeout kills the command as the timeout of spawnExec does.
export const spawnStreams = (
  file: string,
  args: string[],
  { cwd, env, timeout, signal, whole = false, killGrace = KILL_GRACE_MS, inSession = false }: StreamsOptions,
) =>
  new Promise<StreamsResult>((resolve) => {
    let output = "";
    const streams = { stdout: "", stderr: "" };
    let timedOut = false;
    let killed = false;
    const cut = (text: string) => (whole ? text : text.slice(-EXEC_OUTPUT_MAX));
    const keep = (name: keyof typeof streams) => (text: string) => {
      output = cut(output + text);
      streams[name] = cut(streams[name] + text);
    };
    // The pid of the command. A signal that aborted before the call starts no command, and leaves no pid.
    let pid: number | undefined;
    // A result with a last line on stderr: the line of a timeout or of an error.
    const ended = (exitCode: number, line = ""): StreamsResult => ({
      exitCode,
      output: `${output}${line}`,
      stdout: streams.stdout,
      stderr: `${streams.stderr}${line}`,
      timedOut,
      killed,
      ...(pid !== undefined ? { pid } : {}),
    });
    const abortLine = "The operation was aborted\n";
    if (inSession && signal?.aborted) return resolve(ended(127, abortLine));
    // True after an abort of the signal in the session of the caller.
    let aborted = false;
    const child = spawn(file, args, { cwd, env, detached: signal !== undefined && !inSession, stdio: ["ignore", "pipe", "pipe"] });
    pid = child.pid;
    // The child processes of the command that get the signals of the timeout. The command gets them from
    // child.kill: after the command exits, child.kill sends nothing, also when its pid is reused.
    const tree: Tree = new Map();
    const running = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
    const signalAll = (sig: NodeJS.Signals) => {
      collect(tree, [...tree.keys(), ...(running() ? childPids(child.pid!) : [])]);
      child.kill(sig);
      signalTree(tree, sig);
    };
    // The SIGKILL of a kill stays: a child process of the command can run after the command exits.
    const done = (result: StreamsResult) => {
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    // The result of a kill: of the timeout, or of an abort in the session of the caller.
    const killResult = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      done(aborted ? ended(127, abortLine) : ended(124, `${[file, ...args].join(" ")} timed out after ${timeout! / 1000} s\n`));
    };
    const kill = () => {
      signalAll("SIGTERM");
      setTimeout(() => {
        // signalAll reads the tree again: a process that started after the SIGTERM gets SIGKILL too. killed: the
        // command did not exit on the SIGTERM. A child process that did not exit does not count.
        killed = running();
        signalAll("SIGKILL");
        // The exit of the command gives the result: then the command is gone, not only signaled. A command that
        // did not exit on the SIGKILL killGrace later, as in an uninterruptible wait of the kernel, gives it then.
        if (killed) setTimeout(killResult, killGrace).unref();
        else killResult();
      }, killGrace);
    };
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, timeout)
      : null;
    // The decoder of each stream keeps the bytes of a character that the end of a chunk cuts, for the next chunk.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", keep("stdout"));
    child.stderr.on("data", keep("stderr"));
    child.on("error", (err) => done(ended(127, `${err.message}\n`)));
    child.on("exit", () => {
      if (timedOut || aborted) killResult();
    });
    child.on("close", (code, killSignal) => done(ended(code ?? (killSignal ? 128 : 1))));
    const abort = () => {
      if (inSession) {
        // A timeout that killed the command already gives the result.
        if (timedOut || aborted) return;
        aborted = true;
        if (timer) clearTimeout(timer);
        kill();
        return;
      }
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
      } catch {
        // ESRCH: the group has exited.
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      done(ended(127, abortLine));
    };
    if (signal?.aborted) abort();
    else if (signal) {
      signal.addEventListener("abort", abort, { once: true });
      child.on("close", () => signal.removeEventListener("abort", abort));
    }
  });
