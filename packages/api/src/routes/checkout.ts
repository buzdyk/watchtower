import { Hono } from "hono";
import { type CheckoutReport, type CheckoutState, ReportCheckout } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { checkoutReport } from "../db/schema.ts";
import { now, readBody } from "../http.ts";

// The last report of the update of the primary checkout of the runner (ADR 0013). A new report replaces it.
export function checkoutRoutes(db: Api) {
  const state = async (): Promise<CheckoutState> => {
    const row = await first(db.select().from(checkoutReport).limit(1));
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
        await db.write((tx) =>
          tx
            .insert(checkoutReport)
            .values({ id: 1, ...row })
            .onConflictDoUpdate({ target: checkoutReport.id, set: row }),
        );
        return c.json(await state());
      })
      .get("/", async (c) => c.json(await state()))
  );
}
