import { type ExtractTablesWithRelations, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parse } from "pg-connection-string";
import { migrate } from "./migrate.ts";
import * as schema from "./schema.ts";

type Schema = typeof schema;

// The store, on pg or on PGlite.
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

// A database or a transaction on it.
export type Store = Db | PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

// The part of the store that only reads. A route gets it with `write`, so a write outside `write` does not
// type-check.
export type Reader = Pick<Db, "select" | "selectDistinct" | "selectDistinctOn" | "$count">;

// The store of the routes: reads, and `write` for each write.
export type Api = Reader & {
  // Runs fn in a transaction that first takes pg_advisory_xact_lock(WRITE_LOCK). Each write of the api goes
  // through it, so the writes run one at a time, also from two api processes (ADR 0014). At READ COMMITTED,
  // each statement after the lock sees the commit of the write before it.
  write<T>(fn: (tx: Store) => Promise<T>): Promise<T>;
};

// The key of the global write lock. The migrator uses another key.
export const WRITE_LOCK = 0x7774777269; // "wtwri"

export function api(db: Db): Api {
  return {
    select: db.select.bind(db),
    selectDistinct: db.selectDistinct.bind(db),
    selectDistinctOn: db.selectDistinctOn.bind(db),
    $count: db.$count.bind(db),
    write: (fn) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
        return fn(tx);
      }),
  };
}

export const migrationsFolder = fileURLToPath(new URL("../../migrations", import.meta.url));

// Opens a pool of four connections to the store at `url` and applies the pending migrations. The write lock of
// `api` (ADR 0014), not the pool, runs the writes one at a time. A query inside a transaction must use the
// transaction: a query on the database runs on another connection, outside the transaction and its lock.
export async function openDb(url: string): Promise<Db & { $client: pg.Pool }> {
  const pool = openPool(url);
  const db = drizzle({ client: pool, schema });
  try {
    await migrate(db, migrationsFolder);
  } catch (err) {
    await pool.end();
    throw err;
  }
  return db;
}

// The pool of the store, with the error listeners that keep a dropped connection from ending the process.
export function openPool(url: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  // An idle connection that the server closes, for example on a restart of Postgres, emits an error. The
  // pool opens a new connection for the next query, so the api logs it and goes on.
  pool.on("error", (err) => console.error("store: idle connection error:", err.message));
  // The store reads the text form of a timestamptz with DateStyle ISO (see isoFromDriver). The database or the
  // role can set a different DateStyle, so each new connection sets ISO before its first query. The
  // options of the pool do not do this: pg uses the options of the URL in their place.
  pool.on("connect", (client) => {
    // pg-pool takes its error listener off a client while the client is checked out. A connection that drops
    // during a query or a transaction then emits an error with no listener, and the process exits (WT-673). The
    // query of the client rejects, so the caller gets the error.
    client.on("error", (err) => console.error("store: connection error:", err.message));
    client.query("SET DateStyle = ISO").catch((err: Error) => console.error("store: SET DateStyle failed:", err.message));
  });
  return pool;
}

// The store at `url` for the log: the host, the port and the database, never the user or the password. The
// parse of pg reads each form of URL that pg accepts, for example a socket path.
export function storeLabel(url: string): string {
  try {
    const { host, port, database } = parse(url);
    return `postgres ${host ?? ""}${port ? `:${port}` : ""}/${database ?? ""}`;
  } catch {
    return "postgres";
  }
}

// The first row of a query, or undefined. A select that wants one row adds .limit(1).
export async function first<T>(query: PromiseLike<T[]>): Promise<T | undefined> {
  return (await query)[0];
}
