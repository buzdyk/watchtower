import type { ReplyRound, Run } from "@watchtower/contract";
import { RepliesPanel } from "../Replies.tsx";
import { RunCard } from "../RunCard.tsx";
import { isActive } from "./runs.ts";

type RunListProps = {
  runs: Run[];
  // The PR URL of the watch: the range of a handoff run links to the compare view of its repo.
  prUrl: string | null;
  rounds: ReplyRound[];
  onRound: (round: ReplyRound) => void;
  onStopped: (run: Run) => void;
  // The data is old (Live.saved): see RunCard.
  stale: boolean;
};

// The runs of the watch, newest first. Under an answer run, the newest reply round of the run. The api gives the stack
// only on the newest run of a worktree, over all watches (Run.stack).
export function RunList({ runs, prUrl, rounds, onRound, onStopped, stale }: RunListProps) {
  if (runs.length === 0) return <p className="state">No runs yet.</p>;
  const running = runs.some(isActive);
  return (
    <ul className="stack" aria-label="Runs">
      {runs.toReversed().map((r) => {
        // The rounds are newest first.
        const round = rounds.find((x) => x.runId === r.id);
        return (
          <li key={r.id} className="run-item">
            <RunCard run={r} onStopped={onStopped} prUrl={prUrl} stale={stale} />
            {round && <RepliesPanel round={round} running={running} onChange={onRound} />}
          </li>
        );
      })}
    </ul>
  );
}
