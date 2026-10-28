import { type SQL, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Db } from "./index.ts";

// A migration can write lines to this table, for example the rows it drops. The migration creates
// it with a `seq` identity column and a `line` text column. The migrator logs each line in the order
// of seq, after the commit, then drops the table.
const LOG_TABLE = "__migration_log";

// The key of the advisory lock of the migrator. Any bigint does, so long as no other code locks it: the write lock of the api has another key.
export const LOCK_KEY = 0x77746d6967; // "wtmig"

// Applies each migration whose hash is not in drizzle.__drizzle_migrations, in journal order, in one
// transaction. drizzle-orm applies only a `when` later than the last applied one, so it skips a
// migration that merged late. The files and the rows are the same as in drizzle-orm. The advisory
// lock comes before the read of the applied hashes, so a second process waits, then applies nothing.
export async function migrate(db: Db, migrationsFolder: string, log: (line: string) => void = console.warn): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder });
  const lines: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await tx.execute(
      sql`CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
    );
    const rows = await select<{ hash: string }>(tx, sql`SELECT hash FROM "drizzle"."__drizzle_migrations"`);
    const applied = new Set(rows.map((r) => r.hash));
    for (const migration of migrations.filter((m) => !applied.has(m.hash))) {
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
      await tx.execute(
        sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${migration.hash}, ${migration.folderMillis})`,
      );
      lines.push(...(await takeLog(tx)));
    }
  });
  // After the commit: a failed migration logs nothing.
  for (const line of lines) log(`migration: ${line}`);
}

type Execute = Pick<Db, "execute">;

// The rows of a query. pg and PGlite both give them in `rows`.
async function select<T>(tx: Execute, query: SQL): Promise<T[]> {
  return ((await tx.execute(query)) as { rows: T[] }).rows;
}

async function takeLog(tx: Execute): Promise<string[]> {
  const [found] = await select<{ table: string | null }>(tx, sql`SELECT to_regclass(${LOG_TABLE})::text AS "table"`);
  if (!found?.table) return [];
  const rows = await select<{ line: string }>(tx, sql.raw(`SELECT line FROM "${LOG_TABLE}" ORDER BY seq`));
  await tx.execute(sql.raw(`DROP TABLE "${LOG_TABLE}"`));
  return rows.map((r) => r.line);
}
