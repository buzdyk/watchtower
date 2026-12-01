import { access } from "node:fs/promises";
import { type Exec, type ExecResult, tail } from "./ops-exec.ts";
import { createGitReads } from "./ops-git.ts";
import { FULL_SHA, type MainLine, MAIN_LINE_FORMAT, parseMainLine } from "./ops-parse.ts";
import { FETCH_TIMEOUT_MS, opsEnv, ORIGIN_READ } from "./ops-steps.ts";
import type { OriginRead } from "./repos.ts";

// The git of the release of a project (WT-1171), in the repo of the runner of the team: the repo whose origin the
// runner reads (readOrigin of WATCHTOWER_REPO). It fetches and reads only: no merge, no push and no change to a file.
export type ReleaseGit = ReturnType<typeof createReleaseGit>;
// A fetch that did not run: the repo of the runner is not there. cause says why, with the path when it has one.
export type NotRun = { notRun: string };

export function createReleaseGit({
  exec,
  repo,
  env,
  origin,
  exists = (path) => access(path).then(() => true, () => false),
}: {
  exec: Exec;
  // The path of the repo, read at each call: with a team token, the clone that the runner makes at its start.
  repo: () => Promise<string>;
  env: NodeJS.ProcessEnv;
  // The GitHub repo of the origin of the repo by its current name, for the URLs of mergedPrs.
  origin: (cwd: string) => Promise<OriginRead>;
  // True when the path exists.
  exists?: (path: string) => Promise<boolean>;
}) {
  const options = async () => ({ cwd: await repo(), env: opsEnv(env) });

  // git fetch origin main, with the timeout of the fetch step. With no repo of the runner, git does not run, and the
  // result gives the cause.
  async function fetch(): Promise<ExecResult | NotRun> {
    const at = await options().catch((err: Error) => err);
    if (at instanceof Error) return { notRun: `the supervisor cannot find the repo of the runner: ${at.message}` };
    if (!(await exists(at.cwd))) return { notRun: `the repo of the runner is not at ${at.cwd}: the runner clones it at its start, or WATCHTOWER_REPO names it` };
    return exec("git", ["fetch", "origin", "main"], { ...at, timeout: FETCH_TIMEOUT_MS });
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
