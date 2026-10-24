import { parseArgs } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createClient, CreateRun } from "@watchtower/contract";
import { createGitHub } from "./github.ts";
import { createLinear } from "./linear.ts";
import { createRunner } from "./runner.ts";
import { createWorktrees, repoRoot } from "./worktree.ts";

const usage = `Usage:
  cli serve [--max-runs 2]
  cli run WT-12 [--kind scoping|implementation] [--interactive | --autonomous]

Without a mode flag, the runner picks the mode from the kind:
interactive for scoping, autonomous for implementation.`;

const client = createClient({
  baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
  token: process.env.WATCHTOWER_TOKEN || undefined,
});

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: "string" },
    interactive: { type: "boolean", default: false },
    autonomous: { type: "boolean", default: false },
    "max-runs": { type: "string" },
  },
});

switch (positionals[0]) {
  case "serve":
    await serve();
    break;
  case "run": {
    if (values.interactive && values.autonomous) fail(usage);
    const input = CreateRun.safeParse({
      issue: positionals[1],
      kind: values.kind ?? null,
      mode: values.interactive ? "interactive" : values.autonomous ? "autonomous" : null,
    });
    if (!input.success) fail(usage);
    const run = await client.runs.create(input.data);
    console.log(`${run.id} ${run.status}`);
    break;
  }
  default:
    fail(usage);
}

async function serve(): Promise<void> {
  const token = process.env.LINEAR_TOKEN;
  if (!token) fail("serve needs LINEAR_TOKEN. Set it to a Linear API key.");
  const maxRuns = Number(values["max-runs"] ?? 2);
  if (!Number.isInteger(maxRuns) || maxRuns < 1) fail("--max-runs must be a whole number of 1 or more.");

  const worktrees = createWorktrees({
    repo: await repoRoot(),
    base: process.env.WATCHTOWER_BASE_REF || "origin/main",
  });
  const runner = createRunner({
    client,
    query,
    linear: createLinear(token),
    linearToken: token,
    github: createGitHub(),
    worktrees,
    prBase: process.env.WATCHTOWER_PR_BASE || "main",
    maxRuns,
  });
  const shutdown = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      shutdown.abort();
      void runner.stop();
    });
  }
  await runner.serve(shutdown.signal);
  await runner.stop();
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
