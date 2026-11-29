import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";
import { apiProxy } from "./proxy.ts";
import { maxWorkers, report } from "../../vitest.shared.ts";

const proxy = apiProxy({
  target: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
  token: process.env.WATCHTOWER_TOKEN,
});

// Tailscale hostnames (<host>.<tailnet>.ts.net) and localhost, plus a comma-separated extra list.
const allowedHosts = [
  ".ts.net",
  "localhost",
  ...(process.env.WATCHTOWER_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean),
];

const server = { host: "0.0.0.0", port: 4800, strictPort: true, allowedHosts, proxy };

export default defineConfig({
  plugins: [react()],
  server,
  preview: server,
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    // In a full `pnpm test` 2 packages run at a time, and slow web tests go past the 5 s default.
    testTimeout: 15_000,
    maxWorkers,
    ...report,
    // vmThreads runs each file in a new VM context in a worker that stays up, so no file starts a new worker.
    // src/proxy.test.ts starts a real Vite dev server, which fails in a VM, so it runs on forks.
    projects: [
      {
        extends: true,
        test: {
          name: "web",
          pool: "vmThreads",
          exclude: [...configDefaults.exclude, "src/proxy.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "web-forks",
          pool: "forks",
          include: ["src/proxy.test.ts"],
        },
      },
    ],
  },
});
