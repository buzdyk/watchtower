import type { OpsPort } from "./ops.ts";
import { type FailedTest, failedTestsOf, failureTail, minutesOf, notRunFailure } from "./ops-resolve-report.ts";
import { testTimeout } from "./ops-resolve.ts";
import { TEST_MIN_MS, TEST_PHASE_TIMEOUT_MS } from "./ops-steps.ts";

// What the test phase needs from op_resolve: the ops port, the clock, the stop signal of the supervisor and the mask
// of the secrets in an output.
export type TestPhaseDeps = { ops: Pick<OpsPort, "testPhase" | "runTest">; now: () => number; signal: AbortSignal; mask: (text: string) => string };

// The test phase of op_resolve (ADR 0041) in the scratch worktree at path, for the commit sha of the resolver session.
// Only the exit codes and the timeouts of the runs of the supervisor count, not the tests of the session. It adds a
// line to tests for each run, also before a stop. It gives the failed test files, or the reason of a stop: a stop of
// the supervisor, or a failed or timed-out install or type check. A failed or timed-out test command does not stop
// the phase (WT-1154).
export async function runTestPhase(
  { ops, now, signal, mask }: TestPhaseDeps,
  path: string,
  files: string[],
  sha: string,
  tests: string[],
): Promise<{ failed: FailedTest[] } | { reason: string }> {
  const deadline = now() + TEST_PHASE_TIMEOUT_MS;
  const failed: FailedTest[] = [];
  for (const command of await ops.testPhase(path, files)) {
    const line = command.join(" ");
    // No command starts after a stop of the supervisor.
    if (signal.aborted) return { reason: `The supervisor stopped before \`${line}\` of the test phase, so it did not run. The checkout did not move.` };
    const timeout = testTimeout(command, deadline - now());
    // A test command with less than TEST_MIN_MS left before the time of the type check does not run: its package gets
    // a failure.
    if (timeout === null) {
      tests.push(`${line} (did not run: less than ${minutesOf(TEST_MIN_MS)} min left before the type check)`);
      failed.push(notRunFailure(command));
      continue;
    }
    const run = await ops.runTest(path, command, { timeout, signal });
    if (signal.aborted) return { reason: `The supervisor stopped, so it stopped \`${line}\` of the test phase. The checkout did not move.` };
    // A test command that timed out gives failures as a failed test does. The install and the type check stay a gate.
    const failures = run.exitCode === 0 && !run.timedOut ? [] : failedTestsOf(command, run.output, mask, run.timedOut ? timeout : undefined);
    if (run.timedOut && failures === null) {
      tests.push(`${line} (timed out after ${minutesOf(TEST_PHASE_TIMEOUT_MS)} min)`);
      return { reason: `The test phase ran longer than ${minutesOf(TEST_PHASE_TIMEOUT_MS)} min, so the supervisor killed \`${line}\`. The checkout did not move.` };
    }
    tests.push(run.timedOut ? `${line} (timed out after ${minutesOf(timeout)} min)` : `${line} (exit ${run.exitCode})`);
    if (failures === null) {
      return { reason: `\`${line}\` exited with ${run.exitCode} in the scratch worktree, so the supervisor does not take the commit ${sha}. The checkout did not move. The end of its output: ${failureTail(run.output, mask)}` };
    }
    failed.push(...failures);
  }
  return { failed };
}
