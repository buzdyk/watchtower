import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../src/db/schema.ts";

// A store on PGlite, in the test process. No container. This module has no hooks: a test file that imports
// only this module does not build the migrated template of helpers.ts.
export const pgliteDb = (client: PGlite) => drizzle({ client, schema });
