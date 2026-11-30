import { PGlite } from "@electric-sql/pglite";
import { is, Relations, type SQL, sql } from "drizzle-orm";
import { pushSchema } from "drizzle-kit/api";
import {
  getTableConfig,
  isPgEnum,
  isPgMaterializedView,
  isPgSequence,
  isPgView,
  PgDialect,
  PgPolicy,
  PgRole,
  PgSchema,
  PgTable,
} from "drizzle-orm/pg-core";
import { readFile } from "node:fs/promises";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, inject, it, type RunnerTask, type RunnerTestCase } from "vitest";
import { type Db, migrationsFolder } from "../src/db/index.ts";
import { migrate, readMigrations } from "../src/db/migrate.ts";
import { migrationName } from "../src/db/new.ts";
import * as schema from "../src/db/schema.ts";
import { activeRunStatuses } from "../src/db/schema.ts";
import { copyTree, removeTree } from "./copy-tree.ts";
import { pgliteDb } from "./pglite.ts";

const hashesFolder = fileURLToPath(new URL("./migration-hashes", import.meta.url));

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-migrations-"));
  dirs.push(dir);
  return dir;
};

// A copy of the migrations folder with the migrations up to `last`, in name order.
function migrationsUpTo(last: string): string {
  const dir = tempDir();
  for (const name of names().filter((n) => n <= last)) cpSync(join(migrationsFolder, `${name}.sql`), join(dir, `${name}.sql`));
  return dir;
}

// The names of the migrations, in name order.
const names = (folder = migrationsFolder) => readMigrations(folder).map((m) => m.name);

type Extra = { name: string; sql: string };

// Adds migration files to `dir`.
function addMigrations(dir: string, extra: Extra[]): void {
  for (const m of extra) writeFileSync(join(dir, `${m.name}.sql`), m.sql);
}

// A copy of the migrations folder with `extra` in it.
function withMigrations(extra: Extra[]): string {
  const dir = migrationsUpTo(names().at(-1)!);
  addMigrations(dir, extra);
  return dir;
}

const dirs: string[] = [];
const clients: PGlite[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) removeTree(dir);
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

// One empty PGlite for the test file. Each emptyDb() gets a clone of it: the same initdb output, faster than a new
// PGlite.
let empty: PGlite | undefined;
beforeAll(async () => {
  empty = new PGlite();
  await empty.waitReady;
}, 60_000);

// An empty store.
async function emptyDb() {
  const client = (await empty!.clone()) as PGlite;
  clients.push(client);
  return pgliteDb(client);
}

// The dump of the migrated template, from the globalSetup (template.ts), as in freshDb() of helpers.ts. One read for
// the test file.
let dump: Promise<Blob> | undefined;

// A store with each migration applied: it loads the dump of the migrated template.
async function migratedDb() {
  dump ??= readFile(inject("templateDump")).then((bytes) => new Blob([bytes]));
  const client = await PGlite.create({ loadDataDir: await dump });
  clients.push(client);
  return pgliteDb(client);
}

async function rows<T>(db: Db, query: SQL): Promise<T[]> {
  return ((await db.execute(query)) as { rows: T[] }).rows;
}

