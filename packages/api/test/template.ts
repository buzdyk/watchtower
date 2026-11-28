import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { TestProject } from "vitest/node";
import { migrationsFolder } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { pgliteDb } from "./pglite.ts";

declare module "vitest" {
  export interface ProvidedContext {
    // The path of the dump of the migrated template.
    templateDump: string;
  }
}

// The globalSetup of the api tests. It builds the migrated template one time for each run, and writes its dump with no
// compression, as clone() does, to a new temp dir. freshDb() of helpers.ts loads the dump. The teardown removes the
// temp dir. Each run builds the dump again, so a new migration always applies.
export default async function setup(project: TestProject) {
  const client = new PGlite();
  await migrate(pgliteDb(client), migrationsFolder, () => {});
  const dump = await client.dumpDataDir("none");
  await client.close();
  const dir = await mkdtemp(join(tmpdir(), "watchtower-api-template-"));
  const file = join(dir, "template.tar");
  await writeFile(file, new Uint8Array(await dump.arrayBuffer()));
  project.provide("templateDump", file);
  return async () => {
    await rm(dir, { recursive: true, force: true });
  };
}
