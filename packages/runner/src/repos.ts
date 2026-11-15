import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The time limit of the read of a repo on GitHub, so that a slow network does not hold the start of the runner.
const GH_TIMEOUT_MS = 30_000;

// The GitHub repo of the runner, owner/repo in lower case: the origin of WATCHTOWER_REPO, where the runs work. The
// runner report sends it (ADR 0033). Null when the runner cannot read the origin. why: the reason of the null, for the
// startup line.
export type RunnerRepos = { target: string | null; why?: string };

// The repo of the origin of a checkout, or the reason why the runner cannot read it.
export type OriginRead = { repo: string; why?: never } | { repo: null; why: string };

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case. GitHub gives the current name: an origin
// with the name of a repo before a move or rename still works, because GitHub redirects it, and the PR URLs then have
// the new name. A reason when git cannot read the origin, the origin is not on GitHub, or gh cannot read the repo. The
// reason never has the origin URL: it can hold a token.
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
  const repo = githubRepo(`https://github.com/${name}`)?.toLowerCase();
  return repo ? { repo } : { repo: null, why: `gh repo view ${origin} gave the name ${JSON.stringify(name)}` };
}

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case, as readOrigin gives it. Null when the
// runner cannot read it.
export async function originRepo(cwd: string, exec: ExecFn = execFileAsync): Promise<string | null> {
  return (await readOrigin(cwd, exec)).repo;
}

// The repo of the runner: the origin of WATCHTOWER_REPO is target.
export async function runnerRepos({ repo }: { repo: string }, exec: ExecFn = execFileAsync): Promise<RunnerRepos> {
  const target = await readOrigin(repo, exec);
  return { target: target.repo, ...(target.why && { why: target.why }) };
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

// The PR URL with the repo name in its place. The number names the PR in the repo.
export function withPrRepo(url: string, repo: string): string {
  return url.replace(/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\//, `https://github.com/${repo}/pull/`);
}
