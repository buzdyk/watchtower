# 0014. The api store is Postgres

Status: accepted
Date: 2026-10-27

[ADR 0028](0028-migrations-are-hand-written-sql-files-applied-by-name.md) replaces the migration
part of this ADR: the migration files, the migrator and its lock.

## Context

The api keeps its store in SQLite, in `.data/watchtower.db` of the checkout, through drizzle
and `better-sqlite3`. SQLite has one writer at a time and no `LISTEN/NOTIFY`. The api finds
the order of rows and the cursors from `rowid`. The web app polls the api. Growth of the api
needs more than one writer, and `LISTEN/NOTIFY` in place of the polling.

Each checkout runs its own compose stack: the primary checkout and each worktree. A worktree
starts with an empty store. The primary checkout holds the live data.

## Decision

The store is Postgres, major 18. The api is the only long-running process that connects to the
store, so [ADR 0004](0004-watch-tower-owns-the-agent-message-store-and-api.md) stays. Two other
clients connect for a short time. One is a one-time maintenance script, such as the SQLite copy
of WT-406. The other is a read-only `psql` query in the Postgres container, for proof and debug.

Each stack runs its own Postgres container: the primary checkout and each worktree. The data of
the container is in `.data/pg` of the checkout, so a removed worktree removes its database. A
worktree has its own database because it must not touch the data of the primary checkout. The
container publishes no host port. The api reaches it on the compose network. The image is
`postgres` alpine, major 18, pinned to a minor in `compose.yaml`.

The api connects through drizzle and the `pg` driver (node-postgres). It opens a pool of four
connections. Each write of the api takes one global write lock: `write` in `db/index.ts` runs it in
a transaction that first takes `pg_advisory_xact_lock(WRITE_LOCK)`. So the writes run one at a time,
as on SQLite, also from the four connections of the pool or from a second api process. The routes
that check, then write, depend on this. A route gets the store with the reads and `write` only, so a
write outside `write` does not type-check. A read takes no lock. Partial unique indexes back the
main invariants: one active run for an issue and in a watch, and one watch that is not done for an
issue. A write that breaks one of them gets 409. The migrator takes an advisory lock with another
key.

The api tests use PGlite in the test process and need no container. PGlite is also PostgreSQL 18,
so the tests and the stack run the same SQL. PGlite has one connection, so the concurrency tests
use a real Postgres: they run when `TEST_DATABASE_URL` is set, and CI sets it.

One Postgres baseline migration replaces the SQLite migrations, and the migration history before
the baseline is not kept. An identity column gives the order of rows and the cursors, in place
of `rowid`. Each timestamp column is `timestamptz` (WT-418), so Postgres checks, compares and
orders the values as times. The api sends and gets the ISO string of `toISOString()`.

Rejected:

- SQLite with more care: it has one writer and no `LISTEN/NOTIFY`.
- One shared Postgres for all stacks: a worktree must not touch the data of the primary
  checkout.
- `postgres` (postgres.js) as the driver: the api needs no feature that only postgres.js has.
  `pg` is the more common driver with drizzle.

## Consequences

`make up` starts a Postgres container in each stack. The api starts after the healthcheck of the
container passes. After a restart by the restart policy, the api can start first. It waits at
most 60 s for the database. When the database does not accept connections in that time, the api
exits with an error that names the database. `localhost:5432` does not reach the store, and
`pnpm dev:api` in the devcontainer has no `DATABASE_URL` for it.

The live SQLite data of the primary checkout needs a one-time copy into Postgres at the cutover
(WT-406). Worktrees start empty. A move to another Postgres major changes the image and the PGlite
version together. The new major starts an empty cluster in `.data/pg`, so the data of the primary
checkout needs a dump and a restore.

A query inside a transaction uses the transaction, not `db`. A query on `db` inside a
transaction runs on another connection of the pool, outside the transaction and its lock. A
second api process can run on the same store. Each api process stamps the time with its own
clock.

## Related

- ADRs: [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md).
- Issues: WT-160 (epic), WT-404 (the Postgres service), WT-405 (the api on Postgres),
  WT-406 (the copy of the SQLite data), WT-417 (the `psql` queries of the proof skill),
  WT-418 (the timestamps as `timestamptz`), WT-419 (the global write lock),
  WT-455 (the pool of four connections).
