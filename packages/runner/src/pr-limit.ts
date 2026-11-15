import type { InProgressWatch, Team } from "@watchtower/contract";

// The limit of the open PRs of the team (max_open_prs, WT-924). While the team has that many open PRs, the runner
// claims no dev run that is not forced. The handoff, merge, answer and check runs, the chats and the forced runs go on:
// they take the open PRs to the merge. An open PR is an open PR of a watch, or a dev run that runs and has no PR yet:
// such a run opens a PR at its end. A dev run that ends with no PR frees its slot at its end.

// The statuses of a dev run that runs: the run has a turn, or waits for an answer in its turn.
const RUNS = new Set(["running", "waiting"]);

// The PR number of a GitHub PR URL, or null for another URL.
const numberOf = (url: string): number | null => {
  const found = /\/pull\/(\d+)(?:$|[/?#])/.exec(url)?.[1];
  return found ? Number(found) : null;
};

// The IDs of the watches of the team that count as open PRs: each watch of the team that is not done and has an issue,
// with a PR that did not merge and did not close (closed: the merged check saw it closed), or with a dev run that runs
// as its newest run. A PR that a merge hold path holds for a person counts. The test PR of the release checks
// (releaseTestPr) does not count: it never merges, and its watch has no issue. watches: the open watches
// (GET /in-progress).
export function openPrWatches(
  watches: readonly InProgressWatch[],
  { team, releaseTestPr, closed }: { team: Team; releaseTestPr: number | null; closed: (watchId: string, prUrl: string) => boolean },
): Set<string> {
  const openPr = (w: InProgressWatch, prUrl: string) =>
    w.prMergedAt === null && !closed(w.id, prUrl) && (releaseTestPr === null || numberOf(prUrl) !== releaseTestPr);
  const devRuns = (w: InProgressWatch) => w.latestRun?.kind === "dev" && RUNS.has(w.latestRun.status);
  return new Set(
    watches
      .filter((w) => w.team === team && w.doneAt === null && w.issue !== null && ((w.prUrl !== null && openPr(w, w.prUrl)) || devRuns(w)))
      .map((w) => w.id),
  );
}
