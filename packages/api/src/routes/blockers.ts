import { type SQLWrapper, sql } from "drizzle-orm";
import type { IssueBlocker } from "@watchtower/contract";
import { issueBlockers, issues } from "../db/schema.ts";

// The order of issue keys: the team, then the number as a number, so that WT-2 comes before WT-11.
export const byKey = (key: SQLWrapper) => [
  sql`substr(${key}, 1, strpos(${key}, '-') - 1)`,
  sql`cast(substr(${key}, strpos(${key}, '-') + 1) as numeric)`,
];

// A timestamptz as the ISO text of toISOString(). jsonb takes a timestamptz in another form.
const isoText = (at: SQLWrapper) => sql`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// The blockers of the issue, sorted by key, as one JSON array. The title is null for a blocker that the store
// has no row for, for example a blocker of a team that Watch Tower does not store. The title comes from a
// subquery with its own alias: in a select from one table, drizzle does not qualify the columns, so a join of
// issues next to the key of the caller would take that key from the joined table.
export const blockersOf = (key: SQLWrapper) =>
  sql<IssueBlocker[]>`(
    select coalesce(jsonb_agg(jsonb_build_object(
      'key', b.blocker,
      'title', (select t.title from ${issues} t where t.key = b.blocker),
      'status', b.status,
      'closedAt', ${isoText(sql`b.closed_at`)}
    ) order by ${sql.join(byKey(sql`b.blocker`), sql`, `)}), '[]'::jsonb)
    from ${issueBlockers} b where b.issue = ${key}
  )`.mapWith((json: unknown) => (typeof json === "string" ? JSON.parse(json) : json) as IssueBlocker[]);
