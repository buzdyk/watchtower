import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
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

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migrations", () => {
  // Drizzle runs a migration only when its `when` is later than the `when` of the last migration
  // that the store ran. A migration with an earlier `when` does not run.
  it("have a journal in which each entry is later than the entry before it", () => {
    const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"));
    const entries = journal.entries as { tag: string; when: number }[];
    for (const [i, entry] of entries.entries()) {
      if (i === 0) continue;
      const before = entries[i - 1]!;
      expect(entry.when, `${entry.tag} after ${before.tag}`).toBeGreaterThan(before.when);
    }
  });

  it("keep the existing runs and their indexes when they drop the run mode", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const db = drizzle({ client });
    const before = migrationsUpTo("0004_question_session_nullable");
    dirs.push(before);
    migrate(db, { migrationsFolder: before });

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
    migrate(db, { migrationsFolder: after });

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
    const db = drizzle({ client });
    const before = migrationsUpTo("0006_issues");
    dirs.push(before);
    migrate(db, { migrationsFolder: before });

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
    migrate(db, { migrationsFolder: after });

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
      const db = drizzle({ client });
      const before = migrationsUpTo("0007_watches");
      dirs.push(before);
      migrate(db, { migrationsFolder: before });
      if (withIssue) {
        client
          .prepare(
            `INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("WT-1", "WT", "Old", "Todo", "[]", "", "[]", at, at);
      }
      migrate(db, { migrationsFolder });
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
    migrate(drizzle({ client }), { migrationsFolder: before });
    const insert = client.prepare(
      `INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at)
       VALUES (?, 'WT', 'Old', 'Todo', '[]', '', '[]', ?, ?)`,
    );
    insert.run("WT-1", "2026-01-01T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
    insert.run("WT-2", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
    migrate(drizzle({ client }), { migrationsFolder });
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
    migrate(drizzle({ client }), { migrationsFolder: before });
    client
      .prepare(`INSERT INTO watches (id, issue, created_at) VALUES (?, ?, ?)`)
      .run("w1", "WT-1", "2026-01-01T00:00:00.000Z");
    migrate(drizzle({ client }), { migrationsFolder });
    expect(client.prepare("SELECT id, done_at FROM watches").all()).toEqual([{ id: "w1", done_at: null }]);
  });

  it("move each old message to the watch of its run, as an agent message", () => {
    const client = new Database(":memory:");
    client.pragma("foreign_keys = ON");
    const db = drizzle({ client });
    const before = migrationsUpTo("0012_drafts");
    dirs.push(before);
    migrate(db, { migrationsFolder: before });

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

    migrate(db, { migrationsFolder });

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
});
