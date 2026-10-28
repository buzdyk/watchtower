import { parseArgs } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createClient, CreateWatch } from "@watchtower/contract";
import { createCheckout } from "./checkout.ts";
import { CONFIG_PATH, type Config, loadConfig } from "./config.ts";
import { createDisk, minFreeFromEnv } from "./disk.ts";
import { sseChanges } from "./events.ts";
import { createGitHub } from "./github.ts";
import { jevFromEnv } from "./jev.ts";
import { createLinear } from "./linear.ts";
import { createRunner, serveUntilStop } from "./runner.ts";
import { createWorktrees, repoRoot } from "./worktree.ts";

const usage = `Usage:
  cli serve [--max-runs 8]
  cli run [WT-12] [--kind scoping|implementation|handoff|merge|chat] [--prompt "text"]
  A run without an issue starts a chat.`;

const api = {
  baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
  token: process.env.WATCHTOWER_TOKEN || undefined,
};
const client = createClient(api);

// The serve loop ticks on each change of the runs or the wakeups (GET /events). The poll is the fallback,
// for a change that the stream loses.
const FALLBACK_POLL_MS = 30_000;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: "string" },
    prompt: { type: "string" },
    "max-runs": { type: "string" },
  },
});

switch (positionals[0]) {
  case "serve":
    await serve();
    break;
  case "run": {
    const input = CreateWatch.safeParse({ issue: positionals[1] ?? null, prompt: values.prompt, kind: values.kind });
    if (!input.success) fail(usage);
    const { watch, run } = await client.watches.create(input.data);
    console.log(`watch ${watch.id}, run ${run.id} ${run.status}`);
    break;
  }
  default:
    fail(usage);
}

async function serve(): Promise<void> {
  const token = process.env.LINEAR_TOKEN;
  if (!token) fail("serve needs LINEAR_TOKEN. Set it to a Linear API key.");
  const maxRuns = Number(values["max-runs"] ?? 8);
  if (!Number.isInteger(maxRuns) || maxRuns < 1) fail("--max-runs must be a whole number of 1 or more.");
  let minFree: number;
  try {
    minFree = minFreeFromEnv(process.env);
  } catch (err) {
    fail((err as Error).message);
  }

  let config: Config;
  try {
    const loaded = await loadConfig(CONFIG_PATH);
    config = loaded.config;
    console.error(`merge_main: ${config.mergeMain} (${loaded.read ? CONFIG_PATH : `default: ${CONFIG_PATH} does not exist`})`);
  } catch (err) {
    fail((err as Error).message);
  }

  const repo = await repoRoot();
  const prBase = process.env.WATCHTOWER_PR_BASE || "main";
  const worktrees = createWorktrees({
    repo,
    base: process.env.WATCHTOWER_BASE_REF || "origin/main",
  });
  const runner = createRunner({
    client,
    query,
    linear: createLinear(token),
    linearToken: token,
    github: createGitHub(),
    worktrees,
    prBase,
    checkout: createCheckout({ repo, base: prBase }),
    disk: createDisk({ minFree }),
    maxRuns,
    mergeMain: config.mergeMain,
    jev: jevFromEnv(process.env),
    changes: sseChanges(api),
    pollMs: FALLBACK_POLL_MS,
  });
  const shutdown = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      shutdown.abort();
      void runner.stop();
    });
  }
  // A runner that lost the lease exits 1. A clean stop releases the lease after stop() ends.
  if ((await serveUntilStop(runner, shutdown.signal)) !== 0) process.exit(1);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
