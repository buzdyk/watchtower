import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll } from "vitest";
import { createClient, type Client, type Run, type UpsertIssue, type Watch } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
import { migrationsFolder } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import * as schema from "../src/db/schema.ts";
import { pgliteDb } from "./pglite.ts";

export const TOKEN = "test-token";

// One migrated database for each test file. Each setup() gets a clone of it: a fresh database, faster than
// a new one with the migrations.
let template: Promise<PGlite> | undefined;
function migrated(): Promise<PGlite> {
  template ??= (async () => {
    const client = new PGlite();
    await migrate(pgliteDb(client), migrationsFolder, () => {});
    return client;
  })();
  return template;
}

// The template build takes about 5 s on CI. It runs here, with its own timeout, and not in the first test of
// the file.
beforeAll(async () => {
  await migrated();
}, 60_000);

const open: PGlite[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

// A fresh store on PGlite, with the migrations applied. It closes after the test.
export async function freshDb() {
  const client = (await (await migrated()).clone()) as PGlite;
  open.push(client);
  return pgliteDb(client);
}

export async function setup({ token = TOKEN, activityRetentionDays }: { token?: string; activityRetentionDays?: number } = {}) {
  const db = await freshDb();
  const app = createApp({ db, token, activityRetentionDays });

  async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
    const headers: Record<string, string> = {};
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as any };
  }

  const client = createClient({
    baseUrl: "http://watchtower.test",
    token,
    fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
  });

  return { app, db, call, client };
}

// A run whose agent started: running, with a heartbeat. An issue has one active run at a time, so two
// active runs need two issues. Null: a run in a watch without an issue.
export async function agentRun(client: Client, issue: string | null = "WT-1"): Promise<Run> {
  const { run } = await client.watches.create(issue ? { issue } : { prompt: "Look into the logs" });
  await client.runs.update(run.id, { status: "running" });
  return client.runs.heartbeat(run.id);
}

// An open watch without an issue from before chats (ADR 0011): its first run is a scoping run, so it is
// not a chat. The store keeps such watches as they are.
export async function scopingWatchWithoutIssue(client: Client, db: Awaited<ReturnType<typeof freshDb>>, prompt = "Look into the logs") {
  const at = new Date().toISOString();
  const watchId = randomUUID();
  await db.insert(schema.watches).values({ id: watchId, issue: null, createdAt: at });
  const runId = randomUUID();
  await db
    .insert(schema.runs)
    .values({ id: runId, watchId, issue: null, kind: "scoping", prompt, status: "queued", createdAt: at, updatedAt: at });
  const watch: Watch = { id: watchId, issue: null, createdAt: at, doneAt: null, prUrl: null, prOpenedAt: null };
  return { watch, run: await client.runs.get(runId) };
}

export const questionInput = (runId: string) => ({
  runId,
  question: "Which store?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  recommendation: "a",
});

export const decisionInput = (runId: string) => ({
  runId,
  question: "Which store?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  pick: "a",
  reason: "The store is small.",
});

export const reviewInput = (reviewerRunId: string) => ({
  repo: "buzdyk/rental-ledger",
  pr: 7,
  headSha: "abc1234",
  reviewerRunId,
});

export const findingInput = (label: string) => ({
  label,
  severity: label.startsWith("B") ? "blocking" : "non-blocking",
  path: "src/app.ts",
  line: 10,
  scenario: "It breaks.",
  fix: "Fix it.",
});

export const answerInput = (authorRunId: string) => ({
  triage: "answer",
  body: "This is intended.",
  authorRunId,
});

// Starts a watch on the issue and returns its first run.
export const startRun = async (client: Client, issue: string) => (await client.watches.create({ issue })).run;

export const issueInput = (over: Partial<UpsertIssue> = {}): UpsertIssue => ({
  key: "WT-1",
  team: "WT",
  title: "Sync the issues",
  status: "Todo",
  parent: null,
  labels: [],
  description: "Keep a copy.",
  prs: [],
  closedAt: null,
  updatedAt: "2026-10-01T00:00:00.000Z",
  ...over,
});
