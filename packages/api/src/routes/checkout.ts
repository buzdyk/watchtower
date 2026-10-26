import { Hono } from "hono";
import { type CheckoutReport, type CheckoutState, ReportCheckout } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { checkoutReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last report of the update of the primary checkout of the runner (ADR 0013). A new report replaces it.
export function checkoutRoutes(db: Db) {
  const state = (): CheckoutState => {
    const row = db.select().from(checkoutReport).get();
    if (!row) return { report: null };
    const { id: _, ...report } = row;
    return { report: report satisfies CheckoutReport };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the time of the last issue sync.
      .put("/", async (c) => {
        const input = await readBody(c, ReportCheckout);
        const row = { ...input, reportedAt: now() };
        db.insert(checkoutReport)
          .values({ id: 1, ...row })
          .onConflictDoUpdate({ target: checkoutReport.id, set: row })
          .run();
        return c.json(state());
      })
      .get("/", (c) => c.json(state()))
  );
}
