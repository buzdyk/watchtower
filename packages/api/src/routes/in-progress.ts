import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { InProgressWatch } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { extractions, issues, questions, runs, watches } from "../db/schema.ts";
import { messageWaits } from "./messages.ts";
import { withSessions } from "./runs.ts";

export function inProgressRoutes(db: Db) {
  // The watches that are not done, newest first. Each row tells what the watch is: the title of its
  // issue, or the prompt of its first run. It also tells what the watch waits for.
  return new Hono().get("/", (c) => {
    const open = db
      .select({ watch: watches, issueTitle: issues.title, issueStatus: issues.status })
      .from(watches)
      .leftJoin(issues, eq(issues.key, watches.issue))
      .where(isNull(watches.doneAt))
      .orderBy(desc(watches.createdAt), desc(sql`${watches}.rowid`))
      .all();
    const rows = open.map(({ watch, issueTitle, issueStatus }): InProgressWatch => {
      const list = db
        .select()
        .from(runs)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(sql`rowid`))
        .all();
      const latest = list.at(-1);
      const asked = db
        .select({ count: sql<number>`count(*)` })
        .from(questions)
        .innerJoin(runs, eq(runs.sessionId, questions.sessionId))
        .where(and(eq(runs.watchId, watch.id), eq(questions.status, "open")))
        .get();
      const unfiled = db
        .select({ count: sql<number>`count(*)` })
        .from(extractions)
        .where(and(eq(extractions.watchId, watch.id), eq(extractions.status, "unfiled")))
        .get();
      return {
        ...watch,
        issueTitle,
        issueStatus,
        prompt: list[0]?.prompt ?? "",
        runCount: list.length,
        latestRun: latest ? withSessions(db, [latest])[0]! : null,
        prUrl: list.findLast((r) => r.prUrl)?.prUrl ?? null,
        openQuestions: asked?.count ?? 0,
        unfiledExtractions: unfiled?.count ?? 0,
        messageWaits: messageWaits(db, watch.id),
      };
    });
    return c.json(rows satisfies InProgressWatch[]);
  });
}
