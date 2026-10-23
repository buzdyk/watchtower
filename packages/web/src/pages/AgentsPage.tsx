import type { Session } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";

export function AgentsPage() {
  const client = useClient();
  const state = usePolling(() => client.sessions.list(), REFRESH_MS);
  return (
    <PageBody title="Agents" state={state} empty="No agent sessions.">
      {(sessions) => (
        <ul className="stack">
          {sessions.map((s) => (
            <li key={s.id}>
              <Agent session={s} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

function Agent({ session }: { session: Session }) {
  return (
    <article className="card" aria-label={`${session.issue} ${session.kind}`}>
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
