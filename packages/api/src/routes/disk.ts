import { Hono } from "hono";
import { type DiskReport, type DiskState, ReportDisk } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { diskReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last check of the disks of the runner (WT-247). A new report replaces it.
export function diskRoutes(db: Db) {
  const state = (): DiskState => {
    const row = db.select().from(diskReport).get();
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
        db.insert(diskReport)
          .values({ id: 1, ...row })
          .onConflictDoUpdate({ target: diskReport.id, set: row })
          .run();
        return c.json(state());
      })
      .get("/", (c) => c.json(state()))
  );
}
