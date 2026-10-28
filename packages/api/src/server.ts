import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { ChangeFeed, pgListen } from "./changes.ts";
import { openDb, storeLabel } from "./db/index.ts";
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
// One LISTEN connection for the process, outside the pool: GET /events sends each change of the store.
const changes = new ChangeFeed(pgListen(databaseUrl));
await changes.start();
const store = storeLabel(databaseUrl);
// serve gives an HTTP/1 server: the options have no createServer of http2.
const server = serve({ fetch: createApp({ db, changes, token, activityRetentionDays }).fetch, port }, (info) => {
  console.log(
    `Watch Tower API on http://localhost:${info.port} (store: ${store}, auth: ${token ? "token" : "off"})`,
  );
}) as Server;

// server.close closes the idle sockets, but the socket of an open /events stream is not idle. When the
// stream ends, the client can send a new request on the kept-alive socket. That request is the last one
// on its socket. The listener goes first, because Hono can send the response in its own listener.
function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  server.prependListener("request", (_req, res) => res.setHeader("connection", "close"));
  server.close(() => {
    db.$client.end().finally(() => process.exit(0));
  });
  // The close of the feed ends each open /events stream. Then the sockets of the streams are idle.
  void changes.close().then(() => setImmediate(() => server.closeIdleConnections()));
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
