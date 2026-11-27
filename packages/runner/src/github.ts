import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CheckConclusion, ExchangeCommit, MergeInput } from "@watchtower/contract";
import { FILES_READ, githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";
import { waited } from "./waited.ts";

export type GitHubPort = {
  // The lines of `git status --porcelain`. Empty when the worktree is clean.
  uncommitted: (input: { cwd: string }) => Promise<string[]>;
  // The number of commits on HEAD that origin/<base> does not have.
  ahead: (input: { cwd: string; base: string }) => Promise<number>;
  push: (input: { cwd: string; branch: string }) => Promise<void>;
  // Fetches origin, so that origin/<base> is current. A merge run merges it. An abort of the signal sends SIGTERM to
  // git, and the call rejects with the reason of the signal after git exits.
  fetch: (input: { cwd: string; signal?: AbortSignal }) => Promise<void>;
  // The branches that origin has now, from git ls-remote, not from the fetched refs.
  remoteBranches: (input: { cwd: string }) => Promise<string[]>;
  // The commit of the ref, for example origin/main. Null when the ref does not exist.
  head: (input: { cwd: string; ref: string }) => Promise<string | null>;
  // The HEAD of the worktree at the start of an exchange (Run.exchangeHead). Null when git cannot read it.
  exchangeHead: (input: { cwd: string }) => Promise<string | null>;
  // The first-parent commits of the worktree from from to HEAD, oldest first, with the files and the line counts of
  // each against its first parent. A merge of the base is one commit.
  exchangeCommits: (input: { cwd: string; from: string }) => Promise<ExchangeCommit[]>;
  // Moves the branch of the worktree, checked out at HEAD, to origin/<branch> when HEAD is behind it. ahead: the commits
  // of HEAD that origin/<branch> does not have. behind: the commits of origin/<branch> that HEAD does not have. When
  // both are more than 0, the two diverged, and git changes nothing.
  fastForward: (input: { cwd: string; branch: string }) => Promise<{ ahead: number; behind: number }>;
  // Moves the branch of the worktree, checked out at HEAD, to origin/<branch> with git reset --hard. The commits of the
  // branch that origin/<branch> does not have go, and so do the changes of the worktree. Use it only on a branch that
  // the runner owns.
  resetToOrigin: (input: { cwd: string; branch: string }) => Promise<void>;
  // The number of commits on origin/<base> that origin/<branch> does not have.
  behind: (input: { cwd: string; branch: string; base: string }) => Promise<number>;
  // The files that origin/<branch> changes since its merge base with origin/<base>, from the fetched refs of cwd: git diff
  // --name-only origin/<base>...origin/<branch>. A renamed file gives its old and its new path. Throws when cwd does
  // not have one of the refs.
  branchFiles: (input: { cwd: string; branch: string; base: string }) => Promise<string[]>;
  // True when a merge of origin/<base> into head has conflicts. Git makes no commit and changes no file. head is a sha
  // or a ref, origin/<branch> when not given.
  conflicts: (input: { cwd: string; branch: string; base: string; head?: string }) => Promise<boolean>;
  // The commits after from, up to to, with changes of their own (ownCommits of MergeInput), the newest first. git walks
  // the first parents from to back to from. A merge passes when its second parent is on origin/<base> and its tree is
  // the tree of a clean merge of its two parents. Each other commit has changes of its own. null when cwd does not
  // have from, to or origin/<base>, or when from is not on the first-parent chain of to, for example after a force push.
  ownCommits: (input: { cwd: string; from: string; to: string; base: string }) => Promise<string[] | null>;
  // The commits of the list that bring changes that their remerge diff does not show: a commit with more than 2 parents,
  // or with 2 parents and a second parent that is not an ancestor of origin/<base>. Throws when git cannot read a commit
  // or origin/<base>.
  foreignMerges: (input: { cwd: string; commits: string[]; base: string }) => Promise<string[]>;
  // Returns the URL of the PR. Returns the open PR of the branch when there is one, with the time that it opened
  // (createdAt). createdAt is null for a new PR.
  openDraftPr: (input: {
    cwd: string;
    branch: string;
    base: string;
    title: string;
    body: string;
  }) => Promise<{ url: string; createdAt: string | null }>;
  // The open PR of the branch, its base branch (baseRefName) and the time that it opened (createdAt). Null when the
  // branch has no open PR.
  findOpenPr: (input: { cwd: string; branch: string }) => Promise<OpenPr | null>;
  // Pushes the sha, or HEAD when no sha is given, to the branch on origin, with no force. Git rejects a push that is
  // not a fast-forward. force: git replaces the branch on origin, also when the push is not a fast-forward. Use it only
  // on a branch that the runner owns.
  pushHead: (input: { cwd: string; branch: string; sha?: string; force?: boolean }) => Promise<void>;
  // Makes a commit on the ref base that adds the file at path with the content, and gives its sha. The worktree, the
  // index and the branches of cwd do not change: git writes the commit with a temporary index.
  commitFile: (input: { cwd: string; base: string; path: string; content: string; message: string }) => Promise<string>;
  // Sets the body of the PR.
  setPrBody: (input: { cwd: string; url: string; body: string }) => Promise<void>;
  // Marks a draft PR ready for review.
  markPrReady: (input: { cwd: string; url: string }) => Promise<void>;
  // Puts a ready PR back to draft (ADR 0039). A PR that is a draft gets no write.
  markPrDraft: (input: { cwd: string; url: string }) => Promise<void>;
  // The state of the PR, when it merged, when it closed, and its base branch (baseRefName). mergedAt is null while the
  // PR is not merged. closedAt is null while the PR is open. A merged PR closed at its merge.
  prState: (input: { cwd: string; url: string }) => Promise<PrState & { base: string; closedAt: string | null }>;
  // The PRs whose head is the branch in the repo (owner/repo, else the repo of cwd), in any state, the newest first.
  // Empty when the branch never had a PR. A branch can have more than one PR: a new PR can open from it after its
  // first PR merged.
  branchPrs: (input: { cwd: string; branch: string; repo?: string }) => Promise<Array<PrState & { url: string; base: string }>>;
  // The current name of the repo (owner/repo) and its default branch. GitHub redirects the name of a repo before a
  // move or a rename, so a PR URL with an old name gives the current name (WT-691). fullName is full_name in lower
  // case, for a comparison: GitHub ignores the case of owner/repo. gitHubName is full_name as GitHub gives it, for a
  // URL. Null when GitHub gives 404: the repo is deleted, or the token cannot read it. Another failure of gh throws.
  // The runner keeps each read that is not null for an hour. fresh reads GitHub again and replaces the kept read.
  repoInfo: (input: { cwd: string; repo: string; fresh?: boolean }) => Promise<RepoInfo | null>;
  // Sets the base branch of the PR.
  retargetPr: (input: { cwd: string; url: string; base: string }) => Promise<void>;
  // The head commit of the PR on GitHub (headRefOid), and the state of the PR.
  prHead: (input: { cwd: string; url: string }) => Promise<{ head: string; state: PrState["state"] }>;
  // Posts a reply on the review thread (PRRT_…), with GraphQL addPullRequestReviewThreadReply.
  replyToThread: (input: { cwd: string; threadId: string; body: string }) => Promise<void>;
  // Resolves the review thread, with GraphQL resolveReviewThread.
  resolveThread: (input: { cwd: string; threadId: string }) => Promise<void>;
  // Posts a comment on the PR, and gives the URL of the comment.
  commentPr: (input: { cwd: string; url: string; body: string }) => Promise<string>;
  // Posts a review thread on a line of a file of the PR at the commit, on the side of the new code, and gives the URL
  // of its comment.
  reviewComment: (input: { cwd: string; url: string; commitId: string; path: string; line: number; body: string }) => Promise<string>;
  // The facts of the PR that the merge rule reads (MergeInput in the contract), and the default branch of its repo.
  // A failed read throws: the runner never leaves out a check or a file that it cannot read.
  prMergeInput: (input: { cwd: string; url: string }) => Promise<PrMergeInput>;
  // Merges the PR with a merge commit, only while its head is headSha. A moved head throws HeadMovedError.
  mergePr: (input: { cwd: string; url: string; headSha: string }) => Promise<void>;
  // The commit of the tag in the GitHub repo of origin of cwd, also of an annotated tag. Null when the repo has no such
  // tag.
  tagCommit: (input: { cwd: string; tag: string }) => Promise<string | null>;
  // The URL of the GitHub release of the tag in the GitHub repo of origin of cwd. Null when the tag has no release.
  findRelease: (input: { cwd: string; tag: string }) => Promise<string | null>;
  // The tag of the Latest release in the GitHub repo of origin of cwd. Null when the repo has no Latest release.
  latestRelease: (input: { cwd: string }) => Promise<string | null>;
  // Makes the GitHub release and the tag on the sha in the GitHub repo of origin of cwd, and returns the URL of the
  // release. With latest false, the release does not become Latest on GitHub.
  createRelease: (input: { cwd: string; tag: string; sha: string; notes: string; latest: boolean }) => Promise<string>;
};

// headBranch: the head branch of the PR (headRefName). The merge check holds the PR of the test branch (ADR 0027).
export type PrMergeInput = MergeInput["pr"] & Pick<MergeInput, "checks" | "files"> & { headBranch: string };

// GitHub refused the merge: the head of the PR is not the head that the merge rule read.
export class HeadMovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HeadMovedError";
  }
}

