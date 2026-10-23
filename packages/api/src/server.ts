import { serve } from "@hono/node-server";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { openDb } from "./db/index.ts";

const token = process.env.WATCHTOWER_TOKEN;
if (!token) {
  console.error("WATCHTOWER_TOKEN is not set. Set it to the bearer token that clients send.");
  process.exit(1);
}

const defaultDb = fileURLToPath(new URL("../../../.data/watchtower.db", import.meta.url));
const dbPath = resolve(process.env.WATCHTOWER_DB ?? defaultDb);
const port = Number(process.env.PORT ?? 8100);

mkdirSync(dirname(dbPath), { recursive: true });
const db = openDb(dbPath);
const server = serve({ fetch: createApp({ db, token }).fetch, port }, (info) => {
  console.log(`Watch Tower API on http://localhost:${info.port} (store: ${dbPath})`);
});

function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  server.close(() => {
    db.$client.close();
    process.exit(0);
  });
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
