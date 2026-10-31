import type { MergeDecision, Watch } from "@watchtower/contract";
import { formatDate } from "../time.ts";

const BADGE: Record<MergeDecision, string> = { merge: "badge-done", wait: "badge-waiting", hold: "badge-failed" };

// What the verdict means for the user.
const MEANING: Record<MergeDecision, string> = {
  merge: "The runner merges the PR.",
  wait: "The runner checks the PR again each minute.",
  hold: "The runner does not merge the PR. A person merges it, or a change to the PR removes the reasons.",
};

// The last verdict of the merge rule on the open PR of the watch (ADR 0021), with its reasons. A merged PR or a done
// watch shows no verdict.
export function MergeVerdict({ watch }: { watch: Pick<Watch, "prUrl" | "prMergedAt" | "doneAt" | "mergeVerdict"> }) {
  const verdict = watch.mergeVerdict;
  if (!verdict || !watch.prUrl || watch.prMergedAt || watch.doneAt) return null;
  return (
    <section className="merge-verdict" aria-label="Merge verdict">
      <p className="card-meta">
        <span>
          Merge verdict <span className={`badge ${BADGE[verdict.decision]}`}>{verdict.decision}</span> at{" "}
          <code>{verdict.headSha.slice(0, 7)}</code>, <time dateTime={verdict.at}>{formatDate(verdict.at)}</time>
        </span>
      </p>
      <p className="card-meta">{MEANING[verdict.decision]}</p>
      {verdict.reasons.length > 0 && (
        <ul className="merge-verdict-reasons">
          {verdict.reasons.map((reason, i) => (
            <li key={i}>{reason}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
