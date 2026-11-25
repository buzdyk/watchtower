import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ApiRequestError, type Client, readTeamToken, type Team } from "@watchtower/contract";
import { z } from "zod";
import { githubRepo } from "./ops.ts";
import type { ExecFn } from "./worktree.ts";

// The team token of WATCHTOWER_TOKEN (WT-989, docs/team-tokens.md). Only this module reads its payload. With a team
// token, the team comes from the token, the repo from the origin of the checkout of the project (WATCHTOWER_CHECKOUT),
// and the clone of the repo is in WATCHTOWER_HOME.
export const TOKEN_ENV = "WATCHTOWER_TOKEN";

// The checkout of the project that the bin watchtower started in: the top of the git checkout of its cwd. The bin sets
// it, and the runner and the supervisor inherit it.
export const CHECKOUT_ENV = "WATCHTOWER_CHECKOUT";

// The team of the payload of the team token of WATCHTOWER_TOKEN. Undefined when the token is not set, is the global
// token, or is not a team token whose payload reads.
export function tokenPayload(env: NodeJS.ProcessEnv): { team: Team } | undefined {
  const token = env[TOKEN_ENV];
  return token ? readTeamToken(token) : undefined;
}

// The GitHub repo (owner/name) of the origin of WATCHTOWER_CHECKOUT. Throws with one line when WATCHTOWER_CHECKOUT is
// not set, or its origin does not read or is not on GitHub. The line never has the origin URL: it can hold a token.
export async function checkoutRepo(env: NodeJS.ProcessEnv, exec: ExecFn = execFileAsync): Promise<string> {
  const checkout = env[CHECKOUT_ENV];
  if (!checkout) {
    throw new Error(
      `${CHECKOUT_ENV} is not set: start the runner with watchtower start in a checkout of the project, or set WATCHTOWER_REPO.`,
    );
  }
  let url: string;
  try {
    url = (await exec("git", ["remote", "get-url", "origin"], { cwd: checkout, env })).stdout;
  } catch (err) {
    throw new Error(`the checkout ${checkout} of ${CHECKOUT_ENV} has no origin that git can read (${oneLine(err)}).`);
  }
  const repo = githubRepo(url);
  if (!repo) throw new Error(`the origin of the checkout ${checkout} of ${CHECKOUT_ENV} is not a GitHub repo.`);
  return repo;
}

// The packages of the bin and the clones of the team tokens: WATCHTOWER_HOME, by default $HOME/.watchtower. Throws
// when the path is not absolute: a relative path is relative to the cwd of the process, not to a fixed directory.
export function watchtowerHome(env: NodeJS.ProcessEnv): string {
  if (env.WATCHTOWER_HOME) {
    if (!isAbsolute(env.WATCHTOWER_HOME)) throw new Error("WATCHTOWER_HOME is not an absolute path.");
    return env.WATCHTOWER_HOME;
  }
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("WATCHTOWER_HOME is not set and HOME is not an absolute path.");
  return join(env.HOME, ".watchtower");
}

// The path of the clone of the repo (owner/name) of the runner of a team token: $WATCHTOWER_HOME/repos/<name>.
export function tokenRepoPath(env: NodeJS.ProcessEnv, repo: string): string {
  const name = repo.slice(repo.indexOf("/") + 1);
  if (name === "." || name === "..") throw new Error(`the repo ${repo} of ${TOKEN_ENV} has no name for a directory.`);
  return join(watchtowerHome(env), "repos", name);
}

const execFileAsync: ExecFn = (file, args, options) => promisify(execFile)(file, args, options);

// The most time of the clone of the repo of the checkout at the start of the runner.
const CLONE_TIMEOUT_MS = 10 * 60_000;

// The credential helper of the clone, as gh auth setup-git writes it: an empty entry clears the helpers of the other
// configs, then gh gives the GH_TOKEN of the env to git. gh repo clone sets a helper only for the clone itself, so
// without it a later fetch of a private repo fails.
const CREDENTIAL_HELPER_KEY = "credential.https://github.com.helper";
const CREDENTIAL_HELPER = "!gh auth git-credential";

