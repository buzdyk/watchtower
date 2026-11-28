import { defineConfig } from "vitest/config";
import { maxWorkers, report } from "../../vitest.shared.ts";

export default defineConfig({
  // Some tests build a migrated PGlite of their own: about 5 s on CI. A clone takes about 1 s.
  test: { testTimeout: 15_000, maxWorkers, ...report },
});
