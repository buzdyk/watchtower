import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The time limit of the read of a repo on GitHub, so that a slow network does not hold the start of the runner.
const GH_TIMEOUT_MS = 30_000;

// The two GitHub repos of the runner (ADR 0024), owner/repo in lower case. watchtower: the origin of the cli checkout.
// Only a release of Watch Tower runs a release check. target: the origin of WATCHTOWER_REPO, where the runs work.
// Null when the runner cannot read the origin. why: the reason of each null, for the startup line.
export type RunnerRepos = { watchtower: string | null; target: string | null; why?: { watchtower?: string; target?: string } };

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

// The repos of the runner: the origin of the cli checkout is watchtower, and the origin of WATCHTOWER_REPO is target.
export async function runnerRepos({ cliCheckout, repo }: { cliCheckout: string; repo: string }, exec: ExecFn = execFileAsync): Promise<RunnerRepos> {
  const watchtower = await readOrigin(cliCheckout, exec);
  const target = await readOrigin(repo, exec);
  const why = { ...(watchtower.why && { watchtower: watchtower.why }), ...(target.why && { target: target.why }) };
  return { watchtower: watchtower.repo, target: target.repo, ...(Object.keys(why).length > 0 && { why }) };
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

// True when the runs record release checks: the target repo is the Watch Tower repo. A check of another repo waits
// for a release that never comes, so those runs get no record_check.
export function recordsChecks({ watchtower, target }: RunnerRepos): boolean {
  return watchtower !== null && watchtower === target;
}
