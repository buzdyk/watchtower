import type { InProgressWatch, Team } from "@watchtower/contract";

// The limit of the open PRs of a team (max_open_prs). At the limit, the runner claims no dev run that is not forced.
// An open PR is a PR of a watch with an issue that is not merged and not closed, or a dev run that runs or is
// interrupted and has no PR yet. A dev run that ends with no PR frees its place at its end.

// The statuses of a dev run that counts: the run has a turn, waits for an answer in its turn, or is interrupted. The poll
// resumes an interrupted run, so it counts until it ends: a resume ends it, INTERRUPT_LIMIT fails it, or its watch ends.
const RUNS = new Set(["running", "waiting", "interrupted"]);

// True when the watch is open work of the team: not done, with an issue, and with a PR that is not merged and not
// closed (the merged check saw it closed), or with a dev run that runs or is interrupted as the newest run. The open
// PRs and the overlap hold of the dev runs (ADR 0042) read it. The watch of the test PR (testPr) is never open work.
export function isOpenWork(w: InProgressWatch, { team, closed }: { team: Team; closed: (watchId: string, prUrl: string) => boolean }): boolean {
  const openPr = (prUrl: string) => w.prMergedAt === null && !closed(w.id, prUrl);
  const devRuns = w.latestRun?.kind === "dev" && RUNS.has(w.latestRun.status);
  return w.team === team && w.doneAt === null && w.issue !== null && !w.testPr && ((w.prUrl !== null && openPr(w.prUrl)) || devRuns);
}

// The IDs of the open watches (GET /in-progress) of the team that count as open PRs: the open work of the team
// (isOpenWork). A PR that a merge hold path holds for a person counts. The test PR of the release checks never
// merges and does not count (ADR 0027): its watch has testPr. The check reads the flag of the watch, not a branch: a
// watch that got the test PR after its start has no run on the branch of the test PR.
export function openPrWatches(
  watches: readonly InProgressWatch[],
  options: { team: Team; closed: (watchId: string, prUrl: string) => boolean },
): Set<string> {
  return new Set(watches.filter((w) => isOpenWork(w, options)).map((w) => w.id));
}
