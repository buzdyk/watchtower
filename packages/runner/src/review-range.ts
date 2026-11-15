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

// True when the handoff run follows a merge run: of the dev and merge runs of the watch that the API created before
// it, the last is a merge run that ended done. The runs come in the order of their creation.
export function followsMergeRun(runs: Run[], runId: string): boolean {
  const at = runs.findIndex((x) => x.id === runId);
  if (at < 0) return false;
  const last = runs.slice(0, at).findLast((x) => x.kind === "dev" || x.kind === "merge");
  return last?.kind === "merge" && last.status === "done";
}
