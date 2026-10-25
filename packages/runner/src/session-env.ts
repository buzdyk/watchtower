// The runner keeps these for its own tools. The agent of a run never gets them.
export const SECRETS = ["GH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "JEV_API_TOKEN", "WATCHTOWER_TOKEN"];
// The runner keeps these too, but they are not secret: the text of the agent keeps their values.
// With the API URL of the runner, a make up of the agent in its worktree starts a runner against that API.
const RUNNER_ONLY = ["WATCHTOWER_API_URL"];

// The env of a Claude Code process. The Agent SDK uses it in place of process.env, not merged.
// Claude Code keeps its login in ~/.claude, so HOME is enough for it.
export function sessionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !SECRETS.includes(key) && !RUNNER_ONLY.includes(key)) out[key] = value;
  }
  return out;
}

// The agent can read a secret from a file in the repo. The text it writes leaves the runner without the secret values.
export function masked(text: string, env: NodeJS.ProcessEnv): string {
  let out = text;
  for (const key of SECRETS) {
    const value = env[key];
    if (value) out = out.replaceAll(value, "[redacted]");
  }
  return out;
}
