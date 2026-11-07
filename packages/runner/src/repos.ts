import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The time limit of the read of a repo on GitHub, so that a slow network does not hold the start of the runner.
const GH_TIMEOUT_MS = 30_000;

// The two GitHub repos of the runner (ADR 0024), owner/repo in lower case. watchtower: the origin of the cli checkout.
// Only a release of Watch Tower runs a release check. target: the origin of WATCHTOWER_REPO, where the runs work.
// Null when the runner cannot read the origin.
export type RunnerRepos = { watchtower: string | null; target: string | null };

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case. GitHub gives the current name: an origin
// with the name of a repo before a move or rename still works, because GitHub redirects it, and the PR URLs then have
// the new name. Null when git cannot read the origin, the origin is not on GitHub, or gh cannot read the repo.
export async function originRepo(cwd: string, exec: ExecFn = execFileAsync): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd, env: process.env });
    const origin = githubRepo(stdout);
    if (!origin) return null;
    const view = await exec("gh", ["repo", "view", origin, "--json", "nameWithOwner", "--jq", ".nameWithOwner"], {
      cwd,
      env: process.env,
      timeout: GH_TIMEOUT_MS,
    });
    return githubRepo(`https://github.com/${view.stdout.trim()}`)?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

// The repos of the runner: the origin of the cli checkout is watchtower, and the origin of WATCHTOWER_REPO is target.
export async function runnerRepos({ cliCheckout, repo }: { cliCheckout: string; repo: string }, exec: ExecFn = execFileAsync): Promise<RunnerRepos> {
  return { watchtower: await originRepo(cliCheckout, exec), target: await originRepo(repo, exec) };
}

// The owner/repo of a GitHub PR URL in lower case. Null for a URL that is not a GitHub PR.
export function prRepo(url: string): string | null {
  const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/.exec(url);
  return m ? m[1]!.toLowerCase() : null;
}

// True when the runs record release checks: the target repo is the Watch Tower repo. A check of another repo waits
// for a release that never comes, so those runs get no record_check.
export function recordsChecks({ watchtower, target }: RunnerRepos): boolean {
  return watchtower !== null && watchtower === target;
}
