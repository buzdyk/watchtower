import { defineConfig } from "vitest/config";

export default defineConfig({
  // One PGlite clone takes about 1 s on CI.
  test: { testTimeout: 15_000 },
});
