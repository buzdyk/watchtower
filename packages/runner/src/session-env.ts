// The runner keeps these for its own tools. A session never gets them.
// The Linear proxy in the runner uses LINEAR_TOKEN for the Linear read tools of a session.
export const SECRETS = ["GH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "JEV_API_TOKEN", "WATCHTOWER_TOKEN"];

// The env of a Claude Code process. The Agent SDK uses it in place of process.env, not merged.
// Claude Code keeps its login in ~/.claude, so HOME is enough for it.
export function sessionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !SECRETS.includes(key)) out[key] = value;
  }
  return out;
}
