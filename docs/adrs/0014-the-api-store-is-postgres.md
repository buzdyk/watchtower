# 0014. The api store is Postgres

Status: accepted
Date: 2026-10-27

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

The api connects through drizzle and the `pg` driver (node-postgres). It opens a pool of one
connection, so transactions run one at a time, as on SQLite. The routes that check, then write,
depend on this. A larger pool or a second api process is separate work: it needs safe concurrent
transactions first. The api tests use PGlite in the test process and need no container. PGlite
is also PostgreSQL 18, so the tests and the stack run the same SQL.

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
container passes. `localhost:5432` does not reach the store, and `pnpm dev:api` in the
devcontainer has no `DATABASE_URL` for it.

The live SQLite data of the primary checkout needs a one-time copy into Postgres at the cutover
(WT-406). Worktrees start empty. A move to another Postgres major changes the image and the PGlite
version together. The new major starts an empty cluster in `.data/pg`, so the data of the primary
checkout needs a dump and a restore.

A query inside a transaction uses the transaction, not `db`. On a pool of one, a query on `db`
inside a transaction waits forever. `LISTEN/NOTIFY` and a second api process become possible.
Each is separate work.

## Related

- ADRs: [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md).
- Issues: WT-160 (epic), WT-404 (the Postgres service), WT-405 (the api on Postgres),
  WT-406 (the copy of the SQLite data), WT-417 (the `psql` queries of the proof skill),
  WT-418 (the timestamps as `timestamptz`).
