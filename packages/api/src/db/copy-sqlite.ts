import { getTableName, is, sql, type SQL } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "./index.ts";
import * as schema from "./schema.ts";

// The one-time copy of the SQLite store of the primary checkout into Postgres, at the cutover to Postgres
// (ADR 0014). It reads and checks each row first, then writes in one transaction. Any error writes nothing.

// An error that stops the copy. The message names the table, the column or the row.
export class CopyError extends Error {}

// The row counts of a table in SQLite and in Postgres.
export type TableCount = { table: string; sqlite: number; postgres: number };

// SQLite tables that are not part of the store: the migration tables of drizzle and the tables of SQLite.
const skipped = (name: string) => name.startsWith("__drizzle") || name.startsWith("sqlite_");

type Kind = "rowid" | "json" | "boolean" | "plain";
type Column = { name: string; kind: Kind };
type Table = { name: string; columns: Column[]; primaryKey: string[]; parents: string[] };
type Value = string | number | boolean | null;

// The tables of the drizzle schema, parents before children.
export function schemaTables(): Table[] {
  const tables = (Object.values(schema) as unknown[]).filter((value): value is PgTable => is(value, PgTable));
  const byName = new Map<string, Table>();
  for (const table of tables) {
    const config = getTableConfig(table);
    byName.set(config.name, {
      name: config.name,
      // An identity column (seq) takes the rowid of the SQLite row: it keeps the order of the rows.
      columns: config.columns.map((c) => ({
        name: c.name,
        kind: c.generatedIdentity ? "rowid" : c.columnType === "PgJsonb" ? "json" : c.columnType === "PgBoolean" ? "boolean" : "plain",
      })),
      primaryKey: [...config.columns.filter((c) => c.primary).map((c) => c.name), ...config.primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name))],
      parents: config.foreignKeys.map((fk) => getTableName(fk.reference().foreignTable)).filter((parent) => parent !== config.name),
    });
  }
  const ordered: Table[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (table: Table) => {
    if (state.get(table.name) === "done") return;
    if (state.get(table.name) === "visiting") throw new CopyError(`The foreign keys of table ${table.name} form a cycle.`);
    state.set(table.name, "visiting");
    for (const parent of table.parents) visit(byName.get(parent)!);
    state.set(table.name, "done");
    ordered.push(table);
  };
  for (const table of byName.values()) visit(table);
  return ordered;
}

// Copies each row of the SQLite file at `path` into `db`, which must have the schema and no rows. The rows
// in the -wal file next to it are copied too. It returns the row counts, and gives them to `log` before the
// commit.
export async function copySqlite(path: string, db: Db, log: (line: string) => void = console.log): Promise<TableCount[]> {
  // Read-only: SQLite reads the WAL, and the close does not checkpoint it into the file.
  const sqlite = new DatabaseSync(path, { readOnly: true });
  let read: { table: Table; columns: string[]; rows: Value[][]; rowids: number[]; count: number }[];
  try {
    const tables = schemaTables();
    checkTables(sqlite, tables);
    checkLargeIntegers(sqlite, tables);
    checkNulBytes(sqlite, tables);
    checkForeignKeys(sqlite, tables);
    read = tables.map((table) => ({ table, columns: table.columns.map((c) => c.name), ...readRows(sqlite, table) }));
  } finally {
    sqlite.close();
  }

  return db.transaction(async (tx) => {
    // The lock makes a write of the api wait until the commit, so no row comes in after the check for rows.
    await tx.execute(sql`LOCK TABLE ${sql.join(read.map(({ table }) => sql.identifier(table.name)), sql`, `)} IN EXCLUSIVE MODE`);
    for (const { table } of read) {
      const [row] = await select<{ n: number }>(tx, sql`SELECT count(*)::int AS n FROM ${sql.identifier(table.name)}`);
      if (row!.n > 0) throw new CopyError(`The Postgres database has rows in table ${table.name}. The copy needs a database with only the schema.`);
    }
    for (const { table, columns, rows, rowids } of read) {
      // The bind parameters of one statement stay well under the limit of 65535.
      const size = Math.max(1, Math.floor(30000 / columns.length));
      for (let i = 0; i < rows.length; i += size) {
        await insertBatch(tx, table, columns, rows.slice(i, i + size), rowids.slice(i, i + size));
      }
      const seq = table.columns.find((c) => c.kind === "rowid");
      if (seq && rows.length > 0) {
        await tx.execute(
          sql`SELECT setval(pg_get_serial_sequence(${`"${table.name}"`}, ${seq.name}), (SELECT max(${sql.identifier(seq.name)}) FROM ${sql.identifier(table.name)}))`,
        );
      }
    }
    const counts: TableCount[] = [];
    for (const { table, count } of read) {
      const [row] = await select<{ n: number }>(tx, sql`SELECT count(*)::int AS n FROM ${sql.identifier(table.name)}`);
      counts.push({ table: table.name, sqlite: count, postgres: row!.n });
    }
    const width = Math.max(...counts.map((c) => c.table.length));
    log(`${"table".padEnd(width)}  ${"sqlite".padStart(8)}  ${"postgres".padStart(8)}`);
    for (const c of counts) log(`${c.table.padEnd(width)}  ${String(c.sqlite).padStart(8)}  ${String(c.postgres).padStart(8)}`);
    const unequal = counts.filter((c) => c.sqlite !== c.postgres).map((c) => c.table);
    if (unequal.length > 0) throw new CopyError(`The row counts are not equal in: ${unequal.join(", ")}. The copy rolled back.`);
    return counts;
  });
}

