import type { InProgressWatch, Team } from "@watchtower/contract";

// The limit of the open PRs of the team (max_open_prs, WT-924). While the team has that many open PRs, the runner
// claims no dev run that is not forced. The handoff, merge, answer and check runs, the chats and the forced runs go on:
// they take the open PRs to the merge.

// The PR number of a GitHub PR URL, or null for another URL.
const numberOf = (url: string): number | null => {
  const found = /\/pull\/(\d+)(?:$|[/?#])/.exec(url)?.[1];
  return found ? Number(found) : null;
};

// The count of the open PRs of the team: each watch of the team that is not done, has an issue and a PR, and whose PR
// did not merge and did not close (closed: the merged check saw it closed). A PR that a merge hold path holds for a
// person counts. The test PR of the release checks (releaseTestPr) does not count: it never merges, and its watch has
// no issue. watches: the open watches (GET /in-progress).
export function countOpenPrs(
  watches: readonly InProgressWatch[],
  { team, releaseTestPr, closed }: { team: Team; releaseTestPr: number | null; closed: (watchId: string, prUrl: string) => boolean },
): number {
  return watches.filter(
    (w) =>
      w.team === team &&
      w.doneAt === null &&
      w.issue !== null &&
      w.prUrl !== null &&
      w.prMergedAt === null &&
      !closed(w.id, w.prUrl) &&
      (releaseTestPr === null || numberOf(w.prUrl) !== releaseTestPr),
  ).length;
}
