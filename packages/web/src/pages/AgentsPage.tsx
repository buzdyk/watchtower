import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import type { Session } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";

export function AgentsPage() {
  const client = useClient();
  const state = usePolling(() => client.sessions.list(), REFRESH_MS);
  useScrollToHash(state.data !== undefined);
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

export function Agent({ session }: { session: Session }) {
  return (
    <article id={session.id} className="card" aria-label={`${session.issue} ${session.kind}`}>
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

// The cards load after the page, so the browser cannot scroll to /agents#<sessionId> by itself.
function useScrollToHash(loaded: boolean) {
  const { hash } = useLocation();
  const scrolled = useRef("");
  useEffect(() => {
    if (!loaded || !hash || scrolled.current === hash) return;
    const target = document.getElementById(decodeURIComponent(hash.slice(1)));
    if (!target) return;
    scrolled.current = hash;
    target.scrollIntoView?.({ block: "start" });
  }, [loaded, hash]);
}
