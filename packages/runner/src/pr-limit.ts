import type { InProgressWatch, Team } from "@watchtower/contract";

// The limit of the open PRs of the team (max_open_prs, WT-924). While the team has that many open PRs, the runner
// claims no dev run that is not forced. The handoff, merge, answer and check runs, the chats and the forced runs go on:
// they take the open PRs to the merge. An open PR is an open PR of a watch, or a dev run that runs and has no PR yet:
// such a run opens a PR at its end. A dev run that ends with no PR frees its slot at its end.

// The statuses of a dev run that counts: the run has a turn, waits for an answer in its turn, or is interrupted. The poll
// resumes an interrupted run, so it counts until its end, also when a resume fails.
const RUNS = new Set(["running", "waiting", "interrupted"]);

// The IDs of the watches of the team that count as open PRs: each watch of the team that is not done and has an issue,
// with a PR that did not merge and did not close (closed: the merged check saw it closed), or with a dev run that runs
// or is interrupted as its newest run. A PR that a merge hold path holds for a person counts. The test PR of the release checks
// (releaseTestPr) does not count: it never merges, and its watch has no issue. watches: the open watches
// (GET /in-progress).
export function openPrWatches(
  watches: readonly InProgressWatch[],
  { team, closed }: { team: Team; closed: (watchId: string, prUrl: string) => boolean },
): Set<string> {
  const openPr = (w: InProgressWatch, prUrl: string) =>
    w.prMergedAt === null && !closed(w.id, prUrl);
  const devRuns = (w: InProgressWatch) => w.latestRun?.kind === "dev" && RUNS.has(w.latestRun.status);
  return new Set(
    watches
      .filter((w) => w.team === team && w.doneAt === null && w.issue !== null && ((w.prUrl !== null && openPr(w, w.prUrl)) || devRuns(w)))
      .map((w) => w.id),
  );
}