// The tables of the store, without those of the migrator.
async function tables(db: Db): Promise<string[]> {
  return (await rows<{ name: string }>(db, sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.name);
}

// The names in migrations.applied, in name order.
const applied = async (db: Db) => (await rows<{ name: string }>(db, sql`SELECT name FROM migrations.applied ORDER BY name`)).map((r) => r.name);

const silent = () => {};

// The problems of the hash pins: each migration has a .sha256 with its hash, each .sha256 has a migration, and
// no two migrations have the same hash.
function pinProblems(migrations: string, hashes: string): string[] {
  const problems: string[] = [];
  const pins = readdirSync(hashes).filter((f) => f.endsWith(".sha256")).map((f) => f.slice(0, -".sha256".length));
  for (const m of readMigrations(migrations)) {
    const pin = join(hashes, `${m.name}.sha256`);
    if (!existsSync(pin)) problems.push(`${m.name}.sql is not pinned. Write ${m.hash} to test/migration-hashes/${m.name}.sha256.`);
    else if (readFileSync(pin, "utf8").trim() !== m.hash) problems.push(`${m.name}.sql changed after it was pinned. Add a new migration in its place.`);
  }
  for (const name of pins.filter((p) => !existsSync(join(migrations, `${p}.sql`)))) {
    problems.push(`${name}.sha256 has no migration ${name}.sql.`);
  }
  // The carry-over from drizzle.__drizzle_migrations finds a migration by its sha256.
  const byHash = new Map<string, string[]>();
  for (const m of readMigrations(migrations)) byHash.set(m.hash, [...(byHash.get(m.hash) ?? []), m.name]);
  for (const same of [...byHash.values()].filter((n) => n.length > 1)) {
    problems.push(`${same.map((n) => `${n}.sql`).join(" and ")} have the same sha256. Make each migration different.`);
  }
  return problems;
}

type Schema = Record<string, unknown>;

// The definition of each primary key and unique constraint of the tables of `schema`, keyed by its name,
// as pg_get_constraintdef gives it. A constraint on one column is in its column, and not in this list.
function constraintDefs(schema: Schema): Record<string, string> {
  const defs: Record<string, string> = {};
  const columns = (cs: { name: string }[]) => `(${cs.map((c) => c.name).join(", ")})`;
  for (const table of Object.values(schema)) {
    if (!is(table, PgTable)) continue;
    const config = getTableConfig(table);
    for (const pk of config.primaryKeys) defs[pk.getName()] = `PRIMARY KEY ${columns(pk.columns)}`;
    for (const u of config.uniqueConstraints) defs[u.getName()!] = `UNIQUE ${u.nullsNotDistinct ? "NULLS NOT DISTINCT " : ""}${columns(u.columns)}`;
  }
  return defs;
}

// The definitions of the constraints with these names in the store, keyed by name.
async function storeDefs(db: Db, names: string[]): Promise<Record<string, string>> {
  if (names.length === 0) return {};
  const defs = await rows<{ name: string; def: string }>(
    db,
    sql`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname IN ${names}`,
  );
  return Object.fromEntries(defs.map((d) => [d.name, d.def]));
}

// A part of a pushSchema statement that drops or adds a constraint: its name, and the definition of an add in
// the form of pg_get_constraintdef.
function constraintChange(part: string): { name: string; add?: string } | undefined {
  const m = part.trim().match(/^ALTER TABLE "\w+" (DROP|ADD) CONSTRAINT "(\w+)"(.*?);?$/s);
  if (!m) return undefined;
  if (m[1] === "DROP") return { name: m[2]! };
  const add = m[3]!.trim().replaceAll(`"`, "").replace(/\s*\(/, " (").replace(/\s*,\s*/g, ", ");
  return { name: m[2]!, add };
}

// The SQL that makes the public schema of the store equal to `schema`, without the noise of pushSchema.
// pushSchema of drizzle-kit gives a drop and an add of each multi-column constraint, also when the store has
// it as schema.ts has it: its introspection does not read the columns of such a constraint as schema.ts gives
// them. A drop and an add of a name are noise only when there is one of each, and the add is the definition
// in the store. A drop with no add, an add with no drop, or an add of a different definition is drift.
async function drift(db: Db, of: Schema = schema): Promise<string[]> {
  const { statementsToExecute } = await pushSchema(of, db as unknown as Parameters<typeof pushSchema>[1]);
  const partsOf = (statement: string) => statement.split("--> statement-breakpoint").filter((part) => part.trim());
  const changes = statementsToExecute.flatMap(partsOf).map(constraintChange);
  const names = [...new Set(changes.flatMap((c) => (c ? [c.name] : [])))];
  const store = await storeDefs(db, names);
  const noiseNames = new Set(
    names.filter((name) => {
      const own = changes.filter((c) => c?.name === name);
      const adds = own.filter((c) => c!.add !== undefined);
      return own.length === 2 && adds.length === 1 && adds[0]!.add === store[name];
    }),
  );
  const noise = (statement: string) => partsOf(statement).every((part) => noiseNames.has(constraintChange(part)?.name ?? ""));
  return statementsToExecute.filter((s) => !noise(s));
}

// A copy of schema.ts and its group files in schema/, with `edit` applied to the group file `group`, in a folder next to
// this file so that its imports resolve. Each call has its own folder.
async function schemaCopy(group: string, edit: (source: string) => string): Promise<Schema> {
  const dir = mkdtempSync(join(fileURLToPath(new URL(".", import.meta.url)), ".schema-copy-"));
  dirs.push(dir);
  cpSync(fileURLToPath(new URL("../src/db/schema.ts", import.meta.url)), join(dir, "schema.ts"));
  copyTree(fileURLToPath(new URL("../src/db/schema", import.meta.url)), join(dir, "schema"));
  const file = join(dir, "schema", group);
  const source = readFileSync(file, "utf8");
  const edited = edit(source);
  expect(edited).not.toBe(source);
  writeFileSync(file, edited);
  return (await import(join(dir, "schema.ts"))) as Schema;
}

// Most tests migrate an empty PGlite of their own: about 5 s on CI, past the 15 s default under heavy load.
describe("migrations", { timeout: 60_000 }, () => {
  it("give each test a 60 s timeout", ({ task }) => {
    const tests = (t: RunnerTask): RunnerTestCase[] => (t.type === "suite" ? t.tasks.flatMap(tests) : t.type === "test" ? [t] : []);
    expect(tests(task.suite!).filter((t) => t.timeout !== 60_000).map((t) => t.name)).toEqual([]);
  });

  it("name each migration <YYYYMMDDHHMMSS>_<slug>", () => {
    for (const name of names()) expect(name).toMatch(/^\d{14}_[a-z0-9]+(_[a-z0-9]+)*$/);
    expect(migrationName("watch_flags", new Date("2026-10-25T01:22:31.456Z"))).toBe("20261025012231_watch_flags");
    expect(() => migrationName("Watch flags")).toThrow(/lower-case/);
  });

  // The store keeps the name of each migration that it applied. A changed file does not apply again, so the
  // files must not change after they merge. One .sha256 for each file: two branches that each add a migration
  // touch no shared file.
  it("keep the SQL of each migration, as pinned in test/migration-hashes", () => {
    expect(pinProblems(migrationsFolder, hashesFolder)).toEqual([]);
  });

  it("name the file of a changed migration, a migration with no pin, a pin with no migration and two migrations with the same sha256", () => {
    const migrations = migrationsUpTo("20261027140344_extraction_sha");
    const hashes = tempDir();
    for (const name of names(migrations)) cpSync(join(hashesFolder, `${name}.sha256`), join(hashes, `${name}.sha256`));
    expect(pinProblems(migrations, hashes)).toEqual([]);
    writeFileSync(join(migrations, "20261027140344_extraction_sha.sql"), "SELECT 1;");
    addMigrations(migrations, [{ name: "20990101000000_new", sql: "SELECT 2;" }]);
    writeFileSync(join(hashes, "20990102000000_gone.sha256"), "00\n");
    // A copy of a pinned migration under a new name.
    const first = names(migrations)[0]!;
    cpSync(join(migrations, `${first}.sql`), join(migrations, "20990103000000_copy.sql"));
    cpSync(join(hashes, `${first}.sha256`), join(hashes, "20990103000000_copy.sha256"));
    expect(pinProblems(migrations, hashes)).toEqual([
      "20261027140344_extraction_sha.sql changed after it was pinned. Add a new migration in its place.",
      `20990101000000_new.sql is not pinned. Write ${readMigrations(migrations).find((m) => m.name === "20990101000000_new")!.hash} to test/migration-hashes/20990101000000_new.sha256.`,
      "20990102000000_gone.sha256 has no migration 20990102000000_gone.sql.",
      `${first}.sql and 20990103000000_copy.sql have the same sha256. Make each migration different.`,
    ]);
  });

  // The migrations are hand-written SQL, and schema.ts gives the types of the queries. pushSchema of
  // drizzle-kit compares the migrated store with schema.ts.
  it("make a store equal to schema.ts", async () => {
    const db = await emptyDb();
    await migrate(db, migrationsFolder, silent);
    const statements = await drift(db);
    expect(
      statements,
      `The migrations and schema.ts differ. Add this SQL to a new migration, or change schema.ts (see docs/migrations.md):\n\n${statements.join("\n--> statement-breakpoint\n")}\n`,
    ).toEqual([]);
    const expected = constraintDefs(schema);
    expect(Object.keys(expected)).not.toEqual([]);
    expect(await storeDefs(db, Object.keys(expected))).toEqual(expected);
  });

  // The drift test reads only the exports of schema.ts: a group file with no `export *` line would escape it. The
  // guards are the ones with which pushSchema of drizzle-kit picks the objects of the exports.
  it("export each schema object of db/schema/ through schema.ts, and of columns.ts only fields and isoFromDriver", async () => {
    const folder = fileURLToPath(new URL("../src/db/schema", import.meta.url));
    const entries = readdirSync(folder, { withFileTypes: true });
    expect(entries.filter((e) => e.isDirectory()).map((e) => e.name)).toEqual([]);
    const schemaObject = (v: unknown) =>
      isPgEnum(v) ||
      is(v, PgTable) ||
      is(v, PgSchema) ||
      isPgView(v) ||
      isPgMaterializedView(v) ||
      isPgSequence(v) ||
      is(v, PgRole) ||
      is(v, PgPolicy) ||
      is(v, Relations);
    const exported = new Set<unknown>(Object.values(schema));
    const missing: string[] = [];
    for (const file of entries.filter((e) => e.name.endsWith(".ts")).map((e) => e.name)) {
      const group = (await import(join(folder, file))) as Record<string, unknown>;
      for (const [name, value] of Object.entries(group)) if (schemaObject(value) && !exported.has(value)) missing.push(`${file}: ${name}`);
    }
    expect(missing).toEqual([]);
    const columns = (await import("../src/db/schema/columns.ts")) as Record<string, unknown>;
    expect(Object.keys(columns).filter((key) => key in schema).sort()).toEqual(["fields", "isoFromDriver"]);
  });

  it("give drift for a multi-column constraint with one more column in schema.ts", async () => {
    const db = await emptyDb();
    await migrate(db, migrationsFolder, silent);
    const copy = await schemaCopy("reviews.ts", (source) =>
      source.replace(`unique("findings_review_label_unique").on(t.reviewId, t.label)`, `unique("findings_review_label_unique").on(t.reviewId, t.label, t.path)`),
    );
    expect((await drift(db, copy)).join("\n")).toMatch(/ADD CONSTRAINT "findings_review_label_unique" UNIQUE\("review_id","label","path"\)/);
  });

  it("give drift for a multi-column primary key that schema.ts no longer has", async () => {
    const db = await emptyDb();
    await migrate(db, migrationsFolder, silent);
    const copy = await schemaCopy("issues.ts", (source) => source.replace(`(t) => [primaryKey({ columns: [t.issue, t.blocker] })],`, `() => [],`));
    expect((await drift(db, copy)).join("\n")).toMatch(/DROP CONSTRAINT "issue_blockers_issue_blocker_pk"/);
  });

  it("give the SQL of a column that is in schema.ts and in no migration, and pass after a migration of that SQL", async () => {
    const db = await emptyDb();
    // The store as the migrations would leave it if no migration added watches.pr_url.
    const dir = withMigrations([{ name: "20990101000000_no_pr_url", sql: `ALTER TABLE "watches" DROP COLUMN "pr_url";` }]);
    await migrate(db, dir, silent);
    const statements = await drift(db);
    expect(statements).toEqual([`ALTER TABLE "watches" ADD COLUMN "pr_url" text;`]);
    addMigrations(dir, [{ name: "20990102000000_pr_url", sql: statements.join("\n--> statement-breakpoint\n") }]);
    await migrate(db, dir, silent);
    expect(await drift(db)).toEqual([]);
  });

  it("apply the baseline and the later migrations to an empty store", async () => {
    const db = await emptyDb();
    const dir = withMigrations([{ name: "20990101000000_later", sql: `CREATE TABLE "later" ("id" text);` }]);
    await migrate(db, dir, silent);
    expect(await tables(db)).toEqual(expect.arrayContaining(["runs", "watches", "questions", "later"]));
    expect(await applied(db)).toEqual(names(dir));
    const [at] = await rows<{ now: boolean }>(db, sql`SELECT bool_and(applied_at <= now()) AS now FROM migrations.applied`);
    expect(at).toEqual({ now: true });
  });

  it("apply a migration whose name is before the name of the newest applied one", async () => {
    const db = await emptyDb();
    const dir = withMigrations([{ name: "20990102000000_later", sql: `CREATE TABLE "later" ("id" text);` }]);
    await migrate(db, dir, silent);
    // The other branch wrote its migration first, and merged second.
    addMigrations(dir, [{ name: "20990101000000_earlier", sql: `CREATE TABLE "earlier" ("id" text);` }]);
    await migrate(db, dir, silent);
    expect(await tables(db)).toEqual(expect.arrayContaining(["earlier", "later"]));
    expect(await applied(db)).toEqual(names(dir));
  });

  describe("on a store that drizzle-orm migrated", () => {
    // The store as the migrator of drizzle-orm left it: the statements of each migration up to `last`, and the
    // sha256 of each file in drizzle.__drizzle_migrations.
    async function drizzleStore(last: string) {
      const db = await emptyDb();
      await db.execute(sql`CREATE SCHEMA "drizzle"`);
      await db.execute(sql`CREATE TABLE "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
      for (const m of readMigrations(migrationsFolder).filter((m) => m.name <= last)) {
        for (const statement of m.sql.split("--> statement-breakpoint")) if (statement.trim()) await db.execute(sql.raw(statement));
        const when = Date.parse(m.name.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)_.*/, "$1-$2-$3T$4:$5:$6Z"));
        await db.execute(sql`INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES (${m.hash}, ${when})`);
      }
      return db;
    }
    const drizzleRows = (db: Db) => rows(db, sql`SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`);

    it("apply nothing, and keep the rows of the drizzle table and of the store", async () => {
      const db = await drizzleStore(names().at(-1)!);
      await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w1', 'WT-1', 'WT', '2026-01-01T00:00:00.000Z')`);
      const before = await drizzleRows(db);
      const executed: string[] = [];
      const dialect = new PgDialect();
      const spied = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "transaction") return Reflect.get(target, prop, receiver);
          return (run: (tx: Db) => Promise<unknown>) =>
            target.transaction((tx) =>
              run(new Proxy(tx, { get: (t, p, r) => (p === "execute" ? (q: SQL) => (executed.push(dialect.sqlToQuery(q).sql), t.execute(q)) : Reflect.get(t, p, r)) }) as unknown as Db),
            );
      },
      });
      await migrate(spied, migrationsFolder, silent);
      expect(await applied(db)).toEqual(names());
      expect(await drizzleRows(db)).toEqual(before);
      expect(before).toHaveLength(names().length);
      expect(await rows(db, sql`SELECT id FROM watches`)).toEqual([{ id: "w1" }]);
      // One transaction: the one that creates migrations.applied. No migration runs.
      expect(executed.filter((s) => s.startsWith("SELECT pg_advisory_xact_lock"))).toHaveLength(1);
    });

    it("apply only the migrations whose hash is not in the drizzle table", async () => {
      const last = "20261028192436_ops_follow_up";
      const db = await drizzleStore(last);
      await migrate(db, migrationsFolder, silent);
      expect(await applied(db)).toEqual(names());
      const [carried] = await rows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM migrations.applied WHERE name <= ${last}`);
      expect(carried!.n).toBe(names().indexOf(last) + 1);
      expect(await drift(db)).toEqual([]);
    });

    it("log each hash of the drizzle table that matches no file, and carry over the others", async () => {
      const db = await drizzleStore(names().at(-1)!);
      const orphan = "0".repeat(64);
      await db.execute(sql`INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES (${orphan}, ${Date.UTC(2026, 9, 1)})`);
      const lines: string[] = [];
      await migrate(db, migrationsFolder, (line) => lines.push(line));
      expect(lines).toEqual([
        `migration: the drizzle hash ${orphan} (created_at 2026-10-01T00:00:00.000Z) matches no file, so it is not carried over to migrations.applied`,
      ]);
      expect(await applied(db)).toEqual(names());
    });
  });

  it("apply nothing on a second run", async () => {
    const db = await migratedDb();
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w1', 'WT-1', 'WT', '2026-01-01T00:00:00.000Z')`);
    const before = await rows(db, sql`SELECT name, applied_at FROM migrations.applied ORDER BY name`);
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT name, applied_at FROM migrations.applied ORDER BY name`)).toEqual(before);
    expect(await rows(db, sql`SELECT id FROM watches`)).toEqual([{ id: "w1" }]);
  });

  // Two api processes that start at the same time: the second waits on the advisory lock of the first, then
  // reads the names that the first applied. The lock must come before each read. The test reads pg_locks in
  // each transaction of the migrator, just before the read.
  it("apply each migration in a transaction of its own, which holds the advisory lock while it reads the applied names", async () => {
    const db = await emptyDb();
    const dialect = new PgDialect();
    const transactions: string[][] = [];
    // The names that each transaction inserts into migrations.applied.
    const inserted: unknown[][] = [];
    const held: unknown[][] = [];
    const spied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return (run: (tx: unknown) => Promise<unknown>) =>
          target.transaction((tx) => {
            const statements: string[] = [];
            const names: unknown[] = [];
            transactions.push(statements);
            inserted.push(names);
            return run(
              new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp !== "execute") return Reflect.get(txTarget, txProp, txReceiver);
                  return async (query: SQL) => {
                    const { sql: text, params } = dialect.sqlToQuery(query);
                    statements.push(text);
                    if (text.startsWith(`INSERT INTO "migrations"."applied"`)) names.push(...params);
                    if (text.startsWith("SELECT name FROM")) {
                      held.push(
                        await rows(txTarget, sql`SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()`),
                      );
                    }
                    return txTarget.execute(query);
                  };
                },
              }),
            );
          });
      },
    });
    await migrate(spied, migrationsFolder, silent);
    // The first transaction creates migrations.applied. Then one for each migration.
    expect(transactions).toHaveLength(1 + names().length);
    for (const statements of transactions) expect(statements[0]).toMatch(/^SELECT pg_advisory_xact_lock\(/);
    expect(inserted).toEqual([[], ...names().map((name) => [name])]);
    expect(held).toHaveLength(transactions.length);
    for (const h of held) expect(h).toEqual([{ mode: "ExclusiveLock" }]);
    // A transaction lock: the commit lets it go.
    expect(await rows(db, sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'`)).toEqual([]);
  });

  // On one PGlite, the transactions run one at a time, so this shows the result and not the wait. The
  // concurrency tests show the wait on a real Postgres.
  it("apply each migration once when two migrators start at the same time", async () => {
    const db = await emptyDb();
    await Promise.all([migrate(db, migrationsFolder, silent), migrate(db, migrationsFolder, silent)]);
    expect(await applied(db)).toEqual(names());
  });

  it("skip a migration that another migrator applied after the first read", async () => {
    const db = await emptyDb();
    const dir = withMigrations([{ name: "20990101000000_once", sql: `CREATE TABLE "once" ("id" text);` }]);
    await migrate(db, migrationsUpTo(names().at(-1)!), silent);
    // The other migrator applies the file between the first read of this one and its transaction of the file.
    let first = true;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return async (run: (tx: never) => Promise<unknown>) => {
          const result = await target.transaction(run as never);
          if (first) {
            first = false;
            await migrate(db, dir, silent);
          }
          return result;
        };
      },
    });
    await migrate(racing, dir, silent);
    expect(await applied(db)).toEqual(names(dir));
  });

  it("keep the migrations before a failed one, roll back the failed one, log the lines of those before it, and fail", async () => {
    const db = await emptyDb();
    const dir = withMigrations([
      {
        name: "20990101000000_good",
        sql: [
          `CREATE TABLE "good" ("id" text);`,
          `CREATE TABLE "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);`,
          `INSERT INTO "__migration_log" ("line") VALUES ('A line.');`,
        ].join("\n--> statement-breakpoint\n"),
      },
      { name: "20990102000000_bad", sql: [`CREATE TABLE "half" ("id" text);`, `CREATE TABLE "watches" ("id" text);`].join("\n--> statement-breakpoint\n") },
      { name: "20990103000000_after", sql: `CREATE TABLE "after" ("id" text);` },
    ]);
    const logged: string[] = [];
    await expect(migrate(db, dir, (line) => logged.push(line))).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/already exists/) },
    });
    expect(logged).toEqual(["migration: A line."]);
    expect(await tables(db)).toContain("good");
    expect(await tables(db)).not.toContain("half");
    expect(await tables(db)).not.toContain("after");
    expect(await applied(db)).toEqual(names(dir).filter((n) => n <= "20990101000000_good"));
  });

  it("log the lines of __migration_log after the commit, in order, and drop the table", async () => {
    const db = await emptyDb();
    await migrate(db, migrationsFolder, silent);
    await db.execute(
      sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w2', 'WT-2', 'WT', '2026-01-02T00:00:00.000Z'), ('w1', 'WT-1', 'WT', '2026-01-01T00:00:00.000Z')`,
    );
    const dir = withMigrations([
      {
        name: "20990101000000_log",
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

  it("log nothing for a migration that fails after it wrote to the log", async () => {
    const db = await emptyDb();
    const dir = withMigrations([
      {
        name: "20990101000000_log_bad",
        sql: [
          `CREATE TABLE "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);`,
          `INSERT INTO "__migration_log" ("line") VALUES ('A line.');`,
          `CREATE TABLE "watches" ("id" text);`,
        ].join("\n--> statement-breakpoint\n"),
      },
    ]);
    const logged: string[] = [];
    await expect(migrate(db, dir, (line) => logged.push(line))).rejects.toThrow();
    expect(logged).toEqual([]);
    expect(await tables(db)).not.toContain("__migration_log");
  });

  // The migrations are SQL, so a change of activeRunStatuses needs a new migration of the two indexes.
  it("give both run indexes the statuses of activeRunStatuses", async () => {
    const db = await migratedDb();
    for (const name of ["runs_active_issue_unique", "runs_active_watch_unique"]) {
      const [index] = await rows<{ def: string }>(db, sql`SELECT pg_get_indexdef(${name}::regclass) AS def`);
      const statuses = [...index!.def.matchAll(/'([^']+)'::text/g)].map((m) => m[1]);
      expect(statuses, name).toEqual(activeRunStatuses);
    }
  });


  it("block a second active run of an issue that has an interrupted run", async () => {
    const db = await migratedDb();
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at, done_at) VALUES ('w1', 'WT-1', 'WT', ${at}, ${at}), ('w2', 'WT-1', 'WT', ${at}, null)`);
    const addRun = (id: string, watchId: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at) VALUES (${id}, ${watchId}, 'WT-1', 'implementation', '', ${status}, ${at}, ${at}, ${at})`,
      );
    await addRun("run1", "w1", "interrupted");
    await expect(addRun("run2", "w2", "running")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_issue_unique/) },
    });
  });

  it("block a second active run in a watch, and a second watch that is not done for an issue", async () => {
    const db = await migratedDb();
    const at = "2026-01-01T00:00:00.000Z";
    const addWatch = (id: string, doneAt: string | null) =>
      db.execute(sql`INSERT INTO watches (id, issue, team, created_at, done_at) VALUES (${id}, 'WT-1', 'WT', ${at}, ${doneAt})`);
    await addWatch("w1", at);
    await addWatch("w2", null);
    await expect(addWatch("w3", null)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/watches_open_issue_unique/) },
    });
    const addRun = (id: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at) VALUES (${id}, 'w2', null, 'scoping', 'p', ${status}, ${at}, ${at}, ${at})`,
      );
    await addRun("run1", "done");
    await addRun("run2", "waiting");
    await expect(addRun("run3", "queued")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_watch_unique/) },
    });
  });

  it("block a second active run in a watch that has an interrupted run", async () => {
    const db = await migratedDb();
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w1', NULL, 'WT', ${at})`);
    const addRun = (id: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, prompt, status, created_at, updated_at, status_at) VALUES (${id}, 'w1', 'scoping', '', ${status}, ${at}, ${at}, ${at})`,
      );
    await addRun("run1", "done");
    await addRun("run2", "interrupted");
    await expect(addRun("run3", "queued")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/runs_active_watch_unique/) },
    });
  });
});
