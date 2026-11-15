import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

// The promisify runs at the first call, not at the import: ops.ts imports this file, and a test can mock
// node:child_process without execFile.
const execFileAsync: ExecFn = (file, args, options) => promisify(execFile)(file, args, options);

// The time limit of the read of a repo on GitHub, so that a slow network does not hold the start of the runner.
const GH_TIMEOUT_MS = 30_000;
// The least time between two reads of the origin of WATCHTOWER_REPO (refresh of RunnerRepos).
export const TARGET_REFRESH_MS = 60_000;

// The GitHub repo of the runner: the origin of WATCHTOWER_REPO, where the runs work. The runner report sends it (ADR
// 0033). target(): the last name read, owner/repo in lower case, or null when the runner cannot read the origin. why:
// the reason of a null at startup, for the startup line. refresh(): reads the origin again (readOrigin, not the cache
// of repoInfo), after a rename of the target while the runner runs (WT-900), and gives the new target. At most one
// read each TARGET_REFRESH_MS. A failed read keeps the last target.
export type RunnerRepos = {
  target(): string | null;
  why?: string;
  refresh(): Promise<string | null>;
};

// The repo of the origin of a checkout, or the reason why the runner cannot read it. repo: owner/repo in lower case.
// gitHubName: the same name in the case that GitHub gives it.
export type OriginRead = { repo: string; gitHubName: string; why?: never } | { repo: null; gitHubName?: never; why: string };

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case, and as GitHub gives it (gitHubName).
// GitHub gives the current name: an origin with the name of a repo before a move or rename still works, because GitHub
// redirects it, and the PR URLs then have the new name. A reason when git cannot read the origin, the origin is not on
// GitHub, or gh cannot read the repo. The reason never has the origin URL: it can hold a token.
export async function readOrigin(cwd: string, exec: ExecFn = execFileAsync): Promise<OriginRead> {
  let url: string;
  try {
    url = (await exec("git", ["remote", "get-url", "origin"], { cwd, env: process.env })).stdout;
  } catch (err) {
    return { repo: null, why: `git remote get-url origin: ${errorText(err)}` };
  }
  const origin = githubRepo(url);
  if (!origin) return { repo: null, why: "the origin is not a GitHub URL" };
  let name: string;
  try {
    const view = await exec("gh", ["repo", "view", origin, "--json", "nameWithOwner", "--jq", ".nameWithOwner"], {
      cwd,
      env: process.env,
      timeout: GH_TIMEOUT_MS,
    });
    name = view.stdout.trim();
  } catch (err) {
    return { repo: null, why: `gh repo view ${origin}: ${errorText(err)}` };
  }
  const gitHubName = githubRepo(`https://github.com/${name}`);
  if (!gitHubName) return { repo: null, why: `gh repo view ${origin} gave the name ${JSON.stringify(name)}` };
  return { repo: gitHubName.toLowerCase(), gitHubName };
}

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case, as readOrigin gives it. Null when the
// runner cannot read it.
export async function originRepo(cwd: string, exec: ExecFn = execFileAsync): Promise<string | null> {
  return (await readOrigin(cwd, exec)).repo;
}

// The repo of the runner: the origin of WATCHTOWER_REPO is target. A refresh with a new name logs one line with the
// old and the new name. A failed refresh logs its reason once, until a read works or the reason changes.
export async function runnerRepos(
  { repo, now = Date.now, log = console.error }: { repo: string; now?: () => number; log?: (line: string) => void },
  exec: ExecFn = execFileAsync,
): Promise<RunnerRepos> {
  const first = await readOrigin(repo, exec);
  let target = first.repo;
  let readAt = now();
  let failed: string | null = null;
  // The refresh in progress: two callers at the same time share one read.
  let reading: Promise<string | null> | null = null;

  async function read(): Promise<string | null> {
    const next = await readOrigin(repo, exec);
    if (next.repo === null) {
      if (failed !== next.why) log(`repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO again (${next.why}), so it keeps ${target ?? "no repo"}`);
      failed = next.why;
      return target;
    }
    failed = null;
    if (next.repo !== target) log(`repo: the GitHub repo of the origin of WATCHTOWER_REPO is now ${next.repo}, not ${target ?? "unknown"}`);
    target = next.repo;
    return target;
  }

  return {
    target: () => target,
    ...(first.why && { why: first.why }),
    refresh() {
      if (reading) return reading;
      if (now() - readAt < TARGET_REFRESH_MS) return Promise.resolve(target);
      readAt = now();
      reading = read().finally(() => (reading = null));
      return reading;
    },
  };
}

// The first line of the stderr of a failed command, else the message of the error. A timeout has no stderr.
function errorText(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : err instanceof Error ? err.message : String(err);
  return text.trim().split("\n")[0]!.slice(0, 200);
}

// The owner/repo of a GitHub PR URL in lower case. Null for a URL that is not a GitHub PR.
export function prRepo(url: string): string | null {
  const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/.exec(url);
  return m ? m[1]!.toLowerCase() : null;
}

// The repo of a PR by its current name (WT-691): owner/repo in lower case, and the default branch and the name as
// GitHub gives it (gitHubName) when the runner read them. A URL with the name of the target gets the target with no
// read of GitHub. Another name gets one read (repoInfo), because the URL can have the name of the target before a move
// or a rename. A 404 of that read gives repo null: a repo that the runner cannot read is not the target. Null with no
// target, or for a URL that is not a GitHub PR: the runner takes the PR as a PR of the target. Another failed read
// throws.
export async function currentPrRepo(
  url: string,
  target: string | null | undefined,
  repoInfo: (repo: string) => Promise<{ fullName: string; gitHubName: string; defaultBranch: string } | null>,
): Promise<{ repo: string; defaultBranch?: string; gitHubName?: string } | { repo: null } | null> {
  const repo = prRepo(url);
  if (!target || !repo) return null;
  if (repo === target) return { repo };
  const info = await repoInfo(repo);
  if (!info) return { repo: null };
  return { repo: info.fullName, defaultBranch: info.defaultBranch, gitHubName: info.gitHubName };
}

// The repo of a PR by its current name (currentPrRepo), and the target that it was compared with. A current name that
// is not the target gets one refresh of the target, and a second compare with a new target: after a rename of the
// target while the runner runs, a PR of the target is not another repo. A refresh that fails or waits keeps the last
// target. Without repos, no target.
export async function targetPrRepo(
  url: string,
  repos: RunnerRepos | undefined,
  repoInfo: (repo: string) => Promise<{ fullName: string; gitHubName: string; defaultBranch: string } | null>,
): Promise<{ current: CurrentPrRepo; target: string | null }> {
  const target = repos?.target() ?? null;
  const current = await currentPrRepo(url, target, repoInfo);
  if (!repos || !current || current.repo === target) return { current, target };
  const next = await repos.refresh();
  if (next === target) return { current, target };
  return { current: await currentPrRepo(url, next, repoInfo), target: next };
}

export type CurrentPrRepo = Awaited<ReturnType<typeof currentPrRepo>>;

// The PR URL with the repo name in its place. The number names the PR in the repo.
export function withPrRepo(url: string, repo: string): string {
  return url.replace(/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\//, `https://github.com/${repo}/pull/`);
}