// The tables and the columns of SQLite and of the Postgres schema are the same, other than the identity
// columns, which take the rowid.
function checkTables(sqlite: DatabaseSync, tables: Table[]): void {
  const problems: string[] = [];
  const found = (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[])
    .map((r) => r.name)
    .filter((name) => !skipped(name));
  const expected = new Set(tables.map((t) => t.name));
  for (const name of found) {
    if (!expected.has(name)) problems.push(`Table ${name} of the SQLite file is not in the Postgres schema.`);
  }
  for (const table of tables) {
    if (!found.includes(table.name)) {
      problems.push(`Table ${table.name} of the Postgres schema is not in the SQLite file.`);
      continue;
    }
    const columns = (sqlite.prepare(`SELECT name FROM pragma_table_info(?)`).all(table.name) as { name: string }[]).map((r) => r.name);
    const wanted = table.columns.filter((c) => c.kind !== "rowid").map((c) => c.name);
    for (const name of wanted) {
      if (!columns.includes(name)) problems.push(`Column ${table.name}.${name} of the Postgres schema is not in the SQLite file.`);
    }
    for (const name of columns) {
      if (!wanted.includes(name)) problems.push(`Column ${table.name}.${name} of the SQLite file is not in the Postgres schema.`);
    }
  }
  if (problems.length > 0) throw new CopyError(problems.join("\n"));
}

// No integer value and no rowid is out of the safe range of a JavaScript number. node:sqlite throws a
// RangeError on such a value, and each read after this check reads rowids and values. The query reads the
// rowid as text, so it can name a row with a large rowid.
const maxSafe = Number.MAX_SAFE_INTEGER;
function checkLargeIntegers(sqlite: DatabaseSync, tables: Table[]): void {
  const problems: string[] = [];
  for (const table of tables) {
    const large = sqlite
      .prepare(`SELECT CAST("rowid" AS TEXT) AS rowid FROM "${table.name}" WHERE "rowid" > ${maxSafe} OR "rowid" < -${maxSafe} ORDER BY "rowid"`)
      .all() as { rowid: string }[];
    for (const { rowid } of large) problems.push(`Table ${table.name}, row ${rowid}: the rowid is larger than a JavaScript number can hold.`);
    for (const column of table.columns.filter((c) => c.kind !== "rowid")) {
      const found = sqlite
        .prepare(
          `SELECT CAST("rowid" AS TEXT) AS rowid, CAST("${column.name}" AS TEXT) AS value FROM "${table.name}" ` +
            `WHERE typeof("${column.name}") = 'integer' AND ("${column.name}" > ${maxSafe} OR "${column.name}" < -${maxSafe}) ORDER BY "rowid"`,
        )
        .all() as { rowid: string; value: string }[];
      for (const { rowid, value } of found) {
        problems.push(`Table ${table.name}, row ${rowid}: column ${column.name} holds ${value}, which is larger than a JavaScript number can hold.`);
      }
    }
  }
  if (problems.length > 0) throw new CopyError(problems.join("\n"));
}

