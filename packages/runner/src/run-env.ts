import type { RunKind } from "@watchtower/contract";
import { RUN_ID_ENV } from "./processes.ts";

// The runner keeps these for its own tools. The agent of a run never gets them.
export const SECRETS = ["GH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "JEV_API_TOKEN", "WATCHTOWER_TOKEN"];
// The runner keeps these too. They are not secret, so masked() leaves their values in the text.
// The agent uses the api of its own stack, never the api of the runner. The state of make is from the
// make command that started the runner: with it, a make up of the agent starts a runner too, or stops
// the runner of the checkout. The Makefile removes the same names (MAKE_STATE). This list covers a
// runner that did not start through make.
export const MAKE_STATE = [
  "MAKEFLAGS",
  "MFLAGS",
  "MAKELEVEL",
  "MAKEOVERRIDES",
  "MAKE_TERMOUT",
  "MAKE_TERMERR",
  "WORKTREE",
  "WORKTREE_RUNNER",
  "DATA",
  "ENV_FILE",
  "PRIMARY_ENV_FILE",
];
// The marker of a run (RUN_ID_ENV) is of the run, not of the runner: a runner env that has one does not pass it on.
const RUNNER_ONLY = ["WATCHTOWER_API_URL", RUN_ID_ENV, ...MAKE_STATE];

// The secrets that the session of a run of the kind gets (ADR 0012). gh and git use GH_TOKEN: a handoff
// run and an answer run (ADR 0025) fetch origin and read their PR and its threads. A chat has no Bash, so it
// gets no GH_TOKEN (ADR 0019). A merge run gets no token (ADR 0013). The linear server of .mcp.json sends
// LINEAR_TOKEN in a header (ADR 0011). masked() masks them.
const SESSION_SECRETS: Partial<Record<RunKind, string[]>> = {
  handoff: ["GH_TOKEN"],
  answer: ["GH_TOKEN"],
  chat: ["LINEAR_TOKEN"],
};

// The env of a Claude Code process. The Agent SDK uses it in place of process.env, not merged.
// Claude Code keeps its login in ~/.claude, so HOME is enough for it.
// WATCHTOWER_RUN marks the env of a run: with it, the Makefile starts no runner. A chat runs in the
// primary checkout of the runner, where the worktree check of the Makefile finds nothing.
// CLAUDE_CODE_DISABLE_BACKGROUND_TASKS keeps each Agent and Bash call in the foreground. The runner
// gives a string prompt, so the CLI kills the background tasks when the main turn ends: after about
// 10 minutes it cancels the tool calls of a background subagent, and the agent reads that as a no.
// VITEST_MAX_WORKERS caps each vitest of the run at 2 workers, also a targeted `vitest run <file>`.
// Many runs test at the same time on one host (docs/ci.md).
const RUN_ENV: Record<string, string> = {
  WATCHTOWER_RUN: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  VITEST_MAX_WORKERS: "2",
};

// kind: the kind of the run. Null: a run from before the kind was stored, with no secret.
// runId: the run of the session. The env gets its marker (RUN_ID_ENV), and each process of the agent inherits
// it, so the stop of the run and the end of each turn find and kill them (ProcessPort).
export function sessionEnv(env: NodeJS.ProcessEnv, kind: RunKind | null, runId?: string): Record<string, string> {
  const given = (kind && SESSION_SECRETS[kind]) ?? [];
  const out: Record<string, string> = { ...RUN_ENV, ...(runId ? { [RUN_ID_ENV]: runId } : {}) };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || Object.hasOwn(RUN_ENV, key) || RUNNER_ONLY.includes(key)) continue;
    if (!SECRETS.includes(key) || given.includes(key)) out[key] = value;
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

// The env without the secrets of the runner. make worktree and make down of the target repo get it: they need no token
// (docs/target-repo.md).
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of SECRETS) delete out[key];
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
// It also masks the keys of an object: when no schema sets the keys, a key can hold a secret value.
export function maskStrings(value: unknown, mask: (text: string) => string): any {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, mask));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), maskStrings(v, mask)]));
  }
  return value;
}
