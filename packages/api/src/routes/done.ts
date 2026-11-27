import { and, desc, eq, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CLOSED_STATUSES, type DoneHow, DoneQuery, type DoneRow } from "@watchtower/contract";
import type { Api } from "../db/index.ts";
import { fields, issues, releases, runs, watchFields, watches } from "../db/schema.ts";
import { doneHowSql } from "../done-how.ts";
import { teamQuery, validate } from "../http.ts";
import { keyOfTeam } from "./owner.ts";

// An issue in a closed status can have no closedAt. It then sorts by its updatedAt.
const issueClosedAt = sql<string>`coalesce(${issues.closedAt}, ${issues.updatedAt})`;

const at = (row: DoneRow) => (row.kind === "watch" ? (row.watch.doneAt ?? "") : (row.issue.closedAt ?? row.issue.updatedAt));

export function doneRoutes(db: Api) {
  // The done watches, and the closed issues that have no watch, newest first: a watch by its doneAt,
  // an issue by its closedAt. Each read takes limit rows at most, so the merge of the two is right
  // for the first limit rows. team: the watches of the team, and the issues with the key prefix of the team.
  return new Hono().get("/", async (c) => {
    const { limit, team } = validate(DoneQuery, teamQuery(c));
    // The limit newest done watches. The joins and the counts below read the facts of only these watches.
    const picked = db
      .select({ id: watches.id })
      .from(watches)
      .where(and(isNotNull(watches.doneAt), team ? eq(watches.team, team) : undefined))
      .orderBy(desc(watches.doneAt), desc(watches.seq))
      .limit(limit)
      .as("picked");
    // The first run of a watch gives its kind, and the action and the status of an ops run. The release of an ops
    // release run gives its tag.
    const firstRun = db
      .select({ id: runs.id, kind: runs.kind, opsAction: runs.opsAction, status: runs.status })
      .from(runs)
      .where(eq(runs.watchId, watches.id))
      .orderBy(runs.createdAt, runs.seq)
      .limit(1)
      .as("first_run");
    const runCount = sql<number>`(select count(*) from ${runs} where ${runs.watchId} = ${watches.id})`.mapWith(Number);
    // How the watch became done: the same arms as the watch-done event of the feed.
    const doneHow = sql<DoneHow>`${sql.raw(doneHowSql("watches"))}`;
    const done = await db
      .select({
        watch: watchFields,
        issueTitle: issues.title,
        issueStatus: issues.status,
        firstRunKind: firstRun.kind,
        opsAction: firstRun.opsAction,
        opsStatus: firstRun.status,
        tag: releases.tag,
        runCount,
        doneHow,
      })
      .from(picked)
      .innerJoin(watches, eq(watches.id, picked.id))
      .leftJoin(issues, eq(issues.key, watches.issue))
      .leftJoinLateral(firstRun, sql`true`)
      .leftJoin(releases, eq(releases.runId, firstRun.id))
      .orderBy(desc(watches.doneAt), desc(watches.seq));
    // NOT IN with a null in the list matches no row, so the watches without an issue stay out of it.
    const watched = db.select({ issue: watches.issue }).from(watches).where(isNotNull(watches.issue));
    const closed = await db
      .select({
        key: issues.key,
        title: issues.title,
        status: issues.status,
        prs: issues.prs,
        closedAt: issues.closedAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          or(isNotNull(issues.closedAt), inArray(issues.status, CLOSED_STATUSES)),
          notInArray(issues.key, watched),
          team ? keyOfTeam(issues.key, team) : undefined,
        ),
      )
      .orderBy(desc(issueClosedAt), desc(issues.key))
      .limit(limit);
    const rows: DoneRow[] = [
      ...done.map(({ watch, opsAction, opsStatus, tag, ...facts }) => ({
        kind: "watch" as const,
        watch: {
          ...watch,
          ...facts,
          ops: opsAction && opsStatus ? { action: opsAction, status: opsStatus, tag } : null,
        },
      })),
      ...closed.map((issue) => ({ kind: "issue" as const, issue })),
    ];
    return c.json(rows.toSorted((a, b) => at(b).localeCompare(at(a))).slice(0, limit) satisfies DoneRow[]);
  });
}
