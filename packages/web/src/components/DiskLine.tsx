import type { DiskReport } from "@watchtower/contract";
import { Fragment } from "react";
import { useClient } from "../client.tsx";
import { amount, gib } from "../disk.ts";
import { useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { diskReportOld, diskWarns, unreadDisks } from "../runnerWarnings.ts";
import { Time } from "./Time.tsx";

// Below the limit on one disk, the runner claims no run and resumes no run. The line gives the free space
// of each disk, and warns when no run starts, when the runner could not read a disk, and when the runner
// stops its reports. The status holds only the state: the free space and the time of the check change on
// each report, and a screen reader reads the status again on each change. Each team has its own disks (ADR 0033).
export function DiskLine({ team }: { team: string }) {
  const client = useClient();
  // No key: the line judges the report by its age, and a saved report can be old before the load ends.
  const { data, error } = useLive(() => client.disk.get({ team }), topicsOf("disk"));
  const now = useNow();
  if (!data) {
    return error ? (
      <p className="checkout-state checkout-warn" role="alert">
        Could not load the free space of the disks.
      </p>
    ) : null;
  }
  const { report } = data;
  if (!report || diskReportOld(report, now)) {
    // A report can be old because the api does not answer. Then the line does not blame the runner.
    return (
      <p className="checkout-state checkout-warn">
        <span role="status">
          {error ? "Could not refresh the free space of the disks." : "No disk report from the runner."}
        </span>
        {report && (
          <>
            {" "}Last report: <Time at={report.reportedAt} />.
          </>
        )}
      </p>
    );
  }
  const read = report.disks.filter((d) => d.free !== null);
  const unread = unreadDisks(report);
  const warn = diskWarns(report);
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
      Checked <Time at={report.reportedAt} />.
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
