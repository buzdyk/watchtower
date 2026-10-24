import { Link } from "react-router";
import type { Question, Run, Session } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate, formatDuration, formatRelative } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { StartRunForm } from "./StartRunForm.tsx";

// A run with the agent session that runs it and the decisions of that session.
type RunRow = { run: Run; session: Session | null; decisions: number };

export function RunsPage() {
  const client = useClient();
  const state = usePolling(async (): Promise<RunRow[]> => {
    const [runs, sessions, answered] = await Promise.all([
      client.runs.list(),
      client.sessions.list(),
      client.questions.list({ status: "answered" }),
    ]);
    return toRows(newestFirst(runs), sessions, answered);
  }, REFRESH_MS);
  // A new run has no session and no decisions yet.
  const add = (run: Run) =>
    state.update((rows) => [{ run, session: null, decisions: 0 }, ...rows.filter((r) => r.run.id !== run.id)]);
  return (
    <PageBody title="Runs" state={state} empty="No runs yet." intro={<StartRunForm onStarted={add} />}>
      {(rows) => (
        <ul className="stack">
          {rows.map((r) => (
            <li key={r.run.id}>
              <RunCard run={r.run} session={r.session} decisions={r.decisions} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

function toRows(runs: Run[], sessions: Session[], answered: Question[]): RunRow[] {
  const sessionOf = new Map(sessions.map((s) => [s.id, s]));
  const decisionsOf = new Map<string, number>();
  for (const q of answered) {
    if (q.sessionId) decisionsOf.set(q.sessionId, (decisionsOf.get(q.sessionId) ?? 0) + 1);
  }
  return runs.map((run) => ({
    run,
    session: (run.sessionId && sessionOf.get(run.sessionId)) || null,
    decisions: (run.sessionId && decisionsOf.get(run.sessionId)) || 0,
  }));
}

type RunCardProps = {
  run: Run;
  chatLink?: boolean;
  // Only the runs page loads the session and the decisions of each run.
  session?: Session | null;
  decisions?: number;
};

export function RunCard({ run, chatLink = true, session, decisions }: RunCardProps) {
  const kind = run.kind ?? "from status";
  return (
    <article className="card" aria-label={`${run.issue} ${kind}`}>
      <p className="card-meta">
        <IssueLink issue={run.issue} />
        <span>{kind}</span>
        <span>{run.mode ?? "from kind"}</span>
        <span className={`badge badge-${run.status}`}>{run.status}</span>
      </p>
      {session?.summary && <p className="summary">{session.summary}</p>}
      <p className="run-time">
        {elapsed(run)}
        {/* The heartbeat says that the agent is alive. After the run it says nothing. */}
        {session && run.status === "running" && (
          <>
            {" · last heartbeat "}
            <time dateTime={session.lastHeartbeatAt} title={formatDate(session.lastHeartbeatAt)}>
              {formatRelative(session.lastHeartbeatAt)}
            </time>
          </>
        )}
        {decisions !== undefined && decisions > 0 && ` · ${decisions} ${decisions === 1 ? "decision" : "decisions"}`}
      </p>
      {run.error && <p className="run-error">{run.error}</p>}
      {(chatLink || run.prUrl) && (
        <p className="run-links">
          {chatLink && <Link to={`/runs/${encodeURIComponent(run.id)}`}>Open chat</Link>}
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

function newestFirst(runs: Run[]): Run[] {
  return runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}
