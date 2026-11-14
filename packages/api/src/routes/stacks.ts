import { Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import { PutStacks, type Stacks, type Team } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { runs, stacksReport, watches } from "../db/schema.ts";
import { now, readBody, teamOf } from "../http.ts";

// The last snapshot of the worktree stacks of the host of each team (ADR 0032, ADR 0033). A new snapshot of a team
// replaces the snapshot of that team as a whole, so a stack that is not in the new snapshot is gone. The snapshot is
// only shown: no route acts on a stack.
export function stackRoutes(db: Api) {
  const state = async (team: Team): Promise<Stacks> => {
    const row = await first(db.select().from(stacksReport).where(eq(stacksReport.team, team)).limit(1));
    if (!row) return { reportedAt: null, error: null, stacks: [] };
    const stacks = row.stacks ?? [];
    const ids = stacks.flatMap((s) => (s.runId === null ? [] : [s.runId]));
    const found = ids.length
      ? await db
          .select({
            id: runs.id,
            watchId: runs.watchId,
            issue: runs.issue,
            kind: runs.kind,
            status: runs.status,
            doneAt: watches.doneAt,
          })
          .from(runs)
          .innerJoin(watches, eq(watches.id, runs.watchId))
          .where(inArray(runs.id, ids))
      : [];
    // The inner join keeps only the runs of a watch.
    const byId = new Map(found.map(({ doneAt, watchId, ...run }) => [run.id, { ...run, watchId: watchId!, watchDone: doneAt !== null }]));
    return {
      reportedAt: row.reportedAt,
      error: row.error,
      stacks: stacks.map((s) => ({ ...s, run: (s.runId === null ? undefined : byId.get(s.runId)) ?? null })),
    };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the checkout report. A run id that is not a
      // run is stored as null, so one bad row does not fail the snapshot.
      .put("/", async (c) => {
        const team = teamOf(c);
        const input = await readBody(c, PutStacks);
        await db.write(async (tx) => {
          let stacks = input.stacks;
          if (stacks) {
            const ids = stacks.flatMap((s) => (s.runId === null ? [] : [s.runId]));
            const known = new Set(
              ids.length ? (await tx.select({ id: runs.id }).from(runs).where(inArray(runs.id, ids))).map((r) => r.id) : [],
            );
            stacks = stacks
              .map((s) => ({ ...s, runId: s.runId !== null && known.has(s.runId) ? s.runId : null }))
              .sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
          }
          const row = { stacks, error: input.error, reportedAt: now() };
          await tx
            .insert(stacksReport)
            .values({ team, ...row })
            .onConflictDoUpdate({ target: stacksReport.team, set: row });
        });
        return c.json(await state(team));
      })
      .get("/", async (c) => c.json(await state(teamOf(c))))
  );
}
