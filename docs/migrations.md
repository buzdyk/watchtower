# Migrations

## Change the schema

The schema is in `packages/api/src/db/schema.ts`. To change it, edit the schema, then run `pnpm --filter @watchtower/api db:generate`. drizzle-kit writes a Postgres migration with the time as its prefix, for example `20261025012231_watch_flags.sql`, and a snapshot. The first migration is the baseline of ADR 0014: it makes the schema in an empty database. A table that a route orders by has a `seq` identity column. The API leaves `seq` out of its responses.

The API applies each migration whose hash is not in the `drizzle.__drizzle_migrations` table of the store, in the order of the journal. A migration that merges after a migration with a later time also applies. All the pending migrations apply in one transaction. The migrator takes an advisory lock (`pg_advisory_xact_lock`) first, so a second api that starts at the same time waits, then applies nothing.

## Add a table

Each table has three triggers that notify `watchtower_changes` with the name of the table, for `GET /events`: one for each insert, update and delete statement that changes rows. Each trigger has a transition table, and Postgres allows a transition table only on a trigger with one event. When you add a table:

1. Add these lines to the end of its migration, before you pin the hash:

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

## Fix a merged migration

Do not change a migration after it merges. A store that applied it applies the changed file again. `packages/api/test/migration-hashes.json` pins the hash of each migration, and a test fails when a file changes. To fix a merged migration, add a new migration.

## A new migration on main

When `main` gets a new migration before your PR merges, the snapshots of the two branches come from the same snapshot. A test fails with "come from the same snapshot". To fix it:

1. Rebase on `origin/main`.
2. Remove your migration, its snapshot and its journal entry. Keep the files from `main`.
3. Run `pnpm --filter @watchtower/api db:generate` again.
4. Put the new hash in `packages/api/test/migration-hashes.json`. The failed test gives the line.
5. Remove the database of your worktree. It applied the old migration, and the new migration can fail on it. Run `make down`, then `rm -rf .data/pg`, then `make up`.
