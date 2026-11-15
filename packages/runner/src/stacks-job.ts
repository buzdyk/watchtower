import { periodic } from "./periodic.ts";
import type { StackReportPort } from "./stack-report.ts";
import type { StackSweepPort } from "./stacks.ts";

// The sweep and the report of the stacks in the background.
export function createStacksJob({
  stacks,
  stackSweepMs,
  stacksReport,
  stackReportMs,
  leaseGone,
  now,
  log,
}: {
  // Without it, nothing sweeps the stacks.
  stacks: StackSweepPort | undefined;
  stackSweepMs: number;
  // Without it, nothing reports the stacks.
  stacksReport: StackReportPort | undefined;
  stackReportMs: number;
  // True when the runner has no held renew of the lease: then the report sends no PUT.
  leaseGone: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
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
