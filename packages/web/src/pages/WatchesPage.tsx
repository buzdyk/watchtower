import { Link, useNavigate } from "react-router";
import type { Issue, Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { StartWatchForm } from "./StartWatchForm.tsx";

type WatchRow = { kind: "watch"; watch: Watch };

// A closed synced issue with no watch.
type IssueRow = { kind: "issue"; issue: Issue };

// The Linear statuses of a closed issue. An issue in another status is closed when it has a closedAt: a team can
// name its own completed status, for example "Released".
const CLOSED = ["Done", "Canceled", "Duplicate"];

function isClosed(issue: Issue): boolean {
  return issue.closedAt !== null || CLOSED.includes(issue.status);
}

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

// The done watches, and the closed issues that have no watch. Newest first: a watch by its doneAt, an issue
// by its closedAt.
export function DonePage() {
  const client = useClient();
  const state = usePolling(async (): Promise<(WatchRow | IssueRow)[]> => {
    // One read of the issues: a read per status can see an issue twice when its status changes between them.
    const [watches, synced] = await Promise.all([client.watches.list(), client.issues.list()]);
    const watched = new Set(watches.map((w) => w.issue));
    const issues: IssueRow[] = synced
      .filter((i) => isClosed(i) && !watched.has(i.key))
      .map((issue) => ({ kind: "issue", issue }));
    const rows = [...toWatchRows(watches.filter((w) => w.doneAt)), ...issues];
    return rows.toSorted((a, b) => closedAt(b).localeCompare(closedAt(a)));
  }, REFRESH_MS);
  return (
    <PageBody title="Done" state={state} empty="Nothing is done yet.">
      {(rows) => (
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
      )}
    </PageBody>
  );
}

// An issue in a closed status can have no closedAt. It then sorts by its updatedAt.
function closedAt(row: WatchRow | IssueRow): string {
  return row.kind === "watch" ? (row.watch.doneAt ?? "") : (row.issue.closedAt ?? row.issue.updatedAt);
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

function IssueCard({ issue }: { issue: Issue }) {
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
