import type { DiskReport } from "@watchtower/contract";
import { Fragment } from "react";
import { useClient } from "../client.tsx";
import { amount, gib } from "../disk.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { ReportTime } from "./CheckoutLine.tsx";

// The runner reports its disks at least once a minute, and at once on a change. A report this old says that
// the runner does not check the disks.
export const DISK_REPORT_MAX_AGE_MS = 5 * 60_000;

// Below the limit on one disk, the runner claims no run and resumes no run. The line gives the free space
// of each disk, and warns when no run starts, when the runner could not read a disk, and when the runner
// stops its reports. The status holds only the state: the free space and the time of the check change on
// each report, and a screen reader reads the status again on each change.
export function DiskLine() {
  const client = useClient();
  const { data, error } = useLive(() => client.disk.get(), topicsOf("disk"));
  const clock = useNow(CLOCK_MS);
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
  const read = report.disks.filter((d) => d.free !== null);
  const unread = report.disks.filter((d) => d.free === null);
  const warn = report.held || unread.length > 0;
  return (
    <p className={warn ? "checkout-state checkout-warn" : "checkout-state"}>
      {read.length > 0 && (
        <>
          Disk space:{" "}
          {read.map((d, i) => (
            <Fragment key={d.path}>
              {i > 0 && ", "}
              {d.size === null ? gib(d.free!) : `${amount(d.free!)} of ${gib(d.size)}`} free on <code>{d.path}</code>
            </Fragment>
          ))}
          .{" "}
        </>
      )}
      <span role="status">
        {report.held ? (
          <>
            No run starts: <LowDisks report={report} />.
          </>
        ) : (
          "No disk is below the limit."
        )}
        {unread.map((d) => (
          <Fragment key={d.path}>
            {" "}The runner could not read <code>{d.path}</code> ({d.error ?? "unknown error"}).
          </Fragment>
        ))}
      </span>{" "}
      Checked <ReportTime report={report} now={now} />.
    </p>
  );
}

// The disks below the limit, as one sentence part: "/var/lib/docker and / have less than 5.0 GiB free", with each
// path in code. One component, so each line that names the low disks says the same.
export function LowDisks({ report }: { report: DiskReport }) {
  const low = report.disks.filter((d) => d.free !== null && d.free < report.minFree);
  return (
    <>
      {low.map((d, i) => (
        <Fragment key={d.path}>
          {i > 0 && " and "}
          <code>{d.path}</code>
        </Fragment>
      ))}{" "}
      {low.length === 1 ? "has" : "have"} less than {gib(report.minFree)} free
    </>
  );
}
