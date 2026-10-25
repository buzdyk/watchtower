import { and, desc, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { DoneQuery, type DoneRow } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { issues, watches } from "../db/schema.ts";
import { validate } from "../http.ts";

// The Linear statuses of a closed issue. An issue in another status is closed when it has a closedAt: a team can
// name its own completed status, for example "Released".
const CLOSED = ["Done", "Canceled", "Duplicate"];

// An issue in a closed status can have no closedAt. It then sorts by its updatedAt.
const issueClosedAt = sql<string>`coalesce(${issues.closedAt}, ${issues.updatedAt})`;

const at = (row: DoneRow) => (row.kind === "watch" ? (row.watch.doneAt ?? "") : (row.issue.closedAt ?? row.issue.updatedAt));

export function doneRoutes(db: Db) {
  // The done watches, and the closed issues that have no watch, newest first: a watch by its doneAt,
  // an issue by its closedAt. Each read takes limit rows at most, so the merge of the two is right
  // for the first limit rows.
  return new Hono().get("/", (c) => {
    const { limit } = validate(DoneQuery, c.req.query());
    const done = db
      .select()
      .from(watches)
      .where(isNotNull(watches.doneAt))
      .orderBy(desc(watches.doneAt), desc(sql`rowid`))
      .limit(limit)
      .all();
    // NOT IN with a null in the list matches no row, so the watches without an issue stay out of it.
    const watched = db.select({ issue: watches.issue }).from(watches).where(isNotNull(watches.issue));
    const closed = db
      .select({
        key: issues.key,
        title: issues.title,
        status: issues.status,
        prs: issues.prs,
        closedAt: issues.closedAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(and(or(isNotNull(issues.closedAt), inArray(issues.status, CLOSED)), notInArray(issues.key, watched)))
      .orderBy(desc(issueClosedAt), desc(issues.key))
      .limit(limit)
      .all();
    const rows: DoneRow[] = [
      ...done.map((watch) => ({ kind: "watch" as const, watch })),
      ...closed.map((issue) => ({ kind: "issue" as const, issue })),
    ];
    return c.json(rows.toSorted((a, b) => at(b).localeCompare(at(a))).slice(0, limit) satisfies DoneRow[]);
  });
}
