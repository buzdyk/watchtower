import { and, desc, eq, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CLOSED_STATUSES, DoneQuery, type DoneRow } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { issues, runs, watches } from "../db/schema.ts";
import { validate } from "../http.ts";

// An issue in a closed status can have no closedAt. It then sorts by its updatedAt.
const issueClosedAt = sql<string>`coalesce(${issues.closedAt}, ${issues.updatedAt})`;

const at = (row: DoneRow) => (row.kind === "watch" ? (row.watch.doneAt ?? "") : (row.issue.closedAt ?? row.issue.updatedAt));

export function doneRoutes(db: Db) {
  // The done watches, and the closed issues that have no watch, newest first: a watch by its doneAt,
  // an issue by its closedAt. Each read takes limit rows at most, so the merge of the two is right
  // for the first limit rows.
  return new Hono().get("/", (c) => {
    const { limit } = validate(DoneQuery, c.req.query());
    // The title facts of a watch, as on the In progress rows: the title of its issue, and the prompt of its first run.
    const prompt = sql<string>`coalesce((select ${runs.prompt} from ${runs} where ${runs.watchId} = ${watches.id} order by ${runs.createdAt}, ${runs}.rowid limit 1), '')`;
    const done = db
      .select({ watch: watches, issueTitle: issues.title, prompt })
      .from(watches)
      .leftJoin(issues, eq(issues.key, watches.issue))
      .where(isNotNull(watches.doneAt))
      .orderBy(desc(watches.doneAt), desc(sql`${watches}.rowid`))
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
      .where(and(or(isNotNull(issues.closedAt), inArray(issues.status, CLOSED_STATUSES)), notInArray(issues.key, watched)))
      .orderBy(desc(issueClosedAt), desc(issues.key))
      .limit(limit)
      .all();
    const rows: DoneRow[] = [
      ...done.map(({ watch, issueTitle, prompt }) => ({ kind: "watch" as const, watch: { ...watch, issueTitle, prompt } })),
      ...closed.map((issue) => ({ kind: "issue" as const, issue })),
    ];
    return c.json(rows.toSorted((a, b) => at(b).localeCompare(at(a))).slice(0, limit) satisfies DoneRow[]);
  });
}
