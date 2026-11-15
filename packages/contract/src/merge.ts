import type { MergeDecision, Review, RunStatus } from "./schemas.ts";

// The merge rule (ADR 0021): one pure function that decides merge, wait or hold for a PR from structured data. It
// does no I/O. The runner gathers the input.

// null: the check is pending.
export type CheckConclusion = "success" | "neutral" | "skipped" | "failure" | "cancelled" | "timed_out" | "action_required" | "stale" | null;

// The gatherer parses untyped gh JSON. The rule fails closed on the pr fields, files, openQuestions and
// config.autoMerge: a value that is not known-good holds or waits. The api parses round with zod.
export type MergeInput = {
  // mergeable null: GitHub still computes it. The merge call passes --match-head-commit pr.headSha, so a push after
  // the verdict fails the merge. defaultBranch: the default branch of the repo, the only base that merges.
  pr: {
    base: string;
    defaultBranch: string;
    draft: boolean;
    state: "OPEN" | "CLOSED" | "MERGED";
    headSha: string;
    mergeable: boolean | null;
  };
  // The checks of pr.headSha only: one check for each workflow and job name, and for each status context. A check
  // keeps its newest run. A run that is not complete makes the check pending (conclusion null).
  checks: Array<{ name: string; conclusion: CheckConclusion }>;
  // The newest round of the PR.
  round: Review | null;
  // The reviewer run of the round (reviewerRunId): the merge needs it done, with no hand back. A failed run (also a
  // run that the user stopped) can have closed the round before it failed. otherWatch: the run is a run of another
  // watch. null: not known.
  reviewer: { status: RunStatus; handedBack: boolean } | { otherWatch: true } | null;
  // The commits after the head that the round covers, up to the PR head, with changes of their own: a commit that is
  // not a merge of the base, or a merge whose tree is not the tree of a clean merge of its two parents. A clean merge
  // of the base adds only code that is on the base. Empty when the round covers the PR head. null: not known, for
  // example when the PR head does not descend from the head that the round covers.
  ownCommits: string[] | null;
  // Each path that the PR touches, from all pages. A rename gives the old path (previous_filename) and the new.
  files: string[];
  // The count of the questions of the watch that wait: open, of a run that is not stopped, on a watch that is not done.
  openQuestions: number;
  // auto_merge and merge_hold_paths of the runner settings of the team (ADR 0036).
  config: { autoMerge: "never" | "rules"; holdPaths: string[] };
};

export type MergeVerdict = { decision: MergeDecision; reasons: string[] };

const PASSED: readonly CheckConclusion[] = ["success", "neutral", "skipped"];
// The statuses of a reviewer run that has not ended: the rule waits for its end.
const ACTIVE_RUN: readonly RunStatus[] = ["queued", "running", "waiting", "interrupted"];

