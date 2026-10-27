import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CopyError, copySqlite } from "./db/copy-sqlite.ts";
import { openDb } from "./db/index.ts";

// pnpm --filter @watchtower/api copy-sqlite <path to watchtower.db>
// Copies the SQLite store into the Postgres at DATABASE_URL, once, at the cutover. See README.md.

const [arg] = process.argv.slice(2);
if (!arg) {
  console.error("Usage: pnpm --filter @watchtower/api copy-sqlite <path to watchtower.db>");
  process.exit(2);
}
// pnpm runs the script in packages/api: a relative path is relative to the directory of the pnpm command.
const path = resolve(process.env.INIT_CWD ?? process.cwd(), arg);
if (!existsSync(path)) {
  console.error(`There is no SQLite file at ${path}.`);
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set. Run the script in the api container: docker compose exec watchtower-api ...");
  process.exit(2);
}

const db = await openDb(databaseUrl);
try {
  console.log(`Copying ${path} into postgres ${new URL(databaseUrl).host}${new URL(databaseUrl).pathname}`);
  await copySqlite(path, db);
  console.log("The copy is done.");
} catch (err) {
  if (!(err instanceof CopyError)) throw err;
  console.error(err.message);
  console.error("The copy wrote nothing.");
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
