import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate as drizzleMigrate } from "drizzle-orm/better-sqlite3/migrator";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
import { migrate } from "../src/db/migrate.ts";
import * as schema from "../src/db/schema.ts";
import { issueInput, TOKEN } from "./helpers.ts";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

// A copy of the migrations folder that stops after the migration with the tag `last`.
function migrationsUpTo(last: string): string {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8"));
  const end = journal.entries.findIndex((e: { tag: string }) => e.tag === last);
  journal.entries = journal.entries.slice(0, end + 1);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

// The tags of the journal, in order.
function journalTags(folder = migrationsFolder): string[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8"));
  return journal.entries.map((e: { tag: string }) => e.tag);
}

type Extra = { tag: string; when: number; sql: string };

// Adds migrations to the end of the journal in `dir`.
function addMigrations(dir: string, extra: Extra[]): void {
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8"));
  for (const m of extra) {
    writeFileSync(join(dir, `${m.tag}.sql`), m.sql);
    journal.entries.push({ idx: journal.entries.length, version: "6", when: m.when, tag: m.tag, breakpoints: true });
  }
  writeFileSync(path, JSON.stringify(journal));
}

// A copy of the migrations folder with `extra` after the last migration.
function withMigrations(extra: Extra[]): string {
  const dir = migrationsUpTo(journalTags().at(-1)!);
  dirs.push(dir);
  addMigrations(dir, extra);
  return dir;
}

// The tables of the store, without those of SQLite and drizzle.
function tables(client: Database.Database): string[] {
  return client
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations'`)
    .pluck()
    .all() as string[];
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migrations", () => {
  // drizzle-kit generates a snapshot from the last one. Two branches that each generate a migration
  // from the same snapshot fork the chain, and the branch that merges second must generate again.
  it("have one chain of snapshots, from the first migration to the last", () => {
    const meta = join(migrationsFolder, "meta");
    const snapshots = readdirSync(meta)
      .filter((f) => f.endsWith("_snapshot.json"))
      .map((f) => ({ file: f, ...(JSON.parse(readFileSync(join(meta, f), "utf8")) as { id: string; prevId: string }) }));
    const again = "Run `pnpm --filter @watchtower/api db:generate` again after the rebase. See Migrations in README.md.";
    const byPrev = new Map<string, string>();
    for (const s of snapshots) {
      const other = byPrev.get(s.prevId);
      expect(other, `${s.file} and ${other} come from the same snapshot. ${again}`).toBeUndefined();
      byPrev.set(s.prevId, s.file);
    }
    const chain: string[] = [];
    for (let id = "00000000-0000-0000-0000-000000000000"; byPrev.has(id); ) {
      const file = byPrev.get(id)!;
      chain.push(file);
      id = snapshots.find((s) => s.file === file)!.id;
    }
    expect(chain.length, `The chain stops at ${chain.at(-1)}. ${again}`).toBe(snapshots.length);
    const tags = journalTags();
    expect(chain.length, `${chain.length} snapshots for ${tags.length} migrations. ${again}`).toBe(tags.length);
    const last = chain.at(-1)!.replace(/_snapshot\.json$/, "");
    expect(tags.at(-1)!.split("_")[0], `The last snapshot is ${chain.at(-1)}. ${again}`).toBe(last);
  });

  // The store keeps the hash of each migration that it applied, and applies each file whose hash it
  // does not have. A changed file applies again, so the files must not change after they merge.
  it("keep the SQL of each migration, as pinned in migration-hashes.json", () => {
    const pinned = JSON.parse(readFileSync(new URL("./migration-hashes.json", import.meta.url), "utf8"));
    const hashes = Object.fromEntries(
      journalTags().map((tag) => [
        tag,
        createHash("sha256").update(readFileSync(join(migrationsFolder, `${tag}.sql`))).digest("hex"),
      ]),
    );
    for (const [tag, hash] of Object.entries(hashes)) {
      expect(pinned[tag], `${tag} is not pinned. Add "${tag}": "${hash}" to test/migration-hashes.json.`).toBeDefined();
      expect(hash, `${tag}.sql changed after it was pinned. Add a new migration in its place.`).toBe(pinned[tag]);
    }
    expect(Object.keys(pinned)).toEqual(Object.keys(hashes));
    // A file with the hash of an applied file reads as applied, and does not run.
    expect(new Set(Object.values(hashes)).size, "Two migrations have the same SQL.").toBe(journalTags().length);
  });

  it("apply a migration that merged after a migration with a later `when`", () => {
    const client = new Database(":memory:");
    const dir = withMigrations([{ tag: "20990102000000_later", when: 4_100_000_000_000, sql: "CREATE TABLE later (id text);" }]);
    migrate(client, dir);
    // The other branch generated its migration first, and merged second.
    addMigrations(dir, [{ tag: "20990101000000_earlier", when: 4_000_000_000_000, sql: "CREATE TABLE earlier (id text);" }]);
    migrate(client, dir);
    expect(tables(client)).toEqual(expect.arrayContaining(["earlier", "later"]));

    // The migrator of drizzle-orm does not apply it.
    const stock = new Database(":memory:");
    const before = withMigrations([{ tag: "20990102000000_later", when: 4_100_000_000_000, sql: "CREATE TABLE later (id text);" }]);
    drizzleMigrate(drizzle({ client: stock }), { migrationsFolder: before });
    addMigrations(before, [{ tag: "20990101000000_earlier", when: 4_000_000_000_000, sql: "CREATE TABLE earlier (id text);" }]);
    drizzleMigrate(drizzle({ client: stock }), { migrationsFolder: before });
    expect(tables(stock)).not.toContain("earlier");
  });

  it("apply nothing again to a store that the migrator of drizzle-orm migrated", () => {
    const client = new Database(":memory:");
    drizzleMigrate(drizzle({ client }), { migrationsFolder });
    const rows = client.prepare(`SELECT hash, created_at FROM __drizzle_migrations`).all();
    migrate(client, migrationsFolder);
    expect(client.prepare(`SELECT hash, created_at FROM __drizzle_migrations`).all()).toEqual(rows);
    expect(rows).toHaveLength(journalTags().length);
  });

  it("apply nothing on a second run", () => {
    const client = new Database(":memory:");
    migrate(client, migrationsFolder);
    client
      .prepare(`INSERT INTO watches (id, issue, created_at) VALUES (?, ?, ?)`)
      .run("w1", "WT-1", "2026-01-01T00:00:00.000Z");
    migrate(client, migrationsFolder);
    expect(client.prepare(`SELECT count(*) AS n FROM __drizzle_migrations`).get()).toEqual({ n: journalTags().length });
    expect(client.prepare(`SELECT id FROM watches`).all()).toEqual([{ id: "w1" }]);
  });

  // Two processes that open one store at the same time: the second waits for the write lock of the
  // first, then reads the hashes that the first applied.
  it("hold the write lock while they read the applied hashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-store-"));
    dirs.push(dir);
    const path = join(dir, "store.db");
    const client = new Database(path);
    client.pragma("journal_mode = WAL");
    // A store that has its table. On a new store, CREATE TABLE takes the write lock in any mode.
    migrate(client, migrationsFolder);
    const other = new Database(path, { timeout: 0 });
    const prepare = client.prepare.bind(client);
    let locked: boolean | undefined;
    client.prepare = ((source: string) => {
      if (source.startsWith(`SELECT hash`)) {
        try {
          other.exec("BEGIN IMMEDIATE");
          other.exec("ROLLBACK");
          locked = false;
        } catch {
          locked = true;
        }
      }
      return prepare(source);
    }) as typeof client.prepare;
    migrate(client, migrationsFolder);
    other.close();
    client.close();
    expect(locked).toBe(true);
  });

  it("apply none of the pending migrations when one of them fails", () => {
    const client = new Database(":memory:");
    const dir = withMigrations([
      { tag: "20990101000000_good", when: 4_000_000_000_000, sql: "CREATE TABLE good (id text);" },
      { tag: "20990102000000_bad", when: 4_100_000_000_000, sql: "CREATE TABLE watches (id text);" },
    ]);
    expect(() => migrate(client, dir)).toThrow(/already exists/);
    expect(tables(client)).toEqual([]);
  });

  it("keep the existing runs and their indexes when they drop the run mode", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("0004_question_session_nullable");
    dirs.push(before);
    migrate(client, before);

    client
      .prepare(
        `INSERT INTO runs (id, issue, kind, mode, status, branch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("run1", "WT-1", "scoping", "interactive", "running", "wt-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    client
      .prepare(
        `INSERT INTO runs (id, issue, kind, mode, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("run2", "WT-2", null, null, "done", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z");

    const after = migrationsUpTo("0005_drop_run_mode");
    dirs.push(after);
    migrate(client, after);

    const columns = client.prepare("SELECT name FROM pragma_table_info('runs')").all() as { name: string }[];
    expect(columns.map((c) => c.name)).not.toContain("mode");
    expect(client.prepare("SELECT id, issue, kind, status, branch FROM runs ORDER BY id").all()).toEqual([
      { id: "run1", issue: "WT-1", kind: "scoping", status: "running", branch: "wt-1" },
      { id: "run2", issue: "WT-2", kind: null, status: "done", branch: null },
    ]);
    const indexes = client.prepare("SELECT name FROM pragma_index_list('runs')").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining(["runs_status_idx", "runs_active_issue_unique"]),
    );
    // The partial unique index still allows one active run per issue.
    expect(() =>
      client
        .prepare(`INSERT INTO runs (id, issue, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run("run3", "WT-1", "queued", "2026-01-03T00:00:00.000Z", "2026-01-03T00:00:00.000Z"),
    ).toThrow(/UNIQUE/);
  });

  it("give each old run a watch of its own, with the issue of the run", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("0006_issues");
    dirs.push(before);
    migrate(client, before);

    const at = "2026-01-01T00:00:00.000Z";
    client
      .prepare(
        `INSERT INTO sessions (id, issue, kind, status, created_at, updated_at, last_heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("s1", "WT-1", "scoping", "done", at, at, at);
    client
      .prepare(`INSERT INTO messages (id, session_id, text, created_at) VALUES (?, ?, ?, ?)`)
      .run("m1", "s1", "Reading the code.", at);
    client
      .prepare(
        `INSERT INTO runs (id, issue, kind, status, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("run1", "WT-1", "scoping", "done", "s1", at, at);
    client
      .prepare(`INSERT INTO runs (id, issue, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("run2", "WT-1", null, "queued", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z");

    const after = migrationsUpTo("0012_drafts");
    dirs.push(after);
    migrate(client, after);

    expect(client.prepare("SELECT id, issue, created_at FROM watches ORDER BY id").all()).toEqual([
      { id: "run1", issue: "WT-1", created_at: at },
      { id: "run2", issue: "WT-1", created_at: "2026-01-02T00:00:00.000Z" },
    ]);
    expect(client.prepare("SELECT id, watch_id, issue, kind, prompt, session_id FROM runs ORDER BY id").all()).toEqual([
      { id: "run1", watch_id: "run1", issue: "WT-1", kind: "scoping", prompt: "", session_id: "s1" },
      { id: "run2", watch_id: "run2", issue: "WT-1", kind: null, prompt: "", session_id: null },
    ]);
    // The sessions keep their messages, and a session can now have no issue.
    expect(client.prepare("SELECT id, session_id FROM messages").all()).toEqual([{ id: "m1", session_id: "s1" }]);
    client
      .prepare(
        `INSERT INTO sessions (id, issue, kind, status, created_at, updated_at, last_heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("s2", null, "scoping", "running", at, at, at);
    expect(client.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const indexes = client.prepare("SELECT name FROM pragma_index_list('runs')").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining(["runs_status_idx", "runs_watch_idx", "runs_active_issue_unique"]),
    );
    // A run needs a watch that exists.
    expect(() =>
      client
        .prepare(`INSERT INTO runs (id, watch_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run("run3", "missing", "queued", at, at),
    ).toThrow(/FOREIGN KEY/);
  });

  it("count a store with issues as synced, so its issues do not become sightings", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const migrateStore = (withIssue: boolean) => {
      const client = new Database(":memory:");
      const before = migrationsUpTo("0007_watches");
      dirs.push(before);
      migrate(client, before);
      if (withIssue) {
        client
          .prepare(
            `INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("WT-1", "WT", "Old", "Todo", "[]", "", "[]", at, at);
      }
      migrate(client, migrationsFolder);
      return client;
    };

    const synced = migrateStore(true);
    expect(synced.prepare("SELECT id, first_sync_at FROM issue_sync").all()).toEqual([{ id: 1, first_sync_at: at }]);
    expect(synced.prepare("SELECT key, sightable FROM issues").all()).toEqual([{ key: "WT-1", sightable: 0 }]);
    expect(migrateStore(false).prepare("SELECT * FROM issue_sync").all()).toEqual([]);
  });

  it("use the sync cursor as the first sync of a store with issues, so a later issue becomes a sighting", async () => {
    const client = new Database(":memory:");
    const before = migrationsUpTo("0007_watches");
    dirs.push(before);
    migrate(client, before);
    const insert = client.prepare(
      `INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at)
       VALUES (?, 'WT', 'Old', 'Todo', '[]', '', '[]', ?, ?)`,
    );
    insert.run("WT-1", "2026-01-01T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
    insert.run("WT-2", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
    migrate(client, migrationsFolder);
    expect(client.prepare("SELECT first_sync_at FROM issue_sync").all()).toEqual([
      { first_sync_at: "2026-01-02T00:00:00.000Z" },
    ]);

    // Linear created WT-3 after the last sync and before the migration.
    const app = createApp({ db: drizzle({ client, schema }), token: TOKEN });
    const api = createClient({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    await api.issues.upsert([issueInput({ key: "WT-3", updatedAt: "2026-01-02T12:00:00.000Z" })]);
    expect((await api.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-3"]);
  });

  it("keep the old watches open", () => {
    const client = new Database(":memory:");
    const before = migrationsUpTo("0010_sighting_hints");
    dirs.push(before);
    migrate(client, before);
    client
      .prepare(`INSERT INTO watches (id, issue, created_at) VALUES (?, ?, ?)`)
      .run("w1", "WT-1", "2026-01-01T00:00:00.000Z");
    migrate(client, migrationsFolder);
    expect(client.prepare("SELECT id, done_at FROM watches").all()).toEqual([{ id: "w1", done_at: null }]);
  });

  it("move each old message to the watch of its run, as an agent message", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("0012_drafts");
    dirs.push(before);
    migrate(client, before);

    const at = "2026-01-01T00:00:00.000Z";
    const addSession = client.prepare(
      `INSERT INTO sessions (id, issue, kind, status, created_at, updated_at, last_heartbeat_at)
       VALUES (?, 'WT-1', 'scoping', 'done', ?, ?, ?)`,
    );
    addSession.run("s1", at, at, at);
    addSession.run("s2", at, at, at);
    addSession.run("s3", at, at, at);
    const addWatch = client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES (?, 'WT-1', ?)`);
    addWatch.run("w1", at);
    addWatch.run("w2", at);
    const addRun = client.prepare(
      `INSERT INTO runs (id, watch_id, issue, status, session_id, created_at, updated_at)
       VALUES (?, ?, 'WT-1', 'done', ?, ?, ?)`,
    );
    addRun.run("run1", "w1", "s1", at, at);
    addRun.run("run2", "w2", "s2", at, at);
    const addMessage = client.prepare(`INSERT INTO messages (id, session_id, text, created_at) VALUES (?, ?, ?, ?)`);
    addMessage.run("m1", "s1", "Reading the code.", at);
    addMessage.run("m2", "s2", "Writing the plan.", "2026-01-02T00:00:00.000Z");
    // A session with no run is in no watch.
    addMessage.run("m3", "s3", "No run.", at);

    migrate(client, migrationsFolder);

    expect(
      client.prepare("SELECT id, watch_id, author, run_id, text, created_at FROM messages ORDER BY id").all(),
    ).toEqual([
      { id: "m1", watch_id: "w1", author: "agent", run_id: "run1", text: "Reading the code.", created_at: at },
      {
        id: "m2",
        watch_id: "w2",
        author: "agent",
        run_id: "run2",
        text: "Writing the plan.",
        created_at: "2026-01-02T00:00:00.000Z",
      },
    ]);
    expect(client.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const indexes = client.prepare("SELECT name FROM pragma_index_list('messages')").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toContain("messages_watch_idx");
  });

  it("read an old message with no subagent", async () => {
    const client = new Database(":memory:");
    const before = migrationsUpTo("20261026023535_wakeup_delivered");
    dirs.push(before);
    migrate(client, before);
    const at = "2026-01-01T00:00:00.000Z";
    client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?)`).run(at);
    client
      .prepare(`INSERT INTO runs (id, watch_id, issue, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'done', ?, ?)`)
      .run(at, at);
    client
      .prepare(`INSERT INTO messages (id, watch_id, author, run_id, text, created_at) VALUES ('m1', 'w1', 'agent', 'run1', 'Hi.', ?)`)
      .run(at);

    migrate(client, migrationsFolder);

    const app = createApp({ db: drizzle({ client, schema }), token: TOKEN });
    const api = createClient({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    expect(await api.watches.messages("w1")).toEqual([
      { id: "m1", watchId: "w1", author: "agent", runId: "run1", text: "Hi.", subagent: null, createdAt: at },
    ]);
  });

  it("merge the sessions into their runs, and point each reference to the run", async () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("0014_tool_call_ids");
    dirs.push(before);
    migrate(client, before);

    const at = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    const addWatch = client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES (?, ?, ?)`);
    addWatch.run("w1", "WT-1", at);
    addWatch.run("w2", "WT-2", at);
    // The newest watch of WT-1 gets the session that has no run.
    addWatch.run("w3", "WT-1", later);
    const addSession = client.prepare(
      `INSERT INTO sessions (id, issue, kind, status, worktree, summary, sdk_session_id, created_at, updated_at, last_heartbeat_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    addSession.run("s1", "WT-1", "implementation", "waiting", "/wt/1", "Asking", "sdk-1", at, later, later);
    addSession.run("s2", "WT-2", "scoping", "done", null, "Scoped", "sdk-2", at, at, at);
    // No run, a watch of its issue: a new run. It was running, so it ends failed.
    addSession.run("s3", "WT-1", "scoping", "running", null, null, "sdk-3", at, at, at);
    // No run, no watch: dropped.
    addSession.run("s4", "WT-9", "review", "done", null, null, null, at, at, at);
    const addRun = client.prepare(
      `INSERT INTO runs (id, watch_id, issue, kind, prompt, status, session_id, worktree, branch, created_at, updated_at, claimed_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    );
    addRun.run("run1", "w1", "WT-1", null, "running", "s1", null, "wt-1", at, at, at);
    addRun.run("run2", "w2", "WT-2", "scoping", "done", "s2", null, null, at, at, at);
    addRun.run("run3", "w2", "WT-2", "scoping", "queued", null, null, null, later, later, null);
    const addQuestion = client.prepare(
      `INSERT INTO questions (id, session_id, issue, question, options, recommendation, context, status, created_at)
       VALUES (?, ?, ?, 'Which store?', '[{"key":"a","label":"A"},{"key":"b","label":"B"}]', 'a', '', ?, ?)`,
    );
    addQuestion.run("q1", "s1", "WT-1", "open", at);
    addQuestion.run("q2", "s2", "WT-2", "answered", at);
    addQuestion.run("q3", null, "WT-1", "open", at);
    addQuestion.run("q4", "s4", "WT-9", "open", at);
    addQuestion.run("q5", "s3", "WT-1", "answered", at);
    const addMessage = client.prepare(
      `INSERT INTO messages (id, watch_id, author, run_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    addMessage.run("m1", "w1", "agent", "run1", "Reading the code.", at);
    addMessage.run("m2", "w1", "user", null, "Use SQLite.", later);
    const addWakeup = client.prepare(
      `INSERT INTO wakeups (id, session_id, reason, ref_id, created_at, acked_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    addWakeup.run("k1", "s1", "chat-reply", "m2", later, null);
    addWakeup.run("k2", "s2", "question-answered", "q2", at, at);
    addWakeup.run("k3", "s4", "review-answered", "r2", at, null);
    addWakeup.run("k4", "s3", "question-answered", "q5", at, null);
    const addReview = client.prepare(
      `INSERT INTO reviews (id, repo, pr, head_sha, reviewer_session_id, created_at) VALUES (?, 'o/r', 7, 'abc1234', ?, ?)`,
    );
    addReview.run("r1", "s2", at);
    addReview.run("r2", "s4", at);
    const addFinding = client.prepare(
      `INSERT INTO findings (id, review_id, label, severity, path, line, side, scenario, fix, created_at)
       VALUES (?, ?, 'B1', 'blocking', 'a.ts', 1, 'RIGHT', 'It breaks.', 'Fix it.', ?)`,
    );
    addFinding.run("f1", "r1", at);
    addFinding.run("f2", "r2", at);
    const addAnswer = client.prepare(
      `INSERT INTO finding_answers (id, finding_id, triage, body, author_session_id, created_at) VALUES (?, ?, 'answer', 'Intended.', ?, ?)`,
    );
    addAnswer.run("a1", "f1", "s1", at);
    addAnswer.run("a2", "f2", "s1", at);
    const addDraft = client.prepare(
      `INSERT INTO drafts (root, session_id, members, updated_at) VALUES (?, ?, '[]', ?)`,
    );
    addDraft.run("WT-1", "s1", at);
    addDraft.run("WT-9", "s4", at);
    const addDoc = client.prepare(
      `INSERT INTO draft_docs (root, ref, action, title, markdown, blocked_by, problems, turn)
       VALUES (?, ?, 'update', 'Title', '', '[]', '[]', 't1')`,
    );
    addDoc.run("WT-1", "WT-1");
    addDoc.run("WT-9", "WT-9");
    client
      .prepare(
        `INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at)
         VALUES ('e1', 'w2', 'run2', 'Retry', '', 'WT', 'unfiled', ?)`,
      )
      .run(at);
    const messagesBefore = client.prepare("SELECT id, watch_id, author, run_id, text, created_at FROM messages ORDER BY id").all();

    const logged: string[] = [];
    migrate(client, migrationsFolder, (line) => logged.push(line));

    expect(tables(client)).not.toContain("sessions");
    expect(tables(client)).not.toContain("__session_runs");
    expect(tables(client)).not.toContain("__migration_log");
    expect(
      client
        .prepare(
          `SELECT id, watch_id, issue, kind, status, worktree, branch, error, summary, sdk_session_id, last_heartbeat_at
           FROM runs ORDER BY id`,
        )
        .all(),
    ).toEqual([
      // A running run whose session waits is waiting. It takes the kind and the worktree of its session.
      { id: "run1", watch_id: "w1", issue: "WT-1", kind: "implementation", status: "waiting", worktree: "/wt/1", branch: "wt-1", error: null, summary: "Asking", sdk_session_id: "sdk-1", last_heartbeat_at: later },
      { id: "run2", watch_id: "w2", issue: "WT-2", kind: "scoping", status: "done", worktree: null, branch: null, error: null, summary: "Scoped", sdk_session_id: "sdk-2", last_heartbeat_at: at },
      { id: "run3", watch_id: "w2", issue: "WT-2", kind: "scoping", status: "queued", worktree: null, branch: null, error: null, summary: null, sdk_session_id: null, last_heartbeat_at: null },
      {
        id: "s3",
        watch_id: "w3",
        issue: "WT-1",
        kind: "scoping",
        status: "failed",
        worktree: null,
        branch: null,
        error: "The session had no run when sessions merged into runs.",
        summary: null,
        sdk_session_id: "sdk-3",
        last_heartbeat_at: at,
      },
    ]);
    // The run waits since its session waits: it takes the update time of its session.
    expect(client.prepare("SELECT id, updated_at FROM runs WHERE id IN ('run1', 'run2') ORDER BY id").all()).toEqual([
      { id: "run1", updated_at: later },
      { id: "run2", updated_at: at },
    ]);
    expect(client.prepare("SELECT id, run_id, status FROM questions ORDER BY id").all()).toEqual([
      { id: "q1", run_id: "run1", status: "open" },
      { id: "q2", run_id: "run2", status: "answered" },
      // q3 had no session, and the session of q4 was dropped. The questions_run_required migration drops
      // a question without a run.
      { id: "q5", run_id: "s3", status: "answered" },
    ]);
    expect(client.prepare("SELECT id, watch_id, author, run_id, text, created_at FROM messages ORDER BY id").all()).toEqual(messagesBefore);
    expect(client.prepare("SELECT id, run_id, reason, ref_id, acked_at FROM wakeups ORDER BY id").all()).toEqual([
      { id: "k1", run_id: "run1", reason: "chat-reply", ref_id: "m2", acked_at: null },
      { id: "k2", run_id: "run2", reason: "question-answered", ref_id: "q2", acked_at: at },
      { id: "k4", run_id: "s3", reason: "question-answered", ref_id: "q5", acked_at: null },
    ]);
    expect(client.prepare("SELECT id, reviewer_run_id FROM reviews").all()).toEqual([{ id: "r1", reviewer_run_id: "run2" }]);
    expect(client.prepare("SELECT id FROM findings").all()).toEqual([{ id: "f1" }]);
    expect(client.prepare("SELECT id, author_run_id FROM finding_answers").all()).toEqual([{ id: "a1", author_run_id: "run1" }]);
    expect(client.prepare("SELECT root, run_id FROM drafts").all()).toEqual([{ root: "WT-1", run_id: "run1" }]);
    expect(client.prepare("SELECT root, ref FROM draft_docs").all()).toEqual([{ root: "WT-1", ref: "WT-1" }]);
    expect(client.prepare("SELECT id, run_id FROM extractions").all()).toEqual([{ id: "e1", run_id: "run2" }]);
    expect(client.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(logged).toEqual([
      "migration: Session s4 (WT-9, review, done) has no run and no watch. It is dropped, with 1 wakeups, 1 reviews, 1 findings, 1 finding answers, 1 drafts and 1 draft docs. Its questions stay, without a run.",
      "migration: Question q3 (WT-1, open) has no run. It is dropped.",
      "migration: Question q4 (WT-9, open) has no run. It is dropped.",
    ]);
    // An active run blocks a second active run of its issue, and a waiting run is active.
    expect(() =>
      client
        .prepare(`INSERT INTO runs (id, watch_id, issue, status, created_at, updated_at) VALUES ('run4', 'w3', 'WT-1', 'queued', ?, ?)`)
        .run(at, at),
    ).toThrow(/UNIQUE/);

    // The API reads the same questions and wakeups under the run IDs.
    const app = createApp({ db: drizzle({ client, schema }), token: TOKEN });
    const api = createClient({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    expect((await api.questions.list({ runId: "run1" })).map((q) => q.id)).toEqual(["q1"]);
    expect((await api.wakeups.pending()).map((w) => [w.id, w.runId])).toEqual([
      ["k4", "s3"],
      ["k1", "run1"],
    ]);
    const run = await api.runs.get("run1");
    expect(run).toMatchObject({ status: "waiting", sdkSessionId: "sdk-1", lastHeartbeatAt: later });
    expect((await api.watches.messages("w1")).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("give back a chat message that the runner acked on a run with no SDK session ID", async () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("20261025162651_suggestions");
    dirs.push(before);
    migrate(client, before);

    const at = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    client
      .prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', NULL, ?), ('w2', NULL, ?), ('w3', NULL, ?)`)
      .run(at, at, at);
    const addRun = client.prepare(
      `INSERT INTO runs (id, watch_id, issue, kind, prompt, status, sdk_session_id, created_at, updated_at)
       VALUES (?, ?, NULL, 'scoping', 'Look into the logs', ?, ?, ?, ?)`,
    );
    // The run failed before its agent got a session. The runner acked the wakeup of the message.
    addRun.run("run1", "w1", "failed", null, at, at);
    // The agent of the run read the message.
    addRun.run("run2", "w2", "done", "sdk-2", at, at);
    addRun.run("run3", "w3", "failed", null, at, at);
    addRun.run("run4", "w3", "done", "sdk-4", later, later);
    const addMessage = client.prepare(
      `INSERT INTO messages (id, watch_id, author, run_id, text, created_at) VALUES (?, ?, 'user', NULL, 'And the API.', ?)`,
    );
    addMessage.run("m1", "w1", later);
    addMessage.run("m2", "w2", later);
    addMessage.run("m3", "w3", at);
    const addWakeup = client.prepare(
      `INSERT INTO wakeups (id, run_id, reason, ref_id, created_at, acked_at) VALUES (?, ?, 'chat-reply', ?, ?, ?)`,
    );
    addWakeup.run("k1", "run1", "m1", later, later);
    addWakeup.run("k2", "run2", "m2", later, later);
    addWakeup.run("k3", "run3", "m3", at, at);

    migrate(client, migrationsFolder);
    expect(client.prepare("SELECT id, delivered FROM wakeups ORDER BY id").all()).toEqual([
      { id: "k1", delivered: 0 },
      { id: "k2", delivered: 1 },
      { id: "k3", delivered: 1 },
    ]);

    const app = createApp({ db: drizzle({ client, schema }), token: TOKEN });
    const api = createClient({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    expect((await api.watches.get("w1")).messageWaits).toBe(true);
    expect((await api.watches.get("w2")).messageWaits).toBe(false);
    // A later run of w3 has a session and did not read m3. Nothing gives m3 to an agent now, so it does
    // not wait, and Mark done is allowed.
    expect((await api.watches.done("w3")).doneAt).not.toBeNull();
    // A new run gets the message when its agent gets a session.
    const next = await api.runs.create({ watchId: "w1", kind: "scoping", prompt: "Look into the logs" });
    await api.runs.update(next.id, { status: "running" });
    await api.runs.update(next.id, { sdkSessionId: "sdk-3" });
    expect(await api.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: "m1" }),
    ]);
  });

  it("open each old draft again: a scoping turn set completedAt, which now means that the publish ended", async () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("20261026065805_run_worktree_index");
    dirs.push(before);
    migrate(client, before);

    const at = "2026-01-01T00:00:00.000Z";
    client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?)`).run(at);
    client
      .prepare(
        `INSERT INTO runs (id, watch_id, issue, kind, prompt, status, sdk_session_id, created_at, updated_at)
         VALUES ('run1', 'w1', 'WT-1', 'scoping', '', 'done', 'sdk-1', ?, ?)`,
      )
      .run(at, at);
    client
      .prepare(`INSERT INTO drafts (root, run_id, members, completed_at, updated_at) VALUES ('WT-1', 'run1', ?, ?, ?)`)
      .run(JSON.stringify([{ key: "WT-1", updatedAt: at }]), at, at);

    migrate(client, migrationsFolder);
    expect(client.prepare("SELECT completed_at FROM drafts").pluck().all()).toEqual([null]);
    // A publish needs the spec of the root.
    client
      .prepare(
        `INSERT INTO draft_docs (root, ref, action, title, markdown, blocked_by, problems, turn)
         VALUES ('WT-1', 'WT-1', 'update', 'Runs', '## What', '[]', '[]', 't1')`,
      )
      .run();

    const app = createApp({ db: drizzle({ client, schema }), token: TOKEN });
    const res = await app.request("/drafts/WT-1/complete", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(202);
  });

  it("give each watch the PR of its newest run that has one, and keep only the PRs that a run opened", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("20261026084945_draft_publish");
    dirs.push(before);
    migrate(client, before);
    client
      .prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?), ('w2', 'WT-2', ?), ('w3', 'WT-3', ?), ('w4', 'WT-4', ?)`)
      .run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    const addRun = client.prepare(
      `INSERT INTO runs (id, watch_id, issue, kind, prompt, status, pr_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', 'done', ?, ?, ?)`,
    );
    const pr = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    addRun.run("run1", "w1", "WT-1", "implementation", pr(1), "2026-01-01T01:00:00.000Z", "2026-01-01T01:30:00.000Z");
    addRun.run("run2", "w1", "WT-1", "handoff", pr(2), "2026-01-01T02:00:00.000Z", "2026-01-01T02:30:00.000Z");
    // A newer run with no PR does not clear the PR of the watch.
    addRun.run("run3", "w1", "WT-1", "scoping", null, "2026-01-01T03:00:00.000Z", "2026-01-01T03:30:00.000Z");
    addRun.run("run4", "w2", "WT-2", "scoping", null, "2026-01-01T01:00:00.000Z", "2026-01-01T01:30:00.000Z");
    // A dev run opened the PR, and a handoff run copied it later: the PR opened with the dev run.
    addRun.run("run5", "w3", "WT-3", "implementation", pr(3), "2026-01-01T01:00:00.000Z", "2026-01-01T01:30:00.000Z");
    addRun.run("run6", "w3", "WT-3", "handoff", pr(3), "2026-01-01T02:00:00.000Z", "2026-01-01T02:30:00.000Z");
    // A merge run copied the PR too.
    addRun.run("run7", "w4", "WT-4", "merge", pr(4), "2026-01-01T01:00:00.000Z", "2026-01-01T01:30:00.000Z");

    migrate(client, migrationsFolder);
    expect(client.prepare("SELECT id, pr_url, pr_opened_at FROM watches ORDER BY id").all()).toEqual([
      { id: "w1", pr_url: pr(2), pr_opened_at: "2026-01-01T02:30:00.000Z" },
      { id: "w2", pr_url: null, pr_opened_at: null },
      { id: "w3", pr_url: pr(3), pr_opened_at: "2026-01-01T01:30:00.000Z" },
      { id: "w4", pr_url: pr(4), pr_opened_at: "2026-01-01T01:30:00.000Z" },
    ]);
    expect(client.prepare("SELECT id, pr_url FROM runs ORDER BY id").all()).toEqual([
      { id: "run1", pr_url: pr(1) },
      { id: "run2", pr_url: null },
      { id: "run3", pr_url: null },
      { id: "run4", pr_url: null },
      { id: "run5", pr_url: pr(3) },
      { id: "run6", pr_url: null },
      { id: "run7", pr_url: null },
    ]);
  });

  it("block a second active run of an issue that has an interrupted run", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    migrate(client, migrationsFolder);
    const at = "2026-01-01T00:00:00.000Z";
    client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?), ('w2', 'WT-1', ?)`).run(at, at);
    const addRun = client.prepare(
      `INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at)
       VALUES (?, ?, 'WT-1', 'implementation', '', ?, ?, ?)`,
    );
    addRun.run("run1", "w1", "interrupted", at, at);
    expect(() => addRun.run("run2", "w2", "running", at, at)).toThrow(/UNIQUE/);
  });

  it("keep each question that has a run, and the indexes of questions, when run_id becomes NOT NULL", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("20261026120548_issue_blockers");
    dirs.push(before);
    migrate(client, before);
    const at = "2026-01-01T00:00:00.000Z";
    client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?)`).run(at);
    client
      .prepare(`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'scoping', '', 'done', ?, ?)`)
      .run(at, at);
    const addQuestion = client.prepare(
      `INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, answer_option_key, answer_text, answered_by, answered_at, adr, tool_call_id, created_at)
       VALUES (?, 'run1', 'WT-1', ?, '[{"key":"a","label":"A"},{"key":"b","label":"B"}]', 'a', 'Why', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    addQuestion.run("q1", "Which store?", "open", null, null, null, null, null, "call-1", at);
    addQuestion.run("q2", "Which port?", "answered", "b", "Use 8100.", "agent", at, "https://github.com/buzdyk/watchtower/pull/1", null, at);
    const rowsBefore = client.prepare("SELECT * FROM questions ORDER BY id").all();
    const indexesBefore = client.prepare("SELECT name, \"unique\" FROM pragma_index_list('questions') ORDER BY name").all();

    const logged: string[] = [];
    migrate(client, migrationsFolder, (line) => logged.push(line));

    expect(client.prepare("SELECT * FROM questions ORDER BY id").all()).toEqual(rowsBefore);
    expect(client.prepare("SELECT name, \"unique\" FROM pragma_index_list('questions') ORDER BY name").all()).toEqual(indexesBefore);
    expect(indexesBefore).toEqual(
      expect.arrayContaining([
        { name: "questions_tool_call_idx", unique: 1 },
        { name: "questions_status_idx", unique: 0 },
        { name: "questions_issue_idx", unique: 0 },
        { name: "questions_run_idx", unique: 0 },
      ]),
    );
    expect(client.prepare("SELECT \"notnull\" FROM pragma_table_info('questions') WHERE name = 'run_id'").pluck().get()).toBe(1);
    expect(client.prepare("SELECT \"table\", \"from\", \"to\" FROM pragma_foreign_key_list('questions')").all()).toEqual([
      { table: "runs", from: "run_id", to: "id" },
    ]);
    expect(logged).toEqual([]);
  });

  it("drop a question without a run, then refuse one, when run_id becomes NOT NULL", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const before = migrationsUpTo("20261026120548_issue_blockers");
    dirs.push(before);
    migrate(client, before);
    const at = "2026-01-01T00:00:00.000Z";
    client.prepare(`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ?)`).run(at);
    client
      .prepare(`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'scoping', '', 'done', ?, ?)`)
      .run(at, at);
    const addQuestion = client.prepare(
      `INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, created_at)
       VALUES (?, ?, 'WT-1', 'Which store?', '[{"key":"a","label":"A"},{"key":"b","label":"B"}]', 'a', '', ?, ?)`,
    );
    addQuestion.run("q1", "run1", "open", at);
    addQuestion.run("q2", null, "answered", at);

    const logged: string[] = [];
    migrate(client, migrationsFolder, (line) => logged.push(line));

    expect(client.prepare("SELECT id, run_id FROM questions ORDER BY id").all()).toEqual([{ id: "q1", run_id: "run1" }]);
    expect(logged).toEqual(["migration: Question q2 (WT-1, answered) has no run. It is dropped."]);
    expect(tables(client)).not.toContain("__migration_log");
    expect(() => addQuestion.run("q3", null, "open", at)).toThrow(/NOT NULL constraint failed: questions.run_id/);
  });
});
