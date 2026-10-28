import { Hono } from "hono";
import { bearerAuth } from "./auth.ts";
import type { ChangeFeed } from "./changes.ts";
import type { Db } from "./db/index.ts";
import { activeRunConflict, HttpError } from "./http.ts";
import { checkoutRoutes } from "./routes/checkout.ts";
import { diskRoutes } from "./routes/disk.ts";
import { doneRoutes } from "./routes/done.ts";
import { draftRoutes } from "./routes/drafts.ts";
import { eventRoutes } from "./routes/events.ts";
import { extractionRoutes } from "./routes/extractions.ts";
import { findingRoutes } from "./routes/findings.ts";
import { inProgressRoutes } from "./routes/in-progress.ts";
import { issueRoutes } from "./routes/issues.ts";
import { questionRoutes } from "./routes/questions.ts";
import { reviewRoutes } from "./routes/reviews.ts";
import { runRoutes } from "./routes/runs.ts";
import { runnerRoutes } from "./routes/runner.ts";
import { sightingRoutes } from "./routes/sightings.ts";
import { wakeupRoutes } from "./routes/wakeups.ts";
import { watchRoutes } from "./routes/watches.ts";

// Without a token, the API accepts every request. Access is then limited by who can reach it.
// activityRetentionDays: the API lists an activity row for this many days. The next activity that comes
// in after that deletes the row.
// changes: the feed of GET /events. eventPingMs: the interval of its ping comment.
export type AppOptions = { db: Db; changes: ChangeFeed; token?: string; activityRetentionDays?: number; eventPingMs?: number };

export function createApp({ db, changes, token, activityRetentionDays, eventPingMs }: AppOptions) {
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true }));
  if (token) app.use("*", bearerAuth(token));
  // Postgres does not store the character U+0000, so a path or query parameter with it gets a 400 and not a 500.
  // The URL parser writes U+0000 in the path as %00. The check reads the raw path, so a bad % escape cannot throw.
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const nul = [...url.searchParams].some(([key, value]) => key.includes("\u0000") || value.includes("\u0000"));
    if (url.pathname.includes("%00") || nul) throw new HttpError(400, { error: "U+0000 in the path or the query" });
    await next();
  });

  app.route("/events", eventRoutes(changes, { pingMs: eventPingMs }));
  app.route("/questions", questionRoutes(db));
  app.route("/reviews", reviewRoutes(db));
  app.route("/findings", findingRoutes(db));
  app.route("/wakeups", wakeupRoutes(db));
  app.route("/watches", watchRoutes(db, { activityRetentionDays }));
  app.route("/runs", runRoutes(db, { activityRetentionDays }));
  app.route("/issues", issueRoutes(db));
  app.route("/extractions", extractionRoutes(db));
  app.route("/sightings", sightingRoutes(db));
  app.route("/drafts", draftRoutes(db));
  app.route("/in-progress", inProgressRoutes(db));
  app.route("/done", doneRoutes(db));
  app.route("/checkout", checkoutRoutes(db));
  app.route("/disk", diskRoutes(db));
  app.route("/runner", runnerRoutes(db));

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(err.body, err.status);
    const active = activeRunConflict(err);
    if (active) return c.json(active.body, active.status);
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
