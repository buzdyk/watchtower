import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { openDb } from "./db/index.ts";
import { parseRetentionDays } from "./routes/activity.ts";

const token = process.env.WATCHTOWER_TOKEN || undefined;

// The store is the Postgres of the stack (ADR 0014). `make up` gives the api of compose its URL. The
// database has no host port, so `pnpm dev:api` needs a DATABASE_URL of its own.
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error(
    "DATABASE_URL is not set. The api needs a Postgres URL, for example postgres://user:password@host:5432/db. " +
      "`make up` sets it for the api of the stack. The database of the stack has no host port, so `pnpm dev:api` needs a Postgres of its own.",
  );
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8100);
const activityRetentionDays = parseRetentionDays(process.env.WATCHTOWER_ACTIVITY_RETENTION_DAYS);

const db = await openDb(databaseUrl);
const store = new URL(databaseUrl);
const server = serve({ fetch: createApp({ db, token, activityRetentionDays }).fetch, port }, (info) => {
  console.log(
    `Watch Tower API on http://localhost:${info.port} (store: postgres ${store.host}${store.pathname}, auth: ${token ? "token" : "off"})`,
  );
});

function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  server.close(() => {
    db.$client.end().finally(() => process.exit(0));
  });
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
