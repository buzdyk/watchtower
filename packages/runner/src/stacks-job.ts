import { periodic } from "./periodic.ts";
import type { StackReportPort } from "./stack-report.ts";
import type { StackSweepPort } from "./stacks.ts";
import type { RunnerContext } from "./context.ts";

// The sweep and the report of the stacks in the background.
export function createStacksJob(
  {
    now,
    log,
    // When the lease is gone, the report sends no PUT.
    lifecycle: { leaseGone },
  }: Pick<RunnerContext, "now" | "log" | "lifecycle">,
  {
    stacks,
    stackSweepMs,
    stacksReport,
    stackReportMs,
  }: {
    // Without it, nothing sweeps the stacks.
    stacks: StackSweepPort | undefined;
    stackSweepMs: number;
    // Without it, nothing reports the stacks.
    stacksReport: StackReportPort | undefined;
    stackReportMs: number;
  },
) {
  // Sweeps the stacks in the background, at most once each stackSweepMs.
  const stackSweeping = stacks && periodic({ name: "stacks", every: stackSweepMs, run: () => stacks.sweep(), now, log });
  // Reports the stacks in the background, at most once each stackReportMs. A stop aborts the pass.
  const stackReporting =
    stacksReport && periodic({ name: "stacks report", every: stackReportMs, run: (signal) => stacksReport.report(signal, leaseGone), now, log });

  return {
    // Starts the sweep and the report when their waits have passed.
    kick(): void {
      void stackSweeping?.kick();
      void stackReporting?.kick();
    },
    // Aborts the sweep and the report, kills the command of the sweep, and waits for them.
    async stop(): Promise<void> {
      const jobs = [stackSweeping?.stop(), stackReporting?.stop()];
      stacks?.stop();
      await Promise.all(jobs);
    },
  };
}
