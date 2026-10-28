import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CopyError, copySqlite, schemaTables } from "../src/db/copy-sqlite.ts";
import type { Db } from "../src/db/index.ts";
import * as schema from "../src/db/schema.ts";
import { freshDb } from "./helpers.ts";

const fixtureSchema = readFileSync(new URL("./fixtures/sqlite-schema.sql", import.meta.url), "utf8");

// One row in each table of the store, and the rows of a migration table, which the copy skips.
const seed = `
INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('h1', 1);
INSERT INTO watches (rowid, id, issue, created_at, done_at, pr_url, pr_opened_at) VALUES (1, 'w-1', 'WT-1', '2026-01-01T00:00:01.000Z', NULL, 'https://pr/1', '2026-01-01T00:00:02.000Z');
INSERT INTO runs (rowid, id, watch_id, issue, kind, prompt, status, created_at, updated_at, base_sha) VALUES (1, 'r-1', 'w-1', 'WT-1', 'dev', '', 'done', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z', 'abc');
INSERT INTO messages (rowid, id, watch_id, author, run_id, text, created_at) VALUES (9, 'm-a', 'w-1', 'user', 'r-1', 'second', '2026-01-01T00:00:02.000Z');
INSERT INTO messages (rowid, id, watch_id, author, run_id, text, created_at) VALUES (5, 'm-b', 'w-1', 'agent', 'r-1', 'first', '2026-01-01T00:00:01.000Z');
INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, created_at)
  VALUES ('q-1', 'r-1', 'WT-1', 'Which store?', '[{"key":"a","label":"SQLite"},{"key":"b","label":"Postgres ✓"}]', 'b', '', 'open', '2026-01-01T00:00:01.000Z');
INSERT INTO reviews (id, repo, pr, head_sha, reviewer_run_id, created_at) VALUES ('rv-1', 'o/r', 7, 'sha', 'r-1', '2026-01-01T00:00:01.000Z');
INSERT INTO findings (id, review_id, label, severity, path, line, side, scenario, fix, created_at) VALUES ('f-1', 'rv-1', 'B1', 'blocking', 'a.ts', 3, 'RIGHT', 's', 'x', '2026-01-01T00:00:01.000Z');
INSERT INTO finding_answers (id, finding_id, triage, body, author_run_id, created_at) VALUES ('fa-1', 'f-1', 'fix', 'done', 'r-1', '2026-01-01T00:00:01.000Z');
INSERT INTO wakeups (id, run_id, reason, ref_id, created_at, delivered) VALUES ('wk-1', 'r-1', 'answer', 'q-1', '2026-01-01T00:00:01.000Z', 0);
INSERT INTO wakeups (id, run_id, reason, ref_id, created_at, delivered) VALUES ('wk-2', 'r-1', 'answer', 'q-1', '2026-01-01T00:00:02.000Z', 1);
INSERT INTO run_stacks (run_id, project, services, reported_at) VALUES ('r-1', 'wt-1', '[{"service":"api","state":"running"}]', '2026-01-01T00:00:01.000Z');
INSERT INTO activity (id, run_id, kind, summary, at, created_at) VALUES ('a-1', 'r-1', 'tool', 'Read', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z');
INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at, sightable)
  VALUES ('WT-1', 'WT', 'One', 'Todo', '["api","db"]', '', '[]', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', 1);
INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at, sightable)
  VALUES ('WT-2', 'WT', 'Two', 'Done', '[]', '', '[]', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', 0);
INSERT INTO issue_blockers (issue, blocker, status) VALUES ('WT-1', 'WT-2', 'Done');
INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at) VALUES ('e-1', 'w-1', 'r-1', 'T', 'B', 'WT', 'open', '2026-01-01T00:00:01.000Z');
INSERT INTO extraction_hints (id, extraction_id, question, model, probabilities, answer, created_at)
  VALUES ('eh-1', 'e-1', 'extraction@v1', 'm', '{"file":0.5,"drop":0.1,"fix":0.1,"scope":0.2,"dev":0.1}', NULL, '2026-01-01T00:00:01.000Z');
INSERT INTO asks (id, watch_id, run_id, title, body, status, created_at) VALUES ('k-1', 'w-1', 'r-1', 'Merge', '', 'open', '2026-01-01T00:00:01.000Z');
INSERT INTO suggestions (id, watch_id, run_id, items, created_at) VALUES ('s-1', 'w-1', 'r-1', '[{"issue":"WT-2"}]', '2026-01-01T00:00:01.000Z');
INSERT INTO issue_sync (id, first_sync_at) VALUES (1, '2026-01-01T00:00:01.000Z');
INSERT INTO issue_sync_status (id, last_sync_at) VALUES (1, '2026-01-01T00:00:01.000Z');
INSERT INTO checkout_report (id, status, base, reported_at) VALUES (1, 'ok', 'main', '2026-01-01T00:00:01.000Z');
INSERT INTO disk_report (id, min_free, disks, held, reported_at) VALUES (1, 6000000000000, '[{"path":"/","free":1}]', 0, '2026-01-01T00:00:01.000Z');
INSERT INTO runner_report (id, reported_at) VALUES (1, '2026-01-01T00:00:01.000Z');
INSERT INTO sightings (id, issue, status, watch_id, created_at) VALUES ('si-1', 'WT-2', 'open', 'w-1', '2026-01-01T00:00:01.000Z');
INSERT INTO sighting_hints (id, sighting_id, for_updated_at, model, p_dev, answer, created_at) VALUES ('h-1', 'si-1', '2026-01-01T00:00:01.000Z', 'm', 0.25, 'dev', '2026-01-01T00:00:01.000Z');
INSERT INTO drafts (root, run_id, members, updated_at, publish_failure) VALUES ('d-1', 'r-1', '[]', '2026-01-01T00:00:01.000Z', '{"error":"x"}');
INSERT INTO draft_docs (root, ref, action, title, markdown, blocked_by, problems, turn) VALUES ('d-1', 'A', 'create', 'T', '# T', '["B"]', '[]', 'u1');
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A SQLite file with the schema of the fixture, the seed rows and `extra` SQL. The foreign keys are off, so
// `extra` can break one.
function sqliteFile(extra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-copy-"));
  dirs.push(dir);
  const path = join(dir, "watchtower.db");
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  db.exec(fixtureSchema);
  db.exec(seed);
  db.exec(extra);
  db.close();
  return path;
}

async function rows<T = Record<string, unknown>>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> {
  return ((await db.execute(query)) as unknown as { rows: T[] }).rows;
}

// The row count of each table of the store in Postgres.
async function pgCounts(db: Db): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const { name } of schemaTables()) {
    const [row] = await rows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM ${sql.identifier(name)}`);
    counts[name] = row!.n;
  }
  return counts;
}

