import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Applies each migration of the journal whose hash is not in __drizzle_migrations, in journal order.
// The migrator of drizzle-orm applies only the migrations with a `when` later than the last one
// that the store applied, so a migration generated before another but merged after it does not
// run. This step applies it. It reads the files, and writes the table rows, as drizzle-orm does,
// so a store that drizzle-orm migrated applies nothing again. As in drizzle-orm, all the pending
// migrations run in one transaction: a migration that fails applies none of them.
export function migrate(client: Database.Database, migrationsFolder: string): void {
  const migrations = readMigrationFiles({ migrationsFolder });
  client.exec(
    `CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`,
  );
  const applied = new Set(client.prepare(`SELECT hash FROM "__drizzle_migrations"`).pluck().all() as string[]);
  const pending = migrations.filter((m) => !applied.has(m.hash));
  if (pending.length === 0) return;
  const record = client.prepare(`INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)`);
  client.transaction(() => {
    for (const migration of pending) {
      for (const statement of migration.sql) client.exec(statement);
      record.run(migration.hash, migration.folderMillis);
    }
  })();
}
