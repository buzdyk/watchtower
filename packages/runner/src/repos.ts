import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubRepo } from "./ops.ts";
import { waited } from "./waited.ts";
import type { ExecFn } from "./worktree.ts";

// promisify at each call: a test that mocks node:child_process without execFile can still import this file.
const execFileAsync: ExecFn = (file, args, options) => promisify(execFile)(file, args, options);

// The time limit of the read of a repo on GitHub, so that a slow network does not hold the start of the runner.
const GH_TIMEOUT_MS = 30_000;
// The least time between two passes of the same name that read the origin of WATCHTOWER_REPO (pass of RunnerRepos).
export const TARGET_REFRESH_MS = 60_000;

// The GitHub repo of the runner: the origin of WATCHTOWER_REPO, where the runs work. The runner report sends it (ADR
// 0033). target(): the last name read, owner/repo in lower case, or null when the runner cannot read the origin. why:
// the reason of a null at startup, for the startup line. pass(name): a pass of a check over a list of watches, made at
// the start of the pass. Its read gives the target after one read of the origin (readOrigin, not the cache of
// repoInfo), so that a rename of the target while the runner runs gives the new target (WT-900). origin(cwd): the repo
// of the origin of another checkout, read as the target is read, so that the two names compare. Null when the runner
// cannot read it.
export type RunnerRepos = {
  target(): string | null;
  why?: string;
  pass(name: string): TargetPass;
  origin(cwd: string): Promise<string | null>;
};

// The read of the origin for one pass. read() reads at its first call, after the pass lists its watches, and each
// later call gives the same result. ok: the read worked. failed: the read failed. waited: a pass of the same name
// started less than TARGET_REFRESH_MS before, so no read. On failed and waited, target is the last target.
export type TargetPass = { read(): Promise<TargetRead> };
export type TargetRead = { target: string | null; read: "ok" | "failed" | "waited" };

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

// The repo of the runner: the origin of WATCHTOWER_REPO is target. A read with a new name logs one line with the old
// and the new name, also from a null target. A failed read logs its reason once, until a read works or the reason
// changes. Each pass reads on its own, so a read that started before the list of a pass does not count for it.
export async function runnerRepos(
  { repo, now = Date.now, log = console.error }: { repo: string; now?: () => number; log?: (line: string) => void },
  exec: ExecFn = execFileAsync,
): Promise<RunnerRepos> {
  const first = await readOrigin(repo, exec);
  let target = first.repo;
  let failed: string | null = null;
  // The start of the last pass of each name that can read.
  const starts = new Map<string, number>();
  // Two reads of two passes can end in another order: a read sets the target only when no later read set it.
  let started = 0;
  let applied = 0;

  async function read(): Promise<TargetRead> {
    const seq = ++started;
    const next = await readOrigin(repo, exec);
    if (next.repo === null) {
      if (failed !== next.why) log(`repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO again (${next.why}), so it keeps ${target ?? "no repo"}`);
      failed = next.why;
      return { target, read: "failed" };
    }
    failed = null;
    if (seq > applied) {
      applied = seq;
      if (next.repo !== target) log(`repo: the GitHub repo of the origin of WATCHTOWER_REPO is now ${next.repo}, not ${target ?? "unknown"}`);
      target = next.repo;
    }
    return { target, read: "ok" };
  }

  return {
    target: () => target,
    ...(first.why && { why: first.why }),
    origin: (cwd) => originRepo(cwd, exec),
    pass(name) {
      const at = now();
      const last = starts.get(name);
      if (last !== undefined && !waited(at, last, TARGET_REFRESH_MS)) return { read: async () => ({ target, read: "waited" }) };
      starts.set(name, at);
      let once: Promise<TargetRead> | undefined;
      return { read: () => (once ??= read()) };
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

// The repo of a PR by its current name (currentPrRepo), and the target of the read of the pass. stale: the read of
// the pass failed or waited, and the current name is not that target. A stale PR can be of the target after a rename,
// so the caller acts on it in a later pass (WT-900). Without a pass, no target.
export async function targetPrRepo(
  url: string,
  pass: TargetPass | undefined,
  repoInfo: (repo: string) => Promise<{ fullName: string; gitHubName: string; defaultBranch: string } | null>,
): Promise<{ current: CurrentPrRepo; target: string | null; stale: Exclude<TargetRead["read"], "ok"> | null }> {
  if (!pass) return { current: null, target: null, stale: null };
  const { target, read } = await pass.read();
  const current = await currentPrRepo(url, target, repoInfo);
  const stale = read !== "ok" && current !== null && current.repo !== target ? read : null;
  return { current, target, stale };
}

// The reason why the runner cannot tell if the repo of a stale PR (targetPrRepo) is the target in this pass.
export function staleReason(prUrl: string, stale: Exclude<TargetRead["read"], "ok">): string {
  const why = stale === "failed" ? "failed" : "waits for the end of its minute";
  return `the read of the GitHub repo of the origin of WATCHTOWER_REPO in this pass ${why}, so the runner cannot tell if ${prUrl} is in the target repo`;
}

export type CurrentPrRepo = Awaited<ReturnType<typeof currentPrRepo>>;

// The PR URL with the repo name in its place. The number names the PR in the repo.
export function withPrRepo(url: string, repo: string): string {
  return url.replace(/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\//, `https://github.com/${repo}/pull/`);
}