async function expectNothingWritten(db: Db) {
  expect(Object.values(await pgCounts(db)).every((n) => n === 0)).toBe(true);
}

const quiet = () => {};

describe("copy-sqlite", () => {
  it("copies each row of each table and keeps the ids", async () => {
    const db = await freshDb();
    const counts = await copySqlite(sqliteFile(), db, quiet);

    expect(counts).toHaveLength(25);
    expect(await pgCounts(db)).toEqual(Object.fromEntries(counts.map((c) => [c.table, c.sqlite])));
    for (const c of counts) expect(c.sqlite, c.table).toBeGreaterThan(0);
    expect((await rows(db, sql`SELECT id FROM runs`)).map((r) => r.id)).toEqual(["r-1"]);
    expect(await rows(db, sql`SELECT root, ref, title FROM draft_docs`)).toEqual([{ root: "d-1", ref: "A", title: "T" }]);
    expect(await rows(db, sql`SELECT min_free::text, p_dev FROM disk_report, sighting_hints`)).toEqual([{ min_free: "6000000000000", p_dev: 0.25 }]);
  });

  it("gives seq the SQLite rowid order, and the identity goes on after the highest seq", async () => {
    const db = await freshDb();
    await copySqlite(sqliteFile(), db, quiet);

    expect(await rows(db, sql`SELECT id, seq::int FROM messages ORDER BY seq`)).toEqual([
      { id: "m-b", seq: 5 },
      { id: "m-a", seq: 9 },
    ]);
    const [next] = await rows<{ seq: number }>(
      db,
      sql`INSERT INTO messages (id, watch_id, author, text, created_at) VALUES ('m-c', 'w-1', 'user', 'third', '2026-01-01T00:00:03.000Z') RETURNING seq::int`,
    );
    expect(next!.seq).toBe(10);
  });

  it("copies a JSON column as jsonb with the same content", async () => {
    const db = await freshDb();
    await copySqlite(sqliteFile(), db, quiet);

    expect(await rows(db, sql`SELECT jsonb_typeof(options) AS type, options FROM questions`)).toEqual([
      {
        type: "array",
        options: [
          { key: "a", label: "SQLite" },
          { key: "b", label: "Postgres ✓" },
        ],
      },
    ]);
    expect(await rows(db, sql`SELECT key, labels FROM issues ORDER BY key`)).toEqual([
      { key: "WT-1", labels: ["api", "db"] },
      { key: "WT-2", labels: [] },
    ]);
    expect(await rows(db, sql`SELECT publish_failure FROM drafts`)).toEqual([{ publish_failure: { error: "x" } }]);
    expect(await rows(db, sql`SELECT services FROM run_stacks`)).toEqual([{ services: [{ service: "api", state: "running" }] }]);
  });

  it("stops on a JSON column that is not valid JSON, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`UPDATE issues SET labels = '[api' WHERE key = 'WT-2';`);

    await expect(copySqlite(path, db, quiet)).rejects.toThrow(`Table issues, row 2 (key = "WT-2"): column labels is not valid JSON.`);
    await expectNothingWritten(db);
  });

  it("copies 0 and 1 of a boolean column as false and true", async () => {
    const db = await freshDb();
    await copySqlite(sqliteFile(), db, quiet);

    expect(await rows(db, sql`SELECT id, delivered FROM wakeups ORDER BY id`)).toEqual([
      { id: "wk-1", delivered: false },
      { id: "wk-2", delivered: true },
    ]);
    expect(await rows(db, sql`SELECT key, sightable FROM issues ORDER BY key`)).toEqual([
      { key: "WT-1", sightable: true },
      { key: "WT-2", sightable: false },
    ]);
    expect(await rows(db, sql`SELECT held FROM disk_report`)).toEqual([{ held: false }]);
  });

  it("copies the rows in the -wal file next to the SQLite file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watchtower-copy-"));
    dirs.push(dir);
    const live = join(dir, "live.db");
    const writer = new DatabaseSync(live, { enableForeignKeyConstraints: false });
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    writer.exec(fixtureSchema);
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    writer.exec(seed);
    // A backup of the file and its WAL while the writer is open: the seed rows are only in the WAL.
    const path = join(dir, "watchtower.db");
    copyFileSync(live, path);
    copyFileSync(`${live}-wal`, `${path}-wal`);
    writer.close();
    const fileOnly = join(dir, "file-only.db");
    copyFileSync(path, fileOnly);
    expect(new DatabaseSync(fileOnly, { readOnly: true }).prepare("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 0 });

    const db = await freshDb();
    const counts = await copySqlite(path, db, quiet);

    expect(counts.find((c) => c.table === "messages")).toEqual({ table: "messages", sqlite: 2, postgres: 2 });
    expect((await pgCounts(db)).runs).toBe(1);
    // The read leaves the WAL in place: it does not checkpoint it into the file.
    expect(existsSync(`${path}-wal`)).toBe(true);
  });

  it("stops on a database that has rows, and writes nothing", async () => {
    const db = await freshDb();
    await db.execute(sql`INSERT INTO issue_sync (id, first_sync_at) VALUES (1, '2026-01-01T00:00:00.000Z')`);

    await expect(copySqlite(sqliteFile(), db, quiet)).rejects.toThrow("The Postgres database has rows in table issue_sync.");
    expect(await pgCounts(db)).toMatchObject({ issue_sync: 1, watches: 0, runs: 0, messages: 0 });
  });

  it("stops on a foreign key that does not hold, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`INSERT INTO messages (rowid, id, watch_id, author, text, created_at) VALUES (12, 'm-x', 'w-gone', 'user', 'lost', '2026-01-01T00:00:01.000Z');`);

    await expect(copySqlite(path, db, quiet)).rejects.toThrow(`Table messages, row 12 (id = "m-x"): a foreign key to table watches does not hold.`);
    await expectNothingWritten(db);
  });

  it("stops on a table or a column of the Postgres schema that is not in the SQLite file, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`DROP TABLE sighting_hints; ALTER TABLE runs DROP COLUMN base_sha;`);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toThrow("Table sighting_hints of the Postgres schema is not in the SQLite file.");
    await expect(error).rejects.toThrow("Column runs.base_sha of the Postgres schema is not in the SQLite file.");
    await expectNothingWritten(db);
  });

  it("stops on a table or a column of the SQLite file that is not in the Postgres schema, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`CREATE TABLE sessions (id text); ALTER TABLE watches ADD COLUMN session_id text;`);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toThrow("Table sessions of the SQLite file is not in the Postgres schema.");
    await expect(error).rejects.toThrow("Column watches.session_id of the SQLite file is not in the Postgres schema.");
    await expectNothingWritten(db);
  });

  it("does not copy the drizzle migration tables or sqlite_sequence", async () => {
    const db = await freshDb();
    // A table with AUTOINCREMENT makes sqlite_sequence, which stays after the table goes.
    const path = sqliteFile(`CREATE TABLE counter (id integer PRIMARY KEY AUTOINCREMENT); DROP TABLE counter;`);
    const tables = new DatabaseSync(path, { readOnly: true }).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables).toContainEqual({ name: "sqlite_sequence" });
    expect(tables).toContainEqual({ name: "__drizzle_migrations" });

    // checkTables stops on a SQLite table that is not in the schema, so the copy ends only when it skips them.
    await expect(copySqlite(path, db, quiet)).resolves.toHaveLength(schemaTables().length);
  });

  it("prints the row count of each table in SQLite and in Postgres", async () => {
    const db = await freshDb();
    const lines: string[] = [];
    await copySqlite(sqliteFile(), db, (line) => lines.push(line));

    expect(lines[0]).toMatch(/^table\s+sqlite\s+postgres$/);
    expect(lines).toHaveLength(1 + 25);
    expect(lines).toContainEqual(expect.stringMatching(/^messages\s+2\s+2$/));
    expect(lines).toContainEqual(expect.stringMatching(/^wakeups\s+2\s+2$/));
  });

  it("stops on a text value that holds a NUL byte, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`INSERT INTO messages (rowid, id, watch_id, author, text, created_at) VALUES (20, 'm-n', 'w-1', 'agent', 'a' || char(0) || 'b', '2026-01-01T00:00:01.000Z');`);

    await expect(copySqlite(path, db, quiet)).rejects.toThrow(`Table messages, row 20 (id = "m-n"): column text holds a NUL byte.`);
    await expectNothingWritten(db);
  });

  it("stops on a blob, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    // Without the check, the text column gets the bytes of the blob and the counts are equal.
    const path = sqliteFile(`UPDATE watches SET issue = X'414243' WHERE id = 'w-1';`);

    await expect(copySqlite(path, db, quiet)).rejects.toThrow(`Table watches, row 1 (id = "w-1"): column issue holds a blob.`);
    await expectNothingWritten(db);
  });

  it("stops on an integer that is larger than a JavaScript number, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    // Without the check, node:sqlite throws a RangeError, which is not a CopyError.
    const path = sqliteFile(`
      UPDATE activity SET duration_ms = 9223372036854775807 WHERE id = 'a-1';
      INSERT INTO messages (rowid, id, watch_id, author, text, created_at) VALUES (9007199254740993, 'm-l', 'w-1', 'user', 'late', '2026-01-01T00:00:03.000Z');
    `);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toBeInstanceOf(CopyError);
    await expect(error).rejects.toThrow("Table activity, row 1: column duration_ms holds 9223372036854775807, which is larger than a JavaScript number can hold.");
    await expect(error).rejects.toThrow("Table messages, row 9007199254740993: the rowid is larger than a JavaScript number can hold.");
    await expectNothingWritten(db);
  });

  it("stops on a JSON value that jsonb refuses, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    // Valid JSON, but jsonb does not hold \u0000.
    const path = sqliteFile(`UPDATE issues SET labels = '["a\\u0000b"]' WHERE key = 'WT-2';`);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toBeInstanceOf(CopyError);
    await expect(error).rejects.toThrow(/^Table issues, row 2 \(key = "WT-2"\): Postgres refuses the row: .*\S$/);
    await expect(error).rejects.not.toThrow(/params/);
    await expectNothingWritten(db);
  });

  it("stops on a value that the Postgres column type refuses, names the table and the row, and writes nothing", async () => {
    const db = await freshDb();
    const path = sqliteFile(`UPDATE reviews SET pr = 'seven' WHERE id = 'rv-1';`);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toBeInstanceOf(CopyError);
    await expect(error).rejects.toThrow(/^Table reviews, row 1 \(id = "rv-1"\): Postgres refuses the row: .*seven/);
    await expectNothingWritten(db);
  });

  it("reads a time with no offset as UTC, in a session that is not in UTC", async () => {
    const db = await freshDb();
    await db.execute(sql`SET timezone = 'Asia/Kolkata'`);
    const path = sqliteFile(`UPDATE watches SET pr_opened_at = '2026-01-02T03:04:05' WHERE id = 'w-1';`);

    await copySqlite(path, db, quiet);

    const iso = (column: string) => sql.raw(`to_char("${column}" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${column}"`);
    expect(await rows(db, sql`SELECT ${iso("created_at")}, ${iso("pr_opened_at")} FROM watches`)).toEqual([
      { created_at: "2026-01-01T00:00:01.000Z", pr_opened_at: "2026-01-02T03:04:05.000Z" },
    ]);
    expect(await rows(db, sql`SELECT ${iso("created_at")}, ${iso("updated_at")} FROM runs`)).toEqual([
      { created_at: "2026-01-01T00:00:01.000Z", updated_at: "2026-01-01T00:00:02.000Z" },
    ]);
    // The SET LOCAL of the copy ends with its transaction.
    expect(await rows(db, sql`SHOW timezone`)).toEqual([{ TimeZone: "Asia/Kolkata" }]);
  });

  // 'infinity' is a time to Postgres, but it has no ISO string.
  it.each(["later", "infinity", "now"])("stops on the time %j, names the table and the row, and writes nothing", async (value) => {
    const db = await freshDb();
    const path = sqliteFile(`UPDATE runs SET claimed_at = '${value}' WHERE id = 'r-1';`);

    const error = copySqlite(path, db, quiet);
    await expect(error).rejects.toBeInstanceOf(CopyError);
    await expect(error).rejects.toThrow(`Table runs, row 1 (id = "r-1"): column claimed_at is "${value}", not a time.`);
    await expectNothingWritten(db);
  });

  it("names the table when Postgres refuses a batch but no row of it", async () => {
    const db = await freshDb();
    // A trigger that refuses a statement of more than one row.
    await db.execute(
      sql.raw(`CREATE FUNCTION one_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF (SELECT count(*) FROM new_rows) > 1 THEN RAISE EXCEPTION 'more than one row'; END IF; RETURN NULL; END $$`),
    );
    await db.execute(sql.raw(`CREATE TRIGGER one_row AFTER INSERT ON wakeups REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION one_row()`));

    const error = copySqlite(sqliteFile(), db, quiet);
    await expect(error).rejects.toBeInstanceOf(CopyError);
    await expect(error).rejects.toThrow("Table wakeups: Postgres refuses the rows: more than one row");
    await expectNothingWritten(db);
  });

  it("locks each table of the schema before the check for rows", async () => {
    const db = await freshDb();
    const queries: string[] = [];
    const logged = drizzle({ client: db.$client, schema, logger: { logQuery: (query) => queries.push(query) } }) as unknown as Db;

    await copySqlite(sqliteFile(), logged, quiet);

    const lock = queries.findIndex((q) => q.startsWith("LOCK TABLE"));
    const firstCount = queries.findIndex((q) => q.includes("count(*)"));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(firstCount);
    expect(queries[lock]).toMatch(/ IN EXCLUSIVE MODE$/);
    const locked = queries[lock]!.slice("LOCK TABLE ".length, -" IN EXCLUSIVE MODE".length).split(", ").map((name) => name.replaceAll('"', ""));
    expect(locked.sort()).toEqual(schemaTables().map((t) => t.name).sort());
  });

  it("rolls back when a count in Postgres is not equal to the count in SQLite", async () => {
    const db = await freshDb();
    // A trigger that drops each insert into wakeups: Postgres ends with fewer rows than SQLite.
    await db.execute(sql.raw(`CREATE FUNCTION drop_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`));
    await db.execute(sql.raw(`CREATE TRIGGER drop_wakeups BEFORE INSERT ON wakeups FOR EACH ROW EXECUTE FUNCTION drop_row()`));
    const lines: string[] = [];

    await expect(copySqlite(sqliteFile(), db, (line) => lines.push(line))).rejects.toThrow(
      "The row counts are not equal in: wakeups. The copy rolled back.",
    );
    expect(lines).toContainEqual(expect.stringMatching(/^wakeups\s+2\s+0$/));
    await expectNothingWritten(db);
  });
});
