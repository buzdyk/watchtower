import { PGlite } from "@electric-sql/pglite";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { migrate as drizzleMigrate } from "drizzle-orm/pglite/migrator";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, type RunnerTask, type RunnerTestCase } from "vitest";
import { api, type Db, migrationsFolder } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { activeRunStatuses } from "../src/db/schema.ts";
import { finishRelease, releaseRoutes } from "../src/routes/releases.ts";
import { pgliteDb } from "./pglite.ts";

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
    journal.entries.push({ idx: journal.entries.length, version: "7", when: m.when, tag: m.tag, breakpoints: true });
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

const dirs: string[] = [];
const clients: PGlite[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

// An empty store.
function emptyDb() {
  const client = new PGlite();
  clients.push(client);
  return pgliteDb(client);
}

async function rows<T>(db: Db, query: SQL): Promise<T[]> {
  return ((await db.execute(query)) as { rows: T[] }).rows;
}

// The tables of the store, without those of drizzle.
async function tables(db: Db): Promise<string[]> {
  return (await rows<{ name: string }>(db, sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.name);
}

const applied = (db: Db) => rows<{ hash: string; created_at: string }>(db, sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`);

const silent = () => {};

// Most tests migrate an empty PGlite of their own: about 5 s on CI, past the 15 s default under heavy load.
describe("migrations", { timeout: 60_000 }, () => {
  it("give each test a 60 s timeout", ({ task }) => {
    const tests = (t: RunnerTask): RunnerTestCase[] => (t.type === "suite" ? t.tasks.flatMap(tests) : t.type === "test" ? [t] : []);
    expect(tests(task.suite!).filter((t) => t.timeout !== 60_000).map((t) => t.name)).toEqual([]);
  });

  // drizzle-kit generates a snapshot from the last one. Two branches that each generate a migration
  // from the same snapshot fork the chain, and the branch that merges second must generate again.
  it("have one chain of snapshots, from the first migration to the last", () => {
    const meta = join(migrationsFolder, "meta");
    const snapshots = readdirSync(meta)
      .filter((f) => f.endsWith("_snapshot.json"))
      .map((f) => ({ file: f, ...(JSON.parse(readFileSync(join(meta, f), "utf8")) as { id: string; prevId: string }) }));
    const again = "Run `pnpm --filter @watchtower/api db:generate` again after the rebase. See docs/migrations.md.";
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

  it("apply the baseline and the later migrations to an empty store", async () => {
    const db = emptyDb();
    const dir = withMigrations([{ tag: "20990101000000_later", when: 4_000_000_000_000, sql: `CREATE TABLE "later" ("id" text);` }]);
    await migrate(db, dir, silent);
    expect(await tables(db)).toEqual(expect.arrayContaining(["runs", "watches", "questions", "later"]));
    expect(await applied(db)).toHaveLength(journalTags(dir).length);
  });

  // The test builds two migrated stores: about 10 s on CI.
  it("apply a migration that merged after a migration with a later `when`", async () => {
    const db = emptyDb();
    const dir = withMigrations([{ tag: "20990102000000_later", when: 4_100_000_000_000, sql: `CREATE TABLE "later" ("id" text);` }]);
    await migrate(db, dir, silent);
    // The other branch generated its migration first, and merged second.
    addMigrations(dir, [{ tag: "20990101000000_earlier", when: 4_000_000_000_000, sql: `CREATE TABLE "earlier" ("id" text);` }]);
    await migrate(db, dir, silent);
    expect(await tables(db)).toEqual(expect.arrayContaining(["earlier", "later"]));

    // The migrator of drizzle-orm does not apply it.
    const stock = emptyDb();
    const before = withMigrations([{ tag: "20990102000000_later", when: 4_100_000_000_000, sql: `CREATE TABLE "later" ("id" text);` }]);
    await drizzleMigrate(stock, { migrationsFolder: before });
    addMigrations(before, [{ tag: "20990101000000_earlier", when: 4_000_000_000_000, sql: `CREATE TABLE "earlier" ("id" text);` }]);
    await drizzleMigrate(stock, { migrationsFolder: before });
    expect(await tables(stock)).not.toContain("earlier");
  });

  it("apply nothing again to a store that the migrator of drizzle-orm migrated", async () => {
    const db = emptyDb();
    await drizzleMigrate(db, { migrationsFolder });
    const before = await applied(db);
    await migrate(db, migrationsFolder, silent);
    expect(await applied(db)).toEqual(before);
    expect(before).toHaveLength(journalTags().length);
  });

  it("apply nothing on a second run", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', '2026-01-01T00:00:00.000Z')`);
    await migrate(db, migrationsFolder, silent);
    expect(await applied(db)).toHaveLength(journalTags().length);
    expect(await rows(db, sql`SELECT id FROM watches`)).toEqual([{ id: "w1" }]);
  });

  // Two api processes that start at the same time: the second waits on the advisory lock of the first,
  // then reads the hashes that the first applied. The lock must come before that read. The test reads
  // pg_locks in the transaction of the migrator, just before the read.
  it("hold the advisory lock while they read the applied hashes", async () => {
    const db = emptyDb();
    const dialect = new PgDialect();
    const statements: string[] = [];
    let held: unknown[] | undefined;
    const spied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return (run: (tx: unknown) => Promise<unknown>) =>
          target.transaction((tx) =>
            run(
              new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp !== "execute") return Reflect.get(txTarget, txProp, txReceiver);
                  return async (query: SQL) => {
                    const text = dialect.sqlToQuery(query).sql;
                    statements.push(text);
                    if (text.startsWith("SELECT hash")) {
                      held = await rows(
                        txTarget,
                        sql`SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()`,
                      );
                    }
                    return txTarget.execute(query);
                  };
                },
              }),
            ),
          );
      },
    });
    await migrate(spied, migrationsFolder, silent);
    expect(statements[0]).toMatch(/^SELECT pg_advisory_xact_lock\(/);
    expect(held).toEqual([{ mode: "ExclusiveLock" }]);
    // A transaction lock: the commit lets it go.
    expect(await rows(db, sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'`)).toEqual([]);
  });

  // On one PGlite, the transactions run one at a time, so this shows the result and not the wait.
  it("apply each migration once when two migrators start at the same time", async () => {
    const db = emptyDb();
    await Promise.all([migrate(db, migrationsFolder, silent), migrate(db, migrationsFolder, silent)]);
    expect(await applied(db)).toHaveLength(journalTags().length);
  });

  it("apply none of the pending migrations when one of them fails", async () => {
    const db = emptyDb();
    const dir = withMigrations([
      { tag: "20990101000000_good", when: 4_000_000_000_000, sql: `CREATE TABLE "good" ("id" text);` },
      { tag: "20990102000000_bad", when: 4_100_000_000_000, sql: `CREATE TABLE "watches" ("id" text);` },
    ]);
    await expect(migrate(db, dir, silent)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/already exists/) } });
    expect(await tables(db)).toEqual([]);
  });

  it("log the lines of __migration_log after the commit, in order, and drop the table", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    await db.execute(
      sql`INSERT INTO watches (id, issue, created_at) VALUES ('w2', 'WT-2', '2026-01-02T00:00:00.000Z'), ('w1', 'WT-1', '2026-01-01T00:00:00.000Z')`,
    );
    const dir = withMigrations([
      {
        tag: "20990101000000_log",
        when: 4_000_000_000_000,
        sql: [
          `CREATE TABLE "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);`,
          `INSERT INTO "__migration_log" ("line") SELECT 'Watch ' || "id" || ' is dropped.' FROM "watches" ORDER BY "created_at" DESC;`,
          `DELETE FROM "watches";`,
        ].join("\n--> statement-breakpoint\n"),
      },
    ]);
    const logged: string[] = [];
    await migrate(db, dir, (line) => logged.push(line));
    expect(logged).toEqual(["migration: Watch w2 is dropped.", "migration: Watch w1 is dropped."]);
    expect(await tables(db)).not.toContain("__migration_log");
  });

  it("log nothing when a migration after the log fails", async () => {
    const db = emptyDb();
    const dir = withMigrations([
      {
        tag: "20990101000000_log",
        when: 4_000_000_000_000,
        sql: [
          `CREATE TABLE "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);`,
          `INSERT INTO "__migration_log" ("line") VALUES ('A line.');`,
        ].join("\n--> statement-breakpoint\n"),
      },
      { tag: "20990102000000_bad", when: 4_100_000_000_000, sql: `CREATE TABLE "watches" ("id" text);` },
    ]);
    const logged: string[] = [];
    await expect(migrate(db, dir, (line) => logged.push(line))).rejects.toThrow();
    expect(logged).toEqual([]);
  });

  // Before 20261028055536_open_watch_unique, an issue can have two watches that are not done. The
  // migration keeps the watch with an active run, else the newest, and marks the others done.
  it("keep one open watch for each issue, mark the others done and log them", async () => {
    const db = emptyDb();
    const dir = migrationsUpTo("20261027175001_question_issue_null");
    dirs.push(dir);
    await migrate(db, dir, silent);
    const addWatch = (id: string, issue: string, createdAt: string) =>
      db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES (${id}, ${issue}, ${createdAt})`);
    // Issue WT-1: w1 is older, but it has the queued run.
    await addWatch("w1", "WT-1", "2026-01-01T00:00:00.000Z");
    await addWatch("w2", "WT-1", "2026-01-02T00:00:00.000Z");
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'scoping', '', 'queued', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    // Issue WT-2: no watch has an active run, so the newest stays. w4 and w5 have the same created_at, and w5 is later in seq.
    await addWatch("w3", "WT-2", "2026-01-01T00:00:00.000Z");
    await addWatch("w4", "WT-2", "2026-01-03T00:00:00.000Z");
    await addWatch("w5", "WT-2", "2026-01-03T00:00:00.000Z");
    // Issue WT-3 has one open watch: it stays.
    await addWatch("w6", "WT-3", "2026-01-01T00:00:00.000Z");
    const logged: string[] = [];
    const start = new Date().toISOString();
    await migrate(db, migrationsFolder, (line) => logged.push(line));
    const open = await rows<{ id: string }>(db, sql`SELECT id FROM watches WHERE done_at IS NULL ORDER BY id`);
    expect(open.map((r) => r.id)).toEqual(["w1", "w5", "w6"]);
    const done = await rows<{ id: string; now: boolean }>(
      db,
      sql`SELECT id, done_at BETWEEN ${start}::timestamptz AND now() AS now FROM watches WHERE done_at IS NOT NULL ORDER BY id`,
    );
    expect(done.map((r) => r.id)).toEqual(["w2", "w3", "w4"]);
    // done_at is the time of the migration.
    for (const r of done) expect(r.now, r.id).toBe(true);
    expect(logged).toEqual([
      "migration: Watch w2 is not the only open watch of issue WT-1. It is marked done.",
      "migration: Watch w3 is not the only open watch of issue WT-2. It is marked done.",
      "migration: Watch w4 is not the only open watch of issue WT-2. It is marked done.",
    ]);
    expect(await tables(db)).not.toContain("__migration_log");
  });

  // The migrations are SQL, so a change of activeRunStatuses needs a new migration of the two indexes.
  it("give both run indexes the statuses of activeRunStatuses", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    for (const name of ["runs_active_issue_unique", "runs_active_watch_unique"]) {
      const [index] = await rows<{ def: string }>(db, sql`SELECT pg_get_indexdef(${name}::regclass) AS def`);
      const statuses = [...index!.def.matchAll(/'([^']+)'::text/g)].map((m) => m[1]);
      expect(statuses, name).toEqual(activeRunStatuses);
    }
  });

  describe("to timestamptz", () => {
    const before = "20261027175001_question_issue_null";
    // The timestamp columns: each *_at column, activity.at and runner_report.claim_stop_since.
    const timestampColumns = (db: Db) =>
      rows<{ table: string; column: string; type: string }>(
        db,
        sql`SELECT table_name AS "table", column_name AS "column", data_type AS "type" FROM information_schema.columns
            WHERE table_schema = 'public' AND (column_name LIKE '%\_at' OR column_name IN ('at', 'claim_stop_since'))
            ORDER BY table_name, column_name`,
      );
    const indexes = (db: Db) => rows<{ indexname: string }>(db, sql`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`);

    // A store with text timestamps, in a session that is not in UTC.
    async function textStore(runClaimedAt: string | null = null) {
      const db = emptyDb();
      const dir = migrationsUpTo(before);
      dirs.push(dir);
      await migrate(db, dir, silent);
      await db.execute(sql`SET timezone = 'Asia/Kolkata'`);
      await db.execute(
        sql`INSERT INTO watches (id, issue, created_at, done_at, pr_opened_at) VALUES ('w1', 'WT-1', '2026-01-01T10:00:00.123Z', NULL, '2026-01-02T03:04:05')`,
      );
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, claimed_at)
            VALUES ('r1', 'w1', 'WT-1', 'implementation', '', 'done', '2026-01-01T10:00:01.000Z', '2026-01-01T10:00:02', ${runClaimedAt})`,
      );
      await db.execute(sql`INSERT INTO activity (id, run_id, kind, summary, at, created_at) VALUES ('a1', 'r1', 'tool', 'Read', '2026-01-01T10:00:03.456Z', '2026-01-01T10:00:04Z')`);
      return { db, dir };
    }

    it("make each timestamp column timestamptz, with the same times, a null as null, and the same indexes", async () => {
      const { db } = await textStore();
      const columns = await timestampColumns(db);
      expect(columns).toHaveLength(41);
      expect(columns.filter((c) => c.type !== "text")).toEqual([]);
      const indexesBefore = await indexes(db);
      // The migrations after this one add indexes.
      const upToTimestamptz = migrationsUpTo("20261027181742_timestamptz");
      dirs.push(upToTimestamptz);

      await migrate(db, upToTimestamptz, silent);

      // A later migration can add a timestamp column, so the check reads only the columns of the text store.
      const after = (await timestampColumns(db)).filter((c) => columns.some((t) => t.table === c.table && t.column === c.column));
      expect(after.map((c) => c.type)).toEqual(columns.map(() => "timestamp with time zone"));
      expect(await indexes(db)).toEqual(indexesBefore);
      // A value with Z keeps its time. A value with no offset reads as UTC, not as the time zone of the session.
      const iso = (column: string) => sql.raw(`to_char("${column}" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${column}"`);
      expect(await rows(db, sql`SELECT ${iso("created_at")}, ${iso("done_at")}, ${iso("pr_opened_at")} FROM watches`)).toEqual([
        { created_at: "2026-01-01T10:00:00.123Z", done_at: null, pr_opened_at: "2026-01-02T03:04:05.000Z" },
      ]);
      expect(await rows(db, sql`SELECT ${iso("created_at")}, ${iso("updated_at")}, ${iso("claimed_at")} FROM runs`)).toEqual([
        { created_at: "2026-01-01T10:00:01.000Z", updated_at: "2026-01-01T10:00:02.000Z", claimed_at: null },
      ]);
      expect(await rows(db, sql`SELECT ${iso("at")}, ${iso("created_at")} FROM activity`)).toEqual([
        { at: "2026-01-01T10:00:03.456Z", created_at: "2026-01-01T10:00:04.000Z" },
      ]);
      // The SET LOCAL of the migration ends with its transaction.
      expect(await rows(db, sql`SHOW timezone`)).toEqual([{ TimeZone: "Asia/Kolkata" }]);
    });

    it("fail on a value that is not a time, name the column, and change nothing", async () => {
      const { db } = await textStore("soon");
      const columns = await timestampColumns(db);

      await expect(migrate(db, migrationsFolder, silent)).rejects.toMatchObject({
        cause: { message: expect.stringMatching(/^Column runs\.claimed_at has a value that is not a time: .*"soon"/) },
      });
      expect(await timestampColumns(db)).toEqual(columns);
      expect(await applied(db)).toHaveLength(journalTags().indexOf(before) + 1);
      expect(await rows(db, sql`SELECT created_at FROM watches`)).toEqual([{ created_at: "2026-01-01T10:00:00.123Z" }]);
    });

    // These values start with a date, so the cast refuses them, not the check of the date.
    it.each([
      ["2026-01-01Tsoon", "22007"],
      ["2026-13-45T00:00:00Z", "22008"],
    ])("fail on %j, which the cast refuses, name the column, and keep the SQLSTATE", async (value, code) => {
      const { db } = await textStore(value);
      const columns = await timestampColumns(db);

      const err = await migrate(db, migrationsFolder, silent).then(
        () => expect.unreachable(),
        (e: { cause: { message: string; code: string } }) => e.cause,
      );
      expect(err.message).toMatch(/^Column runs\.claimed_at has a value that is not a time: /);
      expect(err.code).toBe(code);
      expect(await timestampColumns(db)).toEqual(columns);
      expect(await applied(db)).toHaveLength(journalTags().indexOf(before) + 1);
    });

    // The cast takes these special inputs of Postgres as times. 'infinity' then has no ISO string.
    it.each(["now", "infinity"])("fail on the special input %j, name the column, and change nothing", async (value) => {
      const { db } = await textStore(value);
      const columns = await timestampColumns(db);

      await expect(migrate(db, migrationsFolder, silent)).rejects.toMatchObject({
        cause: { message: expect.stringMatching(new RegExp(`^Column runs\\.claimed_at has a value that is not a time: "${value}"$`)) },
      });
      expect(await timestampColumns(db)).toEqual(columns);
      expect(await applied(db)).toHaveLength(journalTags().indexOf(before) + 1);
      expect(await rows(db, sql`SELECT claimed_at FROM runs`)).toEqual([{ claimed_at: value }]);
    });

    it("fail on an error that is not about the values, name the column, and keep the SQLSTATE", async () => {
      const { db } = await textStore();
      // Two hints of one sighting: the two texts are not equal, but the times are, so the unique index refuses them.
      await db.execute(sql`INSERT INTO sightings (id, issue, status, created_at) VALUES ('s1', 'WT-1', 'open', '2026-01-01T10:00:00.000Z')`);
      await db.execute(
        sql`INSERT INTO sighting_hints (id, sighting_id, for_updated_at, model, p_dev, answer, created_at) VALUES
            ('h1', 's1', '2026-01-01T10:00:00Z', 'm', 0.5, 'dev', '2026-01-01T10:00:00.000Z'),
            ('h2', 's1', '2026-01-01T10:00:00.000Z', 'm', 0.5, 'dev', '2026-01-01T10:00:00.000Z')`,
      );
      const columns = await timestampColumns(db);

      const err = await migrate(db, migrationsFolder, silent).then(
        () => expect.unreachable(),
        (e: { cause: { message: string; code: string } }) => e.cause,
      );
      expect(err.message).toMatch(/^Column sighting_hints\.for_updated_at does not change to timestamptz: .*sighting_hints_sighting_updated_at_unique/);
      expect(err.message).not.toMatch(/not a time/);
      expect(err.code).toBe("23505");
      expect(await timestampColumns(db)).toEqual(columns);
      expect(await applied(db)).toHaveLength(journalTags().indexOf(before) + 1);
    });
  });

  it("block a second active run of an issue that has an interrupted run", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at, done_at) VALUES ('w1', 'WT-1', ${at}, ${at}), ('w2', 'WT-1', ${at}, null)`);
    const addRun = (id: string, watchId: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${id}, ${watchId}, 'WT-1', 'implementation', '', ${status}, ${at}, ${at})`,
      );
    await addRun("run1", "w1", "interrupted");
    await expect(addRun("run2", "w2", "running")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_issue_unique/) },
    });
  });

  it("block a second active run in a watch, and a second watch that is not done for an issue", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    const at = "2026-01-01T00:00:00.000Z";
    const addWatch = (id: string, doneAt: string | null) =>
      db.execute(sql`INSERT INTO watches (id, issue, created_at, done_at) VALUES (${id}, 'WT-1', ${at}, ${doneAt})`);
    await addWatch("w1", at);
    await addWatch("w2", null);
    await expect(addWatch("w3", null)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/watches_open_issue_unique/) },
    });
    const addRun = (id: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${id}, 'w2', null, 'scoping', 'p', ${status}, ${at}, ${at})`,
      );
    await addRun("run1", "done");
    await addRun("run2", "waiting");
    await expect(addRun("run3", "queued")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_watch_unique/) },
    });
  });

  it("block a second active run in a watch that has an interrupted run", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', NULL, ${at})`);
    const addRun = (id: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, prompt, status, created_at, updated_at) VALUES (${id}, 'w1', 'scoping', '', ${status}, ${at}, ${at})`,
      );
    await addRun("run1", "done");
    await addRun("run2", "interrupted");
    await expect(addRun("run3", "queued")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_watch_unique/) },
    });
  });

  it("give decided_at the created_at of each filed, dropped or fixed extraction, and null to the others", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261028081934_extraction_hints");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'implementation', '', 'done', ${at}, ${at})`,
    );
    const statuses = ["unfiled", "filed", "dropped", "fixing", "fixed"];
    for (const [i, status] of statuses.entries()) {
      const createdAt = `2026-01-0${i + 2}T10:00:00.000Z`;
      await db.execute(
        sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at) VALUES (${status}, 'w1', 'run1', 'T', '', 'WT', ${status}, ${createdAt})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    const decided = await rows<{ id: string; same: boolean | null }>(
      db,
      sql`SELECT id, decided_at = created_at AS same FROM extractions ORDER BY created_at`,
    );
    expect(decided).toEqual([
      { id: "unfiled", same: null },
      { id: "filed", same: true },
      { id: "dropped", same: true },
      { id: "fixing", same: null },
      { id: "fixed", same: true },
    ]);
  });

  it("rename failed_before to chat_before and give each old value the status failed", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261028192436_ops_follow_up");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at})`);
    for (const [id, failedBefore] of [
      ["run1", { error: "boom" }],
      ["run2", { error: null }],
      ["run3", null],
    ] as const) {
      const value = failedBefore === null ? null : JSON.stringify(failedBefore);
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, failed_before, created_at, updated_at) VALUES (${id}, 'w1', 'WT-1', 'implementation', '', 'done', ${value}::jsonb, ${at}, ${at})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, chat_before FROM runs ORDER BY id`)).toEqual([
      { id: "run1", chat_before: { status: "failed", error: "boom" } },
      { id: "run2", chat_before: { status: "failed", error: null } },
      { id: "run3", chat_before: null },
    ]);
  });

  it("add runs_active_watch_unique to a store with runs", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261027181742_timestamptz");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'implementation', '', 'done', ${at}, ${at}), ('run2', 'w1', 'WT-1', 'implementation', '', 'running', ${at}, ${at})`,
    );
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT indexname FROM pg_indexes WHERE indexname = 'runs_active_watch_unique'`)).toHaveLength(1);
    expect(await rows(db, sql`SELECT id FROM runs ORDER BY id`)).toEqual([{ id: "run1" }, { id: "run2" }]);
  });

  // Before 20261028170016_extraction_decided_by, the user or the runner took an action on an extraction. The
  // filing of the runner after the merge of the PR (ADR 0016) has its line at the end of the body.
  it("mark each extraction that is not unfiled, and each filing one, as decided by the user or by the merge filing", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261028081934_extraction_hints");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'implementation', '', 'running', ${at}, ${at})`,
    );
    for (const [id, status] of [
      ["unfiled", "unfiled"],
      ["filing", "unfiled"],
      ["failed", "unfiled"],
      ["dropped", "dropped"],
      ["filed", "filed"],
      ["fixing", "fixing"],
      ["fixed", "fixed"],
    ] as const) {
      await db.execute(
        sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at) VALUES (${id}, 'w1', 'run1', 'T', '', 'WT', ${status}, ${at})`,
      );
    }
    const merged = "Filed by Watch Tower when https://github.com/o/r/pull/1 merged.";
    for (const [id, status, body] of [
      ["merge-filed", "filed", `Work.\n\n${merged}`],
      ["merge-filing", "unfiled", merged],
      ["merge-unfiled", "unfiled", merged],
      ["merge-dropped", "dropped", merged],
      ["merge-quoted", "filed", `${merged} Then more.`],
    ] as const) {
      await db.execute(
        sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at) VALUES (${id}, 'w1', 'run1', 'T', ${body}, 'WT', ${status}, ${at})`,
      );
    }
    // filing waits for the runner. The filing of failed ended: its wakeup is acked.
    await db.execute(
      sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at, acked_at) VALUES ('k1', 'run1', 'file-extraction', 'filing', ${at}, NULL), ('k2', 'run1', 'file-extraction', 'failed', ${at}, ${at}), ('k3', 'run1', 'file-extraction', 'merge-filing', ${at}, NULL)`,
    );
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, decided_by FROM extractions ORDER BY id`)).toEqual([
      { id: "dropped", decided_by: "user" },
      { id: "failed", decided_by: null },
      { id: "filed", decided_by: "user" },
      { id: "filing", decided_by: "user" },
      { id: "fixed", decided_by: "user" },
      { id: "fixing", decided_by: "user" },
      { id: "merge-dropped", decided_by: "user" },
      { id: "merge-filed", decided_by: "watchtower" },
      { id: "merge-filing", decided_by: "watchtower" },
      { id: "merge-quoted", decided_by: "user" },
      { id: "merge-unfiled", decided_by: null },
      { id: "unfiled", decided_by: null },
    ]);
  });
  it("give each finding with an answer the status answered, and the others open", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261029063946_fix_message_withdrawn");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'review', '', 'running', ${at}, ${at})`,
    );
    await db.execute(
      sql`INSERT INTO reviews (id, repo, pr, head_sha, reviewer_run_id, created_at) VALUES ('r1', 'o/r', 1, 'abc1234', 'run1', ${at})`,
    );
    for (const id of ["f1", "f2"]) {
      await db.execute(
        sql`INSERT INTO findings (id, review_id, label, severity, path, line, side, scenario, fix, created_at) VALUES (${id}, 'r1', ${id === "f1" ? "B1" : "B2"}, 'blocking', 'a.ts', 1, 'RIGHT', 'S', 'F', ${at})`,
      );
    }
    await db.execute(
      sql`INSERT INTO finding_answers (id, finding_id, triage, body, author_run_id, created_at) VALUES ('a1', 'f1', 'answer', 'B', 'run1', ${at})`,
    );
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, status FROM findings ORDER BY id`)).toEqual([
      { id: "f1", status: "answered" },
      { id: "f2", status: "open" },
    ]);
    expect(await rows(db, sql`SELECT id, covers_sha FROM reviews`)).toEqual([{ id: "r1", covers_sha: null }]);
  });

  it("give each review-answered wakeup the highest answer seq of its review at or before its time, and null to the others", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261101081533_checks");
    dirs.push(before);
    await migrate(db, before, silent);
    const t = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${t(0)})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('run1', 'w1', 'WT-1', 'review', '', 'running', ${t(0)}, ${t(0)})`,
    );
    for (const review of ["r1", "r2"]) {
      await db.execute(
        sql`INSERT INTO reviews (id, repo, pr, head_sha, reviewer_run_id, created_at) VALUES (${review}, 'o/r', 1, 'abc1234', 'run1', ${t(0)})`,
      );
      await db.execute(
        sql`INSERT INTO findings (id, review_id, label, severity, path, line, side, scenario, fix, created_at) VALUES (${`f-${review}`}, ${review}, 'B1', 'blocking', 'a.ts', 1, 'RIGHT', 'S', 'F', ${t(0)})`,
      );
    }
    // r1: two answers at or before the first wakeup, one after it. r2: one answer, after its wakeup.
    for (const [id, finding, at] of [
      ["a1", "f-r1", t(1)],
      ["a2", "f-r1", t(2)],
      ["a3", "f-r2", t(2)],
      ["a4", "f-r1", t(3)],
      ["a5", "f-r2", t(5)],
    ]) {
      await db.execute(
        sql`INSERT INTO finding_answers (id, finding_id, triage, body, author_run_id, created_at) VALUES (${id}, ${finding}, 'answer', 'B', 'run1', ${at})`,
      );
    }
    for (const [id, reason, ref, at] of [
      ["w-r1", "review-answered", "r1", t(2)],
      ["w-r1-later", "review-answered", "r1", t(4)],
      ["w-r2-none", "review-answered", "r2", t(1)],
      ["w-disputed", "review-disputed", "f-r1", t(4)],
    ]) {
      await db.execute(sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at) VALUES (${id}, 'run1', ${reason}, ${ref}, ${at})`);
    }
    const seq = Object.fromEntries(
      (await rows<{ id: string; seq: number }>(db, sql`SELECT id, seq FROM finding_answers`)).map((r) => [r.id, Number(r.seq)]),
    );
    await migrate(db, migrationsFolder, silent);
    const after = await rows<{ id: string; answer_seq: number | null }>(db, sql`SELECT id, answer_seq FROM wakeups ORDER BY id`);
    expect(after.map((r) => ({ id: r.id, answer_seq: r.answer_seq === null ? null : Number(r.answer_seq) }))).toEqual([
      { id: "w-disputed", answer_seq: null },
      { id: "w-r1", answer_seq: seq.a2 },
      { id: "w-r1-later", answer_seq: seq.a4 },
      { id: "w-r2-none", answer_seq: null },
    ]);
    expect(await rows(db, sql`SELECT indexname FROM pg_indexes WHERE indexname = 'wakeups_ref_reason_idx'`)).toEqual([
      { indexname: "wakeups_ref_reason_idx" },
    ]);
  });

  it("give from_sighting true to each queued implementation run that is the first run of the watch of a sighting", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261107133657_wakeup_answer_seq");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    const addRun = (id: string, watch: string, kind: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${id}, ${watch}, ${watch}, ${kind}, '', ${status}, ${at}, ${at})`,
      );
    // dev: Dev on a sighting. scope: Scope on a sighting, then a dev run. scoping: a queued scoping run. plain: no sighting. ended: the first run ended.
    for (const watch of ["dev", "scope", "scoping", "plain", "ended"]) {
      await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES (${watch}, ${watch}, ${at})`);
      if (watch === "plain") continue;
      await db.execute(
        sql`INSERT INTO sightings (id, issue, status, watch_id, created_at, decided_at) VALUES (${`s-${watch}`}, ${watch}, 'watched', ${watch}, ${at}, ${at})`,
      );
    }
    await addRun("dev-1", "dev", "implementation", "queued");
    await addRun("scope-1", "scope", "scoping", "done");
    await addRun("scope-2", "scope", "implementation", "queued");
    await addRun("scoping-1", "scoping", "scoping", "queued");
    await addRun("plain-1", "plain", "implementation", "queued");
    await addRun("ended-1", "ended", "implementation", "failed");
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, from_sighting FROM runs ORDER BY id`)).toEqual([
      { id: "dev-1", from_sighting: true },
      { id: "ended-1", from_sighting: false },
      { id: "plain-1", from_sighting: false },
      { id: "scope-1", from_sighting: false },
      { id: "scope-2", from_sighting: false },
      { id: "scoping-1", from_sighting: false },
    ]);
  });

  it("number each done release from 1 in the order of finishedAt, startedAt and id, and set its publishedAt", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261107151452_run_from_sighting");
    dirs.push(before);
    await migrate(db, before, silent);
    const t = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
    await db.execute(sql`INSERT INTO watches (id, created_at) VALUES ('ops', ${t(0)})`);
    const addRelease = async (id: string, status: string, startedAt: string, finishedAt: string | null) => {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, ops_action, prompt, status, created_at, updated_at) VALUES (${`run-${id}`}, 'ops', 'ops', 'release', '', ${status}, ${startedAt}, ${startedAt})`,
      );
      await db.execute(
        sql`INSERT INTO releases (id, run_id, status, prs, started_at, finished_at) VALUES (${id}, ${`run-${id}`}, ${status}, '[]', ${startedAt}, ${finishedAt})`,
      );
    };
    // The order of the inserts is not the order of the numbers. d-a, d-b and d-c have the same finishedAt. d-a and
    // d-b also have the same startedAt.
    await addRelease("d-late", "done", t(1), t(5));
    await addRelease("d-b", "done", t(2), t(3));
    await addRelease("failed", "failed", t(1), t(2));
    await addRelease("d-a", "done", t(2), t(3));
    await addRelease("d-c", "done", t(1), t(3));
    await addRelease("d-first", "done", t(0), t(1));
    await addRelease("running", "running", t(6), null);
    const start = Date.now();
    await migrate(db, migrationsFolder, silent);
    const after = await rows<{ id: string; number: number | null; published_at: string | null; tag: string | null; commented_issues: unknown }>(
      db,
      sql`SELECT id, number, published_at::text, tag, commented_issues FROM releases ORDER BY number NULLS LAST, id`,
    );
    expect(after.map((r) => [r.id, r.number])).toEqual([
      ["d-first", 1],
      ["d-c", 2],
      ["d-a", 3],
      ["d-b", 4],
      ["d-late", 5],
      ["failed", null],
      ["running", null],
    ]);
    // Each numbered release has the one time of the migration, and no tag and no comment.
    const times = new Set(after.filter((r) => r.number !== null).map((r) => r.published_at));
    expect(times.size).toBe(1);
    const at = Date.parse([...times][0]!.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"));
    expect(at).toBeGreaterThanOrEqual(start - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    expect(after.filter((r) => r.number === null).map((r) => r.published_at)).toEqual([null, null]);
    expect(after.every((r) => r.tag === null && JSON.stringify(r.commented_issues) === "[]")).toBe(true);
    // The next done release gets the largest number + 1, and only it is unpublished.
    const store = api(db);
    const done = await store.write((tx) => finishRelease(tx, "run-running", { status: "done", sha: "1".repeat(40), failedStep: null, prs: [] }));
    expect(done).toMatchObject({ id: "running", number: 6, publishedAt: null });
    const res = await releaseRoutes(store).request("/?unpublished=1");
    expect((await res.json()).map((r: { id: string }) => r.id)).toEqual(["running"]);
  });

  it("give each old release a null prs_error", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261107154925_release_number");
    dirs.push(before);
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, created_at) VALUES ('ops', ${at})`);
    for (const [id, status] of [["done", "done"], ["failed", "failed"], ["running", "running"]]) {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, ops_action, prompt, status, created_at, updated_at) VALUES (${`run-${id}`}, 'ops', 'ops', 'release', '', ${status}, ${at}, ${at})`,
      );
      await db.execute(sql`INSERT INTO releases (id, run_id, status, prs, started_at) VALUES (${id}, ${`run-${id}`}, ${status}, '[]', ${at})`);
    }
    await migrate(db, migrationsFolder, silent);
    const after = await rows<{ id: string; prs_error: string | null }>(db, sql`SELECT id, prs_error FROM releases ORDER BY id`);
    expect(after).toEqual([
      { id: "done", prs_error: null },
      { id: "failed", prs_error: null },
      { id: "running", prs_error: null },
    ]);
  });
});
