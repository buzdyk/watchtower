import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ApiRequestError, type Client, readTeamToken, type Team } from "@watchtower/contract";
import type { ExecFn } from "./worktree.ts";

// The team token of WATCHTOWER_TOKEN (WT-989, docs/team-tokens.md). Only this module reads its payload. With a team
// token, the runner, the supervisor and the bin need no other Watch Tower key than WATCHTOWER_API_URL: the team and the
// repo come from the token, and the clone of the repo is in WATCHTOWER_HOME (WT-990).
export const TOKEN_ENV = "WATCHTOWER_TOKEN";

// The team and the repo (owner/name) of the payload of the team token of WATCHTOWER_TOKEN. Undefined when the token is
// not set, is the global token, or is not a team token whose payload reads.
export function tokenPayload(env: NodeJS.ProcessEnv): { team: Team; repo: string } | undefined {
  const token = env[TOKEN_ENV];
  return token ? readTeamToken(token) : undefined;
}

// The packages of the bin and the clones of the team tokens: WATCHTOWER_HOME, by default $HOME/.watchtower.
export function watchtowerHome(env: NodeJS.ProcessEnv): string {
  return env.WATCHTOWER_HOME || join(env.HOME ?? "", ".watchtower");
}

// The path of the clone of the repo of a team token: $WATCHTOWER_HOME/repos/<name of the repo>.
export function tokenRepoPath(env: NodeJS.ProcessEnv, repo: string): string {
  const name = repo.slice(repo.indexOf("/") + 1);
  if (name === "." || name === "..") throw new Error(`the repo ${repo} of ${TOKEN_ENV} has no name for a directory.`);
  return join(watchtowerHome(env), "repos", name);
}

const execFileAsync: ExecFn = (file, args, options) => promisify(execFile)(file, args, options);

// The most time of the clone of the repo of the token at the start of the runner.
const CLONE_TIMEOUT_MS = 10 * 60_000;

// The clone of the repo of the team token when WATCHTOWER_REPO is not set and the path has no clone: gh repo clone,
// with the GH_TOKEN of the env. Gives the line for the log, or undefined when there is nothing to do. Throws with one
// line when the clone fails.
export async function ensureTokenClone(env: NodeJS.ProcessEnv, exec: ExecFn = execFileAsync): Promise<string | undefined> {
  if (env.WATCHTOWER_REPO) return undefined;
  const payload = tokenPayload(env);
  if (!payload) return undefined;
  const path = tokenRepoPath(env, payload.repo);
  if (existsSync(join(path, ".git"))) return undefined;
  try {
    mkdirSync(join(watchtowerHome(env), "repos"), { recursive: true });
    await exec("gh", ["repo", "clone", payload.repo, path], { cwd: watchtowerHome(env), env, timeout: CLONE_TIMEOUT_MS });
  } catch (err) {
    throw new Error(`clone: gh repo clone ${payload.repo} ${path} failed: ${oneLine(err)}`);
  }
  return `clone: ${payload.repo} in ${path}`;
}

// GET /token at the start of the runner, with a team token. A 401 stops the start, and so do a team or a repo of the
// answer that are not the ones of the payload. With the global token or no team token, no call.
export async function checkToken(env: NodeJS.ProcessEnv, client: Pick<Client, "token">): Promise<void> {
  const payload = tokenPayload(env);
  if (!payload) return;
  let self: { team: Team | null; repo: string | null };
  try {
    self = await client.token.self();
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 401) throw new Error(`the api refuses ${TOKEN_ENV}.`);
    throw new Error(`GET /token failed: ${oneLine(err)}`);
  }
  if (self.team !== payload.team || self.repo?.toLowerCase() !== payload.repo.toLowerCase()) {
    throw new Error(
      `the api gives team ${self.team ?? "none"} and repo ${self.repo ?? "none"} for ${TOKEN_ENV}, not team ${payload.team} and repo ${payload.repo} of its payload.`,
    );
  }
}

function oneLine(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  const text = (e.stderr?.trim() || e.message || String(err)).split("\n").filter(Boolean);
  return text.at(-1) ?? String(err);
}
