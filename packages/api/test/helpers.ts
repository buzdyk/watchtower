import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, inArray, isNotNull, type Logger } from "drizzle-orm";
import { afterAll, afterEach, inject } from "vitest";
import { createClient, type Client, type Release, type Run, type UpsertIssue } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
import { ChangeFeed, CHANGES_CHANNEL, type Listen } from "../src/changes.ts";
import type { Store } from "../src/db/index.ts";
import { checks, fields, runs, teams as teamRows, watchFields, watches } from "../src/db/schema.ts";
import { samePrOfRepo } from "../src/routes/checks.ts";
import { pgliteDb } from "./pglite.ts";

export const TOKEN = "test-token";
// The runner id of a test write from the runner of the turn. A run with no runner of its turn accepts each runner id.
export const END_RUNNER = "00000000-0000-4000-8000-0000000000ff";

// The dump of the migrated template, from the globalSetup (template.ts). One read for each test file. Each freshDb()
// loads it: a fresh database with the migrations.
let dump: Promise<Blob> | undefined;
function templateDump(): Promise<Blob> {
  dump ??= readFile(inject("templateDump")).then((bytes) => new Blob([bytes]));
  return dump;
}

// The shared store of the file: the first freshDb() of each test gets it, empty except the seed. The seed is the rows
// and the sequence values of the public tables after the migrations, read one time from the fresh store. Thus a new
// seed row in a migration needs no change here. migrations.applied is not in public and stays.
type Shared = { client: PGlite; truncate: string; seed: { table: string; rows: string }[]; sequences: { name: string; value: string }[] };
let shared: Promise<Shared> | undefined;
// True when the current test took the shared store.
let taken = false;

function sharedStore(): Promise<Shared> {
  shared ??= (async () => {
    const client = await PGlite.create({ loadDataDir: await templateDump() });
    const { rows: tables } = await client.query<{ name: string }>(
      "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    const seed: Shared["seed"] = [];
    for (const { name } of tables) {
      const { rows } = await client.query<{ rows: string | null }>(`SELECT json_agg(t)::text AS rows FROM ${name} t`);
      if (rows[0]!.rows !== null) seed.push({ table: name, rows: rows[0]!.rows });
    }
    const { rows: sequences } = await client.query<{ name: string; value: string }>(
      "SELECT format('%I.%I', schemaname, sequencename) AS name, last_value::text AS value FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL",
    );
    return { client, truncate: `TRUNCATE ${tables.map((t) => t.name).join(", ")} RESTART IDENTITY CASCADE`, seed, sequences };
  })();
  return shared;
}

// Empties the shared store to the seed, and clears the session settings of the test (SET timezone, SET DateStyle).
async function reset({ client, truncate, seed, sequences }: Shared) {
  await client.exec(truncate);
  for (const { table, rows } of seed) {
    await client.query(`INSERT INTO ${table} OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_recordset(NULL::${table}, $1)`, [rows]);
  }
  for (const { name, value } of sequences) await client.query("SELECT setval($1, $2::bigint)", [name, value]);
  await client.exec("RESET ALL");
}

const open: PGlite[] = [];
const feeds: ChangeFeed[] = [];
// The feeds first: each unlistens on its client. Then the reset of the shared store, then the fresh stores close.
afterEach(async () => {
  await Promise.all(feeds.splice(0).map((feed) => feed.close()));
  if (taken) {
    taken = false;
    await reset(await sharedStore());
  }
  await Promise.all(open.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  if (shared) await (await shared).client.close();
});

// A store on PGlite, with the migrations applied. The first call of a test gets the shared store of the file; a later
// call of the same test, or a call with isolated, gets a fresh store that closes after the test. A test that changes the
// schema or the planner statistics (a trigger, ANALYZE) takes isolated: a TRUNCATE does not undo them. The logger gets
// each query that the store sends.
export async function freshDb(logger?: Logger, { isolated = false }: { isolated?: boolean } = {}) {
  if (!isolated && !taken) {
    taken = true;
    return pgliteDb((await sharedStore()).client, logger);
  }
  const client = await PGlite.create({ loadDataDir: await templateDump() });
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
  isolated,
  teams = ["NS"],
}: {
  token?: string;
  activityRetentionDays?: number;
  eventPingMs?: number;
  logger?: Logger;
  extractionAuto?: boolean;
  runnerPackageDir?: string;
  // A fresh store, not the shared store of the file: see freshDb.
  isolated?: boolean;
  // The teams with a row of the teams table, next to WT of the migration: a token, a settings version, a bundle and a
  // runner report of a team with no row get 400.
  teams?: string[];
} = {}) {
  const db = await freshDb(logger, { isolated });
  await addTeams(db, ...teams);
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

  dbOf.set(client, db);
  return { app, db, call, client, changes, listener };
}

// Rows of the teams table, as POST /teams makes them.
export async function addTeams(db: Store, ...teams: string[]) {
  if (teams.length > 0) await db.insert(teamRows).values(teams.map((team) => ({ team, createdAt: new Date().toISOString() })));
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

// The store of the client that setup made.
const dbOf = new WeakMap<Client, Store>();

// The start of the checks that the api no longer does at the end of a release: a fixture for the tests of the check
// routes. A waiting check of the team with a PR that the release brings, or that merged before it started, becomes
// running, with one watch without an issue and one queued check run.
export async function startChecks(client: Client, release: Release): Promise<void> {
  const db = dbOf.get(client)!;
  if (release.prs.length === 0) return;
  const repo = (url: string) => /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\//.exec(url)?.[1]!.toLowerCase();
  const repos = new Set(release.prs.map((pr) => repo(pr.url)));
  const started = Date.parse(release.startedAt);
  const waiting = await db
    .select({ id: checks.id, prUrl: watches.prUrl, prMergedAt: watches.prMergedAt })
    .from(checks)
    .innerJoin(watches, eq(watches.id, checks.watchId))
    .where(and(eq(checks.status, "waiting"), isNotNull(watches.prUrl), eq(watches.team, release.team)));
  const ids = waiting
    .filter(
      ({ prUrl, prMergedAt }) =>
        release.prs.some((pr) => samePrOfRepo(pr.url, prUrl!)) || (prMergedAt !== null && Date.parse(prMergedAt) <= started && repos.has(repo(prUrl!))),
    )
    .map((c) => c.id);
  if (ids.length === 0) return;
  const at = new Date().toISOString();
  const [watch] = await db.insert(watches).values({ id: randomUUID(), issue: null, team: release.team, createdAt: at, startedBy: "watchtower" }).returning(watchFields);
  const [run] = await db
    .insert(runs)
    .values({ id: randomUUID(), watchId: watch!.id, issue: null, kind: "check", prompt: "", status: "queued", createdAt: at, updatedAt: at, statusAt: at })
    .returning(fields(runs));
  await db.update(checks).set({ status: "running", releaseId: release.id, checkRunId: run!.id }).where(and(inArray(checks.id, ids), eq(checks.status, "waiting")));
}