// No text value holds a NUL byte. node:sqlite reads a text value only up to its first NUL byte, and a
// Postgres text cannot hold one.
function checkNulBytes(sqlite: DatabaseSync, tables: Table[]): void {
  const problems: string[] = [];
  for (const table of tables) {
    for (const column of table.columns.filter((c) => c.kind !== "rowid")) {
      const found = sqlite
        .prepare(`SELECT "rowid" AS rowid FROM "${table.name}" WHERE typeof("${column.name}") = 'text' AND instr(CAST("${column.name}" AS BLOB), X'00') > 0 ORDER BY "rowid"`)
        .all() as { rowid: number }[];
      for (const { rowid } of found) {
        problems.push(`Table ${table.name}, ${rowName(sqlite, table, rowid)}: column ${column.name} holds a NUL byte.`);
      }
    }
  }
  if (problems.length > 0) throw new CopyError(problems.join("\n"));
}

// Each foreign key of the SQLite data holds. SQLite does not check them on rows that it wrote with the
// foreign keys off, and Postgres refuses such a row.
function checkForeignKeys(sqlite: DatabaseSync, tables: Table[]): void {
  const problems: string[] = [];
  for (const table of tables) {
    const broken = sqlite.prepare(`PRAGMA foreign_key_check("${table.name}")`).all() as { rowid: number; parent: string }[];
    for (const { rowid, parent } of broken) {
      problems.push(`Table ${table.name}, ${rowName(sqlite, table, rowid)}: a foreign key to table ${parent} does not hold.`);
    }
  }
  if (problems.length > 0) throw new CopyError(problems.join("\n"));
}

// The rows of the table in rowid order, as Postgres values, their rowids, and the row count.
function readRows(sqlite: DatabaseSync, table: Table): { rows: Value[][]; rowids: number[]; count: number } {
  const select = table.columns.map((c) => (c.kind === "rowid" ? `"rowid"` : `"${c.name}"`)).join(", ");
  const source = sqlite.prepare(`SELECT "rowid" AS "__rowid", ${select} FROM "${table.name}" ORDER BY "rowid"`);
  source.setReturnArrays(true);
  let all: (Value | Uint8Array)[][];
  try {
    all = source.all() as unknown as (Value | Uint8Array)[][];
  } catch (err) {
    // node:sqlite cannot read an integer above 2^53 as a JavaScript number.
    if (err instanceof RangeError) throw new CopyError(largeIntegers(sqlite, table));
    throw err;
  }
  const rowids: number[] = [];
  const rows = all.map((raw) => {
    const [rowid, ...values] = raw;
    rowids.push(rowid as number);
    return values.map((value, i) => convert(sqlite, table, table.columns[i]!, rowid as number, value));
  });
  const { n } = sqlite.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get() as { n: number };
  return { rows, rowids, count: n };
}

// The message for the integers of the table that a JavaScript number cannot hold: the table, the row and the
// column of each. The query reads the rowid and the value as text, so that it can read them.
function largeIntegers(sqlite: DatabaseSync, table: Table): string {
  const problems: string[] = [];
  for (const column of table.columns.filter((c) => c.kind !== "rowid")) {
    const found = sqlite
      .prepare(
        `SELECT CAST("rowid" AS TEXT) AS rowid, CAST("${column.name}" AS TEXT) AS value FROM "${table.name}" WHERE typeof("${column.name}") = 'integer' AND ("${column.name}" > ${Number.MAX_SAFE_INTEGER} OR "${column.name}" < ${Number.MIN_SAFE_INTEGER}) ORDER BY "rowid"`,
      )
      .all() as { rowid: string; value: string }[];
    for (const { rowid, value } of found) {
      problems.push(`Table ${table.name}, ${safeRowName(sqlite, table, rowid)}: column ${column.name} holds ${value}, which is out of the range of a JavaScript number.`);
    }
  }
  if (problems.length === 0) problems.push(`Table ${table.name}: a rowid is out of the range of a JavaScript number.`);
  return problems.join("\n");
}

// The name of the row, or "row <rowid>" when the rowid or the primary key is out of the range of a JavaScript number.
function safeRowName(sqlite: DatabaseSync, table: Table, rowid: string): string {
  if (!Number.isSafeInteger(Number(rowid))) return `row ${rowid}`;
  try {
    return rowName(sqlite, table, Number(rowid));
  } catch (err) {
    if (err instanceof RangeError) return `row ${rowid}`;
    throw err;
  }
}

