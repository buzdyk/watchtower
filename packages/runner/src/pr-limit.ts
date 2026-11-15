import { type InProgressWatch, RELEASE_TEST_BRANCH, type Team } from "@watchtower/contract";

// The limit of the open PRs of a team (max_open_prs). At the limit, the runner claims no dev run that is not forced.
// An open PR is a PR of a watch with an issue that is not merged and not closed, or a dev run that runs or is
// interrupted and has no PR yet. A dev run that ends with no PR frees its place at its end.

// The statuses of a dev run that counts: the run has a turn, waits for an answer in its turn, or is interrupted. The poll
// resumes an interrupted run, so it counts until it ends: a resume ends it, INTERRUPT_LIMIT fails it, or its watch ends.
const RUNS = new Set(["running", "waiting", "interrupted"]);

// The IDs of the watches of the team that count as open PRs: each watch of the team that is not done and has an issue,
// with a PR that did not merge and did not close (closed: the merged check saw it closed), or with a dev run that runs
// or is interrupted as its newest run. A PR that a merge hold path holds for a person counts. The test PR of the release
// checks does not count: it never merges (ADR 0027). Its watch has an issue, and the branch of the watch is
// RELEASE_TEST_BRANCH. The check reads the branch of the watch, not the branch of its newest run: a queued run, or a run
// that failed before its turn, has no branch. watches: the open watches (GET /in-progress).
export function openPrWatches(
  watches: readonly InProgressWatch[],
  { team, closed }: { team: Team; closed: (watchId: string, prUrl: string) => boolean },
): Set<string> {
  const openPr = (w: InProgressWatch, prUrl: string) =>
    w.prMergedAt === null && !closed(w.id, prUrl);
  const testPr = (w: InProgressWatch) => w.branch === RELEASE_TEST_BRANCH;
  const devRuns = (w: InProgressWatch) => w.latestRun?.kind === "dev" && RUNS.has(w.latestRun.status);
  return new Set(
    watches
      .filter((w) => w.team === team && w.doneAt === null && w.issue !== null && !testPr(w) && ((w.prUrl !== null && openPr(w, w.prUrl)) || devRuns(w)))
      .map((w) => w.id),
  );
}
