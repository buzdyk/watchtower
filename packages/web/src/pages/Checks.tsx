import { useId } from "react";
import type { Check } from "@watchtower/contract";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { Time } from "../components/Time.tsx";
import { watchPath } from "../owner.ts";
import { MAIN_TEAM } from "../runners.tsx";

// The release checks of a watch, oldest first (ADR 0024): the checks that its runs recorded, and on the watch of a
// check run, the checks of that run. A check of another watch links to it.
// team: the team of the watch, which the texts of the status name.
export function CheckList({ checks, watchId, team }: { checks: Check[]; watchId: string; team: string }) {
  if (checks.length === 0) return <p className="state">No release checks yet.</p>;
  return (
    <ol className="stack" aria-label="Release checks">
      {checks.map((check) => (
        <li key={check.id}>
          <CheckCard check={check} other={check.watchId !== watchId} team={team} />
        </li>
      ))}
    </ol>
  );
}

// What each status tells the user. In WT, a release deploys Watch Tower and the check runs on the live stack. In a
// project, a release is a record of main in the repo of the team, not a deploy (ADR 0033).
function statusText(status: Check["status"], team: string): string {
  const wt = team === MAIN_TEAM;
  switch (status) {
    case "waiting":
      return `Waits for a release of ${wt ? "Watch Tower" : team} that brings the PR of the watch, or that starts after its merge.`;
    case "running":
      return "A check run of a release does it now.";
    case "passed":
      return wt ? "The check passed on the live stack." : `The check passed on the SHA of main of the release of ${team}.`;
    case "failed":
      return "The check failed. Its extraction is on the watch of the check run.";
    case "needs-user":
      return "Only you can do the check. Its ask is on the watch of the check run.";
    case "dropped":
      return "No release runs the check.";
  }
}

// The reason of a check that the api dropped before it stored one: the watch closed with no PR.
const NO_PR = "The watch closed with no PR, so no release brings it.";

function CheckCard({ check, other, team }: { check: Check; other: boolean; team: string }) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${check.status}`}>{check.status}</span>
        <Time at={check.createdAt} />
        {check.doneAt && (
          <span>
            ended <Time at={check.doneAt} />
          </span>
        )}
        {other && <WatchIconLink to={watchPath(check.watchId)} label="Open the watch of the check" size={14} />}
      </p>
      <h2 id={`${id}-title`} className="card-title">
        {check.title}
      </h2>
      <p className="state">{statusText(check.status, team)}</p>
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
    </article>
  );
}