// The clone of the repo of WATCHTOWER_CHECKOUT, with a team token, when WATCHTOWER_REPO is not set and the path has no
// clone: gh repo clone,
// with the GH_TOKEN of the env. gh clones into a temporary directory next to the path, git config sets the credential
// helper of gh in the local config of the clone, and the rename to the path comes only after both exit 0. So a clone
// that stops partway leaves no clone at the path. Gives the line for the log, or undefined when there is nothing to do.
// Throws with one line when the clone or the config fails, and when the clone at the path has the origin of another
// repo.
export async function ensureTokenClone(env: NodeJS.ProcessEnv, exec: ExecFn = execFileAsync): Promise<string | undefined> {
  if (env.WATCHTOWER_REPO) return undefined;
  if (!tokenPayload(env)) return undefined;
  const repo = await checkoutRepo(env, exec);
  const path = tokenRepoPath(env, repo);
  if (existsSync(join(path, ".git"))) {
    await checkCloneOrigin(path, repo, env, exec);
    return undefined;
  }
  const repos = dirname(path);
  const prefix = `.${basename(path)}.clone-`;
  const temp = join(repos, `${prefix}${process.pid}`);
  const clone = `gh repo clone ${repo} ${path}`;
  let step = clone;
  try {
    mkdirSync(repos, { recursive: true });
    // The temporary directories of a clone that stopped partway.
    for (const entry of readdirSync(repos)) {
      if (entry.startsWith(prefix)) rmSync(join(repos, entry), { recursive: true, force: true });
    }
    await exec("gh", ["repo", "clone", repo, temp], { cwd: repos, env, timeout: CLONE_TIMEOUT_MS });
    step = `git config ${CREDENTIAL_HELPER_KEY} in the clone of ${repo}`;
    await exec("git", ["config", "--local", CREDENTIAL_HELPER_KEY, ""], { cwd: temp, env });
    await exec("git", ["config", "--local", "--add", CREDENTIAL_HELPER_KEY, CREDENTIAL_HELPER], { cwd: temp, env });
    step = clone;
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { recursive: true, force: true });
    throw new Error(`clone: ${step} failed: ${oneLine(err)}`);
  }
  return `clone: ${repo} in ${path}`;
}

// Throws with one line when the origin of the clone at path is not the GitHub repo (owner/name) of the checkout. The
// compare ignores the case, as GitHub does. The line never has the origin URL: it can hold a token.
async function checkCloneOrigin(path: string, repo: string, env: NodeJS.ProcessEnv, exec: ExecFn): Promise<void> {
  let origin: string | null;
  try {
    origin = githubRepo((await exec("git", ["remote", "get-url", "origin"], { cwd: path, env })).stdout);
  } catch (err) {
    throw new Error(`clone: the clone at ${path} has no origin that git can read (${oneLine(err)}), not the repo ${repo} of ${CHECKOUT_ENV}.`);
  }
  if (origin?.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(`clone: the clone at ${path} has the origin ${origin ?? "that is not on GitHub"}, not the repo ${repo} of ${CHECKOUT_ENV}.`);
  }
}

// GET /token at the start of the runner, with a team token. A 401 stops the start, and so does a team of the answer
// that is not the team of the payload. With the global token or no team token, no call.
export async function checkToken(env: NodeJS.ProcessEnv, client: Pick<Client, "token">): Promise<void> {
  const payload = tokenPayload(env);
  if (!payload) return;
  let self: { team: Team | null };
  try {
    self = await client.token.self();
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 401) throw new Error(`the api refuses ${TOKEN_ENV}.`);
    throw new Error(`GET /token failed: ${err instanceof z.ZodError ? "the answer does not parse." : oneLine(err)}`);
  }
  if (self.team !== payload.team) {
    throw new Error(`the api gives team ${self.team ?? "none"} for ${TOKEN_ENV}, not team ${payload.team} of its payload.`);
  }
}

// One line of an error. With stderr: the last line of git that starts with fatal: or error:, else the last line, but
// not the line "failed to run git: ..." that gh adds after the error of git. With no stderr: the first line of the
// message.
function oneLine(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  const stderr = (e.stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (stderr.length > 0) {
    const git = stderr.findLast((l) => l.startsWith("fatal:") || l.startsWith("error:"));
    if (git) return git;
    const lines = stderr.at(-1)!.startsWith("failed to run git:") && stderr.length > 1 ? stderr.slice(0, -1) : stderr;
    return lines.at(-1)!;
  }
  return (e.message ?? String(err)).split("\n").find((l) => l.trim()) ?? String(err);
}
