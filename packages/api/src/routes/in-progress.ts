import { and, asc, count, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { InProgressQuery, type InProgressWatch } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { extractions, fields, issues, questions, runs, watchFields, watches } from "../db/schema.ts";
import { teamQuery, validate } from "../http.ts";
import { messageWaits } from "./messages.ts";
import { questionWaits } from "./question-waits.ts";
import { ofWatch } from "./owner.ts";
import { withStack } from "../store/runs.ts";

export function inProgressRoutes(db: Api) {
  // The watches that are not done, newest first. Each row tells what the watch is: the title of its
  // issue, or the prompt of its first run. It also tells what the watch waits for. team: only the watches of the team.
  return new Hono().get("/", async (c) => {
    const { team } = validate(InProgressQuery, teamQuery(c));
    const open = await db
      .select({ watch: watchFields, issueTitle: issues.title, issueStatus: issues.status })
      .from(watches)
      .leftJoin(issues, eq(issues.key, watches.issue))
      .where(and(isNull(watches.doneAt), team ? eq(watches.team, team) : undefined))
      .orderBy(desc(watches.createdAt), desc(watches.seq));
    const rows: InProgressWatch[] = [];
    for (const { watch, issueTitle, issueStatus } of open) {
      const list = await db
        .select(fields(runs))
        .from(runs)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(runs.seq));
      const latest = list.at(-1);
      // The questions that wait: the merge rule (ADR 0021) waits on them.
      const asked = await first(
        db
          .select({ count: count() })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .leftJoin(watches, eq(watches.id, runs.watchId))
          .where(and(eq(runs.watchId, watch.id), questionWaits)),
      );
      const unfiled = await first(
        db
          .select({ count: count() })
          .from(extractions)
          .where(and(eq(extractions.watchId, watch.id), eq(extractions.status, "unfiled"))),
      );
      rows.push({
        ...watch,
        issueTitle,
        issueStatus,
        runCount: list.length,
        doneRuns: list.filter((r) => r.status === "done").length,
        latestRun: latest ? await withStack(db, latest) : null,
        branch: list.findLast((r) => r.branch)?.branch ?? null,
        openQuestions: asked?.count ?? 0,
        unfiledExtractions: unfiled?.count ?? 0,
        messageWaits: await messageWaits(db, ofWatch(watch.id)),
      });
    }
    return c.json(rows satisfies InProgressWatch[]);
  });
}
