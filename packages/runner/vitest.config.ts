import { defineConfig } from "vitest/config";
import { maxWorkers, report } from "../../vitest.shared.ts";

export default defineConfig({ test: { maxWorkers, ...report } });
