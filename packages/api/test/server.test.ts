import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fakePg } from "./fake-pg.ts";

const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

describe("the api server", () => {
  // `pnpm dev:api` has no DATABASE_URL: the database of the stack has no host port.
  it("exits with a clear error when DATABASE_URL is not set", () => {
    const { DATABASE_URL: _, ...env } = process.env;
    const result = spawnSync(tsx, [server], { env: { ...env, PORT: "0" }, encoding: "utf8", timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL is not set");
    expect(result.stdout).not.toContain("Watch Tower API on");
  }, 30_000);

  // A wait does not fix a wrong password, so the api exits at once. The error names the database.
  it("exits with an error that names the database when it cannot connect to it", async () => {
    const { server: db, port } = await fakePg("28P01", 'password authentication failed for user "watchtower"');
    try {
      const child = spawn(tsx, [server], {
        env: { ...process.env, PORT: "0", DATABASE_URL: `postgres://watchtower:secret@127.0.0.1:${port}/watchtower` },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const status = await new Promise<number | null>((resolve) => child.on("exit", resolve));
      expect(status).toBe(1);
      expect(stderr).toContain(`store: cannot connect to postgres 127.0.0.1:${port}/watchtower: password authentication failed`);
      expect(stderr).not.toContain("secret");
      expect(stdout).not.toContain("Watch Tower API on");
    } finally {
      db.close();
    }
  }, 30_000);
});
