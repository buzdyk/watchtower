import { type SQLWrapper, sql } from "drizzle-orm";
import type { IssueBlocker } from "@watchtower/contract";
import { issueBlockers } from "../db/schema.ts";

// The order of issue keys: the team, then the number as a number, so that WT-2 comes before WT-11.
export const byKey = (key: SQLWrapper) => [
  sql`substr(${key}, 1, instr(${key}, '-') - 1)`,
  sql`cast(substr(${key}, instr(${key}, '-') + 1) as integer)`,
];

// The blockers of the issue, sorted by key, as one JSON array.
export const blockersOf = (key: SQLWrapper) =>
  sql<IssueBlocker[]>`(
    select json_group_array(json_object('key', b.blocker, 'status', b.status, 'closedAt', b.closed_at))
    from (select * from ${issueBlockers} where ${issueBlockers.issue} = ${key} order by ${sql.join(byKey(issueBlockers.blocker), sql`, `)}) b
  )`.mapWith((json: string) => JSON.parse(json) as IssueBlocker[]);
