import type { MergeDecision, Watch } from "@watchtower/contract";
import { CopyButton } from "./CopyButton.tsx";
import { Time } from "./Time.tsx";

const BADGE: Record<MergeDecision, string> = { merge: "badge-done", wait: "badge-waiting", hold: "badge-failed" };

// What the verdict means for the user.
const MEANING: Record<MergeDecision, string> = {
  merge: "The runner merges the PR.",
  wait: "The runner checks the PR again each minute.",
  hold: "The runner does not merge the PR. A person merges it, or a change to the PR removes the reasons.",
};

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
        <CopyButton text={verdict.headSha} label="Copy SHA" quiet size={14} />
      </p>
      <p className="card-meta">{running ? RUNNING : MEANING[verdict.decision]}</p>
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
