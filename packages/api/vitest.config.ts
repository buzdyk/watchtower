import { defineConfig } from "vitest/config";
import { maxWorkers, report } from "../../vitest.shared.ts";

export default defineConfig({
  // The globalSetup builds the migrated template one time for each run and writes its dump; each fresh store loads
  // the dump. Some tests build a migrated PGlite of their own: about 5 s on CI.
  test: { globalSetup: ["test/template.ts"], testTimeout: 15_000, maxWorkers, ...report },
});
