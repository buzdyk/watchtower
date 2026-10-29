import { createHash } from "node:crypto";
import { z } from "zod";
import * as schemas from "./schemas.ts";

// The version of the shapes of the contract: a sha256 of the JSON Schema of each exported schema, sorted by
// name. It changes only when a shape changes. The api sends it on GET /health. The runner compares it with
// the version of the api before each claim, because the api reloads the contract and the runner does not.
// This module uses node:crypto, so it is not in the index that the web imports.
export function contractVersion(exports: Record<string, unknown>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(exports).sort()) {
    const schema = exports[name];
    if (!(schema instanceof z.ZodType)) continue;
    hash.update(JSON.stringify([name, z.toJSONSchema(schema, { unrepresentable: "any" })]));
  }
  return hash.digest("hex");
}

export const CONTRACT_VERSION: string = contractVersion(schemas);
