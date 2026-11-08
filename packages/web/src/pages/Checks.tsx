import { useId } from "react";
import { Link } from "react-router";
import type { Check } from "@watchtower/contract";
import { Markdown } from "../components/Markdown.tsx";
import { formatDate } from "../time.ts";

// The release checks of a watch, oldest first (ADR 0024): the checks that its runs recorded, and on the watch of a
// check run, the checks of that run. A check of another watch links to it.
export function CheckList({ checks, watchId }: { checks: Check[]; watchId: string }) {
  if (checks.length === 0) return <p className="state">No release checks yet.</p>;
  return (
    <ol className="stack" aria-label="Release checks">
      {checks.map((check) => (
        <li key={check.id}>
          <CheckCard check={check} other={check.watchId !== watchId} />
        </li>
      ))}
    </ol>
  );
}

// What each status tells the user.
const STATUS_TEXT: Record<Check["status"], string> = {
  waiting: "Waits for a release of Watch Tower that brings the PR of the watch, or that starts after its merge.",
  running: "A check run of a release does it now.",
  passed: "The check passed on the live stack.",
  failed: "The check failed. Its extraction is on the watch of the check run.",
  "needs-user": "Only you can do the check. Its ask is on the watch of the check run.",
  dropped: "No release runs the check.",
};

// The reason of a check that the api dropped before it stored one: the watch closed with no PR.
const NO_PR = "The watch closed with no PR, so no release brings it.";

function CheckCard({ check, other }: { check: Check; other: boolean }) {
  const id = useId();
  return (
    <article className="card" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${check.status}`}>{check.status}</span>
        <time dateTime={check.createdAt}>{formatDate(check.createdAt)}</time>
        {check.doneAt && (
          <span>
            ended <time dateTime={check.doneAt}>{formatDate(check.doneAt)}</time>
          </span>
        )}
      </p>
      <h2 id={`${id}-title`} className="card-title">
        {check.title}
      </h2>
      <p className="state">{STATUS_TEXT[check.status]}</p>
      <Markdown text={check.body} />
      {check.status === "dropped" ? (
        <section aria-label="Reason">
          <h3>Why the check was dropped</h3>
          <Markdown text={check.resultBody ?? NO_PR} top={4} />
        </section>
      ) : check.resultBody && (
        <section aria-label="Result">
          <h3>What the check run saw</h3>
          <Markdown text={check.resultBody} top={4} />
        </section>
      )}
      {other && (
        <p className="run-links">
          <Link to={`/watches/${encodeURIComponent(check.watchId)}`}>Open the watch of the check</Link>
        </p>
      )}
    </article>
  );
}
