import type { Run, RunnerReport } from "@watchtower/contract";
import { useId } from "react";
import { Link } from "react-router";
import { useClient } from "../client.tsx";
import { MAIN_TEAM, useRunners, useTeams, useTeamsFailed } from "../runners.tsx";
import { leaseOver, olderContract } from "../runnerWarnings.ts";
import { topicsOf } from "../topics.ts";
import { useLive, useNow } from "../useLive.ts";
import { CheckoutLine } from "./CheckoutLine.tsx";
import { ClaimLine } from "./ClaimLine.tsx";
import { CopySha } from "./CopyButton.tsx";
import { DiskLine } from "./DiskLine.tsx";
import { Time } from "./Time.tsx";
import { ownerPath, teamOf } from "../owner.ts";
import { teamPath } from "../team.tsx";

// The Commands tab of the Ops page of the team, which has Restart the runner.
export const restartLink = (team: string) => teamPath(team, `/ops?${team === MAIN_TEAM ? "" : `team=${encodeURIComponent(team)}&`}tab=commands`);

// The repo of the runner of a team, as an item of a card-meta line. A team with no runner report has no runner.
// Nothing before the runners load, or after a failed first load: the repo is not known then.
export function RepoOf({ team }: { team: string }) {
  const { data } = useRunners().live;
  if (!data) return null;
  const report = data.find((r) => r.team === team)?.report;
  if (!report) return <span>no runner</span>;
  return report.repo ? <code>{report.repo}</code> : <span>repo unknown</span>;
}

// The agent turns of the runner of the team from its last report: the active turns of max_runs, the turns in the
// forced slot, which can take the count over max_runs, and the chat turns, which take no slot (WT-929). Nothing for a
// report with no slots, from an older runner.
function TurnsOf({ slots }: { slots: RunnerReport["slots"] | undefined }) {
  if (!slots) return null;
  return (
    <span>
      {slots.active} of {slots.maxRuns} turns{slots.forced > 0 && ` (${slots.forced} forced)`}
      {slots.chats > 0 && `, ${slots.chats} ${slots.chats === 1 ? "chat" : "chats"}`}
    </span>
  );
}

// The host of the runner from its last report.
function HostOf({ host }: { host: string | null }) {
  return host ? <code>{host}</code> : <span>host unknown</span>;
}

// The code that the runner runs, from its last report: the short commit of its checkout with a copy button, else the
// first 12 characters of the DIGEST of its runner package.
function CodeOf({ code }: { code: RunnerReport["code"] }) {
  if (code?.commit) return <CopySha sha={code.commit} label="Copy the commit of the runner" size={14} />;
  if (code?.digest)
    return (
      <span>
        package <code title={code.digest}>{code.digest.slice(0, 12)}</code>
      </span>
    );
  return <span>code unknown</span>;
}

// The page of the watch or the chat of a run.
const pageOf = (run: Run) => ownerPath(run, teamOf(run.issue))!;

// The text of the link to the page of a run: Chat for a run of a chat, else the issue of the watch, else Watch. A
// check run of a watch can have no issue. The kind follows the link, but not the kind chat: the link says Chat.
const labelOf = (run: Run) => (run.chatId !== null ? "Chat" : (run.issue ?? "Watch"));

// The name of the link for a screen reader. Two chats have the same text, so the name of a chat link has the chat id.
const nameOf = (run: Run) => (run.chatId !== null ? `Chat ${run.chatId}` : undefined);

// The running runs of the team, each with a link to the page of its watch or chat. An ops run is not a run of the
// runner: the supervisor runs it (ADR 0017). Nothing before the first load. After a failed refresh, the list of the
// last load is old, so the line does not show it.
function RunningRuns({ team }: { team: string }) {
  const client = useClient();
  const runs = useLive(() => client.runs.list({ team, status: "running" }), topicsOf("runs"));
  const running = runs.data?.filter((run) => run.kind !== "ops");
  if (!running)
    return runs.error ? (
      <p className="card-meta" role="alert">
        Could not load the running runs.
      </p>
    ) : null;
  if (runs.error)
    return (
      <p className="card-meta" role="status">
        Could not refresh the running runs.
      </p>
    );
  if (running.length === 0) return <p className="card-meta">No run running.</p>;
  return (
    <ul className="card-meta runner-runs" aria-label={`Running runs of ${team}`}>
      {running.map((run) => (
        <li key={run.id}>
          <Link to={pageOf(run)} aria-label={nameOf(run)}>
            {labelOf(run)}
          </Link>
          {run.kind === "chat" ? null : ` ${run.kind ?? "run"}`}
        </li>
      ))}
    </ul>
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

// The runner of one team: the team, the repo, the host, the code, Online or Offline, the lease and the contract
// version, then the running runs of an online runner and the lines of the checkout, the disks and the claim. Each line
// has its own load, so a failed load names its part only.
function RunnerRow({ team }: { team: string }) {
  const id = useId();
  const { live } = useRunners();
  const now = useNow();
  const online = live.data !== undefined && live.error === undefined && !leaseOver(live.data.find((r) => r.team === team), now);
  return (
    <article className="runner-row" aria-labelledby={`${id}-team`}>
      <RunnerHead id={`${id}-team`} team={team} />
      {online && <RunningRuns team={team} />}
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
          {runner?.report && (
            <>
              <HostOf host={runner.report.host} />
              <CodeOf code={runner.report.code} />
            </>
          )}
          {/* The lease is the heartbeat of the runner: each renew sets heartbeatAt. After a failed refresh, the list is
              old, so the head says neither Online nor Offline. Online or Offline is not a status: the status of the
              lease already tells each change. A report with no heartbeatAt: the last heartbeat is unknown. */}
          {!stale && (
            <span>
              {held ? "Online" : "Offline"}
              {runner?.heartbeatAt ? (
                <>
                  , last heartbeat <Time at={runner.heartbeatAt} />
                </>
              ) : runner?.report ? (
                ", last heartbeat unknown"
              ) : (
                ", no heartbeat yet"
              )}
            </span>
          )}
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