export type PrState = { state: "OPEN" | "CLOSED"; mergedAt: null } | { state: "MERGED"; mergedAt: string };

export type RepoInfo = { fullName: string; gitHubName: string; defaultBranch: string };

export type OpenPr = { url: string; base: string; createdAt: string };

type GhPr = { url?: unknown; state?: unknown; mergedAt?: unknown; closedAt?: unknown; baseRefName?: unknown; isCrossRepository?: unknown };

// The state, the merge time and the base of a PR that gh gave. cmd names the gh command in an error.
function parsePr(pr: GhPr, url: string, cmd: string): PrState & { base: string } {
  if (pr.state !== "OPEN" && pr.state !== "CLOSED" && pr.state !== "MERGED") {
    throw new Error(`${cmd} gave the state ${JSON.stringify(pr.state)} for ${url}`);
  }
  // The base decides where the code of the PR went, so a PR with no base is an error.
  if (typeof pr.baseRefName !== "string" || !pr.baseRefName) {
    throw new Error(`${cmd} gave the base ${JSON.stringify(pr.baseRefName)} for ${url}`);
  }
  const base = pr.baseRefName;
  // gh gives null for a PR that did not merge.
  if (pr.state !== "MERGED") return { state: pr.state, mergedAt: null, base };
  // The merge time goes into the API for good, so a merged PR with no time is an error, as an unknown state is.
  // The order of the merges in a chain of stacked PRs compares the times, so a time that Date.parse cannot read is
  // an error too.
  if (typeof pr.mergedAt !== "string" || Number.isNaN(Date.parse(pr.mergedAt))) {
    throw new Error(`${cmd} gave the merge time ${JSON.stringify(pr.mergedAt)} for the merged PR ${url}`);
  }
  return { state: pr.state, mergedAt: pr.mergedAt, base };
}

