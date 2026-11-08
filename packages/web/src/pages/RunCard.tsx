import { Heart, HeartCrack, HeartPulse } from "lucide-react";
import { Link } from "react-router";
import type { Run } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate, formatDuration, formatRelative } from "../time.ts";
import { CLOCK_MS, useNow } from "../useLive.ts";

// The runner sends a heartbeat each 30 s while the agent of a run works. After four missed heartbeats,
// a running run is unhealthy. A waiting run has no agent at work, so it gets no heartbeats: its icon
// shows the last one and no health. The heartbeat is for information only: it does not change the
// status of a run.
const HEARTBEAT_LIMIT_MS = 2 * 60_000;

type RunCardProps = {
  run: Run;
};

// The error of an interrupted run is a reason, not a failure: the runner resumes the run. It shows muted.
export function RunCard({ run }: RunCardProps) {
  const kind = run.kind ?? "from status";
  return (
    <article className="card" aria-label={`${run.issue ?? "No issue"} ${kind}`}>
      <p className="card-meta">
        <IssueLink issue={run.issue} withTitle />
        <span>{kind}</span>
        <span className={`badge badge-${run.status}`}>{run.status}</span>
        <RunHeartbeat run={run} />
      </p>
      <p className="run-time">{elapsed(run)}</p>
      <HeldBy run={run} />
      <WaitsForCheck run={run} />
      {run.error && <p className={run.status === "interrupted" ? "run-reason" : "run-error"}>{run.error}</p>}
    </article>
  );
}

// The blockers that hold a queued dev run. The runner claims the run when no open blocker has an active dev run
// and no branch on origin, and fewer than two open blockers have a branch. Null for a run that is not held.
export function HeldBy({ run }: { run: Run }) {
  if (run.status !== "queued" || run.heldBy.length === 0) return null;
  return (
    <p className="run-held">
      Waiting for{" "}
      {run.heldBy.map((key, i) => (
        <span key={key}>
          {i > 0 && ", "}
          <IssueLink issue={key} />
        </span>
      ))}
    </p>
  );
}

// The active check run that a queued check run waits for: the claim gives one check run at a time (ADR 0027).
// Null when the run waits for no check run.
export function WaitsForCheck({ run }: { run: Run }) {
  if (!run.waitsForCheck) return null;
  return (
    <p className="run-held">
      <WaitsForCheckText wait={run.waitsForCheck} />
    </p>
  );
}

// The release shows as its short SHA, as on the ops page, or as its id before the release has a SHA.
function WaitsForCheckText({ wait }: { wait: NonNullable<Run["waitsForCheck"]> }) {
  const { release } = wait;
  return (
    <>
      Waiting for the check run of{" "}
      {release ? (
        <>
          release <code title={release.sha ?? release.id}>{release.sha ? release.sha.slice(0, 7) : release.id}</code>
        </>
      ) : (
        "another release"
      )}
      . <Link to={`/watches/${encodeURIComponent(wait.watchId)}`}>Open the watch of the check run</Link>.
    </>
  );
}

// The heartbeat icon of a running or waiting run. Null for another status, or before the first heartbeat.
export function RunHeartbeat({ run }: { run: Run }) {
  if ((run.status !== "running" && run.status !== "waiting") || run.lastHeartbeatAt === null) return null;
  return <Heartbeat at={run.lastHeartbeatAt} waiting={run.status === "waiting"} />;
}

function healthy(at: string, now = Date.now()): boolean {
  return now - new Date(at).getTime() <= HEARTBEAT_LIMIT_MS;
}

function Heartbeat({ at, waiting }: { at: string; waiting: boolean }) {
  const isHealthy = healthy(at);
  const state = waiting ? "waiting" : isHealthy ? "healthy" : "unhealthy";
  const label = `${waiting ? "Waiting for an answer" : isHealthy ? "Healthy" : "Unhealthy"}, last heartbeat ${formatRelative(at)}`;
  const Icon = waiting ? Heart : isHealthy ? HeartPulse : HeartCrack;
  return (
    <span role="img" aria-label={label} title={`${label} (${formatDate(at)})`} className={`heartbeat heartbeat-${state}`}>
      <Icon size={16} aria-hidden="true" />
    </span>
  );
}

// The card is outside the message log, so a screen reader does not announce each new heartbeat age.
export function AgentWorking({ run }: { run: Run | undefined }) {
  const clock = useNow(CLOCK_MS);
  if (!run || (run.status !== "queued" && run.status !== "running" && run.status !== "interrupted")) return null;
  // The clock can stop in a hidden tab or a sleep, so the age uses the later time.
  const now = Math.max(clock, Date.now());
  const agent = run.sdkSessionId ? (
    <span title={run.sdkSessionId}>
      Agent <code>{run.sdkSessionId.slice(0, 8)}</code>
    </span>
  ) : (
    <span>Agent</span>
  );
  return (
    <aside className="card message message-working" aria-label="Agent status">
      <p className="card-meta">
        {agent}
        <span className={`badge badge-${run.status}`}>{run.status}</span>
        {run.status === "running" && run.lastHeartbeatAt !== null && (
          <span className="working-heartbeat">
            <RunHeartbeat run={run} />
            <time dateTime={run.lastHeartbeatAt} title={formatDate(run.lastHeartbeatAt)}>
              {formatRelative(run.lastHeartbeatAt, now)}
            </time>
          </span>
        )}
      </p>
      <p className="message-text">
        {run.status === "queued" && run.waitsForCheck ? (
          <>
            Queued. <WaitsForCheckText wait={run.waitsForCheck} />
          </>
        ) : (
          workingText(run, now)
        )}
      </p>
    </aside>
  );
}

function workingText(run: Run, now: number): string {
  if (run.status === "queued") return "Queued. No runner has claimed the run yet.";
  if (run.status === "interrupted") return "Interrupted. The runner resumes the run.";
  if (run.lastHeartbeatAt === null) return "Starting. No heartbeat yet.";
  return healthy(run.lastHeartbeatAt, now) ? "The agent is at work." : "No heartbeat for more than 2 minutes.";
}

// Runs from the claim (or the creation while queued) to now, or to the last update once finished.
// A waiting run shows no time: no field of the run tells when it started to wait.
function elapsed(run: Run): string {
  const from = run.claimedAt ?? run.createdAt;
  switch (run.status) {
    case "queued":
      return `Queued for ${formatDuration(from)}`;
    case "running":
      return `Running for ${formatDuration(from)}`;
    case "waiting":
      return "Waiting for an answer";
    case "interrupted":
      return "Interrupted. The runner resumes it.";
    case "done":
      return `Ran for ${formatDuration(from, run.updatedAt)}`;
    case "failed":
      return `Failed after ${formatDuration(from, run.updatedAt)}`;
  }
}
