import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The proxy adds the token server-side, so it never reaches the browser bundle.
const token = process.env.WATCHTOWER_TOKEN;
const proxy = {
  "/api": {
    target: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api/, "") || "/",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  },
};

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
  },
});
