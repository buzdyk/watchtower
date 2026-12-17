import type { MouseEvent } from "react";
import { Link } from "react-router";
import { useClient } from "../client.tsx";
import { useRunners } from "../runners.tsx";
import {
  checkoutReportOld,
  checkoutSkipped,
  claimStopped,
  diskReportOld,
  leaseOver,
  olderContract,
  unreadDisks,
  usagePaused,
} from "../runnerWarnings.ts";
import { topicsOf } from "../topics.ts";
import { useLive, useNow } from "../useLive.ts";

// The states of the runner of the team that need action, in the order of the lines of the runner row. The line uses
// the tests of the row, so it warns in the same cases, apart from the target repo line. A failed load gives no state of
// its part: the row tells the failed load, and the line does not blame the runner.
function useRunnerStates(team: string): string[] {
  const client = useClient();
  const { live, contract } = useRunners();
  // No key: the line judges each report by its age, and a saved report can be old before the load ends.
  const checkout = useLive(() => client.checkout.get({ team }), topicsOf("checkout"));
  const disk = useLive(() => client.disk.get({ team }), topicsOf("disk"));
  const now = useNow();
  const states: string[] = [];
  if (live.data && live.error === undefined) {
    const runner = live.data.find((r) => r.team === team);
    if (leaseOver(runner, now)) states.push("offline");
    if (olderContract(runner, contract)) states.push("older contract");
    const problem = runner?.report?.linear?.problem;
    if (problem === "team") states.push("Linear team not visible");
    if (problem === "token") states.push("Linear token refused");
  }
  if (checkout.data && checkout.error === undefined) {
    const { report } = checkout.data;
    if (!report || checkoutReportOld(report, now)) states.push("no checkout report");
    else if (checkoutSkipped(report)) states.push(report.behind ? "checkout behind" : "checkout not updated");
  }
  if (disk.data && disk.error === undefined) {
    const { report } = disk.data;
    if (!report || diskReportOld(report, now)) states.push("no disk report");
    else {
      if (report.held) states.push("disk below the limit");
      if (unreadDisks(report).length > 0) states.push("a disk not read");
    }
  }
  if (live.data && live.error === undefined) {
    const report = live.data.find((r) => r.team === team)?.report;
    if (usagePaused(report, now)) states.push("paused at a usage limit");
    if (claimStopped(report)) states.push("claim stopped");
  }
  return states;
}

// One line above the tabs of the Ops page while the runner of the team has a state that needs action and the Runners
// tab is not open. The link selects the Runners tab, which has the row with the states. The status stays in the page
// while no state needs action, empty, so a screen reader reads a state that comes later.
export function RunnerWarning({ team, to, onSee }: { team: string; to: string; onSee: () => void }) {
  const states = useRunnerStates(team);
  const see = (event: MouseEvent<HTMLAnchorElement>) => {
    // A click with a modifier opens the link in a new tab of the browser.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSee();
  };
  return (
    <p className={states.length > 0 ? "checkout-state checkout-warn ops-runner-warn" : "ops-runner-warn-none"}>
      <span role="status">{states.length > 0 && `Runner of ${team}: ${states.join(", ")}.`}</span>
      {states.length > 0 && (
        <>
          {" "}
          <Link to={to} onClick={see}>
            See Runners
          </Link>
        </>
      )}
    </p>
  );
}
