import { Link } from "react-router";
import { useClient } from "../client.tsx";
import { lowDisks } from "../disk.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { DISK_REPORT_MAX_AGE_MS } from "./DiskLine.tsx";

// While a disk is below the limit, the runner claims no run and resumes no run, so a sent message or an
// answer waits. A failed first load, no report or an old report shows no line: the Dashboard tells these
// states. A failed load keeps the last report, so the line stays until that report is old.
// The page puts the hold in a status that is already there, so a screen reader reads the line.
export function DiskHold() {
  const client = useClient();
  const { data } = useLive(() => client.disk.get(), topicsOf("disk"));
  const clock = useNow(CLOCK_MS);
  // The timers of the clock can stop (a hidden tab, a sleep), so the age uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const report = data?.report;
  const held = report?.held && now - Date.parse(report.reportedAt) < DISK_REPORT_MAX_AGE_MS ? report : null;
  if (!held) return null;
  return (
    <p className="checkout-state checkout-warn disk-hold">
      Disk space is low: {lowDisks(held)}. No run starts or resumes, so a sent message or an answer waits until
      there is space again. See the <Link to="/">Dashboard</Link>.
    </p>
  );
}
