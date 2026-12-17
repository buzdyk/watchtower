import { Link } from "react-router";
import { useClient } from "../client.tsx";
import { liveKey, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { diskReportOld, opsOf } from "../runnerWarnings.ts";
import { LowDisks } from "./DiskLine.tsx";

// While a disk is below the limit, the runner claims no run and resumes no run, so a sent message or an
// answer waits. A failed first load, no report or an old report shows no line: the runner row of the team on
// the Ops page tells these states. A failed load keeps the last report, so the line stays until that report is old.
// The page puts the hold in a status that is already there, so a screen reader reads the line. The hold is of the
// disks of the runner of the team (ADR 0033). A page with the holds of more than one team names the team in the line.
export function DiskHold({ team, named = false }: { team: string; named?: boolean }) {
  const client = useClient();
  // The load has a key: the line hides a saved report that is old.
  const { data } = useLive(() => client.disk.get({ team }), topicsOf("disk"), liveKey("disk", team));
  const now = useNow();
  const report = data?.report;
  const held = report?.held && !diskReportOld(report, now) ? report : null;
  if (!held) return null;
  return (
    <p className="checkout-state checkout-warn disk-hold">
      {named ? `Disk space of ${team} is low: ` : "Disk space is low: "}
      <LowDisks report={held} />. No run starts or resumes, so a sent message or an answer waits until
      there is space again. See <Link to={opsOf(team)}>Ops</Link>.
    </p>
  );
}
