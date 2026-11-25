import { isContractStop, type CheckoutReport, type DiskReport, type RunnerReport, type RunnerState } from "@watchtower/contract";
import { teamPath } from "./team.tsx";

// The warning tests of the lines of a runner row. Each place that warns of a runner state uses them, so all warn in
// the same cases.

// The runner reports each update of its primary checkout once a minute at most (ADR 0013). A report this
// old says that the runner does not check the checkout.
export const CHECKOUT_REPORT_MAX_AGE_MS = 5 * 60_000;

// The runner reports its disks at least once a minute, and at once on a change. A report this old says that
// the runner does not check the disks.
export const DISK_REPORT_MAX_AGE_MS = 5 * 60_000;

// The Runners tab of the Ops page of the team, which has the runner row of the team.
export const opsOf = (team: string) => teamPath(team, `/ops?team=${encodeURIComponent(team)}&tab=runners`);

// True when no runner holds the lease of the team: no lease, or a lease that is over.
export const leaseOver = (runner: RunnerState | undefined, now: number): boolean => {
  const lease = runner?.lease ?? null;
  return lease === null || Date.parse(lease.expiresAt) <= now;
};

// True when the runner reports a contract other than the one of the api. Such a runner claims no run.
export const olderContract = (runner: RunnerState | undefined, contract: string | undefined): boolean => {
  const runnerContract = runner?.report?.contract ?? null;
  return runnerContract !== null && contract !== undefined && runnerContract !== contract;
};

// True when there is no report, or the last report is too old to show the state of now.
export const reportOld = (report: { reportedAt: string } | null, now: number, maxAge: number): boolean =>
  !report || now - Date.parse(report.reportedAt) >= maxAge;

export const checkoutReportOld = (report: CheckoutReport | null, now: number) =>
  reportOld(report, now, CHECKOUT_REPORT_MAX_AGE_MS);

// True when the runner did not update the checkout.
export const checkoutSkipped = (report: CheckoutReport): boolean => report.status === "skipped";

export const diskReportOld = (report: DiskReport | null, now: number) => reportOld(report, now, DISK_REPORT_MAX_AGE_MS);

// The disks that the runner could not read.
export const unreadDisks = (report: DiskReport) => report.disks.filter((d) => d.free === null);

// True when a disk is below the limit, so the runner claims no run, or the runner could not read a disk.
export const diskWarns = (report: DiskReport): boolean => report.held || unreadDisks(report).length > 0;

// True while the runner is paused at a Claude usage limit: the reset time is still ahead.
export const usagePaused = (report: RunnerReport | null | undefined, now: number): boolean => {
  const limit = report?.usageLimit;
  return !!limit && Date.parse(limit.resetsAt) > now;
};

// True while the runner stopped claiming runs.
export const claimStopped = (report: RunnerReport | null | undefined): boolean => !!report?.claimStop;

// The state of the runner of a team on the dot of the team switcher. stopped: no runner holds the lease, or no report.
// contract: the runner holds the lease but claims no run, as its contract is not the contract of the api. unknown: the
// runner reports a contract, and the contract of the api is unknown, so the dot cannot tell online from contract.
export type RunnerDot = "online" | "stopped" | "contract" | "unknown";

export const runnerDot = (runner: RunnerState | undefined, contract: string | undefined, now: number): RunnerDot => {
  if (!runner?.report || leaseOver(runner, now)) return "stopped";
  if (isContractStop(runner.report.claimStop)) return "contract";
  if ((runner.report.contract ?? null) !== null && contract === undefined) return "unknown";
  return olderContract(runner, contract) ? "contract" : "online";
};