// The conclusions of a completed check run that gh gives, in the names of the merge rule. A conclusion that is not
// in the list goes to the rule in lowercase: the rule takes each conclusion that is not a pass as a failure.
const CONCLUSIONS: Record<string, CheckConclusion> = {
  SUCCESS: "success",
  NEUTRAL: "neutral",
  SKIPPED: "skipped",
  FAILURE: "failure",
  CANCELLED: "cancelled",
  TIMED_OUT: "timed_out",
  ACTION_REQUIRED: "action_required",
  STALE: "stale",
  STARTUP_FAILURE: "failure",
};
// The states of a commit status. PENDING and EXPECTED: the status is not there yet.
const STATUS_STATES: Record<string, CheckConclusion> = { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: null, EXPECTED: null };
const MERGEABLE: Record<string, boolean | null> = { MERGEABLE: true, CONFLICTING: false, UNKNOWN: null };
// GitHub lists at most 3000 files of a PR, 100 on each page.
const FILES_PAGE = 100;
// What GitHub says when the head of the PR is not the head of --match-head-commit.
const HEAD_MOVED = /head branch was modified/i;

type GhCheck = {
  __typename?: unknown;
  name?: unknown;
  workflowName?: unknown;
  context?: unknown;
  status?: unknown;
  conclusion?: unknown;
  state?: unknown;
  startedAt?: unknown;
};

// The conclusions that the merge rule takes as a pass (PASSED in merge.ts).
const PASSES: readonly CheckConclusion[] = ["success", "neutral", "skipped"];

// The checks of the head commit of the PR: the runs of GitHub Actions and the commit statuses, in the shape of the
// rollup of GitHub. A run is one check for each workflow, and a commit status one for each context. A check with more than one run, for example after a re-run, keeps
// its newest run. A run that is not complete makes the check pending, also when it started first.
export function parseChecks(rollup: unknown, url: string): MergeInput["checks"] {
  if (!Array.isArray(rollup)) throw new Error(`GitHub gave the checks ${JSON.stringify(rollup)} for ${url}`);
  const checks = new Map<string, { name: string; runs: Array<{ at: number | null; conclusion: CheckConclusion }> }>();
  for (const check of rollup as GhCheck[]) {
    const status = check.__typename === "StatusContext";
    const name = status ? check.context : check.name;
    if (typeof name !== "string" || !name) throw new Error(`GitHub gave a check with the name ${JSON.stringify(name)} for ${url}`);
    const workflow = !status && typeof check.workflowName === "string" ? check.workflowName : "";
    let conclusion: CheckConclusion;
    if (status) {
      const state = String(check.state);
      if (!(state in STATUS_STATES)) throw new Error(`GitHub gave the state ${JSON.stringify(check.state)} for the status ${name} of ${url}`);
      conclusion = STATUS_STATES[state]!;
    } else if (check.status !== "COMPLETED") {
      conclusion = null;
    } else {
      const raw = String(check.conclusion);
      conclusion = CONCLUSIONS[raw] ?? (raw.toLowerCase() as CheckConclusion);
    }
    // A queued run gives the zero time of Go (0001-01-01): no time.
    const parsed = typeof check.startedAt === "string" ? Date.parse(check.startedAt) : NaN;
    const at = parsed > 0 ? parsed : null;
    const key = status ? `status ${name}` : `check ${workflow}\n${name}`;
    const seen = checks.get(key) ?? { name: workflow ? `${workflow} / ${name}` : name, runs: [] };
    seen.runs.push({ at, conclusion });
    checks.set(key, seen);
  }
  return [...checks.values()].map(({ name, runs }) => ({ name, conclusion: newestConclusion(runs) }));
}

// The REST lines of the runs of GitHub Actions and of the commit statuses, as the checks of a rollup. REST gives the
// status, the conclusion and the state in lowercase.
function* rollupOf(runs: string, statuses: string): Generator<GhCheck> {
  const lines = (out: string) => out.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown[]);
  const upper = (value: unknown) => (typeof value === "string" ? value.toUpperCase() : value);
  for (const [name, status, conclusion, startedAt] of lines(runs)) {
    yield { __typename: "CheckRun", name, status: upper(status), conclusion: upper(conclusion), startedAt };
  }
  for (const [context, state, startedAt] of lines(statuses)) yield { __typename: "StatusContext", context, state: upper(state), startedAt };
}

// The conclusion of the newest run of a check. A run that is not complete makes the check pending. When the times
// do not give one newest run, a run that is not a pass wins: no fallback time makes a check pass.
function newestConclusion(runs: Array<{ at: number | null; conclusion: CheckConclusion }>): CheckConclusion {
  if (runs.some((run) => run.conclusion === null)) return null;
  const times = runs.map((run) => run.at);
  const newest = times.every((at) => at !== null) ? runs.filter((run) => run.at === Math.max(...(times as number[]))) : runs;
  return (newest.find((run) => !PASSES.includes(run.conclusion)) ?? newest[0]!).conclusion;
}

// The owner/name of the repo and the number of the PR of a GitHub pull request URL.
function prPath(url: string): { repo: string; number: string } {
  const match = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match) throw new Error(`${url} is not a GitHub pull request URL`);
  return { repo: match[1]!, number: match[2]! };
}

// The URL of a new comment, as gh api --jq .html_url gives it.
function commentUrl(out: string, cmd: string): string {
  const url = out.trim();
  if (!/^https:\/\/github\.com\/\S+$/.test(url)) throw new Error(`${cmd} gave the URL ${JSON.stringify(url)}`);
  return url;
}