// A glob as a regex over a whole path. ** matches any number of path segments, * and ? match inside one segment.
// A glob with no * and no ? matches only the same path. It does not use node:path: the index must load in a browser.
export function globRegex(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      i++;
      // "dir/**" matches each path under dir, "**/x" matches x in each dir, "a/**/b" matches a/b too.
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

// The verdict lists each reason that applies. A hold reason wins over a wait reason. Only a PR with no reason
// merges.
export function mergeVerdict({ pr, checks, round, reviewer, ownCommits, files, openQuestions, config }: MergeInput): MergeVerdict {
  const holds: string[] = [];
  const waits: string[] = [];

  if (pr.state === "CLOSED" || pr.state === "MERGED") holds.push(`the PR is ${pr.state.toLowerCase()}`);
  else if (pr.state !== "OPEN") holds.push(`the PR state is ${String(pr.state)}, not OPEN`);
  if (pr.draft === true) holds.push("the PR is a draft");
  else if (pr.draft !== false) holds.push(`the PR draft flag is ${String(pr.draft)}, not false`);
  // A default branch that is not known matches no base.
  if (typeof pr.defaultBranch !== "string" || !pr.defaultBranch) holds.push("the default branch of the repo is not known");
  else if (pr.base !== pr.defaultBranch) holds.push(`the base is ${pr.base}, not the default branch ${pr.defaultBranch}`);

  // A PR with no files, or files that are not a list of paths, can hide a hold path: the rule holds it.
  if (!Array.isArray(files) || !files.every((file) => typeof file === "string")) holds.push(`the files of the PR are not known: ${String(files)}`);
  else if (files.length === 0) holds.push("the PR touches no files");
  else {
    const globs = config.holdPaths.map(globRegex);
    const held = files.filter((file) => globs.some((glob) => glob.test(file)));
    if (held.length > 0) holds.push(`the PR touches hold paths: ${held.join(", ")}`);
  }

  if (checks.length === 0) holds.push("the PR has no checks");
  const failed = checks.filter((check) => check.conclusion !== null && !PASSED.includes(check.conclusion));
  if (failed.length > 0) holds.push(`checks failed: ${failed.map((check) => `${check.name} (${check.conclusion})`).join(", ")}`);
  const pending = checks.filter((check) => check.conclusion === null);
  if (pending.length > 0) waits.push(`checks pending: ${pending.map((check) => check.name).join(", ")}`);

  if (pr.mergeable === false) holds.push("the PR has conflicts");
  else if (pr.mergeable === null) waits.push("GitHub still computes whether the PR is mergeable");
  else if (pr.mergeable !== true) holds.push(`the PR mergeable value is ${String(pr.mergeable)}, not true`);

  if (round === null) waits.push("the PR has no review round");
  else if (round.coversSha === null) waits.push("the review round is not closed");
  // The reason gives the full SHAs: the web shows them short, with links to the commits and to the compare view.
  else if (round.coversSha !== pr.headSha) {
    const range = `pushed after review: ${round.coversSha} → ${pr.headSha}`;
    // A value that is not a list is not known: the reason says so, and does not show it as a fix commit.
    if (!Array.isArray(ownCommits)) holds.push(`${range}, and the runner cannot read the commits between`);
    else if (ownCommits.length > 0) holds.push(range);
  }
  if (round !== null) {
    const blocking = round.findings.filter((f) => f.severity === "blocking" && f.status !== "accepted");
    if (blocking.length > 0) holds.push(`blocking findings not accepted: ${blocking.map((f) => f.label).join(", ")}`);
    const nonBlocking = round.findings.filter((f) => f.severity === "non-blocking" && f.status === "open");
    if (nonBlocking.length > 0) holds.push(`non-blocking findings open: ${nonBlocking.map((f) => f.label).join(", ")}`);
    // The round records the work of its reviewer run: the merge follows the end of that run.
    if (reviewer !== null && typeof reviewer === "object" && "otherWatch" in reviewer && reviewer.otherWatch === true) holds.push("the reviewer run of the round is a run of another watch");
    else if (reviewer === null || typeof reviewer !== "object" || !("handedBack" in reviewer) || typeof reviewer.handedBack !== "boolean") holds.push("the reviewer run of the round is not known");
    else if (reviewer.handedBack) holds.push("the reviewer run of the round handed back the PR");
    else if (reviewer.status === "failed") holds.push("the reviewer run of the round failed");
    else if (ACTIVE_RUN.includes(reviewer.status)) waits.push(`the reviewer run of the round is ${reviewer.status}`);
    else if (reviewer.status !== "done") holds.push("the reviewer run of the round is not known");
  }

  if (!Number.isInteger(openQuestions) || openQuestions < 0) waits.push(`the questions of the watch that wait are not known: ${String(openQuestions)}`);
  else if (openQuestions > 0) waits.push(`the watch has ${openQuestions} ${openQuestions === 1 ? "question that waits" : "questions that wait"}`);

  if (holds.length === 0 && waits.length === 0) {
    if (config.autoMerge === "never") holds.push("auto_merge is never");
    else if (config.autoMerge !== "rules") holds.push(`auto_merge is ${String(config.autoMerge)}, not rules`);
  }

  const reasons = [...holds, ...waits];
  if (holds.length > 0) return { decision: "hold", reasons };
  if (waits.length > 0) return { decision: "wait", reasons };
  return { decision: "merge", reasons };
}
