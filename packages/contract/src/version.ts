import { createHash } from "node:crypto";
import { z } from "zod";
import * as schemas from "./schemas.ts";
import * as settings from "./settings.ts";

// The version of the shapes of the contract: a sha256 of the JSON Schema (input and output) of each exported
// schema, sorted by name. It changes only when a shape changes. The function of a refine or a transform is not
// in the JSON Schema. The version covers only the schemas: a shared constant such as LEASE_TTL_MS is not in the
// version, so a change to it does not change the version. It uses node:crypto, so the index does not export it: the index must load in a browser.
export function contractVersion(exports: Record<string, unknown>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(exports).sort()) {
    const schema = exports[name];
    if (!(schema instanceof z.ZodType)) continue;
    // The output JSON Schema of a schema that ends in a transform is {}, so the input JSON Schema is also in
    // the hash.
    const output = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" });
    const input = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    hash.update(JSON.stringify([name, output, input]));
  }
  return hash.digest("hex");
}

export const CONTRACT_VERSION: string = contractVersion({ ...schemas, ...settings });
