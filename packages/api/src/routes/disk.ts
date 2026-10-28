import { Hono } from "hono";
import { type DiskReport, type DiskState, ReportDisk } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { diskReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last check of the disks of the runner. A new report replaces it.
export function diskRoutes(db: Api) {
  const state = async (): Promise<DiskState> => {
    const row = await first(db.select().from(diskReport).limit(1));
    if (!row) return { report: null };
    const { id: _, ...report } = row;
    return { report: report satisfies DiskReport };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the checkout report.
      .put("/", async (c) => {
        const input = await readBody(c, ReportDisk);
        const row = { ...input, reportedAt: now() };
        await db.write((tx) =>
          tx
            .insert(diskReport)
            .values({ id: 1, ...row })
            .onConflictDoUpdate({ target: diskReport.id, set: row }),
        );
        return c.json(await state());
      })
      .get("/", async (c) => c.json(await state()))
  );
}
