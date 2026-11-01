import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { ChangeFeed, pgListen } from "./changes.ts";
import { openDb, storeLabel } from "./db/index.ts";
import { waitForStore } from "./db/wait.ts";
import { parseRetentionDays } from "./routes/activity.ts";
import { parseExtractionAuto } from "./routes/extractions.ts";
import { closeServer } from "./shutdown.ts";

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
// Off by default: the extraction hint is advice only. Set it to 1 only after the case set of the extraction
// question meets the decision rule of WT-22.
const extractionAuto = parseExtractionAuto(process.env.WATCHTOWER_EXTRACTION_AUTO);

// Before the migrations: after a restart of the stack, the database can start after the api (WT-636).
try {
  await waitForStore(databaseUrl);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const db = await openDb(databaseUrl);
// One LISTEN connection for the process, outside the pool: GET /events sends each change of the store.
const changes = new ChangeFeed(pgListen(databaseUrl));
await changes.start();
const store = storeLabel(databaseUrl);
// serve gives an HTTP/1 server: the options have no createServer of http2.
const server = serve({ fetch: createApp({ db, changes, token, activityRetentionDays, extractionAuto }).fetch, port }, (info) => {
  console.log(
    `Watch Tower API on http://localhost:${info.port} (store: ${store}, auth: ${token ? "token" : "off"}, extraction auto: ${extractionAuto ? "on" : "off"})`,
  );
}) as Server;

function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  void closeServer(server, changes).then(() => db.$client.end().finally(() => process.exit(0)));
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
