import type { OpsAction, OpsFollowUp } from "@watchtower/contract";
import { type Exec, type ExecOptions, type ExecResult, stdoutOf, tail, transcript } from "./ops-exec.ts";
import type { GitReads } from "./ops-git.ts";
import type { createIndexLock, LockBefore } from "./ops-lock.ts";
import type { Added, MergeSteps, Touched } from "./ops-merge.ts";
import type { createPause } from "./ops-pause.ts";
import { FULL_SHA, nulList, pullFollowUp } from "./ops-parse.ts";
import {
  actionSteps,
  type BeforeRestart,
  type ConflictCheck,
  type ConflictRefs,
  type ExecuteResult,
  FF_MERGE_STEP,
  FILES_READ,
  HEAD_READ,
  type LockCleanup,
  MERGE_HEAD_READ,
  MERGE_REFUSED,
  MERGE_STEP,
  MERGE_TIMEOUT_MS,
  OPS_COMMANDS,
  PUSH_ENV,
  PUSH_STEP,
  RESTART_ENV,
  RESTART_STEPS,
  resolvedStep,
  STEP_TIMEOUTS,
  type Step,
  step,
  TIMEOUT_EXIT,
} from "./ops-steps.ts";

// The fixed commands of the ops actions in the checkout of options, with the reads of git around the merge step.
export function createExecute({
  exec,
  options,
  git: { run, gitOutput },
  lock: { lockPath, lockExists, cleanLock },
  compose,
  pause,
  merge,
}: {
  exec: Exec;
  options: ExecOptions;
  git: Pick<GitReads, "run" | "gitOutput">;
  lock: Pick<ReturnType<typeof createIndexLock>, "lockPath" | "lockExists" | "cleanLock">;
  compose: (...args: string[]) => Promise<string[]>;
  pause: ReturnType<typeof createPause>["pause"];
  merge: MergeSteps;
}) {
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
    const out = transcript();
    // The full sha of HEAD. A warning of git on stderr goes in the output.
    const headSha = async () => (await gitOutput(HEAD_READ, false, out.warned(HEAD_READ.join(" ")))).trim();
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
    let lockBefore: LockBefore = { error: "the merge step did not run" };
    // The removal of the index lock after a merge step that timed out. None when it did not time out, or no lock exists:
    // also a lock that goes before its removal.
    let lockCleanup: LockCleanup | undefined;
    const steps = async (list: readonly Step[]): Promise<ExecResult & { step: string | null }> => {
      for (const [file, ...args] of list) {
        const step = [file, ...args].join(" ");
        const env = step === PUSH_STEP ? { ...options.env, ...PUSH_ENV } : RESTART_STEPS.includes(step) ? { ...options.env, ...RESTART_ENV } : options.env;
        if (beforeRestart && RESTART_STEPS.includes(step) && !(await beforeRestart(step))) {
          out.add(`$ ${step}\nA person stopped the drain, so ${step} did not run.\n`);
          stoppedStep = step;
          return { exitCode: 0, output: "", step: null };
        }
        if (pulls && step === MERGE_STEP) {
          // git rev-parse -q --verify exits 1 when MERGE_HEAD does not exist. Each other exit code that is not 0: git
          // cannot read the checkout. Then the merge does not run, and the merge step fails with the output of the read.
          const read = await run("git", ...MERGE_HEAD_READ);
          if (read.exitCode !== 0 && read.exitCode !== 1) {
            out.add(`$ git ${MERGE_HEAD_READ.join(" ")}\n${read.output}git ${MERGE_HEAD_READ.join(" ")} exited with ${read.exitCode}, so ${MERGE_STEP} did not run.\n`);
            mergeNotRun = true;
            return { exitCode: read.exitCode, output: read.output, step };
          }
          mergeOfRun = read.exitCode === 1;
          // The check runs before the pause, while the api and the web app still run. With a conflict or an error,
          // the merge step fails and does not run, so nothing touches the work tree (ADR 0041).
          const originSha = action === "release" ? await merge.originHead(out) : null;
          const check = await merge.checkMerge(out);
          conflictCheck = check.result;
          if (before !== null && originSha !== null && "conflicts" in check.result && check.result.conflicts.length) conflictRefs = { head: before, origin: originSha };
          if (check.exitCode !== 0) return { exitCode: check.exitCode, output: "", step };
        }
        const merging = pulls && (step === FF_MERGE_STEP || step === MERGE_STEP || (resolved !== undefined && step === resolvedStep(resolved)));
        // The watchers pause for the merge step and its cleanup. The reads of the paths come after the pause, just
        // before the merge, so that the cleanup sees the changes of a person up to the merge.
        const paused = merging
          ? await pause(out, () => {
              unpausedEarly = true;
            })
          : null;
        if (merging) {
          added = await merge.addedPaths(out, target);
          touched = await merge.touchedPaths(out, target);
          lockBefore = await lockPath().then(lockExists).then(
            (exists) => ({ exists }),
            (err: Error) => ({ error: err.message }),
          );
        }
        let result: ExecResult;
        try {
          result = await exec(file, args, { ...options, env, timeout: STEP_TIMEOUTS[step] ?? (merging ? MERGE_TIMEOUT_MS : undefined) });
          out.add(`$ ${step}\n${result.output}`);
          if (merging) {
            merged = result.exitCode === 0;
            // A git that got SIGKILL leaves the index lock, and git merge --abort and git restore fail on it. So
            // the removal of the lock of the merge step comes first in the cleanup, whether HEAD moved or not.
            if (result.exitCode === TIMEOUT_EXIT) lockCleanup = await cleanLock(out, lockBefore, result.killed === true, result.pid);
            // A merge of origin/main into local commits that fails or times out can leave a merge in progress. The
            // supervisor aborts it: HEAD and the work tree go back to where they were (ADR 0035).
            if (step === MERGE_STEP && !merged && mergeOfRun) stopped = await merge.abortMerge(out);
            // An error of git does not hide the exit code of the merge, and does not stop the steps: it goes in the
            // output. Then the facts of the pull are not known (ADR 0017).
            after = await headSha().catch((err: Error) => {
              out.add(`${err.message}\n`);
              headUnknown = true;
              return null;
            });
            // A merge that failed and did not move HEAD can leave the new files of origin/main as untracked files,
            // and changes to the tracked files that it changes. When HEAD moved, or git cannot read it, the files
            // can be in HEAD: they stay. A merge that git refused changed no file: each change is of a person.
            mergeRefused = !merged && MERGE_REFUSED.test(result.output);
            if (!merged && after !== null && after === before && !mergeRefused) {
              if (added) cleaned = await merge.removeAdded(out, added);
              if (touched && (await merge.noMergeInProgress())) restored = await merge.restoreTouched(out, touched);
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
      outputTail: tail(out.text()),
      failedStep: end.step,
      ...(stoppedStep !== null ? { stopped: true as const, stoppedStep } : {}),
      // The files of a release are the files since prevSha, not the files of the merge.
      ...(action === "release" ? { ...facts, ...release, prevSha, followUp } : { ...facts, ...(mergeFiles ? { changedFiles: mergeFiles } : {}) }),
    };

    async function pulled(): Promise<Pick<ExecuteResult, "changedFiles" | "headMoved">> {
      if (before === null) return {};
      // The merge can have moved HEAD, so neither the move nor its files are known.
      if (headUnknown) return {};
      if (after === null) return { changedFiles: [], headMoved: false };
      // A release takes its files from the previous SHA, not from the merge.
      if (action === "release") return { headMoved: before !== after };
      // An error of git goes in the output, as for HEAD. Then the files are not known.
      const args = [...FILES_READ, before, after];
      const diff = before === after ? "" : await gitOutput(args, true, out.warned(args.join(" "))).catch((err: Error) => {
        out.add(`${err.message}\n`);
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
      out.warned(args.join(" "))(result);
      if (result.exitCode === 0) return { changedFiles: nulList(stdoutOf(result)) };
      out.add(`$ git ${args.join(" ")}\n${result.output}git exited with ${result.exitCode}, so the follow-up is up.\n`);
      return {};
    }
  }

  return { execute };
}
