// The runner keeps these for its own tools. The agent of a run never gets them.
export const SECRETS = ["GH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "JEV_API_TOKEN", "WATCHTOWER_TOKEN"];
// The runner keeps these too. They are not secret, so masked() leaves their values in the text.
// The agent uses the api of its own stack, never the api of the runner. The state of make is from
// the make command that started the runner: with it, a make up of the agent starts a runner too.
const RUNNER_ONLY = ["WATCHTOWER_API_URL", "WORKTREE_RUNNER", "MAKEFLAGS", "MFLAGS", "MAKELEVEL"];

// The env of a Claude Code process. The Agent SDK uses it in place of process.env, not merged.
// Claude Code keeps its login in ~/.claude, so HOME is enough for it.
// WATCHTOWER_RUN marks the env of a run: with it, the Makefile starts no runner. A chat runs in the
// primary checkout of the runner, where the worktree check of the Makefile finds nothing.
export function sessionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { WATCHTOWER_RUN: "1" };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== "WATCHTOWER_RUN" && !SECRETS.includes(key) && !RUNNER_ONLY.includes(key)) out[key] = value;
  }
  return out;
}

// The secrets of the runner env that have a value, by name.
export function secretValues(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SECRETS) {
    const value = env[key];
    if (value) out[key] = value;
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

// Applies the mask to each string in the value, also in nested arrays and objects.
// It also masks the keys of an object. The Linear proxy does not check the arguments against a schema,
// so a key can hold a secret value.
export function maskStrings(value: unknown, mask: (text: string) => string): any {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, mask));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), maskStrings(v, mask)]));
  }
  return value;
}
