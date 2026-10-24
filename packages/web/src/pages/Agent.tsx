import type { Session } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate, formatRelative } from "../time.ts";

export function Agent({ session }: { session: Session }) {
  return (
    <article className="card" aria-label={`${session.issue ?? "No issue"} ${session.kind}`}>
      <p className="card-meta">
        <IssueLink issue={session.issue} />
        <span>{session.kind}</span>
        <span className={`badge badge-${session.status}`}>{session.status}</span>
      </p>
      <p className="summary">{session.summary ?? "No summary yet."}</p>
      <p className="heartbeat">
        Last heartbeat{" "}
        <time dateTime={session.lastHeartbeatAt} title={formatDate(session.lastHeartbeatAt)}>
          {formatRelative(session.lastHeartbeatAt)}
        </time>
      </p>
    </article>
  );
}
