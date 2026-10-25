import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { DONE_LIMIT, DONE_MAX, type DoneIssue, type DoneRow, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { StartWatchForm } from "./StartWatchForm.tsx";

type WatchRow = { kind: "watch"; watch: Watch };

// The Done list changes seldom, so the Done page polls less often than the other pages.
const DONE_REFRESH_MS = 30_000;

// The watches that are not done, newest first.
export function InProgressPage() {
  const client = useClient();
  const state = usePolling(async (): Promise<WatchRow[]> => {
    const watches = await client.watches.list();
    return toWatchRows(watches.filter((w) => !w.doneAt));
  }, REFRESH_MS);
  const navigate = useNavigate();
  // The chat of the new watch is on its page.
  const open = (watchId: string) => navigate(`/watches/${encodeURIComponent(watchId)}`);
  return (
    <PageBody
      title="In progress"
      state={state}
      empty="No watches in progress."
      intro={<StartWatchForm onStarted={(s) => open(s.watch.id)} />}
    >
      {(rows) => (
        <ul className="stack">
          {rows.map((r) => (
            <li key={r.watch.id}>
              <WatchCard row={r} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

// The done watches, and the closed issues that have no watch, newest first. The API picks the rows and
// their order, and sends the limit newest. Show more adds DONE_LIMIT to the limit, and the poll keeps it.
export function DonePage() {
  const client = useClient();
  const [limit, setLimit] = useState(DONE_LIMIT);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string>();
  const state = usePolling((): Promise<DoneRow[]> => client.done.list({ limit }), DONE_REFRESH_MS);
  const showMore = async () => {
    const next = Math.min(limit + DONE_LIMIT, DONE_MAX);
    setLoadingMore(true);
    setMoreError(undefined);
    try {
      const rows = await client.done.list({ limit: next });
      setLimit(next);
      // Also drops a poll with the old limit that is still loading.
      state.update(() => rows);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };
  return (
    <PageBody title="Done" state={state} empty="Nothing is done yet.">
      {(rows) => (
        <>
          <ul className="stack">
            {rows.map((r) =>
              r.kind === "watch" ? (
                <li key={`watch-${r.watch.id}`}>
                  <WatchCard row={r} />
                </li>
              ) : (
                <li key={`issue-${r.issue.key}`}>
                  <IssueCard issue={r.issue} />
                </li>
              ),
            )}
          </ul>
          {/* Fewer rows than the limit: the list has no more rows. */}
          {rows.length >= limit &&
            (limit < DONE_MAX ? (
              <>
                <p>
                  <button type="button" className="secondary" onClick={showMore} disabled={loadingMore}>
                    {loadingMore ? "Loading…" : "Show more"}
                  </button>
                </p>
                {moreError && (
                  <p className="state-error" role="alert">
                    Could not load more: {moreError}
                  </p>
                )}
              </>
            ) : (
              <p className="state">The {DONE_MAX} newest are shown.</p>
            ))}
        </>
      )}
    </PageBody>
  );
}

function toWatchRows(watches: Watch[]): WatchRow[] {
  return watches.map((watch) => ({ kind: "watch", watch }));
}

function WatchCard({ row: { watch } }: { row: WatchRow }) {
  return (
    <article className="card" aria-label={`${watch.issue ?? "No issue"} watch`}>
      <p className="card-meta">
        <IssueLink issue={watch.issue} />
      </p>
      <p className="run-links">
        <Link to={`/watches/${encodeURIComponent(watch.id)}`}>
          <span className="visually-hidden">{watch.issue ?? "No issue"}</span> Watch started{" "}
          <time dateTime={watch.createdAt}>{formatDate(watch.createdAt)}</time>
        </Link>
      </p>
    </article>
  );
}

function IssueCard({ issue }: { issue: DoneIssue }) {
  return (
    <article className="card" aria-label={issue.key}>
      <p className="card-meta">
        <IssueLink issue={issue.key} />
        <span className="badge">
          <span className="visually-hidden">Linear status </span>
          {issue.status}
        </span>
      </p>
      <p className="card-title">{issue.title}</p>
      {issue.prs.length > 0 && (
        <p className="run-links">
          {issue.prs.map((pr) => (
            <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer">
              {pr.title || pr.url}
            </a>
          ))}
        </p>
      )}
    </article>
  );
}
