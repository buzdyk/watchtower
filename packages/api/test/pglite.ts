import type { PGlite } from "@electric-sql/pglite";
import type { Logger } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../src/db/schema.ts";

// A store on PGlite, in the test process. No container. This module has no hooks: a test file that imports
// only this module does not build the migrated template of helpers.ts. The logger gets each query that the
// store sends.
export const pgliteDb = (client: PGlite, logger?: Logger) => drizzle({ client, schema, logger });
