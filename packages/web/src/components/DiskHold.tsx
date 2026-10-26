import { Link } from "react-router";
import { useClient } from "../client.tsx";
import { lowDisks } from "../disk.ts";
import { REFRESH_MS, useNow, usePolling } from "../usePolling.ts";
import { DISK_REPORT_MAX_AGE_MS } from "./DiskLine.tsx";

// While a disk is below the limit, the runner claims no run and resumes no run, so a sent message or an
// answer waits. A failed first load, no report or an old report shows no line: the Dashboard tells these
// states. A failed poll keeps the last report, so the line stays until that report is old.
// The status is in the page before the hold, so a screen reader reads the line when the hold starts.
export function DiskHold({ done }: { done: boolean | null }) {
  const client = useClient();
  const { data } = usePolling(() => client.disk.get(), REFRESH_MS);
  const clock = useNow(REFRESH_MS);
  // The timers of the clock can stop (a hidden tab, a sleep), so the age uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const report = data?.report;
  const held = done === false && report?.held && now - Date.parse(report.reportedAt) < DISK_REPORT_MAX_AGE_MS ? report : null;
  return (
    <div role="status">
      {held && (
        <p className="checkout-state checkout-warn">
          Disk space is low: {lowDisks(held)}. No run starts or resumes, so a sent message or an answer waits
          until there is space again. See the <Link to="/">Dashboard</Link>.
        </p>
      )}
    </div>
  );
}
