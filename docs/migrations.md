# Migrations

## Write a migration

The schema is in `packages/api/src/db/schema/`: one file for each group of tables, for example `runs.ts` or `reviews.ts`, and `columns.ts` for the shared columns. `packages/api/src/db/schema.ts` is the barrel: it exports all the group files, and the code imports the schema from it. The migrations are in `packages/api/migrations/`. A migration is one SQL file that you write by hand (ADR 0029). The name of the file is the UTC time and a slug, for example `20261025012231_watch_flags.sql`. The first migration is the baseline of ADR 0014: it makes the schema in an empty database. A table that a route orders by has a `seq` identity column. The API leaves `seq` out of its responses.

To change the schema:

1. Change the group file in `db/schema/` that holds the table. A new group file needs an `export *` line in `schema.ts`.
2. Run `pnpm --filter @watchtower/api db:new <slug>`. It writes an empty migration and prints its path. The slug is lower-case words with `_` between them.
3. Write the SQL in the file. Put `--> statement-breakpoint` on a line between two statements.
4. Run `pnpm --filter @watchtower/api test`. When the drift test fails, it prints the SQL that makes the store equal to `schema.ts`. See [The drift test](#the-drift-test).
5. Pin the file: write its sha256 to `packages/api/test/migration-hashes/<name>.sha256`. The failed hash test gives the hash. `sha256sum <file> | cut -d" " -f1` also gives it.

## How the API applies the migrations

The table `migrations.applied` keeps the name of each applied migration. At its start, the API applies each file whose name is not in the table, in name order. A file with a name before the newest applied name also applies.

Each migration has its own transaction. The transaction takes an advisory lock (`pg_advisory_xact_lock`), reads the applied names again, and skips the file when another API applied it. A second API that starts at the same time waits on the lock, then skips the file. When a migration fails, its transaction rolls back and the API start fails. The migrations before it stay applied.

A store that drizzle-orm migrated has `drizzle.__drizzle_migrations`. The first start creates `migrations.applied`, and copies into it the name of each file whose sha256 is in the drizzle table. The drizzle table stays, and the API does not read it again.

## The drift test

The drift test migrates an empty PGlite. Then it runs `pushSchema` of `drizzle-kit/api` with the exports of the barrel `schema.ts`. When the result has statements, the migrations and `schema.ts` differ, and the test fails with the SQL. To fix it:

1. Read the SQL. Make sure that it is the change that you want. When it is not, change the group file in `db/schema/`.
2. Copy the SQL into your migration, and add the data changes that it needs.
3. Run the tests again.

`pushSchema` gives a drop and an add of each multi-column constraint, also when the store is correct. The test skips a drop and an add of a constraint only when it has one of each for that name, and the add has the definition that the store has (`pg_get_constraintdef`). A drop with no add, an add with no drop, or an add with different columns is drift. The test also compares each primary key and unique constraint of the tables in `schema.ts` with its definition in the store. drizzle-kit is a dev dependency for this test only. A patch in `patches/` gives the query parameters of its introspection to the database.

## Add a table

Each table has three triggers that notify `watchtower_changes` with the name of the table, for `GET /events`: one for each insert, update and delete statement that changes rows. Each trigger has a transition table, and Postgres allows a transition table only on a trigger with one event. When you add a table:

1. Add these lines to the end of its migration, before you pin it:

   ```sql
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_insert" AFTER INSERT ON "<table>" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_update" AFTER UPDATE ON "<table>" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_delete" AFTER DELETE ON "<table>" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   ```

2. Add the table to `CHANGE_TOPICS` in `packages/contract/src/events.ts`.

A test fails when a table has no triggers or no topic.

## Log lines

A migration can log lines, for example the rows that it drops: it creates `__migration_log` with a `seq` identity column and a `line` text column, and inserts the lines. The API logs them in the order of `seq` after the commit, and drops the table.

## Tests

The api tests run on PGlite, a Postgres 18 in the test process, with no container. Each test gets a fresh database. PGlite has one connection, so the concurrency tests use a real Postgres: they run when `TEST_DATABASE_URL` is set, and CI sets it. Without it, they skip. When `CI` is set and `TEST_DATABASE_URL` is not, the test file fails.

A migration that changes data gets a backfill test in its PR: the test migrates up to the migration before, adds rows, applies the rest, and checks the data. When the test also reads a route, give that route test a row of the same shape, for example a chat with no summary title. After the migration merges, a later PR removes the backfill test. The hash pin protects a merged migration: its SQL does not change, so its backfill test cannot fail again. See [Fix a merged migration](#fix-a-merged-migration).

## Fix a merged migration

Do not change a migration after it merges. A store that applied it does not apply the changed file. `packages/api/test/migration-hashes/` pins the sha256 of each migration, and a test fails when a file changes. To fix a merged migration, add a new migration.

## A new migration on main

When `main` gets a new migration, you do nothing. Each migration is its own file and its own `.sha256`, so the merge has no conflict. The API applies the migration of `main` and yours, in name order.

## A drizzle migration of an open branch

A branch from before WT-684 can have a migration in `packages/api/drizzle/`. The database of your worktree applied it, and `drizzle.__drizzle_migrations` has the sha256 of the file. The start of the API that creates `migrations.applied` copies the name of each file whose sha256 is in the drizzle table. It copies them only on that start. So keep the bytes of the file, and move it before the API of the worktree starts on the new code:

1. Stop the stack of the worktree with `make down`. The API runs under `tsx watch`, so it restarts on each change of the rebase.
2. Rebase on `main`. Do not change the `.sql` file.
3. Move the `.sql` file to `packages/api/migrations/`, with the same name.
4. Remove `packages/api/drizzle/`, with its `meta/` snapshots and journal.
5. `main` removed `packages/api/test/migration-hashes.json`. When the rebase has a conflict in it, remove the file.
6. Write the sha256 of the file to `packages/api/test/migration-hashes/<name>.sha256`.
7. Run the tests. When the drift test fails, compare its SQL with your migration.
8. Start the stack with `make up`.

When `migrations.applied` exists and does not have the name of your file, the API applies the file again, and the start can fail. This occurs when the API started on the new code before the move, or when the file changed. On the start that creates `migrations.applied`, the API logs each hash of the drizzle table that matches no file. Such a migration is not carried over, so it runs again after it moves in. A migration that changes only data can run a second time with no error, so the start does not show it. When the log names a hash of your migration, do the insert below.

In the root of the worktree, with the stack up, insert the name by hand. Do not run it in the primary checkout: there it writes to the live store. The `-p` option gives the compose project of the `.env` of the worktree, as `make up` does:

```sh
docker compose -p "$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env | tail -n 1)" exec watchtower-db psql -U watchtower watchtower \
  -c "INSERT INTO migrations.applied (name) VALUES ('<name>')"
```

`<name>` is the name of the file without `.sql`. Then run `make up` again.
