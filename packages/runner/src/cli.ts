import { parseArgs } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createClient, SessionKind } from "@watchtower/contract";
import { createRunner } from "./runner.ts";

const usage = `Usage:
  cli serve
  cli start --issue WT-12 --kind scoping --prompt "..." [--cwd path]`;

const token = process.env.WATCHTOWER_TOKEN;
if (!token) fail("WATCHTOWER_TOKEN is required.");

const client = createClient({
  baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
  token,
});
const runner = createRunner({ client, query });
const shutdown = new AbortController();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown.abort();
    void runner.stop();
  });
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    issue: { type: "string" },
    kind: { type: "string" },
    prompt: { type: "string" },
    cwd: { type: "string" },
  },
});

switch (positionals[0]) {
  case "serve":
    await runner.serve(shutdown.signal);
    await runner.stop();
    break;
  case "start": {
    const kind = SessionKind.safeParse(values.kind);
    if (!values.issue || !values.prompt || !kind.success) fail(usage);
    const outcome = await runner.startSession({
      issue: values.issue,
      kind: kind.data,
      prompt: values.prompt,
      cwd: values.cwd ?? process.cwd(),
    });
    console.log(outcome);
    break;
  }
  default:
    fail(usage);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
