import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { type DiskReport, type DiskState, ReportDisk, type Team } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { diskReport } from "../db/schema.ts";
import { now, readBody, teamOf } from "../http.ts";

// The last check of the disks of the runner of each team. A new report of a team replaces the report of that team only.
export function diskRoutes(db: Api) {
  const state = async (team: Team): Promise<DiskState> => {
    const row = await first(db.select().from(diskReport).where(eq(diskReport.team, team)).limit(1));
    if (!row) return { report: null };
    const { team: _, ...report } = row;
    return { report: report satisfies DiskReport };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the checkout report.
      .put("/", async (c) => {
        const team = teamOf(c);
        const input = await readBody(c, ReportDisk);
        const row = { ...input, reportedAt: now() };
        await db.write((tx) =>
          tx
            .insert(diskReport)
            .values({ team, ...row })
            .onConflictDoUpdate({ target: diskReport.team, set: row }),
        );
        return c.json(await state(team));
      })
      .get("/", async (c) => c.json(await state(teamOf(c))))
  );
}
