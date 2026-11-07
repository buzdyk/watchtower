import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { ChangeFeed, pgListen } from "./changes.ts";
import { openDb, storeLabel } from "./db/index.ts";
import { notUp, waitForStore } from "./db/wait.ts";
import { exitAtStart } from "./fatal.ts";
import { parseRetentionDays } from "./routes/activity.ts";
import { parseExtractionAuto } from "./routes/extractions.ts";
import { closeServer } from "./shutdown.ts";

const token = process.env.WATCHTOWER_TOKEN || undefined;

// The store is the Postgres of the stack (ADR 0014). `make up` gives the api of compose its URL. The
// database has no host port, so `pnpm dev:api` needs a DATABASE_URL of its own.
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  exitAtStart(
    "DATABASE_URL is not set. The api needs a Postgres URL, for example postgres://user:password@host:5432/db. " +
      "`make up` sets it for the api of the stack. The database of the stack has no host port, so `pnpm dev:api` needs a Postgres of its own.",
  );
}
const port = Number(process.env.PORT ?? 8100);
const activityRetentionDays = parseRetentionDays(process.env.WATCHTOWER_ACTIVITY_RETENTION_DAYS);
// Off by default: the extraction hint is advice only. Set it to 1 only after the case set of the extraction
// question meets the decision rule of WT-22.
const extractionAuto = parseExtractionAuto(process.env.WATCHTOWER_EXTRACTION_AUTO);

// Before the migrations: after a restart of the stack, the database can start after the api.
try {
  await waitForStore(databaseUrl);
} catch (err) {
  exitAtStart((err as Error).message);
}
const store = storeLabel(databaseUrl);
// One LISTEN connection for the process, outside the pool: GET /events sends each change of the store.
const changes = new ChangeFeed(pgListen(databaseUrl));
let db: Awaited<ReturnType<typeof openDb>>;
try {
  db = await openDb(databaseUrl);
  await changes.start();
} catch (err) {
  // The database can stop after the wait, for example on `docker compose restart watchtower-db`. When it then
  // does not accept a new connection of the start (the migrations or the change feed), the api exits here, and
  // the next start waits for it again. A stop while a transaction of the migrations is open is not caught here.
  // Another error, for example a bad migration, crashes the api, and `tsx watch` waits for a change to a file.
  if (!notUp(err)) throw err;
  exitAtStart(`store: ${store} stopped during the start of the api: ${(err as Error).message}`);
}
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
