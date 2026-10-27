import { type SQLWrapper, sql } from "drizzle-orm";
import type { IssueBlocker } from "@watchtower/contract";
import { issueBlockers, issues } from "../db/schema.ts";

// The order of issue keys: the team, then the number as a number, so that WT-2 comes before WT-11.
export const byKey = (key: SQLWrapper) => [
  sql`substr(${key}, 1, instr(${key}, '-') - 1)`,
  sql`cast(substr(${key}, instr(${key}, '-') + 1) as integer)`,
];

// The blockers of the issue, sorted by key, as one JSON array. The title is null for a blocker that the store
// has no row for, for example a blocker of a team that Watch Tower does not store. The title comes from a
// subquery with its own alias: in a select from one table, drizzle does not qualify the columns, so a join of
// issues next to the key of the caller would take that key from the joined table.
export const blockersOf = (key: SQLWrapper) =>
  sql<IssueBlocker[]>`(
    select json_group_array(json_object(
      'key', b.blocker,
      'title', (select t.title from ${issues} t where t.key = b.blocker),
      'status', b.status,
      'closedAt', b.closed_at
    ))
    from (select * from ${issueBlockers} where ${issueBlockers.issue} = ${key} order by ${sql.join(byKey(issueBlockers.blocker), sql`, `)}) b
  )`.mapWith((json: string) => JSON.parse(json) as IssueBlocker[]);
