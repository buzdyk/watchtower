# 0028. Migrations are hand-written SQL files, applied by name

Status: accepted
Date: 2026-11-08

## Context

[ADR 0014](0014-the-api-store-is-postgres.md) put the migrations of the api store in
drizzle-kit: `db:generate` wrote a migration, a schema snapshot and a journal entry, and the
migrator applied each file whose hash was not in `drizzle.__drizzle_migrations`. Two PRs that
each add a migration conflict in the journal, in the chain of snapshots and in
`test/migration-hashes.json`. The PR that merges second must generate its migration again.

## Decision

A migration is one SQL file in `packages/api/migrations/`, written by hand. Its name is
`<YYYYMMDDHHMMSS>_<slug>`: the UTC time and a slug. `pnpm --filter @watchtower/api db:new <slug>`
writes an empty file with that name. Statements are split on `--> statement-breakpoint`.

The table `migrations.applied (name, applied_at)` keeps the name of each applied migration. The
migrator in `packages/api/src/db/migrate.ts` applies each file whose name is not in the table, in
name order, with no order check: a file older than the newest applied one also applies. Each file
has its own transaction. The transaction takes `pg_advisory_xact_lock(LOCK_KEY)`, reads the
applied names again, skips the file when it is in them, else runs the file and inserts its name.
A second api that starts at the same time waits on the lock, then skips the file. A failed file
rolls back, the files before it stay applied, and the api start fails.

On a store that drizzle-orm migrated, the transaction that creates `migrations.applied` inserts
the name of each file whose sha256 is in `drizzle.__drizzle_migrations`. The drizzle table stays,
and the migrator does not read it again.

Two tests check the files:

- The hash test: `packages/api/test/migration-hashes/<name>.sha256` pins each file. A changed file,
  a file with no pin and a pin with no file fail the test, which names the file.
- The drift test: it migrates an empty PGlite, then runs `pushSchema` of `drizzle-kit/api` with
  `schema.ts`. A statement in the result fails the test, which prints the SQL.

No file is shared between two migrations, so two PRs that each add one merge with no conflict.
drizzle-orm stays for the queries, and drizzle-kit is a dev dependency for the drift test only.
There is no down migration.

Rejected:

- node-pg-migrate: it takes a pg client or a URL, so PGlite needs a shim. Its lock is
  `pg_try_advisory_lock`, so a second api fails in place of a wait. It has no hook for
  `__migration_log`.
- drizzle-kit with a journal: the journal and the snapshots are shared files.

## Consequences

A change to `schema.ts` needs a migration that you write by hand. The drift test gives its SQL.
`pushSchema` reports each multi-column constraint as changed, so the drift test keeps a list of
these constraints and checks them in the store itself. drizzle-kit 0.31.11 has a patch in
`patches/`, so that `pushSchema` gives the query parameters to the database.

A migration of an open branch in `packages/api/drizzle/` moves to `packages/api/migrations/` in
its rebase, with a `.sha256` (see `docs/migrations.md`). The `drizzle` schema stays in the live
store.

## Related

- ADRs: [0014](0014-the-api-store-is-postgres.md).
- Issues: WT-684.
