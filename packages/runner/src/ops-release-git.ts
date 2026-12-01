import { access } from "node:fs/promises";
import { type Exec, type ExecResult, tail } from "./ops-exec.ts";
import { createGitReads } from "./ops-git.ts";
import { FULL_SHA, type MainLine, MAIN_LINE_FORMAT, parseMainLine } from "./ops-parse.ts";
import { FETCH_TIMEOUT_MS, opsEnv, ORIGIN_READ, RETRY_MS } from "./ops-steps.ts";
import type { OriginRead } from "./repos.ts";

// The git of the release of a project (WT-1171), in the repo of the runner of the team: the repo whose origin the
// runner reads (readOrigin of WATCHTOWER_REPO). It fetches and reads only: no merge, no push and no change to a file.
export type ReleaseGit = ReturnType<typeof createReleaseGit>;
// A fetch that did not run: the repo of the runner is not there. cause says why, with the path when it has one.
export type NotRun = { notRun: string };
// The output of a git that cannot take a ref lock: the runner can fetch the same repo in another process.
export const REF_LOCK = /cannot lock ref|\.lock': File exists|Unable to create '.*\.lock'/;
// The line between the output of the two tries of a fetch that failed on a ref lock.
export const REF_LOCK_RETRY_LINE = "The fetch failed on a ref lock. The supervisor runs it once more.";

export function createReleaseGit({
  exec,
  repo,
  env,
  origin,
  exists = (path) => access(path).then(() => true, () => false),
  retryMs = RETRY_MS,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  exec: Exec;
  // The path of the repo, read at each call: with a team token, the clone that the runner makes at its start.
  repo: () => Promise<string>;
  env: NodeJS.ProcessEnv;
  // The GitHub repo of the origin of the repo by its current name, for the URLs of mergedPrs.
  origin: (cwd: string) => Promise<OriginRead>;
  // True when the path exists.
  exists?: (path: string) => Promise<boolean>;
  // The wait before the second try of a fetch that failed on a ref lock, and the sleep of the wait.
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const options = async () => ({ cwd: await repo(), env: opsEnv(env) });

  // git fetch origin main, with the timeout of the fetch step. With no repo of the runner, git does not run, and the
  // result gives the cause. The fetch of the runner in another process can hold a ref lock, so a fetch that fails on a
  // ref lock runs once more after retryMs. The result is the second try, with the output of the two tries.
  async function fetch(): Promise<ExecResult | NotRun> {
    const at = await options().catch((err: Error) => err);
    if (at instanceof Error) return { notRun: `the supervisor cannot find the repo of the runner: ${at.message}` };
    if (!(await exists(at.cwd))) return { notRun: `the repo of the runner is not at ${at.cwd}: the runner clones it at its start, or WATCHTOWER_REPO names it` };
    const run = () => exec("git", ["fetch", "origin", "main"], { ...at, timeout: FETCH_TIMEOUT_MS });
    const first = await run();
    if (first.exitCode === 0 || !REF_LOCK.test(first.output)) return first;
    await sleep(retryMs);
    const second = await run();
    return { ...second, output: `${first.output}${REF_LOCK_RETRY_LINE}\n${second.output}` };
  }

  // The full sha of origin/main. Throws when git cannot read it.
  async function originMain(): Promise<string> {
    const sha = await createGitReads({ exec, options: await options() }).git(...ORIGIN_READ);
    if (!FULL_SHA.test(sha)) throw new Error(`git ${ORIGIN_READ.join(" ")} gave no full sha: ${tail(sha, 200)}`);
    return sha;
  }

  // The PRs and the commits with no PR of the main line from prevSha to sha (ADR 0023), oldest first, with the URLs on
  // the GitHub repo of origin by its current name.
  async function mergedPrs(prevSha: string, sha: string): Promise<MainLine> {
    const at = await options();
    const { gitHubName, why } = await origin(at.cwd);
    if (!gitHubName) throw new Error(`the supervisor cannot read the GitHub repo of the origin of the repo: ${why}`);
    const log = await createGitReads({ exec, options: at }).gitOutput(["log", "--date-order", "--reverse", MAIN_LINE_FORMAT, `${prevSha}..${sha}`], true);
    return parseMainLine(log, gitHubName);
  }

  return { fetch, originMain, mergedPrs };
}
