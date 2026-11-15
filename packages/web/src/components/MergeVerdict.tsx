import type { MergeDecision, Watch } from "@watchtower/contract";
import type { ReactNode } from "react";
import { CopyButton } from "./CopyButton.tsx";
import { Time } from "./Time.tsx";

const BADGE: Record<MergeDecision, string> = { merge: "badge-done", wait: "badge-waiting", hold: "badge-failed" };

// What the verdict means for the user.
const MEANING: Record<MergeDecision, string> = {
  merge: "The runner merges the PR.",
  wait: "The runner checks the PR again each minute.",
  hold: "The runner does not merge the PR. A person merges it, or a change to the PR removes the reasons.",
};

// A full SHA in a reason, and a range of two: <sha> → <sha>.
const SHA = /\b([0-9a-f]{40})(?: → ([0-9a-f]{40}))?\b/g;

// The merge check skips a watch with an active run: the run can push.
const RUNNING = "A run is active. The runner checks the PR again when the run ends.";

// The last verdict of the merge rule on the open PR of the watch (ADR 0021), with its reasons. A merged PR or a done
// watch shows no verdict. running: a run of the watch is active. The runner writes a verdict only when it changes,
// so at is the time of the change, not of the last check. The decision is a live region: the verdict changes
// over the change stream. The time is outside it, so the region does not change on each tick of the clock. The copy
// button is also outside it, so a copy does not change its text.
export function MergeVerdict({ watch, running }: { watch: Pick<Watch, "prUrl" | "prMergedAt" | "doneAt" | "mergeVerdict">; running: boolean }) {
  const verdict = watch.mergeVerdict;
  if (!verdict || !watch.prUrl || watch.prMergedAt || watch.doneAt) return null;
  const repo = githubRepoUrl(watch.prUrl);
  return (
    <section className="merge-verdict" aria-label="Merge verdict">
      <p className="card-meta">
        <span>
          <span role="status">
            Merge verdict <span className={`badge ${BADGE[verdict.decision]}`}>{verdict.decision}</span> at{" "}
            <code title={verdict.headSha}>{verdict.headSha.slice(0, 7)}</code>
          </span>
          , set <Time at={verdict.at} />
        </span>
        <CopyButton text={verdict.headSha} label="Copy SHA" size={14} />
      </p>
      <p className="card-meta">{running ? RUNNING : MEANING[verdict.decision]}</p>
      {verdict.reasons.length > 0 && (
        <ul className="merge-verdict-reasons">
          {verdict.reasons.map((reason, i) => (
            <li key={i}>
              <Reason reason={reason} repo={repo} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// The URL of the GitHub repo of the PR, or null for a PR URL that names no GitHub repo.
export function githubRepoUrl(prUrl: string): string | null {
  return /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/pull\//.exec(prUrl)?.[1] ?? null;
}

// A reason with each full SHA in short form, as a link to the commit on GitHub. A range links its arrow to the compare
// view with two dots: the change from the first SHA to the second, also after a force push. Three dots give the change
// from the merge base. With no repo, the reason gives the short SHAs with no links.
function Reason({ reason, repo }: { reason: string; repo: string | null }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of reason.matchAll(SHA)) {
    const [text, from, to] = match as unknown as [string, string, string | undefined];
    parts.push(reason.slice(last, match.index));
    parts.push(<Sha key={`${match.index}-from`} sha={from} repo={repo} />);
    if (to) {
      const arrow = `Compare ${from.slice(0, 7)} with ${to.slice(0, 7)}`;
      parts.push(
        " ",
        repo ? (
          <a key={`${match.index}-compare`} href={`${repo}/compare/${from}..${to}`} target="_blank" rel="noreferrer" aria-label={arrow} title={arrow}>
            →
          </a>
        ) : (
          "→"
        ),
        " ",
        <Sha key={`${match.index}-to`} sha={to} repo={repo} />,
      );
    }
    last = match.index + text.length;
  }
  parts.push(reason.slice(last));
  return <>{parts}</>;
}

function Sha({ sha, repo }: { sha: string; repo: string | null }) {
  const code = <code title={sha}>{sha.slice(0, 7)}</code>;
  if (!repo) return code;
  return (
    <a href={`${repo}/commit/${sha}`} target="_blank" rel="noreferrer" aria-label={`Commit ${sha.slice(0, 7)}`}>
      {code}
    </a>
  );
}
