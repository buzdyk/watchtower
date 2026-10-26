import type { DiskSpace } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { REFRESH_MS, useNow, usePolling } from "../usePolling.ts";
import { ReportTime } from "./CheckoutLine.tsx";

// The runner reports its disks once a minute at most (WT-247). A report this old says that the runner does
// not check the disks.
export const DISK_REPORT_MAX_AGE_MS = 5 * 60_000;
const GIB = 1024 ** 3;

// Below the limit on one disk, the runner claims no run and resumes no run. The line gives the free space
// of each disk, and warns when no run starts, when the runner could not read a disk, and when the runner
// stops its reports. The status holds only the state, not the time of the check.
export function DiskLine() {
  const client = useClient();
  const { data, error } = usePolling(() => client.disk.get(), REFRESH_MS);
  const clock = useNow(REFRESH_MS);
  if (!data) {
    return error ? (
      <p className="checkout-state checkout-warn" role="alert">
        Could not load the free space of the disks.
      </p>
    ) : null;
  }
  // The timers of the clock can stop (a hidden tab, a sleep), so the age uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const { report } = data;
  if (!report || now - Date.parse(report.reportedAt) >= DISK_REPORT_MAX_AGE_MS) {
    // A report can be old because the api does not answer. Then the line does not blame the runner.
    return (
      <p className="checkout-state checkout-warn">
        <span role="status">
          {error ? "Could not refresh the free space of the disks." : "No disk report from the runner."}
        </span>
        {report && (
          <>
            {" "}Last report: <ReportTime report={report} now={now} />.
          </>
        )}
      </p>
    );
  }
  const low = report.disks.filter((d) => d.free !== null && d.free < report.minFree);
  const warn = report.held || report.disks.some((d) => d.error !== null);
  return (
    <p className={warn ? "checkout-state checkout-warn" : "checkout-state"}>
      <span role="status">
        Disk space: {report.disks.map(describe).join(", ")}.
        {report.held &&
          ` No run starts: ${low.map((d) => d.path).join(" and ")} ${low.length === 1 ? "has" : "have"} less than ${gib(report.minFree)} free.`}
      </span>{" "}
      Checked <ReportTime report={report} now={now} />.
    </p>
  );
}

function describe(d: DiskSpace): string {
  if (d.free === null) return `the runner could not read ${d.path} (${d.error ?? "unknown error"})`;
  return d.size === null ? `${gib(d.free)} free on ${d.path}` : `${amount(d.free)} of ${gib(d.size)} free on ${d.path}`;
}

function amount(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

function gib(bytes: number): string {
  return `${amount(bytes)} GiB`;
}
