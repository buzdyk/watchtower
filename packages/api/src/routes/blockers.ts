import { type SQLWrapper, sql } from "drizzle-orm";
import type { IssueBlocker } from "@watchtower/contract";
import { issueBlockers } from "../db/schema.ts";

// The blockers of the issue with the key, by key, as one JSON array.
export const blockersOf = (key: SQLWrapper) =>
  sql<IssueBlocker[]>`(
    select json_group_array(json_object('key', b.blocker, 'status', b.status, 'closedAt', b.closed_at))
    from (select * from ${issueBlockers} where ${issueBlockers.issue} = ${key} order by ${issueBlockers.blocker}) b
  )`.mapWith((json: string) => JSON.parse(json) as IssueBlocker[]);
