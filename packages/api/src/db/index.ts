import type { ExtractTablesWithRelations } from "drizzle-orm";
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

export const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

// Opens a pool of one connection to the store at `url` and applies the pending migrations. With one
// connection, the transactions run one at a time: the routes that check, then write,
// depend on it (ADR 0014). A query inside a transaction must use the transaction: a query on the
// database waits for the one connection, so it waits forever.
export async function openDb(url: string): Promise<Db & { $client: pg.Pool }> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  // An idle connection that the server closes, for example on a restart of Postgres, emits an error. The
  // pool opens a new connection for the next query, so the api logs it and goes on.
  pool.on("error", (err) => console.error("store: idle connection error:", err.message));
  // The store reads the text form of a timestamptz with DateStyle ISO (see isoFromDriver). The database or the
  // role can set a different DateStyle, so each new connection sets ISO before its first query. The
  // options of the pool do not do this: pg uses the options of the URL in their place.
  pool.on("connect", (client) => {
    client.query("SET DateStyle = ISO").catch((err: Error) => console.error("store: SET DateStyle failed:", err.message));
  });
  const db = drizzle({ client: pool, schema });
  try {
    await migrate(db, migrationsFolder);
  } catch (err) {
    await pool.end();
    throw err;
  }
  return db;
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
