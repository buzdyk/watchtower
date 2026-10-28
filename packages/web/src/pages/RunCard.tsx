import { Heart, HeartCrack, HeartPulse } from "lucide-react";
import type { Run } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate, formatDuration, formatRelative } from "../time.ts";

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
      {run.error && <p className={run.status === "interrupted" ? "run-reason" : "run-error"}>{run.error}</p>}
    </article>
  );
}

// The blockers that hold a queued dev run (WT-120). The runner claims the run when fewer than two of them are open
// with a branch. Null for a run that is not held.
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

// The heartbeat icon of a running or waiting run. Null for another status, or before the first heartbeat.
export function RunHeartbeat({ run }: { run: Run }) {
  if ((run.status !== "running" && run.status !== "waiting") || run.lastHeartbeatAt === null) return null;
  return <Heartbeat at={run.lastHeartbeatAt} waiting={run.status === "waiting"} />;
}

function Heartbeat({ at, waiting }: { at: string; waiting: boolean }) {
  const healthy = Date.now() - new Date(at).getTime() <= HEARTBEAT_LIMIT_MS;
  const state = waiting ? "waiting" : healthy ? "healthy" : "unhealthy";
  const label = `${waiting ? "Waiting for an answer" : healthy ? "Healthy" : "Unhealthy"}, last heartbeat ${formatRelative(at)}`;
  const Icon = waiting ? Heart : healthy ? HeartPulse : HeartCrack;
  return (
    <span role="img" aria-label={label} title={`${label} (${formatDate(at)})`} className={`heartbeat heartbeat-${state}`}>
      <Icon size={16} aria-hidden="true" />
    </span>
  );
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
