import { HeartCrack, HeartPulse } from "lucide-react";
import type { Session } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate, formatRelative } from "../time.ts";

// The runner sends a heartbeat each 30 s. After four missed heartbeats, a running session is
// unhealthy. The heartbeat is for information only: it does not change the status of a session.
const HEARTBEAT_LIMIT_MS = 2 * 60_000;

// A session with no run, for example a review session. A session with a run shows on the card of
// the run.
export function Agent({ session }: { session: Session }) {
  return (
    <article className="card" aria-label={`${session.issue ?? "No issue"} ${session.kind}`}>
      <p className="card-meta">
        <IssueLink issue={session.issue} />
        <span>{session.kind}</span>
        <span className={`badge badge-${session.status}`}>{session.status}</span>
        {session.status === "running" && <Heartbeat at={session.lastHeartbeatAt} />}
      </p>
      <p className="summary">{session.summary ?? "No summary yet."}</p>
    </article>
  );
}

export function Heartbeat({ at }: { at: string }) {
  const healthy = Date.now() - new Date(at).getTime() <= HEARTBEAT_LIMIT_MS;
  const label = `${healthy ? "Healthy" : "Unhealthy"}, last heartbeat ${formatRelative(at)}`;
  const Icon = healthy ? HeartPulse : HeartCrack;
  return (
    <span
      role="img"
      aria-label={label}
      title={`${label} (${formatDate(at)})`}
      className={`heartbeat heartbeat-${healthy ? "healthy" : "unhealthy"}`}
    >
      <Icon size={16} aria-hidden="true" />
    </span>
  );
}
