import { useState } from "react";
import { Link } from "react-router";
import { DONE_LIMIT, DONE_MAX, type DoneIssue, type DoneRow, type InProgressWatch, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CheckoutLine } from "../components/CheckoutLine.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { RunHeartbeat } from "./RunCard.tsx";

type WatchRow = { kind: "watch"; watch: Watch };

// The Done list changes seldom, so the Done page polls less often than the other pages.
const DONE_REFRESH_MS = 30_000;

// The sections of the watches that are not done. A watch with an issue is in the section of the kind
// of its newest run. A merge run works on the PR, so it is a handoff. A watch without an issue is a chat.
export const STAGES = {
  scoping: { title: "Scoping", empty: "No watches in scoping." },
  dev: { title: "Dev", empty: "No watches in dev." },
  handoff: { title: "Handoff", empty: "No watches in handoff." },
  chats: { title: "Chats", empty: "No chats in progress." },
} as const;

export type Stage = keyof typeof STAGES;

// A run from before the kind was stored is an implementation run when it has a branch, as in the runner.
function stageOf(watch: InProgressWatch): Stage {
  if (!watch.issue) return "chats";
  const run = watch.latestRun;
  const kind = run?.kind ?? (run?.branch ? "implementation" : "scoping");
  if (kind === "implementation") return "dev";
  if (kind === "handoff" || kind === "merge") return "handoff";
  return "scoping";
}

// The watches of one section that are not done, newest first. The API picks the rows and their order.
// Scoping runs and chats read the primary checkout, so their pages show its state.
export function StagePage({ stage }: { stage: Stage }) {
  const client = useClient();
  const state = usePolling(
    async (): Promise<InProgressWatch[]> => (await client.inProgress.list()).filter((w) => stageOf(w) === stage),
    REFRESH_MS,
  );
  const { title, empty } = STAGES[stage];
  return (
    <PageBody
      title={title}
      state={state}
      empty={empty}
      intro={stage === "scoping" || stage === "chats" ? <CheckoutLine /> : undefined}
    >
      {(rows) => (
        <ul className="stack">
          {rows.map((w) => (
            <li key={w.id}>
              <InProgressCard watch={w} />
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

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// The first line of the prompt is the title of a watch without an issue title.
function titleOf(watch: InProgressWatch): string {
  if (watch.issueTitle) return watch.issueTitle;
  const line = watch.prompt.trim().split("\n")[0];
  return line || (watch.issue ? "Not synced from Linear yet" : "No prompt");
}

// What the watch is, what its newest run does, and what it waits for from the user.
function InProgressCard({ watch }: { watch: InProgressWatch }) {
  const run = watch.latestRun;
  const name = watch.issue ?? "No issue";
  return (
    <article className="card" aria-label={`${name} watch`}>
      <p className="card-meta">
        <IssueLink issue={watch.issue} />
        {watch.issueStatus && (
          <span className="badge">
            <span className="visually-hidden">Linear status </span>
            {watch.issueStatus}
          </span>
        )}
        {run && (
          <>
            <span>{run.kind ?? "from status"}</span>
            <span className={`badge badge-${run.status}`}>
              <span className="visually-hidden">Latest run </span>
              {run.status}
            </span>
          </>
        )}
        {run && <RunHeartbeat run={run} />}
      </p>
      <h2 className="card-title">
        <Link to={`/watches/${encodeURIComponent(watch.id)}`}>
          <span className="visually-hidden">{name}:</span> {titleOf(watch)}
        </Link>
      </h2>
      <p className="card-meta">
        <span>{plural(watch.runCount, "run", "runs")}</span>
        <span>
          Started <time dateTime={watch.createdAt}>{formatDate(watch.createdAt)}</time>
        </span>
        {watch.openQuestions > 0 && (
          <span className="badge badge-waiting">{plural(watch.openQuestions, "open question", "open questions")}</span>
        )}
        {watch.unfiledExtractions > 0 && (
          <span className="badge badge-unfiled">
            {plural(watch.unfiledExtractions, "unfiled extraction", "unfiled extractions")}
          </span>
        )}
        {watch.messageWaits && <span className="badge">message waits for the agent</span>}
      </p>
      {run?.status === "failed" && run.error && <p className="run-error">{run.error}</p>}
      {watch.prUrl && (
        <p className="run-links">
          <PrLink url={watch.prUrl} />
        </p>
      )}
    </article>
  );
}

function WatchCard({ row: { watch } }: { row: WatchRow }) {
  return (
    <article className="card" aria-label={`${watch.issue ?? "No issue"} watch`}>
      <p className="card-meta">
        <IssueLink issue={watch.issue} />
      </p>
      <p className="run-links">
        {watch.prUrl && <PrLink url={watch.prUrl} />}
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