const execFile_ = promisify(execFile);
// execFile, which settles after the command exits also on an abort of the signal: execFile itself rejects at the
// abort, before the command exits.
const execFileAsync: ExecFn = (file, args, options) => {
  const call = execFile_(file, args, options);
  if (!options.signal) return call;
  const { child } = call;
  const exited = new Promise<void>((resolve) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  return call.catch(async (err: unknown) => {
    await exited;
    throw err;
  });
};
// A fetch stops after this time.
const FETCH_TIMEOUT_MS = 60_000;
// A push stops after this time. A push waits in the queue of the fetches of the runner, so a push that hangs must
// not hold the queue.
const PUSH_TIMEOUT_MS = 120_000;
// The author and the committer of a commit of commitFile.
const COMMIT_NAME = "Watch Tower";
const COMMIT_EMAIL = "watchtower@users.noreply.github.com";
// The most PRs of a branch that gh pr list gives.
const BRANCH_PRS_LIMIT = 30;
const REPLY_MUTATION =
  "mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } }";
const RESOLVE_MUTATION =
  "mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }";

// The time that the GitHub port keeps the current name and the default branch of a repo.
const REPO_INFO_TTL_MS = 60 * 60_000;

// What gh api prints when the resource does not exist.
const NOT_FOUND = /HTTP 404/;

// What gh pr view prints when the branch has no PR.
const NO_PR = /no pull requests found/i;

// The real GitHub. It runs git and gh without a shell, with GH_TOKEN from env.
export function createGitHub({
  env = process.env,
  exec = execFileAsync,
  now = Date.now,
}: { env?: NodeJS.ProcessEnv; exec?: ExecFn; now?: () => number } = {}): GitHubPort {
  // The current name and the default branch of each repo of a URL, and the time of its read. The merge check reads
  // each PR each minute, and the two almost never change: one read each hour keeps the REST calls of the token low. A
  // failed merge clears the entry of its repo, so the next check reads the default branch again. The key is the repo
  // of the URL in lower case: GitHub ignores the case of owner/repo. A 404 is not an entry: it can be brief, and an
  // entry would stop the merge facts of the repo for the hour. apiOrNull has the time limit of a fetch: a hung gh does
  // not hold the poll.
  const repoInfos = new Map<string, { info: RepoInfo; at: number }>();

  async function repoInfo(repo: string, cwd: string, fresh = false): Promise<RepoInfo | null> {
    const key = repo.toLowerCase();
    const cached = repoInfos.get(key);
    if (!fresh && cached && !waited(now(), cached.at, REPO_INFO_TTL_MS)) return cached.info;
    const out = await apiOrNull(`repos/${repo}`, "[.full_name, .default_branch]", cwd);
    if (out === null) {
      repoInfos.delete(key);
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      parsed = null;
    }
    const [fullName, defaultBranch] = Array.isArray(parsed) ? (parsed as unknown[]) : [];
    if (typeof fullName !== "string" || !fullName.includes("/")) throw new Error(`gh api gave the name ${JSON.stringify(fullName)} for ${repo}`);
    if (typeof defaultBranch !== "string" || !defaultBranch) throw new Error(`gh api gave no default branch for ${repo}`);
    const info = { fullName: fullName.toLowerCase(), gitHubName: fullName, defaultBranch };
    repoInfos.set(key, { info, at: now() });
    return info;
  }

  // The default branch of the repo of a PR. The PR exists, so a 404 of its repo is an error.
  async function defaultBranch(repo: string, cwd: string): Promise<string> {
    const info = await repoInfo(repo, cwd);
    if (!info) throw new Error(`gh api gave HTTP 404 for the repo ${repo}`);
    return info.defaultBranch;
  }

  // Exit code 1 of git: no. Another failure throws.
  async function gitYes(args: string[], cwd: string): Promise<boolean> {
    try {
      await exec("git", args, { cwd, env });
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return false;
      const stderr = (err as { stderr?: string }).stderr?.trim();
      throw new Error(`git ${args[0]} failed: ${stderr || String(err)}`);
    }
  }

  async function run(
    file: string,
    args: string[],
    cwd: string,
    options: { env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    try {
      return (await exec(file, args, { cwd, env, ...options })).stdout;
    } catch (err) {
      // A stop of the run: the reason of the signal, not an error of git.
      if (options.signal?.aborted) throw options.signal.reason;
      const { stderr, killed, signal } = err as { stderr?: string; killed?: boolean; signal?: string | null };
      // A command that hits its timeout gets SIGTERM and often prints nothing.
      if (options.timeout && (killed || signal === "SIGTERM")) {
        throw new Error(`${file} ${args[0]} timed out after ${options.timeout / 1000} s`);
      }
      throw new Error(`${file} ${args[0]} failed: ${stderr?.trim() || String(err)}`);
    }
  }

  // The owner/name of the GitHub repo of origin in cwd. `gh` picks the repo of a checkout by its own choice of remote,
  // for example upstream before origin. The error does not give the URL, which can hold a token.
  async function originRepo(cwd: string): Promise<string> {
    const repo = githubRepo(await run("git", ["remote", "get-url", "origin"], cwd));
    if (!repo) throw new Error(`the origin of ${cwd} is not a GitHub repo`);
    return repo;
  }

  // The output of gh api for the path, or null when GitHub gives 404. Another failure throws.
  async function apiOrNull(path: string, jq: string, cwd: string): Promise<string | null> {
    try {
      return (await exec("gh", ["api", path, "--jq", jq], { cwd, env, timeout: FETCH_TIMEOUT_MS })).stdout.trim();
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const text = stderr || (err instanceof Error ? err.message : String(err));
      if (NOT_FOUND.test(text)) return null;
      throw new Error(`gh api failed: ${text}`);
    }
  }

  // The open time goes into the API as the time of the PR, so a time that Date.parse cannot read is an error.
  // The API takes only the ISO form in UTC.
  function openTime(open: { url: string; createdAt: unknown }): string {
    if (typeof open.createdAt !== "string" || Number.isNaN(Date.parse(open.createdAt))) {
      throw new Error(`gh pr view gave the open time ${JSON.stringify(open.createdAt)} for ${open.url}`);
    }
    return new Date(open.createdAt).toISOString();
  }

  // Null only when gh finds no PR for the branch. Another failure of gh, such as a bad token, throws.
  async function openPr(cwd: string, branch: string): Promise<{ url: string; base: string; createdAt: unknown } | null> {
    let stdout: string;
    try {
      ({ stdout } = await exec("gh", ["pr", "view", branch, "--json", "url,state,baseRefName,createdAt"], { cwd, env }));
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const text = stderr || (err instanceof Error ? err.message : String(err));
      if (NO_PR.test(text)) return null;
      throw new Error(`gh pr view failed: ${text}`);
    }
    const pr = JSON.parse(stdout) as { url?: string; state?: string; baseRefName?: string; createdAt?: unknown };
    return pr.state === "OPEN" && pr.url ? { url: pr.url, base: pr.baseRefName ?? "", createdAt: pr.createdAt } : null;
  }

  return {
    async exchangeHead({ cwd }) {
      try {
        return (await run("git", ["rev-parse", "--verify", "HEAD^{commit}"], cwd)).trim() || null;
      } catch {
        return null;
      }
    },

    async exchangeCommits({ cwd, from }) {
      // One record for each commit: RS, the sha, US, the subject, NUL, then a line of --numstat for each file, each
      // with NUL at its end. -z gives each path as it is, with no quotes. A merge shows its diff against its first
      // parent. No renames: a renamed file gives its old and its new path.
      const out = await run(
        "git",
        ["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--reverse", "--numstat", "--format=%x1e%H%x1f%s", `${from}..HEAD`],
        cwd,
      );
      return out
        .split("\x1e")
        .filter((record) => record.trim() !== "")
        .map((record): ExchangeCommit => {
          const [top = "", ...lines] = record.split("\0");
          const [sha = "", subject = ""] = top.split("\x1f");
          const commit: ExchangeCommit = { sha, subject, files: [], added: 0, removed: 0 };
          for (const line of lines) {
            // The first line of the files comes after a newline.
            const [added, removed, ...path] = line.replace(/^\n/, "").split("\t");
            if (path.length === 0) continue;
            commit.files.push(path.join("\t"));
            // A binary file gives - for its counts.
            commit.added += Number(added) || 0;
            commit.removed += Number(removed) || 0;
          }
          return commit;
        });
    },

    async uncommitted({ cwd }) {
      const out = await run("git", ["status", "--porcelain"], cwd);
      return out.split("\n").filter((line) => line.trim());
    },

    async ahead({ cwd, base }) {
      const out = await run("git", ["rev-list", "--count", `origin/${base}..HEAD`], cwd);
      return Number(out.trim());
    },

    async push({ cwd, branch }) {
      // No password prompt, and a time limit, as in a fetch.
      await run("git", ["push", "-u", "origin", branch], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: PUSH_TIMEOUT_MS,
      });
    },

    async fetch({ cwd, signal }) {
      // No password prompt: git fails at once, and does not wait.
      await run("git", ["fetch", "--quiet", "origin"], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: FETCH_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
    },

    async remoteBranches({ cwd }) {
      // No password prompt, and a time limit, as in a fetch.
      const out = await run("git", ["ls-remote", "--heads", "origin"], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: FETCH_TIMEOUT_MS,
      });
      return out
        .split("\n")
        .map((line) => line.split("\t")[1]?.trim())
        .filter((ref): ref is string => Boolean(ref?.startsWith("refs/heads/")))
        .map((ref) => ref.slice("refs/heads/".length));
    },

    async head({ cwd, ref }) {
      try {
        return (await exec("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, env })).stdout.trim();
      } catch (err) {
        // --quiet: exit code 1 and no output when the ref does not exist.
        if ((err as { code?: unknown }).code === 1) return null;
        const stderr = (err as { stderr?: string }).stderr?.trim();
        throw new Error(`git rev-parse failed: ${stderr || String(err)}`);
      }
    },

    async fastForward({ cwd, branch }) {
      const out = await run("git", ["rev-list", "--left-right", "--count", `HEAD...origin/${branch}`], cwd);
      const [ahead = NaN, behind = NaN] = out.trim().split(/\s+/).map(Number);
      if (Number.isNaN(ahead) || Number.isNaN(behind)) throw new Error(`git rev-list gave ${JSON.stringify(out.trim())}`);
      if (behind > 0 && ahead === 0) await run("git", ["merge", "--ff-only", "--quiet", `origin/${branch}`], cwd);
      return { ahead, behind };
    },

    async resetToOrigin({ cwd, branch }) {
      await run("git", ["reset", "--hard", "--quiet", `origin/${branch}`], cwd);
    },

    async behind({ cwd, branch, base }) {
      const out = await run("git", ["rev-list", "--count", `origin/${branch}..origin/${base}`], cwd);
      return Number(out.trim());
    },

    async branchFiles({ cwd, branch, base }) {
      // With -z, each path ends with NUL, and a path can start or end with a space: no trim.
      const out = await run("git", [...FILES_READ, `origin/${base}...origin/${branch}`], cwd);
      return out.split("\0").filter((f) => f !== "");
    },

    async conflicts({ cwd, branch, base, head = `origin/${branch}` }) {
      try {
        await exec("git", ["merge-tree", "--write-tree", `origin/${base}`, head], { cwd, env });
        return false;
      } catch (err) {
        // Exit code 1 with the conflicts on stdout and no stderr on a conflict. A bad ref gives stderr. No --quiet:
        // git before 2.40 does not have it (the CI VM, a project devcontainer).
        const stderr = (err as { stderr?: string }).stderr?.trim();
        if ((err as { code?: unknown }).code === 1 && !stderr) return true;
        throw new Error(`git merge-tree failed: ${stderr || String(err)}`);
      }
    },

    async ownCommits({ cwd, from, to, base }) {
      const yes = (args: string[]) => gitYes(args, cwd);
      // --quiet: exit code 1 when the repo does not have the commit.
      for (const sha of [from, to]) if (!(await yes(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]))) return null;
      if (!(await yes(["merge-base", "--is-ancestor", from, to]))) return null;
      const out = await run("git", ["rev-list", "--first-parent", "--parents", `${from}..${to}`], cwd);
      const commits = out
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => line.trim().split(/\s+/));
      // from is an ancestor of to, but a merge into it can put it off the first-parent chain.
      if (commits.at(-1)?.[1] !== from) return null;
      // A merge needs origin/<base>. A repo with no origin/<base> cannot read the merges: not known. --quiet: exit code 1
      // when the repo does not have the ref, so a git failure of another kind still throws.
      const merges = commits.some(([, ...parents]) => parents.length === 2);
      if (merges && !(await yes(["rev-parse", "--verify", "--quiet", `origin/${base}^{commit}`]))) return null;
      const own: string[] = [];
      for (const [commit, ...parents] of commits) {
        if (!(await baseMerge(commit!, parents))) own.push(commit!);
      }
      return own;

      // True when the commit is a clean merge of the base: two parents, the second on origin/<base>, and the tree of
      // a merge of the two with no conflicts.
      async function baseMerge(commit: string, parents: string[]): Promise<boolean> {
        if (parents.length !== 2) return false;
        const [first, second] = parents as [string, string];
        if (!(await yes(["merge-base", "--is-ancestor", second, `origin/${base}`]))) return false;
        let tree: string;
        try {
          // The first line is the tree of the merge. Exit code 1: the merge has conflicts.
          tree = (await exec("git", ["merge-tree", "--write-tree", first, second], { cwd, env })).stdout.split("\n")[0]!.trim();
        } catch (err) {
          if ((err as { code?: unknown }).code === 1) return false;
          const stderr = (err as { stderr?: string }).stderr?.trim();
          throw new Error(`git merge-tree failed: ${stderr || String(err)}`);
        }
        return tree === (await run("git", ["rev-parse", `${commit}^{tree}`], cwd)).trim();
      }
    },

    async foreignMerges({ cwd, commits, base }) {
      if (commits.length === 0) return [];
      const out = await run("git", ["rev-list", "--no-walk=unsorted", "--parents", ...commits], cwd);
      const foreign: string[] = [];
      for (const [commit, ...parents] of out.split("\n").filter((line) => line.trim()).map((line) => line.trim().split(/\s+/))) {
        if (parents.length > 2) foreign.push(commit!);
        else if (parents.length === 2 && !(await gitYes(["merge-base", "--is-ancestor", parents[1]!, `origin/${base}`], cwd))) foreign.push(commit!);
      }
      return foreign;
    },

    async findOpenPr({ cwd, branch }) {
      const open = await openPr(cwd, branch);
      if (!open) return null;
      return { ...open, createdAt: openTime(open) };
    },

    async pushHead({ cwd, branch, sha = "HEAD", force = false }) {
      // No password prompt, and a time limit, as in a fetch.
      await run("git", ["push", ...(force ? ["--force"] : []), "origin", `${sha}:refs/heads/${branch}`], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: PUSH_TIMEOUT_MS,
      });
    },

    async commitFile({ cwd, base, path, content, message }) {
      const dir = await mkdtemp(join(tmpdir(), "watchtower-commit-"));
      try {
        const file = join(dir, "content");
        await writeFile(file, content);
        // The temporary index keeps the index of cwd as it is. The name of the runner is the author and the committer.
        const own = { ...env, GIT_INDEX_FILE: join(dir, "index"), GIT_AUTHOR_NAME: COMMIT_NAME, GIT_AUTHOR_EMAIL: COMMIT_EMAIL, GIT_COMMITTER_NAME: COMMIT_NAME, GIT_COMMITTER_EMAIL: COMMIT_EMAIL };
        const git = async (args: string[]) => (await run("git", args, cwd, { env: own })).trim();
        const blob = await git(["hash-object", "-w", file]);
        await git(["read-tree", base]);
        await git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
        const tree = await git(["write-tree"]);
        return await git(["commit-tree", tree, "-p", base, "-m", message]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },

    async setPrBody({ cwd, url, body }) {
      await run("gh", ["pr", "edit", url, "--body", body], cwd);
    },

    async markPrReady({ cwd, url }) {
      await run("gh", ["pr", "ready", url], cwd);
    },

    async markPrDraft({ cwd, url }) {
      const out = await run("gh", ["pr", "view", url, "--json", "isDraft"], cwd);
      const { isDraft } = JSON.parse(out) as { isDraft?: unknown };
      if (typeof isDraft !== "boolean") throw new Error(`gh pr view gave the draft flag ${JSON.stringify(isDraft)} for ${url}`);
      if (!isDraft) await run("gh", ["pr", "ready", url, "--undo"], cwd);
    },

    async prState({ cwd, url }) {
      const out = await run("gh", ["pr", "view", url, "--json", "state,mergedAt,closedAt,baseRefName"], cwd);
      const pr = JSON.parse(out) as GhPr;
      const parsed = parsePr(pr, url, "gh pr view");
      // gh keeps the time of the last close of a PR that opened again, so an open PR gets null.
      if (parsed.state === "OPEN") return { ...parsed, closedAt: null };
      const read = typeof pr.closedAt === "string" && !Number.isNaN(Date.parse(pr.closedAt)) ? pr.closedAt : null;
      // A merge closes the PR. The merged check reads only mergedAt, so a merged PR with no close time takes it.
      if (parsed.state === "MERGED") return { ...parsed, closedAt: read ?? parsed.mergedAt };
      // The close time goes into the PR log for good, so a closed PR with no time that Date.parse reads is an error.
      if (read === null) throw new Error(`gh pr view gave the close time ${JSON.stringify(pr.closedAt)} for the closed PR ${url}`);
      return { ...parsed, closedAt: read };
    },

    async branchPrs({ cwd, branch, repo }) {
      // gh pr list gives the newest PR first. --head matches only the name of the branch, so a PR from a fork with
      // the same branch name is in the list too: it does not carry the code of this branch.
      const out = await run(
        "gh",
        [
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          "all",
          "--limit",
          String(BRANCH_PRS_LIMIT),
          "--json",
          "url,state,mergedAt,baseRefName,isCrossRepository",
          ...(repo ? ["--repo", repo] : []),
        ],
        cwd,
      );
      return (JSON.parse(out) as GhPr[])
        .filter((pr) => pr.isCrossRepository !== true)
        .map((pr) => {
          if (typeof pr.url !== "string" || !pr.url) {
            throw new Error(`gh pr list gave the URL ${JSON.stringify(pr.url)} for a PR of ${branch}`);
          }
          return { ...parsePr(pr, pr.url, "gh pr list"), url: pr.url };
        });
    },

    repoInfo: ({ cwd, repo, fresh }) => repoInfo(repo, cwd, fresh),

    async retargetPr({ cwd, url, base }) {
      await run("gh", ["pr", "edit", url, "--base", base], cwd);
    },

    async prHead({ cwd, url }) {
      // A time limit, as in a fetch: a send waits for gh, and holds the run.
      const out = await run("gh", ["pr", "view", url, "--json", "headRefOid,state"], cwd, { timeout: FETCH_TIMEOUT_MS });
      const { headRefOid, state } = JSON.parse(out) as { headRefOid?: unknown; state?: unknown };
      if (typeof headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(headRefOid)) {
        throw new Error(`gh pr view gave the head ${JSON.stringify(headRefOid)} for ${url}`);
      }
      if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") {
        throw new Error(`gh pr view gave the state ${JSON.stringify(state)} for ${url}`);
      }
      return { head: headRefOid, state };
    },

    // -f sends each value as a string: gh reads no file for a body that starts with @.
    async replyToThread({ cwd, threadId, body }) {
      await run("gh", ["api", "graphql", "-f", `query=${REPLY_MUTATION}`, "-f", `threadId=${threadId}`, "-f", `body=${body}`], cwd, {
        timeout: FETCH_TIMEOUT_MS,
      });
    },

    async resolveThread({ cwd, threadId }) {
      await run("gh", ["api", "graphql", "-f", `query=${RESOLVE_MUTATION}`, "-f", `threadId=${threadId}`], cwd, {
        timeout: FETCH_TIMEOUT_MS,
      });
    },

    // -f sends each value as a string: gh reads no file for a value that starts with @. Only the line goes with -F,
    // as a number.
    async commentPr({ cwd, url, body }) {
      const { repo, number } = prPath(url);
      const out = await run("gh", ["api", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`, "--jq", ".html_url"], cwd, {
        timeout: FETCH_TIMEOUT_MS,
      });
      return commentUrl(out, "gh api issues comments");
    },

    async reviewComment({ cwd, url, commitId, path, line, body }) {
      const { repo, number } = prPath(url);
      const out = await run(
        "gh",
        [
          "api",
          `repos/${repo}/pulls/${number}/comments`,
          "-f",
          `body=${body}`,
          "-f",
          `commit_id=${commitId}`,
          "-f",
          `path=${path}`,
          "-F",
          `line=${line}`,
          "-f",
          "side=RIGHT",
          "--jq",
          ".html_url",
        ],
        cwd,
        { timeout: FETCH_TIMEOUT_MS },
      );
      return commentUrl(out, "gh api pulls comments");
    },

    // The head comes first, and the files after it. A push between the two reads gives the files of a newer head,
    // and the merge at the old head then fails: the runner never merges other files than the files that the
    // rule read.
    async prMergeInput({ cwd, url }) {
      const { repo, number } = prPath(url);
      const out = await run(
        "gh",
        ["pr", "view", url, "--json", "state,isDraft,mergeable,headRefOid,headRefName,baseRefName,changedFiles"],
        cwd,
      );
      const pr = JSON.parse(out) as Record<string, unknown>;
      if (pr.state !== "OPEN" && pr.state !== "CLOSED" && pr.state !== "MERGED") {
        throw new Error(`gh pr view gave the state ${JSON.stringify(pr.state)} for ${url}`);
      }
      if (typeof pr.isDraft !== "boolean") throw new Error(`gh pr view gave the draft flag ${JSON.stringify(pr.isDraft)} for ${url}`);
      if (typeof pr.mergeable !== "string" || !(pr.mergeable in MERGEABLE)) {
        throw new Error(`gh pr view gave the mergeable value ${JSON.stringify(pr.mergeable)} for ${url}`);
      }
      if (typeof pr.headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(pr.headRefOid)) {
        throw new Error(`gh pr view gave the head ${JSON.stringify(pr.headRefOid)} for ${url}`);
      }
      if (typeof pr.baseRefName !== "string" || !pr.baseRefName) {
        throw new Error(`gh pr view gave the base ${JSON.stringify(pr.baseRefName)} for ${url}`);
      }
      // REST, not statusCheckRollup of gh pr view: the check runs of the rollup need the Checks permission, and a
      // fine-grained token cannot have it. The runs of GitHub Actions need Actions: read, and the commit statuses
      // need Commit statuses: read. Each line is one run or one status as a JSON array.
      const runs = await run(
        "gh",
        [
          "api",
          "--paginate",
          `repos/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=${FILES_PAGE}`,
          "--jq",
          ".workflow_runs[] | [.name, .status, .conclusion, .run_started_at]",
        ],
        cwd,
      );
      const statuses = await run(
        "gh",
        ["api", "--paginate", `repos/${repo}/commits/${pr.headRefOid}/statuses?per_page=${FILES_PAGE}`, "--jq", ".[] | [.context, .state, .created_at]"],
        cwd,
      );
      const checks = parseChecks([...rollupOf(runs, statuses)], url);
      // REST gives the old path of a rename (previous_filename), and all the pages: gh pr view --json files gives
      // no old path and stops at about 100 files. Each line is one file as a JSON array.
      const lines = await run(
        "gh",
        ["api", "--paginate", `repos/${repo}/pulls/${number}/files?per_page=${FILES_PAGE}`, "--jq", ".[] | [.filename, .previous_filename]"],
        cwd,
      );
      const files: string[] = [];
      let count = 0;
      for (const line of lines.split("\n").filter((l) => l.trim())) {
        const [filename, previous] = JSON.parse(line) as [unknown, unknown];
        if (typeof filename !== "string" || !filename) throw new Error(`gh api gave the file ${JSON.stringify(filename)} for ${url}`);
        count++;
        files.push(filename);
        if (typeof previous === "string" && previous) files.push(previous);
      }
      // GitHub stops the list at 3000 files. A file that the list leaves out can be a hold path.
      if (typeof pr.changedFiles !== "number" || count < pr.changedFiles) {
        throw new Error(`gh api listed ${count} files of ${url}, and the PR changes ${JSON.stringify(pr.changedFiles)}`);
      }
      if (typeof pr.headRefName !== "string" || !pr.headRefName) {
        throw new Error(`gh pr view gave the head branch ${JSON.stringify(pr.headRefName)} for ${url}`);
      }
      return {
        base: pr.baseRefName,
        headBranch: pr.headRefName,
        defaultBranch: await defaultBranch(repo, cwd),
        draft: pr.isDraft,
        state: pr.state,
        headSha: pr.headRefOid,
        mergeable: MERGEABLE[pr.mergeable]!,
        checks,
        files,
      };
    },

    async mergePr({ cwd, url, headSha }) {
      try {
        await exec("gh", ["pr", "merge", url, "--merge", "--match-head-commit", headSha], { cwd, env });
      } catch (err) {
        // A base that is no longer the default branch can fail the merge: the next check reads the default branch again.
        for (const repo of repoInfos.keys()) if (url.toLowerCase().startsWith(`https://github.com/${repo}/pull/`)) repoInfos.delete(repo);
        const stderr = (err as { stderr?: string }).stderr?.trim();
        const text = stderr || (err instanceof Error ? err.message : String(err));
        if (HEAD_MOVED.test(text)) throw new HeadMovedError(`the head of ${url} is not ${headSha}: ${text}`);
        throw new Error(`gh pr merge failed: ${text}`);
      }
    },

    // matching-refs gives each ref that starts with the name, and an empty list when there is none, so release-1 also
    // gives release-12.
    async tagCommit({ cwd, tag }) {
      const repo = await originRepo(cwd);
      const out = await run(
        "gh",
        ["api", `repos/${repo}/git/matching-refs/tags/${tag}`, "--jq", `.[] | select(.ref == "refs/tags/${tag}") | [.object.type, .object.sha]`],
        cwd,
        { timeout: FETCH_TIMEOUT_MS },
      );
      const line = out.split("\n").find((l) => l.trim());
      if (!line) return null;
      const [type, sha] = JSON.parse(line) as [unknown, unknown];
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`gh api gave the object ${JSON.stringify(sha)} for the tag ${tag}`);
      if (type === "commit") return sha;
      if (type !== "tag") throw new Error(`gh api gave the object type ${JSON.stringify(type)} for the tag ${tag}`);
      // An annotated tag points to a tag object, and the tag object to the commit.
      const commit = (await run("gh", ["api", `repos/${repo}/git/tags/${sha}`, "--jq", ".object.sha"], cwd, { timeout: FETCH_TIMEOUT_MS })).trim();
      if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`gh api gave the commit ${JSON.stringify(commit)} for the tag ${tag}`);
      return commit;
    },

    async findRelease({ cwd, tag }) {
      const url = await apiOrNull(`repos/${await originRepo(cwd)}/releases/tags/${tag}`, ".html_url", cwd);
      if (url === "") throw new Error(`gh api gave no URL for the release of ${tag}`);
      return url;
    },

    // GitHub gives 404 when the repo has no Latest release.
    async latestRelease({ cwd }) {
      const tag = await apiOrNull(`repos/${await originRepo(cwd)}/releases/latest`, ".tag_name", cwd);
      if (tag === "") throw new Error("gh api gave no tag for the Latest release");
      return tag;
    },

    // The title is the tag. gh prints the URL of the release on its last line.
    async createRelease({ cwd, tag, sha, notes, latest }) {
      const repo = await originRepo(cwd);
      const args = ["release", "create", tag, "--repo", repo, "--target", sha, "--title", tag, "--notes", notes, ...(latest ? [] : ["--latest=false"])];
      const out = await run("gh", args, cwd, {
        timeout: FETCH_TIMEOUT_MS,
      });
      const url = out.trim().split("\n").at(-1)?.trim();
      if (!url) throw new Error("gh release create did not print the release URL.");
      return url;
    },

    async openDraftPr({ cwd, branch, base, title, body }) {
      const existing = await openPr(cwd, branch);
      if (existing) return { url: existing.url, createdAt: openTime(existing) };
      const out = await run(
        "gh",
        ["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body", body],
        cwd,
      );
      const url = out.trim().split("\n").at(-1)?.trim();
      if (!url) throw new Error("gh pr create did not print the PR URL.");
      return { url, createdAt: null };
    },
  };
}
