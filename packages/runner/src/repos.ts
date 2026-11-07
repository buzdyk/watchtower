import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The two GitHub repos of the runner (ADR 0024), owner/repo in lower case. watchtower: the origin of the cli checkout.
// Only a release of Watch Tower runs a release check. target: the origin of WATCHTOWER_REPO, where the runs work.
// Null when the runner cannot read the origin.
export type RunnerRepos = { watchtower: string | null; target: string | null };

// The GitHub owner/repo of the origin of the checkout at cwd, in lower case. Null when git cannot read the origin, or
// the origin is not on GitHub.
export async function originRepo(cwd: string, exec: ExecFn = execFileAsync): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd, env: process.env });
    return githubRepo(stdout)?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

// The repos of the runner: the origin of the cli checkout is watchtower, and the origin of WATCHTOWER_REPO is target.
export async function runnerRepos(cliCheckout: string, repo: string, exec: ExecFn = execFileAsync): Promise<RunnerRepos> {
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
