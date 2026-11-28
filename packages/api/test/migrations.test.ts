import { PGlite } from "@electric-sql/pglite";
import { is, type SQL, sql } from "drizzle-orm";
import { pushSchema } from "drizzle-kit/api";
import { RELEASE_TEST_BRANCH } from "@watchtower/contract";
import { getTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, type RunnerTask, type RunnerTestCase } from "vitest";
import { api, type Db, migrationsFolder } from "../src/db/index.ts";
import { migrate, readMigrations } from "../src/db/migrate.ts";
import { migrationName } from "../src/db/new.ts";
import * as schema from "../src/db/schema.ts";
import { activeRunStatuses } from "../src/db/schema.ts";
import { finishRelease, releaseRoutes } from "../src/routes/releases.ts";
import { chatRoutes, chatTitleRoutes } from "../src/routes/chats.ts";
import { runRoutes } from "../src/routes/runs.ts";
import { sightingRoutes } from "../src/routes/sightings.ts";
import { watchRoutes } from "../src/routes/watches.ts";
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

// A copy of schema.ts with `edit` applied, in a folder next to this file so that its imports resolve.
async function schemaCopy(edit: (source: string) => string): Promise<Schema> {
  const source = readFileSync(new URL("../src/db/schema.ts", import.meta.url), "utf8");
  const edited = edit(source);
  expect(edited).not.toBe(source);
  const dir = mkdtempSync(join(fileURLToPath(new URL(".", import.meta.url)), ".schema-copy-"));
  dirs.push(dir);
  writeFileSync(join(dir, "schema.ts"), edited);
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
    const db = emptyDb();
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

  it("give drift for a multi-column constraint with one more column in schema.ts", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    const copy = await schemaCopy((source) =>
      source.replace(`unique("findings_review_label_unique").on(t.reviewId, t.label)`, `unique("findings_review_label_unique").on(t.reviewId, t.label, t.path)`),
    );
    expect((await drift(db, copy)).join("\n")).toMatch(/ADD CONSTRAINT "findings_review_label_unique" UNIQUE\("review_id","label","path"\)/);
  });

  it("give drift for a multi-column primary key that schema.ts no longer has", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
    const copy = await schemaCopy((source) => source.replace(`(t) => [primaryKey({ columns: [t.issue, t.blocker] })],`, `() => [],`));
    expect((await drift(db, copy)).join("\n")).toMatch(/DROP CONSTRAINT "issue_blockers_issue_blocker_pk"/);
  });

  it("give the SQL of a column that is in schema.ts and in no migration, and pass after a migration of that SQL", async () => {
    const db = emptyDb();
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
    const db = emptyDb();
    const dir = withMigrations([{ name: "20990101000000_later", sql: `CREATE TABLE "later" ("id" text);` }]);
    await migrate(db, dir, silent);
    expect(await tables(db)).toEqual(expect.arrayContaining(["runs", "watches", "questions", "later"]));
    expect(await applied(db)).toEqual(names(dir));
    const [at] = await rows<{ now: boolean }>(db, sql`SELECT bool_and(applied_at <= now()) AS now FROM migrations.applied`);
    expect(at).toEqual({ now: true });
  });

  it("apply a migration whose name is before the name of the newest applied one", async () => {
    const db = emptyDb();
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
      const db = emptyDb();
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
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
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
    const db = emptyDb();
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
    const db = emptyDb();
    await Promise.all([migrate(db, migrationsFolder, silent), migrate(db, migrationsFolder, silent)]);
    expect(await applied(db)).toEqual(names());
  });

  it("skip a migration that another migrator applied after the first read", async () => {
    const db = emptyDb();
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
    const db = emptyDb();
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
    const db = emptyDb();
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
    const db = emptyDb();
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

  // Before 20261028055536_open_watch_unique, an issue can have two watches that are not done. The
  // migration keeps the watch with an active run, else the newest, and marks the others done.
  it("keep one open watch for each issue, mark the others done and log them", async () => {
    const db = emptyDb();
    const dir = migrationsUpTo("20261027175001_question_issue_null");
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
      expect(await applied(db)).toHaveLength(names().indexOf(before) + 1);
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
      expect(await applied(db)).toHaveLength(names().indexOf(before) + 1);
    });

    // The cast takes these special inputs of Postgres as times. 'infinity' then has no ISO string.
    it.each(["now", "infinity"])("fail on the special input %j, name the column, and change nothing", async (value) => {
      const { db } = await textStore(value);
      const columns = await timestampColumns(db);

      await expect(migrate(db, migrationsFolder, silent)).rejects.toMatchObject({
        cause: { message: expect.stringMatching(new RegExp(`^Column runs\\.claimed_at has a value that is not a time: "${value}"$`)) },
      });
      expect(await timestampColumns(db)).toEqual(columns);
      expect(await applied(db)).toHaveLength(names().indexOf(before) + 1);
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
      expect(await applied(db)).toHaveLength(names().indexOf(before) + 1);
    });
  });

  it("block a second active run of an issue that has an interrupted run", async () => {
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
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
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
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
    const db = emptyDb();
    await migrate(db, migrationsFolder, silent);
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

  it("give decided_at the created_at of each filed, dropped or fixed extraction, and null to the others", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261028081934_extraction_hints");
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

  // A run from before the cwd column ran in its worktree. A run with no worktree ran in the checkout of the runner,
  // which the store does not know, so its cwd stays null.
  it("give cwd the worktree of each old run that has a session and a worktree, and null to the others", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261108015029_search_injection");
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w', 'WT-1', ${at})`);
    const addRun = (id: string, worktree: string | null, session: string | null) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, worktree, sdk_session_id, created_at, updated_at) VALUES (${id}, 'w', 'WT-1', 'implementation', '', 'done', ${worktree}, ${session}, ${at}, ${at})`,
      );
    await addRun("both", "/repo/.worktrees/wt-1", "sdk-1");
    await addRun("no-session", "/repo/.worktrees/wt-1", null);
    await addRun("no-worktree", null, "sdk-2");
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, cwd FROM runs ORDER BY id`)).toEqual([
      { id: "both", cwd: "/repo/.worktrees/wt-1" },
      { id: "no-session", cwd: null },
      { id: "no-worktree", cwd: null },
    ]);
  });

  it("make the one-row reports, the lease and the issue sync rows the rows of WT, and copy the first sync to each team of the stored issues", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261110071046_drop_runs_worktree_idx"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-02T00:00:00.000Z";
    await db.execute(
      sql`INSERT INTO runner_report (id, claim_stop_reason, claim_stop_since, claim_retry_at, reported_at, lease_runner, lease_pid, lease_expires_at) VALUES (1, 'stopped', ${at}, ${later}, ${at}, 'runner-a', 7, ${later})`,
    );
    await db.execute(sql`INSERT INTO checkout_report (id, status, base, reported_at) VALUES (1, 'current', 'main', ${at})`);
    await db.execute(sql`INSERT INTO disk_report (id, min_free, disks, held, reported_at) VALUES (1, 5, '[]', false, ${at})`);
    await db.execute(sql`INSERT INTO stacks_report (id, stacks, error, reported_at) VALUES (1, '[]', null, ${at})`);
    await db.execute(sql`INSERT INTO issue_sync (id, first_sync_at) VALUES (1, ${at})`);
    await db.execute(sql`INSERT INTO issue_sync_status (id, last_sync_at) VALUES (1, ${later})`);
    for (const [key, team] of [["WT-1", "WT"], ["NS-1", "NS"], ["NS-2", "NS"]]) {
      await db.execute(
        sql`INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at) VALUES (${key}, ${team}, '', 'Todo', '[]', '', '[]', ${at}, ${at})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    expect(
      await rows(db, sql`SELECT team, claim_stop_reason, lease_runner, lease_pid, repo, contract FROM runner_report`),
    ).toEqual([{ team: "WT", claim_stop_reason: "stopped", lease_runner: "runner-a", lease_pid: 7, repo: null, contract: null }]);
    for (const table of ["checkout_report", "disk_report", "stacks_report", "issue_sync_status"]) {
      expect(await rows(db, sql`SELECT team FROM ${sql.identifier(table)}`)).toEqual([{ team: "WT" }]);
    }
    const firstSyncs = await rows<{ team: string; first_sync_at: string | Date }>(
      db,
      sql`SELECT team, first_sync_at FROM issue_sync ORDER BY team`,
    );
    expect(firstSyncs.map((r) => ({ team: r.team, at: new Date(r.first_sync_at).toISOString() }))).toEqual([
      { team: "NS", at },
      { team: "WT", at },
    ]);
  });

  it("give each watch the prefix of the key of its issue, and WT to a watch with no issue", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261113154612_team_runner"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(
      sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', ${at}), ('w2', 'NS-12', ${at}), ('w3', NULL, ${at}), ('w4', 'ABC-3', ${at})`,
    );
    // Up to the migration of the team: the chats migration moves w3 to chats.
    await migrate(db, migrationsUpTo("20261113161010_watch_team"), silent);
    expect(await rows(db, sql`SELECT id, team FROM watches ORDER BY id`)).toEqual([
      { id: "w1", team: "WT" },
      { id: "w2", team: "NS" },
      { id: "w3", team: "WT" },
      { id: "w4", team: "ABC" },
    ]);
  });

  it("make the supervisor report of the store the report of WT", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261113161010_watch_team"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO supervisor_report (id, pid, reported_at) VALUES (1, 42, ${at})`);
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT team, pid FROM supervisor_report`)).toEqual([{ team: "WT", pid: 42 }]);
  });

  it("make no first sync on a store with no first sync", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261110071046_drop_runs_worktree_idx"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(
      sql`INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at) VALUES ('NS-1', 'NS', '', 'Todo', '[]', '', '[]', ${at}, ${at})`,
    );
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT team FROM issue_sync`)).toEqual([]);
    expect(await rows(db, sql`SELECT team FROM runner_report`)).toEqual([]);
  });

  it("give each old run a null stopped_at", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261108033258_run_cwd");
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    // One watch for each run: a watch has one active run at most.
    for (const status of ["done", "failed", "interrupted", "queued", "running", "waiting"]) {
      await db.execute(sql`INSERT INTO watches (id, created_at) VALUES (${status}, ${at})`);
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, prompt, status, created_at, updated_at) VALUES (${status}, ${status}, 'implementation', '', ${status}, ${at}, ${at})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    const after = await rows<{ id: string; stopped_at: string | null }>(db, sql`SELECT id, stopped_at FROM runs ORDER BY id`);
    expect(after).toEqual(
      ["done", "failed", "interrupted", "queued", "running", "waiting"].map((id) => ({ id, stopped_at: null })),
    );
    const [column] = await rows<{ is_nullable: string; column_default: string | null }>(
      db,
      sql`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'runs' AND column_name = 'stopped_at'`,
    );
    expect(column).toEqual({ is_nullable: "YES", column_default: null });
  });

  it("clear the issue of each chat, open or done, of its runs and of its questions, and the watch of its sightings", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261113180620_issue_previous_keys"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    for (const key of ["WT-7", "WT-8", "WT-9"]) {
      await db.execute(
        sql`INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at) VALUES (${key}, 'WT', '', 'Todo', '[]', '', '[]', ${at}, ${at})`,
      );
    }
    // An open chat on WT-7, a done chat on WT-8, and a scoping watch on WT-9 that keeps its issue.
    await db.execute(
      sql`INSERT INTO watches (id, issue, team, created_at, done_at) VALUES ('open', 'WT-7', 'WT', ${at}, NULL), ('done', 'WT-8', 'WT', ${at}, ${at}), ('scope', 'WT-9', 'WT', ${at}, NULL)`,
    );
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES ('open', 'open', 'WT-7', 'chat', 'Hi', 'waiting', ${at}, ${at}), ('done', 'done', 'WT-8', 'chat', 'Hi', 'done', ${at}, ${at}), ('scope', 'scope', 'WT-9', 'scoping', '', 'waiting', ${at}, ${at})`,
    );
    for (const run of ["open", "done", "scope"]) {
      await db.execute(
        sql`INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, created_at) SELECT ${run}, ${run}, issue, 'Which?', '[]', 'a', '', 'open', ${at} FROM runs WHERE id = ${run}`,
      );
    }
    // The sighting of a chat stays watched and loses its watch. The sighting of the scoping watch keeps its watch.
    await db.execute(
      sql`INSERT INTO sightings (id, issue, status, watch_id, created_at, decided_at) VALUES ('s7', 'WT-7', 'watched', 'open', ${at}, ${at}), ('s9', 'WT-9', 'watched', 'scope', ${at}, ${at})`,
    );
    await migrate(db, migrationsUpTo("20261114013326_chat_no_issue"), silent);
    expect(await rows(db, sql`SELECT id, issue FROM watches ORDER BY id`)).toEqual([
      { id: "done", issue: null },
      { id: "open", issue: null },
      { id: "scope", issue: "WT-9" },
    ]);
    expect(await rows(db, sql`SELECT id, issue FROM runs ORDER BY id`)).toEqual([
      { id: "done", issue: null },
      { id: "open", issue: null },
      { id: "scope", issue: "WT-9" },
    ]);
    expect(await rows(db, sql`SELECT id, issue FROM questions ORDER BY id`)).toEqual([
      { id: "done", issue: null },
      { id: "open", issue: null },
      { id: "scope", issue: "WT-9" },
    ]);
    expect(await rows(db, sql`SELECT id, status, watch_id FROM sightings ORDER BY id`)).toEqual([
      { id: "s7", status: "watched", watch_id: null },
      { id: "s9", status: "watched", watch_id: "scope" },
    ]);
    // The chats migration moves both chats to chats (ADR 0038).
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id FROM watches ORDER BY id`)).toEqual([{ id: "scope" }]);
    const post = (routes: { request: (path: string, init: RequestInit) => Response | Promise<Response> }, path: string, body: unknown) =>
      routes.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // The done chat opens again as a chat with no issue.
    const opened = await post(chatRoutes(api(db)), "/done/open", {});
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ id: "done", closedAt: null });
    // A scoping watch on the issue of the open chat, and a dev watch on the issue of the done chat, start.
    const routes = watchRoutes(api(db));
    const scoping = await post(routes, "/", { issue: "WT-7", kind: "scoping" });
    expect(scoping.status).toBe(201);
    expect((await scoping.json()).watch.issue).toBe("WT-7");
    const dev = await post(routes, "/", { issue: "WT-8", kind: "dev" });
    expect(dev.status).toBe(201);
    expect((await dev.json()).run).toMatchObject({ kind: "dev", issue: "WT-8" });
  });

  it("give each old run a null handoff_shape and handoff_outcome, and each old watch a false full_handoff, and the reads show them", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261109172930_watch_started_by");
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    // An issue for each watch: the chats migration moves a watch with no issue to chats.
    for (const [n, kind] of ["handoff", "implementation"].entries()) {
      await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES (${kind}, ${`WT-${n + 1}`}, ${at})`);
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, prompt, status, created_at, updated_at) VALUES (${kind}, ${kind}, ${kind}, '', 'done', ${at}, ${at})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    const store = api(db);
    for (const kind of ["handoff", "implementation"]) {
      const watch = await (await watchRoutes(store).request(`/${kind}`)).json();
      expect(watch.fullHandoff).toBe(false);
      expect(watch.runs.map((r: { handoffShape: unknown }) => r.handoffShape)).toEqual([null]);
      expect(watch.runs.map((r: { handoffOutcome: unknown }) => r.handoffOutcome)).toEqual([null]);
      const run = await (await runRoutes(store).request(`/${kind}`)).json();
      expect(run.handoffShape).toBeNull();
      expect(run.handoffOutcome).toBeNull();
    }
  });

  // A chat is its own entity (ADR 0038).
  it("move each chat and each watch with no issue and no ops or check run to chats, with its rows", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261113180620_issue_previous_keys"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    const done = "2026-01-02T00:00:00.000Z";
    const watch = (id: string, issue: string | null, doneAt: string | null = null) =>
      db.execute(sql`INSERT INTO watches (id, issue, team, created_at, done_at, started_by) VALUES (${id}, ${issue}, 'WT', ${at}, ${doneAt}, 'user')`);
    const run = (id: string, watchId: string, kind: string, status: string, issue: string | null = null) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${id}, ${watchId}, ${issue}, ${kind}, 'Look', ${status}, ${at}, ${at})`,
      );
    // An open chat with each kind of row, and a sighting.
    await watch("open", null);
    await run("open-run", "open", "chat", "done");
    await db.execute(sql`INSERT INTO messages (id, watch_id, author, run_id, text, created_at) VALUES ('m1', 'open', 'user', NULL, 'Hi', ${at})`);
    await db.execute(
      sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at) VALUES ('e1', 'open', 'open-run', 'T', 'B', 'WT', 'unfiled', ${at})`,
    );
    await db.execute(
      sql`INSERT INTO searches (id, watch_id, run_id, question, status, summary, sources, queries, fetched, created_at) VALUES ('s1', 'open', 'open-run', 'Q', 'done', 'S', '[]', '[]', '[]', ${at})`,
    );
    await db.execute(sql`INSERT INTO suggestions (id, watch_id, run_id, items, created_at) VALUES ('g1', 'open', 'open-run', '[]', ${at})`);
    await db.execute(
      sql`INSERT INTO sightings (id, issue, status, message, watch_id, created_at, decided_at) VALUES ('si1', 'WT-5', 'watched', 'Go', 'open', ${at}, ${at})`,
    );
    // A done chat that got an issue by a link, its watched sighting, and a later open watch on the issue.
    await watch("done", "WT-6", done);
    await run("done-run", "done", "chat", "done", "WT-6");
    await db.execute(
      sql`INSERT INTO sightings (id, issue, status, message, watch_id, created_at, decided_at) VALUES ('si2', 'WT-6', 'watched', 'Go', 'done', ${at}, ${at})`,
    );
    await watch("later", "WT-6");
    await run("later-run", "later", "scoping", "done", "WT-6");
    // An old watch with no issue and a waiting scoping run, with a check, a watched sighting, and an extraction of
    // another watch that started it. The chat_no_issue migration does not change its sighting: it has no chat run.
    await watch("old", null);
    await run("old-run", "old", "scoping", "waiting");
    await db.execute(
      sql`INSERT INTO sightings (id, issue, status, message, watch_id, created_at, decided_at) VALUES ('si3', 'WT-10', 'watched', 'Go', 'old', ${at}, ${at})`,
    );
    await db.execute(
      sql`INSERT INTO checks (id, watch_id, run_id, title, body, status, created_at) VALUES ('k-old', 'old', 'old-run', 'Check it', 'Open the page.', 'open', ${at})`,
    );
    // A chat with an open question and an ask.
    await watch("asked", null);
    await run("asked-run", "asked", "chat", "waiting");
    await db.execute(
      sql`INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, created_at) VALUES ('q1', 'asked-run', NULL, 'Which?', '[]', 'a', '', 'open', ${at})`,
    );
    await db.execute(
      sql`INSERT INTO asks (id, watch_id, run_id, title, body, status, created_at) VALUES ('k1', 'asked', 'asked-run', 'Merge', 'Merge it.', 'open', ${at})`,
    );
    // The watches that stay: a watch with an issue, an ops watch and a check watch.
    await watch("issue", "WT-1");
    await run("issue-run", "issue", "scoping", "done", "WT-1");
    await watch("ops", null);
    await run("ops-run", "ops", "ops", "done");
    await watch("check", null);
    await run("check-run", "check", "check", "done");
    await db.execute(
      sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, started_watch_id, created_at) VALUES ('e2', 'issue', 'issue-run', 'T', 'B', 'WT', 'filed', 'old', ${at})`,
    );

    const lines: string[] = [];
    await migrate(db, migrationsFolder, (line) => lines.push(line));
    // A check of a moved watch is dropped: no release runs it.
    expect(await rows(db, sql`SELECT id FROM checks`)).toEqual([]);
    expect(lines).toEqual(expect.arrayContaining([expect.stringContaining("Check k-old of a moved chat is dropped: no release runs it.")]));
    // The extraction stays on its watch, and loses the moved watch that it started.
    expect(await rows(db, sql`SELECT watch_id, chat_id, started_watch_id FROM extractions WHERE id = 'e2'`)).toEqual([
      { watch_id: "issue", chat_id: null, started_watch_id: null },
    ]);

    expect(await rows(db, sql`SELECT id FROM watches ORDER BY id`)).toEqual([{ id: "check" }, { id: "issue" }, { id: "later" }, { id: "ops" }]);
    const chat = (id: string, closedAt: string | null) => ({ id, team: "WT", started_by: "user", created: true, closed_at: closedAt });
    expect(
      await rows(db, sql`SELECT id, team, started_by, created_at = ${at}::timestamptz AS created, to_char(closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS closed_at FROM chats ORDER BY id`),
    ).toEqual([chat("asked", null), chat("done", "2026-01-02"), chat("old", null), chat("open", null)]);
    expect(await rows(db, sql`SELECT id, watch_id, chat_id, kind, issue, status FROM runs ORDER BY id`)).toEqual([
      { id: "asked-run", watch_id: null, chat_id: "asked", kind: "chat", issue: null, status: "done" },
      { id: "check-run", watch_id: "check", chat_id: null, kind: "check", issue: null, status: "done" },
      { id: "done-run", watch_id: null, chat_id: "done", kind: "chat", issue: null, status: "done" },
      { id: "issue-run", watch_id: "issue", chat_id: null, kind: "scoping", issue: "WT-1", status: "done" },
      { id: "later-run", watch_id: "later", chat_id: null, kind: "scoping", issue: "WT-6", status: "done" },
      { id: "old-run", watch_id: null, chat_id: "old", kind: "chat", issue: null, status: "done" },
      { id: "open-run", watch_id: null, chat_id: "open", kind: "chat", issue: null, status: "done" },
      { id: "ops-run", watch_id: "ops", chat_id: null, kind: "ops", issue: null, status: "done" },
    ]);
    for (const table of ["messages", "extractions", "searches", "suggestions", "asks"]) {
      expect(await rows(db, sql`SELECT watch_id, chat_id FROM ${sql.identifier(table)} WHERE id <> 'e2'`), table).toEqual([
        { watch_id: null, chat_id: table === "asks" ? "asked" : "open" },
      ]);
    }
    expect(await rows(db, sql`SELECT status, answered_by, answer_text FROM questions`)).toEqual([
      { status: "answered", answered_by: "watchtower", answer_text: "The chat moved to its own page (ADR 0038). No run reads this answer." },
    ]);
    expect(await rows(db, sql`SELECT status FROM asks`)).toEqual([{ status: "open" }]);
    // A sighting of a moved chat stays watched, with no watch (ADR 0037). It does not go back to the inbox.
    const decided = { status: "watched", watch_id: null, decided: true };
    expect(await rows(db, sql`SELECT id, status, watch_id, decided_at = ${at}::timestamptz AS decided FROM sightings ORDER BY id`)).toEqual([
      { id: "si1", ...decided },
      { id: "si2", ...decided },
      { id: "si3", ...decided },
    ]);
    // Exactly one of watch_id and chat_id.
    await expect(db.execute(sql`INSERT INTO messages (id, author, text, created_at) VALUES ('m2', 'user', 'Hi', ${at})`)).rejects.toThrow();
    await expect(
      db.execute(sql`INSERT INTO messages (id, watch_id, chat_id, author, text, created_at) VALUES ('m3', 'issue', 'open', 'user', 'Hi', ${at})`),
    ).rejects.toThrow();
    // The api reads the moved chat.
    const store = api(db);
    const moved = await (await chatRoutes(store).request("/open")).json();
    expect(moved).toMatchObject({ id: "open", runs: [{ id: "open-run", chatId: "open" }], searches: [{ id: "s1" }], suggestions: [{ id: "g1" }] });
    expect(await (await sightingRoutes(store).request("/?status=open")).json()).toEqual([]);
  });

  it("change the kind of each stored implementation run to dev, and keep the other kinds", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261114052826_runner_drain");
    await migrate(db, before, silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w', 'WT-1', 'WT', ${at})`);
    for (const [id, kind] of [
      ["impl-1", "implementation"],
      ["impl-2", "implementation"],
      ["scoping-1", "scoping"],
      ["handoff-1", "handoff"],
    ]) {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${id}, 'w', 'WT-1', ${kind}, '', 'done', ${at}, ${at})`,
      );
    }
    await db.execute(sql`INSERT INTO runs (id, watch_id, issue, prompt, status, created_at, updated_at) VALUES ('none-1', 'w', 'WT-1', '', 'done', ${at}, ${at})`);
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, kind FROM runs ORDER BY id`)).toEqual([
      { id: "handoff-1", kind: "handoff" },
      { id: "impl-1", kind: "dev" },
      { id: "impl-2", kind: "dev" },
      { id: "none-1", kind: null },
      { id: "scoping-1", kind: "scoping" },
    ]);
    // The api reads the changed runs.
    const watch = await (await watchRoutes(api(db)).request("/w")).json();
    expect(watch.runs.map((r: { id: string; kind: string | null }) => [r.id, r.kind]).sort()).toEqual([
      ["handoff-1", "handoff"],
      ["impl-1", "dev"],
      ["impl-2", "dev"],
      ["none-1", null],
      ["scoping-1", "scoping"],
    ]);
  });

  it("give each old run a status_at equal to its updated_at, NOT NULL, and the reads show it", async () => {
    const db = emptyDb();
    const before = migrationsUpTo("20261114122648_run_kind_dev");
    await migrate(db, before, silent);
    const created = "2026-01-01T00:00:00.000Z";
    // One watch for each run: a watch has one active run at most. Each run has its own updated_at.
    const statuses = ["done", "failed", "interrupted", "queued", "running", "waiting"];
    for (const [i, status] of statuses.entries()) {
      await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES (${status}, ${`WT-${i + 1}`}, 'WT', ${created})`);
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at) VALUES (${status}, ${status}, ${`WT-${i + 1}`}, 'dev', '', ${status}, ${created}, ${`2026-01-0${i + 2}T00:00:00.000Z`})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    const after = await rows<{ id: string; same: boolean }>(db, sql`SELECT id, status_at = updated_at AS same FROM runs ORDER BY id`);
    expect(after).toEqual(statuses.map((id) => ({ id, same: true })));
    const [column] = await rows<{ is_nullable: string; column_default: string | null }>(
      db,
      sql`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'runs' AND column_name = 'status_at'`,
    );
    expect(column).toEqual({ is_nullable: "NO", column_default: null });
    const read = await (await runRoutes(api(db)).request("/")).json();
    expect(read.map((r: { id: string; statusAt: string; updatedAt: string }) => [r.id, r.statusAt === r.updatedAt]).sort()).toEqual(
      statuses.map((id) => [id, true]),
    );
    expect(read.find((r: { id: string }) => r.id === "done").statusAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("give each past chat no summary title and no request: the reads show the prompt title, and the runner lists it", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261115095525_runs_worktree_name_newest"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    for (const id of ["open", "closed"]) {
      await db.execute(sql`INSERT INTO chats (id, team, created_at, closed_at) VALUES (${id}, 'WT', ${at}, ${id === "closed" ? at : null})`);
      await db.execute(
        sql`INSERT INTO runs (id, chat_id, kind, prompt, status, created_at, updated_at, status_at) VALUES (${id}, ${id}, 'chat', ${`Chat ${id}`}, 'done', ${at}, ${at}, ${at})`,
      );
      await db.execute(
        sql`INSERT INTO messages (id, chat_id, author, run_id, text, created_at) VALUES (${id}, ${id}, 'agent', ${id}, 'On it', ${at})`,
      );
    }
    await migrate(db, migrationsFolder, silent);
    const after = await rows(db, sql`SELECT id, summary_title, summary_title_model, summary_title_at, title_requested_at FROM chats ORDER BY id`);
    expect(after).toEqual(
      ["closed", "open"].map((id) => ({ id, summary_title: null, summary_title_model: null, summary_title_at: null, title_requested_at: null })),
    );
    const read = await (await chatRoutes(api(db)).request("/open")).json();
    expect(read).toMatchObject({ title: "Chat open", titleSource: "prompt", titleRefreshing: false, extractions: { filed: 0, total: 0 } });
    const pending = await (await chatTitleRoutes(api(db)).request("/pending?team=WT")).json();
    expect(pending.map((p: { chatId: string }) => p.chatId).sort()).toEqual(["closed", "open"]);
  });
  // An older version keeps its value: a version does not change (ADR 0036). The open watch of the old test PR of the
  // team becomes done, and its active run stops.
  it("give each team whose current settings version has a releaseTestPr a new version with releaseCheckWrites on, end the watch of the old test PR, stop its active run, and log it", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261115142026_chat_summary_title"), silent);
    await db.execute(sql`DELETE FROM team_settings_versions`);
    const at = "2026-01-01T00:00:00.000Z";
    const versions: Array<[string, string, number, Record<string, unknown>]> = [
      ["wt1", "WT", 1, { maxRuns: 5, releaseTestPr: null }],
      ["wt2", "WT", 2, { maxRuns: 3, releaseTestPr: 123 }],
      ["ns1", "NS", 1, { maxRuns: 4, releaseTestPr: 7 }],
      ["ns2", "NS", 2, { maxRuns: 4, releaseTestPr: null }],
      ["xx1", "XX", 1, { maxRuns: 2 }],
    ];
    for (const [id, team, number, settings] of versions) {
      await db.execute(
        sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (${id}, ${team}, ${number}, '', ${JSON.stringify(settings)}::jsonb, ${at})`,
      );
    }
    // The open watch of the old test PR #123 of WT becomes done. A watch of another PR, a watch of #123 of another team
    // and a done watch of #123 do not change.
    const pr = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    const watchRows: Array<[string, string, string, string, string | null]> = [
      ["wtest", "WT-1", "WT", pr(123), null],
      ["wother", "WT-2", "WT", pr(1234), null],
      ["wdone", "WT-3", "WT", pr(123), at],
      ["nother", "NS-1", "NS", pr(123), null],
    ];
    for (const [id, issue, team, prUrl, doneAt] of watchRows) {
      await db.execute(sql`INSERT INTO watches (id, issue, team, created_at, pr_url, done_at) VALUES (${id}, ${issue}, ${team}, ${at}, ${prUrl}, ${doneAt})`);
    }
    // The waiting run of wtest stops as stopRun stops it, and its Fix here message is withdrawn. The waiting run of
    // wother does not change.
    for (const [id, watchId, issue] of [["rtest", "wtest", "WT-1"], ["rother", "wother", "WT-2"]]) {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at, turn_wakeup_id, forced_at) VALUES (${id}, ${watchId}, ${issue}, 'handoff', '', 'waiting', ${at}, ${at}, ${at}, 'turn', ${at})`,
      );
      await db.execute(sql`INSERT INTO messages (id, watch_id, author, text, created_at) VALUES (${`m-${id}`}, ${watchId}, 'user', 'Fix here', ${at})`);
      await db.execute(
        sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, created_at, fix_message_id) VALUES (${`x-${id}`}, ${watchId}, ${id}, 't', 'b', 'WT', 'fixing', ${at}, ${`m-${id}`})`,
      );
      await db.execute(
        sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at) VALUES (${`q-${id}`}, ${id}, 'question-answered', 'q', ${at}), (${`c-${id}`}, ${id}, 'chat-reply', ${`m-${id}`}, ${at}), (${`s-${id}`}, ${id}, 'send-replies', 'r', ${at})`,
      );
    }
    const logged: string[] = [];
    await migrate(db, migrationsFolder, (line) => logged.push(line));
    const after = await rows(db, sql`SELECT team, number, note, settings FROM team_settings_versions ORDER BY team, number`);
    expect(after).toEqual([
      { team: "NS", number: 1, note: "", settings: { maxRuns: 4, releaseTestPr: 7 } },
      { team: "NS", number: 2, note: "", settings: { maxRuns: 4, releaseTestPr: null } },
      { team: "WT", number: 1, note: "", settings: { maxRuns: 5, releaseTestPr: null } },
      { team: "WT", number: 2, note: "", settings: { maxRuns: 3, releaseTestPr: 123 } },
      { team: "WT", number: 3, note: "WT-926: releaseCheckWrites on, from the test PR #123", settings: { maxRuns: 3, releaseCheckWrites: true } },
      { team: "XX", number: 1, note: "", settings: { maxRuns: 2 } },
    ]);
    expect(logged).toContain("migration: team settings WT v3: WT-926: releaseCheckWrites on, from the test PR #123. The merge check no longer holds the old test PR.");
    expect(logged).toContain(
      `migration: watch wtest of WT-1 on the old test PR ${pr(123)} is done: the runner does not merge the PR, but the merge check no longer holds it from a merge. Close the PR by hand.`,
    );
    expect(logged.filter((line) => line.startsWith("migration: watch "))).toHaveLength(1);
    const watched = await rows(db, sql`SELECT id, done_at IS NOT NULL AS done, done_by, done_via, done_reason FROM watches ORDER BY id`);
    expect(watched).toEqual([
      { id: "nother", done: false, done_by: null, done_via: null, done_reason: null },
      { id: "wdone", done: true, done_by: null, done_via: null, done_reason: null },
      { id: "wother", done: false, done_by: null, done_via: null, done_reason: null },
      { id: "wtest", done: true, done_by: "watchtower", done_via: null, done_reason: null },
    ]);
    expect(logged).toContain("migration: run rtest of WT-1 on the watch wtest of the old test PR is stopped: the watch becomes done.");
    expect(logged.filter((line) => line.startsWith("migration: run "))).toHaveLength(1);
    const stopped = await rows(
      db,
      sql`SELECT id, status, error, stopped_at IS NOT NULL AS stopped, stopped_by, stopped_via, turn_wakeup_id, forced_at IS NULL AS unforced FROM runs ORDER BY id`,
    );
    expect(stopped).toEqual([
      { id: "rother", status: "waiting", error: null, stopped: false, stopped_by: null, stopped_via: null, turn_wakeup_id: "turn", unforced: false },
      {
        id: "rtest",
        status: "failed",
        error: "WT-926: the watch of the old test PR ended.",
        stopped: true,
        stopped_by: "watchtower",
        stopped_via: null,
        turn_wakeup_id: null,
        unforced: true,
      },
    ]);
    // The wakeups that start a turn get an ack with delivered false; send-replies stays, as in stopRun.
    const woken = await rows(db, sql`SELECT run_id, reason, ref_id, acked_at IS NOT NULL AS acked, delivered FROM wakeups ORDER BY run_id, reason`);
    expect(woken).toEqual([
      { run_id: "rother", reason: "chat-reply", ref_id: "m-rother", acked: false, delivered: true },
      { run_id: "rother", reason: "question-answered", ref_id: "q", acked: false, delivered: true },
      { run_id: "rother", reason: "send-replies", ref_id: "r", acked: false, delivered: true },
      { run_id: "rtest", reason: "chat-reply", ref_id: "m-rtest", acked: true, delivered: false },
      { run_id: "rtest", reason: "question-answered", ref_id: "q", acked: true, delivered: false },
      { run_id: "rtest", reason: "run-stopped", ref_id: "rtest", acked: false, delivered: true },
      { run_id: "rtest", reason: "send-replies", ref_id: "r", acked: false, delivered: true },
    ]);
    const fixes = await rows(
      db,
      sql`SELECT x.id, x.status, m.withdrawn_at IS NOT NULL AS withdrawn FROM extractions x JOIN messages m ON m.id = x.fix_message_id ORDER BY x.id`,
    );
    expect(fixes).toEqual([
      { id: "x-rother", status: "fixing", withdrawn: false },
      { id: "x-rtest", status: "unfiled", withdrawn: true },
    ]);
  });

  it("give the commits null to each closed exchange with commits [], and keep a list with commits", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261127150238_message_notes"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w1', 'WT-1', 'WT', ${at})`);
    await db.execute(
      sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at) VALUES ('run1', 'w1', 'WT-1', 'dev', '', 'done', ${at}, ${at}, ${at})`,
    );
    const facts = (commits: unknown[]) =>
      JSON.stringify({ toolCalls: 0, toolErrors: 0, denied: 0, filesEdited: [], subagents: 0, durationMs: 0, trail: [], commits });
    const commit = { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 };
    const addExchange = (id: string, n: number, value: string | null) =>
      db.execute(
        sql`INSERT INTO exchanges (id, run_id, watch_id, n, input, input_text, activity_seq, message_seq, question_seq, duration_ms, facts, "end", started_at, ended_at)
            VALUES (${id}, 'run1', 'w1', ${n}, 'start', '', 0, 0, 0, 0, ${value}::jsonb, ${value === null ? null : "done"}, ${at}, ${value === null ? null : at})`,
      );
    await addExchange("none", 1, facts([]));
    await addExchange("some", 2, facts([commit]));
    await addExchange("open", 3, null);
    await migrate(db, migrationsFolder, silent);
    const stored = await rows<{ id: string; commits: unknown }>(db, sql`SELECT id, facts -> 'commits' AS commits FROM exchanges ORDER BY n`);
    expect(stored).toEqual([
      { id: "none", commits: null },
      { id: "some", commits: [commit] },
      { id: "open", commits: null },
    ]);
    const facts1 = await rows<{ facts: { commits: unknown } }>(db, sql`SELECT facts FROM exchanges WHERE id = 'none'`);
    expect(facts1[0]!.facts).toHaveProperty("commits", null);
  });

  it("give each watch with a PR one row of the PR log from pr_url, pr_opened_at and pr_merged_at, with closed_at null", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261127164500_held_by_paths"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    const opened = "2026-01-02T00:00:00.000Z";
    const merged = "2026-01-03T00:00:00.000Z";
    const pr = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    await db.execute(
      sql`INSERT INTO watches (id, issue, team, created_at, pr_url, pr_opened_at, pr_merged_at) VALUES
            ('open', 'WT-1', 'WT', ${at}, ${pr(1)}, ${opened}, NULL),
            ('merged', 'WT-2', 'WT', ${at}, ${pr(2)}, ${opened}, ${merged}),
            ('no-opened', 'WT-3', 'WT', ${at}, ${pr(3)}, NULL, NULL),
            ('no-pr', 'WT-4', 'WT', ${at}, NULL, NULL, NULL)`,
    );
    await migrate(db, migrationsFolder, silent);
    const log = await rows(
      db,
      sql`SELECT watch_id, url, opened_at = ${opened} AS opened, opened_at = ${at} AS created, merged_at = ${merged} AS merged, closed_at FROM watch_prs ORDER BY watch_id`,
    );
    expect(log).toEqual([
      { watch_id: "merged", url: pr(2), opened: true, created: false, merged: true, closed_at: null },
      { watch_id: "no-opened", url: pr(3), opened: false, created: true, merged: null, closed_at: null },
      { watch_id: "open", url: pr(1), opened: true, created: false, merged: null, closed_at: null },
    ]);
  });

  it("give each sighting the team of the row of its issue, else the prefix of its key, and each sync status a null Linear team", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261128040729_issue_sync_project"), silent);
    const at = "2026-01-01T00:00:00.000Z";
    await db.execute(
      sql`INSERT INTO issues (key, team, title, status, labels, description, prs, updated_at, synced_at) VALUES ('DEV-1', 'NS', '', 'Todo', '[]', '', '[]', ${at}, ${at})`,
    );
    await db.execute(
      sql`INSERT INTO sightings (id, issue, status, created_at) VALUES ('row', 'DEV-1', 'open', ${at}), ('no-row', 'WT-9', 'dismissed', ${at})`,
    );
    await db.execute(sql`INSERT INTO issue_sync_status (team, last_sync_at) VALUES ('NS', ${at})`);
    await migrate(db, migrationsFolder, silent);
    expect(await rows(db, sql`SELECT id, team FROM sightings ORDER BY id`)).toEqual([
      { id: "no-row", team: "WT" },
      { id: "row", team: "NS" },
    ]);
    expect(await rows(db, sql`SELECT team, linear_team FROM issue_sync_status`)).toEqual([{ team: "NS", linear_team: null }]);
  });

  it("give test_pr true to each watch whose newest run with a branch is on RELEASE_TEST_BRANCH, and false to the others", async () => {
    const db = emptyDb();
    await migrate(db, migrationsUpTo("20261128040729_issue_sync_project"), silent);
    const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
    const watchesOf = ["test", "test-then-null", "test-then-other", "other-then-test", "other", "none"];
    for (const [n, id] of watchesOf.entries()) {
      await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES (${id}, ${`WT-${n + 1}`}, 'WT', ${at(0)})`);
    }
    const run = (id: string, watch: string, branch: string | null, s: number) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, kind, prompt, status, branch, created_at, updated_at, status_at) VALUES (${id}, ${watch}, 'handoff', '', 'failed', ${branch}, ${at(s)}, ${at(s)}, ${at(s)})`,
      );
    await run("r1", "test", RELEASE_TEST_BRANCH, 1);
    await run("r2", "test-then-null", RELEASE_TEST_BRANCH, 1);
    await run("r3", "test-then-null", null, 2);
    await run("r4", "test-then-other", RELEASE_TEST_BRANCH, 1);
    await run("r5", "test-then-other", "buzdyk/wt-5", 2);
    await run("r6", "other-then-test", "buzdyk/wt-4", 1);
    await run("r7", "other-then-test", RELEASE_TEST_BRANCH, 2);
    await run("r8", "other", "buzdyk/wt-5", 1);
    await migrate(db, migrationsFolder, silent);
    const flags = await rows<{ id: string; test_pr: boolean }>(db, sql`SELECT id, test_pr FROM watches ORDER BY id`);
    expect(Object.fromEntries(flags.map((r) => [r.id, r.test_pr]))).toEqual({
      test: true,
      "test-then-null": true,
      "test-then-other": false,
      "other-then-test": true,
      other: false,
      none: false,
    });
    const watch = await (await watchRoutes(api(db)).request("/test")).json();
    expect(watch.testPr).toBe(true);
  });
});
