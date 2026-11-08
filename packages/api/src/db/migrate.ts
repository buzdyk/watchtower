import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "./index.ts";

// A migration can write lines to this table, for example the rows it drops. The migration creates
// it with a `seq` identity column and a `line` text column. The migrator logs each line in the order
// of seq, after the commit of the migration, then drops the table.
const LOG_TABLE = "__migration_log";

// The key of the advisory lock of the migrator. Any bigint does, so long as no other code locks it: the write lock of the api has another key.
export const LOCK_KEY = 0x77746d6967; // "wtmig"

// The statements of a migration file are split on this line.
const BREAKPOINT = "--> statement-breakpoint";

export type Migration = { name: string; sql: string; hash: string };

// The migrations of the folder, in name order. A migration is a `.sql` file, and its name is the file name
// without `.sql`. The hash is the sha256 of the file: the hash that drizzle-orm kept for it.
export function readMigrations(folder: string): Migration[] {
  return readdirSync(folder)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(folder, file), "utf8");
      return { name: file.slice(0, -".sql".length), sql: text, hash: createHash("sha256").update(text).digest("hex") };
    });
}

// Applies each migration whose name is not in migrations.applied, in name order. A file older than the
// newest applied one also applies. Each migration has its own transaction, which first takes the advisory
// lock and reads the applied names again: a second process waits on the lock, then skips the migration.
// A failed migration rolls back, and the migrations before it stay applied. The lines of __migration_log
// are logged after the commit of the migration that wrote them.
export async function migrate(db: Db, migrationsFolder: string, log: (line: string) => void = console.warn): Promise<void> {
  const migrations = readMigrations(migrationsFolder);
  const applied = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    return appliedNames(tx, migrations, log);
  });
  for (const migration of migrations.filter((m) => !applied.has(m.name))) {
    const lines = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
      if ((await appliedNames(tx, migrations, log)).has(migration.name)) return [];
      for (const statement of migration.sql.split(BREAKPOINT)) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
      await tx.execute(sql`INSERT INTO "migrations"."applied" ("name") VALUES (${migration.name})`);
      return takeLog(tx);
    });
    for (const line of lines) log(`migration: ${line}`);
  }
}

type Execute = Pick<Db, "execute">;

// The rows of a query. pg and PGlite both give them in `rows`.
async function select<T>(tx: Execute, query: SQL): Promise<T[]> {
  return ((await tx.execute(query)) as { rows: T[] }).rows;
}

const exists = async (tx: Execute, table: string) =>
  !!(await select<{ table: string | null }>(tx, sql`SELECT to_regclass(${table})::text AS "table"`))[0]?.table;

// The names in migrations.applied. Call it under the lock. The first call on a store creates the table. On a
// store that drizzle-orm migrated, it also inserts the name of each migration whose hash is in
// drizzle.__drizzle_migrations, so those do not apply again. It logs each hash of the drizzle table that no file
// has: that migration is not carried over. The drizzle table stays, and is not read again.
async function appliedNames(tx: Execute, migrations: Migration[], log: (line: string) => void): Promise<Set<string>> {
  if (!(await exists(tx, `"migrations"."applied"`))) {
    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS "migrations"`);
    await tx.execute(
      sql`CREATE TABLE "migrations"."applied" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now())`,
    );
    if (await exists(tx, `"drizzle"."__drizzle_migrations"`)) {
      const rows = await select<{ hash: string; created_at: string | number | null }>(
        tx,
        sql`SELECT hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY id`,
      );
      const hashes = new Set(rows.map((r) => r.hash));
      for (const m of migrations.filter((m) => hashes.has(m.hash))) {
        await tx.execute(sql`INSERT INTO "migrations"."applied" ("name") VALUES (${m.name})`);
      }
      const fileHashes = new Set(migrations.map((m) => m.hash));
      for (const r of rows.filter((r) => !fileHashes.has(r.hash))) {
        log(`migration: the drizzle hash ${r.hash}${createdAt(r.created_at)} matches no file, so it is not carried over to migrations.applied`);
      }
    }
  }
  const rows = await select<{ name: string }>(tx, sql`SELECT name FROM "migrations"."applied"`);
  return new Set(rows.map((r) => r.name));
}

// The created_at of a drizzle row, a time in ms, as " (created_at <ISO time>)". Empty when it is null or not a time.
function createdAt(value: string | number | null): string {
  const date = new Date(value === null ? NaN : Number(value));
  return Number.isNaN(date.getTime()) ? "" : ` (created_at ${date.toISOString()})`;
}

async function takeLog(tx: Execute): Promise<string[]> {
  if (!(await exists(tx, LOG_TABLE))) return [];
  const rows = await select<{ line: string }>(tx, sql.raw(`SELECT line FROM "${LOG_TABLE}" ORDER BY seq`));
  await tx.execute(sql.raw(`DROP TABLE "${LOG_TABLE}"`));
  return rows.map((r) => r.line);
}