function convert(sqlite: DatabaseSync, table: Table, column: Column, rowid: number, value: Value | Uint8Array): Value {
  if (value === null) return null;
  // The store holds no blob. A blob goes to Postgres as the text of its bytes, so the copy stops on one.
  if (value instanceof Uint8Array) throw new CopyError(`Table ${table.name}, ${rowName(sqlite, table, rowid)}: column ${column.name} holds a blob.`);
  if (column.kind === "json") {
    try {
      JSON.parse(value as string);
    } catch {
      throw new CopyError(`Table ${table.name}, ${rowName(sqlite, table, rowid)}: column ${column.name} is not valid JSON.`);
    }
    return value;
  }
  if (column.kind === "boolean") {
    if (value === 0 || value === 1) return value === 1;
    throw new CopyError(`Table ${table.name}, ${rowName(sqlite, table, rowid)}: column ${column.name} is ${JSON.stringify(value)}, not 0 or 1.`);
  }
  return value;
}

// "row 12 (id = 'q-1')": the rowid and the primary key of a SQLite row.
function rowName(sqlite: DatabaseSync, table: Table, rowid: number): string {
  if (table.primaryKey.length === 0) return `row ${rowid}`;
  const key = sqlite
    .prepare(`SELECT ${table.primaryKey.map((c) => `"${c}"`).join(", ")} FROM "${table.name}" WHERE "rowid" = ?`)
    .get(rowid) as Record<string, Value> | undefined;
  return key ? keyName(table, rowid, key) : `row ${rowid}`;
}

// The name of a row that copySqlite read: the SQLite file is closed by then, and the row holds its key.
function readRowName(table: Table, rowid: number, row: Value[]): string {
  if (table.primaryKey.length === 0) return `row ${rowid}`;
  return keyName(table, rowid, Object.fromEntries(table.columns.map((c, i) => [c.name, row[i]!])));
}

function keyName(table: Table, rowid: number, key: Record<string, Value>): string {
  return `row ${rowid} (${table.primaryKey.map((c) => `${c} = ${JSON.stringify(key[c])}`).join(", ")})`;
}

// Inserts a batch of rows in a savepoint. When Postgres refuses the batch, it inserts the rows one at a time,
// each in a savepoint, to find the row that Postgres refuses. The message of the error does not hold the
// values of the batch.
async function insertBatch(tx: Transaction, table: Table, columns: string[], rows: Value[][], rowids: number[]): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(insert(table, columns, rows));
    });
    return;
  } catch (err) {
    for (const [i, row] of rows.entries()) {
      try {
        await tx.transaction(async (sp) => {
          await sp.execute(insert(table, columns, [row]));
        });
      } catch (rowErr) {
        throw new CopyError(`Table ${table.name}, ${readRowName(table, rowids[i]!, row)}: Postgres refuses the row: ${pgMessage(rowErr)}`);
      }
    }
    throw new CopyError(`Table ${table.name}: Postgres refuses the rows: ${pgMessage(err)}`);
  }
}

// The message of the Postgres error under a drizzle error, which holds the query and its values.
function pgMessage(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return cause instanceof Error ? cause.message : String(cause);
}

// OVERRIDING SYSTEM VALUE writes the seq of each row into its identity column. A JSON value goes as the text
// that SQLite holds, and Postgres parses it into jsonb.
function insert(table: Table, columns: string[], rows: Value[][]): SQL {
  const values = rows.map(
    (row) => sql`(${sql.join(row.map((value, i) => (table.columns[i]!.kind === "json" && value !== null ? sql`${value}::text::jsonb` : sql`${value}`)), sql`, `)})`,
  );
  return sql`INSERT INTO ${sql.identifier(table.name)} (${sql.join(columns.map((c) => sql.identifier(c)), sql`, `)}) OVERRIDING SYSTEM VALUE VALUES ${sql.join(values, sql`, `)}`;
}

type Execute = Pick<Db, "execute">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function select<T>(tx: Execute, query: ReturnType<typeof sql>): Promise<T[]> {
  return ((await tx.execute(query)) as { rows: T[] }).rows;
}
