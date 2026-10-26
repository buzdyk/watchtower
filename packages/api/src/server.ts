import { serve } from "@hono/node-server";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { openDb } from "./db/index.ts";

const token = process.env.WATCHTOWER_TOKEN || undefined;

const defaultDb = fileURLToPath(new URL("../../../.data/watchtower.db", import.meta.url));
const dbPath = resolve(process.env.WATCHTOWER_DB ?? defaultDb);
const port = Number(process.env.PORT ?? 8100);
const activityRetentionDays = retentionDays(process.env.WATCHTOWER_ACTIVITY_RETENTION_DAYS);

mkdirSync(dirname(dbPath), { recursive: true });
const db = openDb(dbPath);
const server = serve({ fetch: createApp({ db, token, activityRetentionDays }).fetch, port }, (info) => {
  console.log(`Watch Tower API on http://localhost:${info.port} (store: ${dbPath}, auth: ${token ? "token" : "off"})`);
});

// Undefined when the value is not set: the API then keeps ACTIVITY_RETENTION_DAYS. A value that is not a
// positive number stops the start, so a typo does not delete all the activity.
function retentionDays(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`WATCHTOWER_ACTIVITY_RETENTION_DAYS must be a positive number of days, not "${value}".`);
  }
  return days;
}

function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  server.close(() => {
    db.$client.close();
    process.exit(0);
  });
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
