import { getTableColumns, sql, type Table } from "drizzle-orm";
import { type AnyPgColumn, bigint, check, customType } from "drizzle-orm/pg-core";

// A timestamp column. The row types keep the ISO string of toISOString(): Postgres takes the string as a
// time, and a read gives the string back in that form, not in the text form of Postgres.
export const timestamptz = customType<{ data: string; driverData: string | Date }>({
  dataType: () => "timestamp with time zone",
  fromDriver: (v) => isoFromDriver(v),
});

// The text form of a timestamptz with DateStyle ISO: "2026-10-27 05:43:33.43+00". The offset can have
// minutes and seconds ("+05:30", "+05:21:10"), and a year before 1 has " BC".
const pgText = /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?( BC)?$/;

// The form of toISOString(): "2026-10-27T05:43:33.430Z".
const isoText = /^[+-]?\d{4,6}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

// The ISO string of toISOString() for a value that the driver reads from a timestamptz column. The parser of
// Date does not read the text form of Postgres correctly: it reads the year 0050 as 1950, and it refuses an
// offset with seconds. The milliseconds keep the first three digits of the fraction. openDb sets DateStyle
// ISO on each connection. A text in a different form is an error, because a different DateStyle can put the
// day before the month.
export function isoFromDriver(v: string | Date): string {
  if (v instanceof Date) return v.toISOString();
  if (isoText.test(v)) return v;
  const m = pgText.exec(v);
  if (!m) throw new Error(`store: a timestamptz in a text form that is not DateStyle ISO: "${v}"`);
  const [, year, month, day, hour, minute, second, fraction = "", sign, offsetHours, offsetMinutes = "0", offsetSeconds = "0", bc] = m;
  // Date.UTC reads the years 0 to 99 as 1900 to 1999, but setUTCFullYear does not.
  const time = new Date(0);
  time.setUTCFullYear(bc ? 1 - Number(year) : Number(year), Number(month) - 1, Number(day));
  time.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, "0").slice(0, 3)));
  const offset = (Number(offsetHours) * 3600 + Number(offsetMinutes) * 60 + Number(offsetSeconds)) * 1000;
  return new Date(time.getTime() - (sign === "-" ? -offset : offset)).toISOString();
}

// The order of the rows: the routes order by it and compare it. An upsert keeps the seq of the row. The
// API leaves it out of its responses: see fields.
export const seq = bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity();

// The columns of the table without seq, for a select or a returning.
export function fields<T extends Table>(table: T): Omit<T["_"]["columns"], "seq"> {
  const { seq: _, ...columns } = getTableColumns(table) as Record<string, unknown>;
  return columns as Omit<T["_"]["columns"], "seq">;
}

// A row of the table without seq, as fields selects it.
export type Row<T extends Table> = Omit<T["$inferSelect"], "seq">;

// The columns of the table without seq and without the columns that only the feed reads.
export function fieldsWithout<T extends Table, K extends keyof Omit<T["_"]["columns"], "seq">>(table: T, ...omit: K[]): Omit<T["_"]["columns"], "seq" | K> {
  const columns: Record<string, unknown> = { ...fields(table) };
  for (const key of omit) delete columns[key as string];
  return columns as Omit<T["_"]["columns"], "seq" | K>;
}

// The check of a row of a watch or a chat: exactly one of watch_id and chat_id is set (ADR 0038).
export const oneOwner = (name: string, t: { watchId: AnyPgColumn; chatId: AnyPgColumn }) =>
  check(name, sql`(${t.watchId} is null) <> (${t.chatId} is null)`);
