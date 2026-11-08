import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { migrationsFolder } from "./index.ts";

// The name of a new migration: the UTC time to the second, then the slug. Two branches that each add a
// migration write two files, so they do not conflict.
export function migrationName(slug: string, now = new Date()): string {
  if (!/^[a-z0-9]+(_[a-z0-9]+)*$/.test(slug)) throw new Error(`The slug "${slug}" must be lower-case words with "_" between them.`);
  return `${now.toISOString().replace(/\D/g, "").slice(0, 14)}_${slug}`;
}

// pnpm --filter @watchtower/api db:new <slug>: writes an empty migration. See docs/migrations.md. pathToFileURL
// encodes the path as import.meta.url does, for example a space as %20.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const slug = process.argv[2];
  if (!slug) {
    console.error("Usage: pnpm --filter @watchtower/api db:new <slug>");
    process.exit(1);
  }
  const file = join(migrationsFolder, `${migrationName(slug)}.sql`);
  // "wx": the write fails when the file exists.
  writeFileSync(file, "", { flag: "wx" });
  console.log(file);
}
