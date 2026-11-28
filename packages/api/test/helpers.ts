import { PGlite } from "@electric-sql/pglite";
import { eq, type Logger } from "drizzle-orm";
import { afterEach, beforeAll } from "vitest";
import { createClient, type Client, type Run, type UpsertIssue } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
import { ChangeFeed, CHANGES_CHANNEL, type Listen } from "../src/changes.ts";
import { migrationsFolder, type Store } from "../src/db/index.ts";
import { runs } from "../src/db/schema.ts";
import { migrate } from "../src/db/migrate.ts";
import { pgliteDb } from "./pglite.ts";

export const TOKEN = "test-token";
// The runner id of a test write from the runner of the turn. A run with no runner of its turn accepts each runner id.
export const END_RUNNER = "00000000-0000-4000-8000-0000000000ff";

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
const feeds: ChangeFeed[] = [];
// The feeds first: each unlistens on its client.
afterEach(async () => {
  await Promise.all(feeds.splice(0).map((feed) => feed.close()));
  await Promise.all(open.splice(0).map((client) => client.close()));
});

// A fresh store on PGlite, with the migrations applied. It closes after the test. The logger gets each query
// that the store sends.
export async function freshDb(logger?: Logger) {
  const client = (await (await migrated()).clone()) as PGlite;
  open.push(client);
  return pgliteDb(client, logger);
}

// A Listen on PGlite. drop() ends each open connection as a drop of the server would. fail: the next connects
// that throw.
export function pgliteListen(client: PGlite) {
  const drops = new Set<(err: Error) => void>();
  const state = { connects: 0, fail: 0 };
  const listen: Listen = async ({ notify, drop }) => {
    state.connects++;
    if (state.fail > 0) {
      state.fail--;
      throw new Error("connection refused");
    }
    const unlisten = await client.listen(CHANGES_CHANNEL, notify);
    const dropped = (err: Error) => {
      drops.delete(dropped);
      void unlisten().then(() => drop(err));
    };
    drops.add(dropped);
    return {
      close: async () => {
        drops.delete(dropped);
        await unlisten();
      },
    };
  };
  const drop = () => {
    for (const dropped of [...drops]) dropped(new Error("terminating connection"));
  };
  return { listen, drop, state };
}

export async function setup({
  token = TOKEN,
  activityRetentionDays,
  eventPingMs,
  logger,
  extractionAuto,
  // A directory that does not exist: the tests do not read the packages of the checkout.
  runnerPackageDir = "/nonexistent/runner-package",
}: {
  token?: string;
  activityRetentionDays?: number;
  eventPingMs?: number;
  logger?: Logger;
  extractionAuto?: boolean;
  runnerPackageDir?: string;
} = {}) {
  const db = await freshDb(logger);
  const listener = pgliteListen(db.$client);
  const changes = new ChangeFeed(listener.listen, { retryMs: 10, log: () => {} });
  feeds.push(changes);
  await changes.start();
  const app = createApp({ db, changes, token, activityRetentionDays, eventPingMs, extractionAuto, runnerPackageDir });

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

  return { app, db, call, client, changes, listener };
}

// The team of the prefix of the key: the team of a watch on an issue with no row in a test (WT-1076).
export const prefixTeam = (issue: string) => issue.slice(0, issue.indexOf("-"));

// A run whose agent started: running, with a heartbeat. An issue has one active run at a time, so two
// active runs need two issues. Null: a chat run (ADR 0038).
export async function agentRun(client: Client, issue: string | null = "WT-1"): Promise<Run> {
  const { run } = issue ? await client.watches.create({ issue }, { team: prefixTeam(issue) }) : await client.chats.start({ prompt: "Look into the logs" });
  await client.runs.update(run.id, { status: "running" });
  return client.runs.heartbeat(run.id);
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

// Makes the run a handoff run: only a handoff run opens and closes a review round. Writes the kind of the run to the
// store.
export async function asHandoff<T extends { id: string }>(db: Store, run: T): Promise<T> {
  await db.update(runs).set({ kind: "handoff" }).where(eq(runs.id, run.id));
  return run;
}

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
export const startRun = async (client: Client, issue: string) => (await client.watches.create({ issue }, { team: prefixTeam(issue) })).run;

// The createdAt is the updatedAt when the test does not give it.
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
  createdAt: over.updatedAt ?? "2026-10-01T00:00:00.000Z",
  ...over,
});

// Syncs the issue in Todo: a dev run through POST /runs or POST /watches needs the issue in DEV_STATUSES.
export const syncTodo = async (client: Client, issue = "WT-1") => {
  await client.issues.upsert([issueInput({ key: issue, status: "Todo" })]);
};
