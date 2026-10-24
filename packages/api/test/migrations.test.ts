import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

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

    migrate(db, { migrationsFolder });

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
});
