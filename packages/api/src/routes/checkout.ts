import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { type CheckoutReport, type CheckoutState, ReportCheckout, type Team } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { checkoutReport } from "../db/schema.ts";
import { now, readBody, teamOf } from "../http.ts";

// The last report of the update of the primary checkout of the runner of each team (ADR 0013). A new report of a
// team replaces the report of that team only.
export function checkoutRoutes(db: Api) {
  const state = async (team: Team): Promise<CheckoutState> => {
    const row = await first(db.select().from(checkoutReport).where(eq(checkoutReport.team, team)).limit(1));
    if (!row) return { report: null };
    const { team: _, ...report } = row;
    return { report: report satisfies CheckoutReport };
  };

  return (
    new Hono()
      // The API stamps the time with its own clock, as it does for the time of the last issue sync.
      .put("/", async (c) => {
        const team = teamOf(c);
        const input = await readBody(c, ReportCheckout);
        const row = { ...input, reportedAt: now() };
        await db.write((tx) =>
          tx
            .insert(checkoutReport)
            .values({ team, ...row })
            .onConflictDoUpdate({ target: checkoutReport.team, set: row }),
        );
        return c.json(await state(team));
      })
      .get("/", async (c) => c.json(await state(teamOf(c))))
  );
}
