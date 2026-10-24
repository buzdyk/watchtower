import { Link } from "react-router";
import type { Run } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDuration } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { StartRunForm } from "./StartRunForm.tsx";

export function RunsPage() {
  const client = useClient();
  const state = usePolling(async () => newestFirst(await client.runs.list()), REFRESH_MS);
  const add = (run: Run) => state.update((list) => [run, ...list.filter((r) => r.id !== run.id)]);
  return (
    <PageBody title="Runs" state={state} empty="No runs yet." intro={<StartRunForm onStarted={add} />}>
      {(runs) => (
        <ul className="stack">
          {runs.map((r) => (
            <li key={r.id}>
              <RunCard run={r} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

// chatLink: false on the run's own page.
export function RunCard({ run, chatLink = true }: { run: Run; chatLink?: boolean }) {
  const kind = run.kind ?? "from status";
  return (
    <article className="card" aria-label={`${run.issue} ${kind}`}>
      <p className="card-meta">
        <IssueLink issue={run.issue} />
        <span>{kind}</span>
        <span>{run.mode ?? "from kind"}</span>
        <span className={`badge badge-${run.status}`}>{run.status}</span>
      </p>
      <p className="run-time">{elapsed(run)}</p>
      {run.error && <p className="run-error">{run.error}</p>}
      {(chatLink || run.sessionId || run.prUrl) && (
        <p className="run-links">
          {chatLink && <Link to={`/runs/${encodeURIComponent(run.id)}`}>Chat</Link>}
          {run.sessionId && <Link to={`/agents#${encodeURIComponent(run.sessionId)}`}>Session</Link>}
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
