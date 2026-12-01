import { createExecute } from "./ops-execute.ts";
import { type Exec, KILL_GRACE_MS, stdoutOf, tail } from "./ops-exec.ts";
import { createGitReads } from "./ops-git.ts";
import { createIndexLock } from "./ops-lock.ts";
import { createMergeSteps } from "./ops-merge.ts";
import { createPause } from "./ops-pause.ts";
import { FULL_SHA, type MainLine, MAIN_LINE_FORMAT, parseMainLine, parseStatus } from "./ops-parse.ts";
import { createReleaseGit } from "./ops-release-git.ts";
import { createResolve } from "./ops-resolve.ts";
import { createStack } from "./ops-stack.ts";
import {
  type BeforeRestart,
  type CheckoutFacts,
  CONTRACT_PATTERN,
  type ExecuteResult,
  type GitFacts,
  INSTALL_TIMEOUT_MS,
  MERGE_BASE_READ,
  FETCH_TIMEOUT_MS,
  opsEnv,
  projectRunnerSteps,
  RESTART_ENV,
  RESTART_STEPS,
  RETRY_MS,
  STATUS_READ,
  type Step,
} from "./ops-steps.ts";
import { type OriginRead, readOrigin } from "./repos.ts";

// The modules of the ops port: the commands (ops-exec.ts), the steps and the facts (ops-steps.ts), the parsers
// (ops-parse.ts), and the parts that createOps composes. Callers import them from here.
export * from "./ops-exec.ts";
export * from "./ops-parse.ts";
export * from "./ops-steps.ts";
export { conflictedPackages, type TestCommand, type TestPhaseRun, testPackageOf, testPhaseCommands, testTimeout } from "./ops-resolve.ts";
export { runnerPidOf } from "./ops-stack.ts";

export type OpsPort = ReturnType<typeof createOps>;

// The reads and the fixed commands of the supervisor, in the checkout at cwd. Each call runs exec with a
// fixed file and fixed arguments.
// retryMs: the wait between two tries of a command of the cleanup after a failed merge (CLEANUP_TRIES), and before the
// second try of the fetch of a project release that failed on a ref lock (releaseGit). log: the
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
  releaseRepo = async () => cwd,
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
  // The wait between two scans of /proc for the git of a merge step that got SIGKILL (LOCK_SCAN_MS), and the wait of
  // retryMs before the second try of the fetch of a project release.
  sleep?: (ms: number) => Promise<void>;
  // The milliseconds from the SIGTERM to the SIGKILL of a command of the test phase (runTest), KILL_GRACE_MS.
  killGrace?: number;
  // The repo of the runner of the team, where the release of a project fetches (releaseGit). Default: cwd.
  releaseRepo?: () => Promise<string>;
}) {
  const options = { cwd, env: opsEnv(env) };
  const gitReads = createGitReads({ exec, options });
  const { git, gitOutput, mergeHead } = gitReads;
  const lock = createIndexLock({ git, cwd, proc, self, sleep });
  const stack = createStack({ exec, options, cwd });
  const { pause } = createPause({ exec, options, cwd, retryMs, log, compose: stack.compose, services: stack.services });
  const merge = createMergeSteps({ exec, options, cwd, retryMs, run: gitReads.run });
  const { execute } = createExecute({ exec, options, git: gitReads, lock, compose: stack.compose, pause, merge });
  const resolve = createResolve({ exec, options, cwd, env, killGrace, git: gitReads });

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
    const path = await lock.lockPath().catch((err: Error) => err);
    return { ...facts, indexLock: path instanceof Error ? { state: "unknown", error: path.message } : await lock.indexLock(path) };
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

  return {
    fetch,
    checkout,
    pullCheckout,
    ...resolve,
    services: stack.services,
    runnerPid: stack.runnerPid,
    runnerPackageDigest: stack.runnerPackageDigest,
    runnerLogTail: stack.runnerLogTail,
    execute,
    executeProjectRunner,
    executeProjectInstall,
    executeProjectStart,
    head,
    mergedPrs,
    releaseGit: createReleaseGit({ exec, repo: releaseRepo, env, origin, retryMs, sleep }),
  };
}
