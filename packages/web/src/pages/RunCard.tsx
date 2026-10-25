import { Link } from "react-router";
import type { Run, RunSession } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDuration } from "../time.ts";
import { Heartbeat } from "./Agent.tsx";

type RunCardProps = {
  run: Run;
  // The session of the run. Null or not given: the run has no session yet.
  session?: RunSession | null;
  chatLink?: boolean;
};

// One card for a run and its session: the status of the run, the heartbeat and the summary of
// the session.
export function RunCard({ run, session = null, chatLink = true }: RunCardProps) {
  const kind = run.kind ?? "from status";
  return (
    <article className="card" aria-label={`${run.issue ?? "No issue"} ${kind}`}>
      <p className="card-meta">
        <IssueLink issue={run.issue} />
        <span>{kind}</span>
        <span className={`badge badge-${run.status}`}>{run.status}</span>
        {/* A running run with a waiting session waits for an answer of the user. */}
        {session?.status === "waiting" && <span className="badge badge-waiting">waiting</span>}
        {session?.status === "running" && <Heartbeat at={session.lastHeartbeatAt} />}
      </p>
      {session?.summary && <p className="summary">{session.summary}</p>}
      <p className="run-time">{elapsed(run)}</p>
      {run.error && <p className="run-error">{run.error}</p>}
      {(chatLink || run.prUrl) && (
        <p className="run-links">
          {chatLink && <Link to={`/watches/${encodeURIComponent(run.watchId)}`}>Open chat</Link>}
          {run.prUrl && (
            <a href={run.prUrl} target="_blank" rel="noreferrer">
              Pull request
            </a>
          )}
        </p>
      )}
    </article>
  );
}

// Runs from the claim (or the creation while queued) to now, or to the last update once finished.
function elapsed(run: Run): string {
  const from = run.claimedAt ?? run.createdAt;
  switch (run.status) {
    case "queued":
      return `Queued for ${formatDuration(from)}`;
    case "running":
      return `Running for ${formatDuration(from)}`;
    case "done":
      return `Ran for ${formatDuration(from, run.updatedAt)}`;
    case "failed":
      return `Failed after ${formatDuration(from, run.updatedAt)}`;
  }
}
