import { REVIEW_RANGE_COMMITS_MAX, type Run } from "@watchtower/contract";
import type { RangeInput } from "./handoff-shape.ts";
import type { GitHubPort } from "./github.ts";

// The rounds of a PR, the newest first.
type Rounds = (input: { repo: string; pr: number }) => Promise<Array<{ coversSha: string | null }>>;

// What a merge run left after the newest closed round of the PR (ADR 0021, ADR 0031). none: the PR has no closed round.
// unknown: git cannot read the commits after the round, for example after a force push. Else from is the coversSha of
// the round, to is the sha of the head, and commits are the commits from from to to with changes of their own
// (ownCommits of MergeInput, the test of the merge verdict), the newest first. A clean merge of the base is not in
// commits.
export type AfterRound = { kind: "none" } | { kind: "unknown"; from: string } | { kind: "commits"; from: string; to: string; commits: string[] };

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
  const from = (await rounds({ repo: match[1]!, pr: Number(match[2]) }))[0]?.coversSha ?? null;
  if (from === null) return { kind: "none" };
  const to = await github.head({ cwd, ref: head }).catch(() => null);
  if (to === null) return { kind: "unknown", from };
  if (to === from) return { kind: "commits", from, to, commits: [] };
  const commits = await github.ownCommits({ cwd, from, to, base }).catch(() => null);
  return commits === null ? { kind: "unknown", from } : { kind: "commits", from, to, commits };
}

// The range of the review of a handoff run (ADR 0031): only after a merge run, when the merge run made commits with
// changes of their own after the newest closed round, at most REVIEW_RANGE_COMMITS_MAX. Else undefined: the review
// reads the branch against its base.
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

// True when the handoff run follows a merge run: of the dev and merge runs of the watch that the API created before
// it, the last is a merge run that ended done. The runs come in the order of their creation.
export function followsMergeRun(runs: Run[], runId: string): boolean {
  const at = runs.findIndex((x) => x.id === runId);
  if (at < 0) return false;
  const last = runs.slice(0, at).findLast((x) => x.kind === "dev" || x.kind === "merge");
  return last?.kind === "merge" && last.status === "done";
}
