import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExecFn } from "./worktree.ts";

export type GitHubPort = {
  // The lines of `git status --porcelain`. Empty when the worktree is clean.
  uncommitted: (input: { cwd: string }) => Promise<string[]>;
  // The number of commits on HEAD that origin/<base> does not have.
  ahead: (input: { cwd: string; base: string }) => Promise<number>;
  push: (input: { cwd: string; branch: string }) => Promise<void>;
  // Fetches origin, so that origin/<base> is current. A merge run merges it.
  fetch: (input: { cwd: string }) => Promise<void>;
  // The branches that origin has now, from git ls-remote, not from the fetched refs.
  remoteBranches: (input: { cwd: string }) => Promise<string[]>;
  // The commit of the ref, for example origin/main. Null when the ref does not exist.
  head: (input: { cwd: string; ref: string }) => Promise<string | null>;
  // Moves the branch of the worktree, checked out at HEAD, to origin/<branch> when HEAD is behind it. ahead: the commits
  // of HEAD that origin/<branch> does not have. behind: the commits of origin/<branch> that HEAD does not have. When
  // both are more than 0, the two diverged, and git changes nothing.
  fastForward: (input: { cwd: string; branch: string }) => Promise<{ ahead: number; behind: number }>;
  // The number of commits on origin/<base> that origin/<branch> does not have.
  behind: (input: { cwd: string; branch: string; base: string }) => Promise<number>;
  // True when a merge of origin/<base> into origin/<branch> has conflicts. Git makes no commit and changes no file.
  conflicts: (input: { cwd: string; branch: string; base: string }) => Promise<boolean>;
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
  // not a fast-forward.
  pushHead: (input: { cwd: string; branch: string; sha?: string }) => Promise<void>;
  // Sets the body of the PR.
  setPrBody: (input: { cwd: string; url: string; body: string }) => Promise<void>;
  // Marks a draft PR ready for review.
  markPrReady: (input: { cwd: string; url: string }) => Promise<void>;
  // The state of the PR, when it merged, and its base branch (baseRefName). mergedAt is null while the PR is
  // not merged.
  prState: (input: { cwd: string; url: string }) => Promise<PrState & { base: string }>;
  // The PRs whose head is the branch in this repo, in any state, the newest first. Empty when the branch never had a
  // PR. A branch can have more than one PR: a new PR can open from it after its first PR merged.
  branchPrs: (input: { cwd: string; branch: string }) => Promise<Array<PrState & { url: string; base: string }>>;
  // Sets the base branch of the PR.
  retargetPr: (input: { cwd: string; url: string; base: string }) => Promise<void>;
  // The head commit of the PR on GitHub (headRefOid), and the state of the PR.
  prHead: (input: { cwd: string; url: string }) => Promise<{ head: string; state: PrState["state"] }>;
  // Posts a reply on the review thread (PRRT_…), with GraphQL addPullRequestReviewThreadReply.
  replyToThread: (input: { cwd: string; threadId: string; body: string }) => Promise<void>;
  // Resolves the review thread, with GraphQL resolveReviewThread.
  resolveThread: (input: { cwd: string; threadId: string }) => Promise<void>;
};

export type PrState = { state: "OPEN" | "CLOSED"; mergedAt: null } | { state: "MERGED"; mergedAt: string };

export type OpenPr = { url: string; base: string; createdAt: string };

type GhPr = { url?: unknown; state?: unknown; mergedAt?: unknown; baseRefName?: unknown; isCrossRepository?: unknown };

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

const execFileAsync: ExecFn = promisify(execFile);
// A fetch stops after this time.
const FETCH_TIMEOUT_MS = 60_000;
// A push stops after this time. A push waits in the queue of the fetches of the runner, so a push that hangs must
// not hold the queue.
const PUSH_TIMEOUT_MS = 120_000;
// The most PRs of a branch that gh pr list gives.
const BRANCH_PRS_LIMIT = 30;
const REPLY_MUTATION =
  "mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } }";
const RESOLVE_MUTATION =
  "mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }";
// What gh pr view prints when the branch has no PR.
const NO_PR = /no pull requests found/i;

// The real GitHub. It runs git and gh without a shell, with GH_TOKEN from env.
export function createGitHub({
  env = process.env,
  exec = execFileAsync,
}: { env?: NodeJS.ProcessEnv; exec?: ExecFn } = {}): GitHubPort {
  async function run(
    file: string,
    args: string[],
    cwd: string,
    options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
  ): Promise<string> {
    try {
      return (await exec(file, args, { cwd, env, ...options })).stdout;
    } catch (err) {
      const { stderr, killed, signal } = err as { stderr?: string; killed?: boolean; signal?: string | null };
      // A command that hits its timeout gets SIGTERM and often prints nothing.
      if (options.timeout && (killed || signal === "SIGTERM")) {
        throw new Error(`${file} ${args[0]} timed out after ${options.timeout / 1000} s`);
      }
      throw new Error(`${file} ${args[0]} failed: ${stderr?.trim() || String(err)}`);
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

    async fetch({ cwd }) {
      // No password prompt: git fails at once, and does not wait.
      await run("git", ["fetch", "--quiet", "origin"], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: FETCH_TIMEOUT_MS,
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

    async behind({ cwd, branch, base }) {
      const out = await run("git", ["rev-list", "--count", `origin/${branch}..origin/${base}`], cwd);
      return Number(out.trim());
    },

    async conflicts({ cwd, branch, base }) {
      try {
        await exec("git", ["merge-tree", "--write-tree", "--quiet", `origin/${base}`, `origin/${branch}`], { cwd, env });
        return false;
      } catch (err) {
        // --quiet: exit code 1 and no output on a conflict. A bad ref also gives exit code 1, with stderr.
        const stderr = (err as { stderr?: string }).stderr?.trim();
        if ((err as { code?: unknown }).code === 1 && !stderr) return true;
        throw new Error(`git merge-tree failed: ${stderr || String(err)}`);
      }
    },

    async findOpenPr({ cwd, branch }) {
      const open = await openPr(cwd, branch);
      if (!open) return null;
      return { ...open, createdAt: openTime(open) };
    },

    async pushHead({ cwd, branch, sha = "HEAD" }) {
      // No password prompt, and a time limit, as in a fetch.
      await run("git", ["push", "origin", `${sha}:refs/heads/${branch}`], cwd, {
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        timeout: PUSH_TIMEOUT_MS,
      });
    },

    async setPrBody({ cwd, url, body }) {
      await run("gh", ["pr", "edit", url, "--body", body], cwd);
    },

    async markPrReady({ cwd, url }) {
      await run("gh", ["pr", "ready", url], cwd);
    },

    async prState({ cwd, url }) {
      const out = await run("gh", ["pr", "view", url, "--json", "state,mergedAt,baseRefName"], cwd);
      return parsePr(JSON.parse(out) as GhPr, url, "gh pr view");
    },

    async branchPrs({ cwd, branch }) {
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
