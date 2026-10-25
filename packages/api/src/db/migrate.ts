import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Applies each migration whose hash is not in __drizzle_migrations, in journal order, in one
// transaction. drizzle-orm applies only a `when` later than the last applied one, so it skips a
// migration that merged late. The files and the rows are the same as in drizzle-orm. The write lock
// comes before the read of the applied hashes, so a second process waits and then applies nothing.
export function migrate(client: Database.Database, migrationsFolder: string): void {
  const migrations = readMigrationFiles({ migrationsFolder });
  client
    .transaction(() => {
      client.exec(
        `CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`,
      );
      const applied = new Set(client.prepare(`SELECT hash FROM "__drizzle_migrations"`).pluck().all() as string[]);
      const record = client.prepare(`INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)`);
      for (const migration of migrations.filter((m) => !applied.has(m.hash))) {
        for (const statement of migration.sql) client.exec(statement);
        record.run(migration.hash, migration.folderMillis);
      }
    })
    .immediate();
}
