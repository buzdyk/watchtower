import { REVIEW_RANGE_COMMITS_MAX } from "@watchtower/contract";
import type { RangeInput } from "./handoff-shape.ts";
import type { Run } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";

// The rounds of a PR, the newest first.
type Rounds = (input: { repo: string; pr: number }) => Promise<Array<{ coversSha: string | null; reviewerRunId: string }>>;

// The commits of the PR after its newest closed round (ADR 0021, ADR 0031). none: the PR has no closed round.
// unknown: git cannot read the commits after the round, for example after a force push. Else from is the coversSha of
// the round, to is the sha of the head, and commits are the commits from from to to with changes of their own
// (ownCommits of MergeInput, the test of the merge verdict), the newest first. A clean merge of the base is not in
// commits. reviewerRunId: the reviewer run of the round.
export type AfterRound =
  | { kind: "none" }
  | { kind: "unknown"; from: string; reviewerRunId: string }
  | { kind: "commits"; from: string; to: string; commits: string[]; reviewerRunId: string };

export async function afterRound({
  rounds,
  github,
  cwd,
  prUrl,
  head,
  base,
}: {
  rounds: Rounds;
  github: Pick<GitHubPort, "ownCommits" | "head">;
  // A worktree or a checkout that has the head and origin/<base>.
  cwd: string;
  prUrl: string;
  // The head, as a sha or a ref, for example HEAD or origin/<branch>.
  head: string;
  base: string;
}): Promise<AfterRound> {
  const match = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)$/.exec(prUrl);
  if (!match) throw new Error(`${prUrl} is not a GitHub pull request URL`);
  const newest = (await rounds({ repo: match[1]!, pr: Number(match[2]) }))[0];
  const from = newest?.coversSha ?? null;
  if (!newest || from === null) return { kind: "none" };
  const { reviewerRunId } = newest;
  const to = await github.head({ cwd, ref: head }).catch(() => null);
  if (to === null) return { kind: "unknown", from, reviewerRunId };
  if (to === from) return { kind: "commits", from, to, commits: [], reviewerRunId };
  const commits = await github.ownCommits({ cwd, from, to, base }).catch(() => null);
  return commits === null ? { kind: "unknown", from, reviewerRunId } : { kind: "commits", from, to, commits, reviewerRunId };
}

// Why the newest closed round cannot start a range, or undefined (ADR 0031). A handoff run that handed back the PR at
// or after the reviewer run of the round sent the issue to Scoping: the spec can change after the round, so the round
// does not cover the branch for the new spec. A reviewer run that is not a run of the watch is not known: the same
// rule as the merge verdict (ADR 0021). The runs come in the order of their creation.
export function staleRound(after: AfterRound, runs: ReadonlyArray<Pick<Run, "id" | "kind" | "handedBack">>): string | undefined {
  if (after.kind === "none") return undefined;
  const round = `the round at ${after.from.slice(0, 7)}`;
  const at = runs.findIndex((run) => run.id === after.reviewerRunId);
  if (at < 0) return `the reviewer run ${after.reviewerRunId} of ${round} is not a run of the watch`;
  const back = runs.find((run, i) => i >= at && run.kind === "handoff" && run.handedBack);
  return back && `run ${back.id} handed back the PR after ${round}`;
}

// The range of the review of a handoff run (ADR 0031): when the PR has commits with changes of their own after the
// newest closed round, at most REVIEW_RANGE_COMMITS_MAX, for example of a merge run, a Fix here or an answer run. Else
// undefined: the review reads the branch against its base.
export function reviewRange(after: AfterRound): RangeInput | undefined {
  if (after.kind !== "commits" || after.commits.length === 0 || after.commits.length > REVIEW_RANGE_COMMITS_MAX) return undefined;
  return { from: after.from, to: after.to, commits: after.commits };
}

// The range of a handoff run after the checks of the pick (ADR 0031). The range hides code from the review in two cases,
// so the run reads the whole branch: a merge of origin/<base> into the end of the range has conflicts, so that step 0
// makes a resolution that the range does not show, or a commit of the range merges more than the base, so that its
// remerge diff shows only the resolution. A failed check also drops the range. dropped: why the run reads the whole
// branch, for the log line.
export async function checkRange({
  range,
  github,
  cwd,
  branch,
  base,
}: {
  range: RangeInput;
  github: Pick<GitHubPort, "conflicts" | "foreignMerges">;
  cwd: string;
  branch: string;
  base: string;
}): Promise<{ range: RangeInput; dropped?: undefined } | { range?: undefined; dropped: string }> {
  // The range ends at the local HEAD, and step 0 merges into it: a local commit that is not on origin/<branch> can
  // conflict with the base.
  const head = `${branch} at ${range.to.slice(0, 7)}`;
  let conflicts: boolean;
  try {
    conflicts = await github.conflicts({ cwd, branch, base, head: range.to });
  } catch (err) {
    return { dropped: `the conflict check of origin/${base} with ${head} failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (conflicts) return { dropped: `a merge of origin/${base} into ${head} has conflicts` };
  let foreign: string[];
  try {
    foreign = await github.foreignMerges({ cwd, commits: range.commits, base });
  } catch (err) {
    return { dropped: `the read of the merge parents failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (foreign.length > 0) {
    const shas = foreign.map((sha) => sha.slice(0, 7)).join(", ");
    return { dropped: `${shas} ${foreign.length === 1 ? "merges" : "merge"} more than origin/${base}` };
  }
  return { range };
}
