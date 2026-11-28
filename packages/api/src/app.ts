import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { Hono } from "hono";
import { bearerAuth } from "./auth.ts";
import type { ChangeFeed } from "./changes.ts";
import { api, type Db } from "./db/index.ts";
import { HttpError, uniqueConflict } from "./http.ts";
import { rowTeamCheck } from "./row-team.ts";
import { askRoutes } from "./routes/asks.ts";
import { bundleRoutes, teamRoutes } from "./routes/bundles.ts";
import { healthRoutes } from "./routes/health.ts";
import { chatRoutes, chatTitleRoutes } from "./routes/chats.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { checkRoutes } from "./routes/checks.ts";
import { checkoutRoutes } from "./routes/checkout.ts";
import { diskRoutes } from "./routes/disk.ts";
import { stackRoutes } from "./routes/stacks.ts";
import { doneRoutes } from "./routes/done.ts";
import { draftRoutes } from "./routes/drafts.ts";
import { eventRoutes } from "./routes/events.ts";
import { extractionRoutes } from "./routes/extractions.ts";
import { feedRoutes } from "./routes/feed.ts";
import { findingRoutes } from "./routes/findings.ts";
import { inProgressRoutes } from "./routes/in-progress.ts";
import { issueRoutes } from "./routes/issues.ts";
import { exchangeRoutes } from "./routes/labels.ts";
import { opsRoutes, supervisorRoutes } from "./routes/ops.ts";
import { releaseRoutes } from "./routes/releases.ts";
import { questionRoutes } from "./routes/questions.ts";
import { replyRoundRoutes, replyRoutes } from "./routes/reply-rounds.ts";
import { reviewRoutes } from "./routes/reviews.ts";
import { runRoutes } from "./routes/runs.ts";
import { runnerRoutes, runnersRoutes } from "./routes/runner.ts";
import { packageDigest, RUNNER_PACKAGE_DIR, runnerBinRoutes, runnerPackageRoutes } from "./routes/runner-package.ts";
import { searchRoutes } from "./routes/searches.ts";
import { teamTokenRoutes, tokenRoutes } from "./routes/team-tokens.ts";
import { teamDeleteRoutes } from "./routes/teams.ts";
import { sightingRoutes } from "./routes/sightings.ts";
import { usageRoutes } from "./routes/usage.ts";
import { metricsRoutes } from "./routes/metrics.ts";
import { wakeupRoutes } from "./routes/wakeups.ts";
import { watchRoutes } from "./routes/watches.ts";
import { writerHeaders } from "./writer.ts";

// Without a token, the API accepts every request that has no team token. Access is then limited by who can reach it.
// activityRetentionDays: the API lists an activity row for this many days. The next activity that comes
// in after that deletes the row. The next take of the lease that writes a row of runner_lease_log deletes the rows
// of the log of the team that are older.
// changes: the feed of GET /events. eventPingMs: the interval of its ping event.
// extractionAuto: the API does the action of the answer of each hint for EXTRACTION_QUESTION (WATCHTOWER_EXTRACTION_AUTO).
// runnerPackageDir: the directory of the runner package of GET /runner-package, of its bin of GET /runner-bin and of the
// digest of GET /health.
// Default RUNNER_PACKAGE_DIR.
export type AppOptions = {
  db: Db;
  changes: ChangeFeed;
  token?: string;
  activityRetentionDays?: number;
  eventPingMs?: number;
  extractionAuto?: boolean;
  runnerPackageDir?: string;
};

export function createApp({ db: store, changes, token, activityRetentionDays, eventPingMs, extractionAuto, runnerPackageDir = RUNNER_PACKAGE_DIR }: AppOptions) {
  const app = new Hono();
  // The routes write only through db.write.
  const db = api(store);

  // GET /health has no token. digest is the digest of the runner package of the contract of the api, when the api has
  // one: the supervisor of a project devcontainer installs the package when the digest is not the DIGEST of its own
  // package (docs/runner-package.md).
  app.get("/health", async (c) => {
    const digest = await packageDigest(runnerPackageDir, CONTRACT_VERSION);
    return c.json({ ok: true, contract: CONTRACT_VERSION, ...(digest ? { digest } : {}) });
  });
  // A team token passes when the store has it, and acts only for its team.
  app.use("*", bearerAuth(db, token));
  // Postgres does not store the character U+0000, so a path or query parameter with it gets a 400 and not a 500.
  // The URL parser writes U+0000 in the path as %00. The check reads the raw path, so a bad % escape cannot throw.
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const nul = [...url.searchParams].some(([key, value]) => key.includes("\u0000") || value.includes("\u0000"));
    if (url.pathname.includes("%00") || nul) throw new HttpError(400, { error: "U+0000 in the path or the query" });
    await next();
  });
  // The writer of the request, from the headers of the overseer (ADR 0040). 400 for a header with another value.
  app.use("*", writerHeaders);
  // A team token acts only on a row of its team on a route by ID (docs/team-tokens.md). It runs after the U+0000 check
  // because it reads the ID in the store.
  app.use("*", rowTeamCheck(db));

  app.route("/events", eventRoutes(changes, { pingMs: eventPingMs }));
  app.route("/feed", feedRoutes(db));
  app.route("/questions", questionRoutes(db));
  app.route("/reviews", reviewRoutes(db));
  app.route("/findings", findingRoutes(db));
  app.route("/reply-rounds", replyRoundRoutes(db));
  app.route("/replies", replyRoutes(db));
  app.route("/wakeups", wakeupRoutes(db));
  app.route("/watches", watchRoutes(db, { activityRetentionDays }));
  app.route("/chats", chatRoutes(db, { activityRetentionDays }));
  app.route("/runs", runRoutes(db, { activityRetentionDays }));
  app.route("/exchanges", exchangeRoutes(db));
  app.route("/issues", issueRoutes(db));
  app.route("/extractions", extractionRoutes(db, { auto: extractionAuto }));
  app.route("/asks", askRoutes(db));
  app.route("/checks", checkRoutes(db));
  app.route("/searches", searchRoutes(db));
  app.route("/sightings", sightingRoutes(db));
  app.route("/drafts", draftRoutes(db));
  app.route("/in-progress", inProgressRoutes(db));
  app.route("/done", doneRoutes(db));
  app.route("/checkout", checkoutRoutes(db));
  app.route("/disk", diskRoutes(db));
  app.route("/stacks", stackRoutes(db));
  app.route("/runner", runnerRoutes(db, { activityRetentionDays }));
  app.route("/runner/chat-titles", chatTitleRoutes(db));
  app.route("/runners", runnersRoutes(db));
  app.route("/runner-package", runnerPackageRoutes({ contract: CONTRACT_VERSION, dir: runnerPackageDir }));
  app.route("/runner-bin", runnerBinRoutes({ contract: CONTRACT_VERSION, dir: runnerPackageDir }));
  app.route("/ops", opsRoutes(db));
  app.route("/releases", releaseRoutes(db));
  app.route("/supervisor", supervisorRoutes(db));
  app.route("/usage", usageRoutes(db));
  app.route("/metrics", metricsRoutes(db));
  app.route("/bundles", bundleRoutes(db));
  app.route("/teams", teamRoutes(db));
  app.route("/teams", settingsRoutes(db));
  app.route("/teams", healthRoutes(db));
  app.route("/teams", teamDeleteRoutes(db));
  app.route("/team-tokens", teamTokenRoutes(db));
  app.route("/token", tokenRoutes());

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((err, c) => {
    const http = err instanceof HttpError ? err : uniqueConflict(err);
    if (http) return c.json(http.body, http.status);
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
