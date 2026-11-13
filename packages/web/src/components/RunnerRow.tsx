import { useId } from "react";
import { Link } from "react-router";
import { MAIN_TEAM, useRunners, useTeams } from "../runners.tsx";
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

// One row for each team (ADR 0033), in the order of GET /runners. WT is always one of them.
export function RunnerRows() {
  const teams = useTeams();
  return (
    <ul className="runner-rows" aria-label="Runners">
      {teams.map((team) => (
        <li key={team}>
          <RunnerRow team={team} />
        </li>
      ))}
    </ul>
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
  const held = lease !== null && Date.parse(lease.expiresAt) > now;
  const runnerContract = runner?.report?.contract ?? null;
  const older = runnerContract !== null && contract !== undefined && runnerContract !== contract;
  const warn = live.data !== undefined && (!held || older);
  return (
    <p className={`card-meta runner-head${warn ? " runner-warn" : ""}`}>
      <span id={id} className="runner-team">
        {team}
      </span>
      {live.data && (
        <>
          <RepoOf team={team} />
          {held ? (
            <span>Runner pid {lease.pid} holds the lease.</span>
          ) : (
            <span>
              No runner holds the lease.
              {lease && (
                <>
                  {" "}
                  Last lease ended <Time at={lease.expiresAt} />.
                </>
              )}
            </span>
          )}
          {older ? (
            <span>
              The runner has an older contract and claims no run until{" "}
              <Link to={restartLink(team)}>Restart the runner</Link>.
            </span>
          ) : (
            <span>{runnerContract !== null && contract !== undefined ? "Version current." : "Version unknown."}</span>
          )}
        </>
      )}
    </p>
  );
}

// The checkout part of each runner row: the team, the repo and the line of its checkout. Scoping runs and chats read
// the primary checkout of the runner of their team.
export function TeamCheckouts() {
  const teams = useTeams();
  return (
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
  );
}
