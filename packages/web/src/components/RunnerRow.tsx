import type { RunnerReport } from "@watchtower/contract";
import { useId } from "react";
import { Link } from "react-router";
import { MAIN_TEAM, useRunners, useTeams, useTeamsFailed } from "../runners.tsx";
import { leaseOver, olderContract } from "../runnerWarnings.ts";
import { useNow } from "../useLive.ts";
import { CheckoutLine } from "./CheckoutLine.tsx";
import { ClaimLine } from "./ClaimLine.tsx";
import { DiskLine } from "./DiskLine.tsx";
import { Time } from "./Time.tsx";

// The Commands tab of the Ops page of the team, which has Restart the runner.
export const restartLink = (team: string) => `/ops?${team === MAIN_TEAM ? "" : `team=${encodeURIComponent(team)}&`}tab=commands`;

// The repo of the runner of a team, as an item of a card-meta line. A team with no runner report has no runner.
// Nothing before the runners load, or after a failed first load: the repo is not known then.
export function RepoOf({ team }: { team: string }) {
  const { data } = useRunners().live;
  if (!data) return null;
  const report = data.find((r) => r.team === team)?.report;
  if (!report) return <span>no runner</span>;
  return report.repo ? <code>{report.repo}</code> : <span>repo unknown</span>;
}

// The agent turns of the runner of the team from its last report: the active turns of max_runs, and the turns in the
// forced slot, which can take the count over max_runs. Nothing for a report with no slots, from an older runner.
function TurnsOf({ slots }: { slots: RunnerReport["slots"] | undefined }) {
  if (!slots) return null;
  return (
    <span>
      {slots.active} of {slots.maxRuns} turns{slots.forced > 0 && ` (${slots.forced} forced)`}
    </span>
  );
}

// One row for each team (ADR 0033), in the order of GET /runners. WT is always one of them. After a failed first
// load of the teams, only WT shows, and a line after the list says why. The claim line of the WT row already alerts
// the failed load, so this line is a status.
export function RunnerRows() {
  const teams = useTeams();
  const failed = useTeamsFailed();
  return (
    <>
      <ul className="runner-rows" aria-label="Runners">
        {teams.map((team) => (
          <li key={team}>
            <RunnerRow team={team} />
          </li>
        ))}
      </ul>
      {failed && (
        <p className="card-meta" role="status">
          Could not load the teams: only the runner of WT shows.
        </p>
      )}
    </>
  );
}

// The runner of one team: the team, the repo, the lease and the contract version, then the lines of the checkout,
// the disks and the claim. Each line has its own load, so a failed load names its part only.
function RunnerRow({ team }: { team: string }) {
  const id = useId();
  return (
    <article className="runner-row" aria-labelledby={`${id}-team`}>
      <RunnerHead id={`${id}-team`} team={team} />
      <CheckoutLine team={team} />
      <DiskLine team={team} />
      <ClaimLine team={team} />
    </article>
  );
}

function RunnerHead({ id, team }: { id: string; team: string }) {
  const { live, contract } = useRunners();
  const now = useNow();
  // Before the first load, and after a failed first load, the head has only the team: the claim line tells the load.
  const runner = live.data?.find((r) => r.team === team);
  const lease = runner?.lease ?? null;
  const held = lease !== null && !leaseOver(runner, now);
  const runnerContract = runner?.report?.contract ?? null;
  const older = olderContract(runner, contract);
  // After a failed refresh, the lease of the last load can be over only because the list is old. Then the head does
  // not blame the runner.
  const stale = live.data !== undefined && live.error !== undefined;
  const warn = live.data !== undefined && ((!held && !stale) || older);
  return (
    <p className={`card-meta runner-head${warn ? " runner-warn" : ""}`}>
      <span id={id} className="runner-team">
        {team}
      </span>
      {live.data && (
        <>
          <RepoOf team={team} />
          {/* The time is outside the status, so the status does not change on each tick of the clock. */}
          <span>
            <span role="status">
              {stale
                ? "Could not refresh the lease."
                : held
                  ? `Runner pid ${lease.pid} holds the lease.`
                  : "No runner holds the lease."}
            </span>
            {!stale && !held && lease && (
              <>
                {" "}
                Last lease ended <Time at={lease.expiresAt} />.
              </>
            )}
          </span>
          {/* A released lease keeps the last report, and a failed refresh keeps an old list: the turns are current only
              while a runner holds the lease. */}
          {held && !stale && <TurnsOf slots={runner?.report?.slots} />}
          <span role="status">
            {older ? (
              <>
                The runner has an older contract and claims no run until{" "}
                <Link to={restartLink(team)}>Restart the runner</Link>.
              </>
            ) : runnerContract !== null && contract !== undefined ? (
              "Version current."
            ) : (
              "Version unknown."
            )}
          </span>
        </>
      )}
    </p>
  );
}

// The checkout part of each runner row: the team, the repo and the line of its checkout. Scoping runs and chats read
// the primary checkout of the runner of their team. After a failed first load of the teams, only WT shows, and a
// status after the list says why. The list stays next to the title, so the spacing of the page does not change.
export function TeamCheckouts() {
  const teams = useTeams();
  const failed = useTeamsFailed();
  return (
    <>
      <ul className="runner-rows" aria-label="Checkouts">
        {teams.map((team) => (
          <li key={team}>
            <p className="card-meta runner-head">
              <span className="runner-team">{team}</span>
              <RepoOf team={team} />
            </p>
            <CheckoutLine team={team} />
          </li>
        ))}
      </ul>
      {failed && (
        <p className="card-meta" role="status">
          Could not load the teams: only the checkout of WT shows.
        </p>
      )}
    </>
  );
}
