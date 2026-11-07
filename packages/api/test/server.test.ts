import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fakePg } from "./fake-pg.ts";

const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const apiDir = fileURLToPath(new URL("..", import.meta.url));

describe("the api server", () => {
  // `pnpm dev:api` has no DATABASE_URL: the database of the stack has no host port.
  it("exits with a clear error when DATABASE_URL is not set", () => {
    const { DATABASE_URL: _, ...env } = process.env;
    const result = spawnSync(tsx, [server], { env: { ...env, PORT: "0" }, encoding: "utf8", timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL is not set");
    expect(result.stdout).not.toContain("Watch Tower API on");
  }, 30_000);

  // A wait does not fix a wrong password, so the api exits at once.
  it("exits with an error that names the database when it cannot connect to it", async () => {
    const { server: db, port } = await fakePg({ code: "28P01", message: 'password authentication failed for user "watchtower"' });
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

  // In compose the api runs under `tsx watch` (the dev script). A fatal start error stops `tsx watch` too, so
  // the command exits non-zero and the restart policy of compose restarts the container.
  describe("under tsx watch, as the dev script runs it", () => {
    // `pnpm run dev` runs the dev script of package.json. The env has no WATCHTOWER_API_WATCH, so the
    // dev script must set it.
    function watch(env: NodeJS.ProcessEnv) {
      const { WATCHTOWER_API_WATCH: _, ...rest } = env;
      // detached: the child is the leader of a new process group, so the timer can kill `tsx watch` too.
      const child = spawn("pnpm", ["run", "dev"], { cwd: apiDir, env: { ...rest, PORT: "0" }, detached: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      // Without the stop, `tsx watch` waits for a change to a file: the timer kills the process group, and the
      // test fails.
      const timer = setTimeout(() => process.kill(-(child.pid as number), "SIGKILL"), 50_000);
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        }),
      );
      return { exited, out: () => ({ stdout, stderr }) };
    }

    it("exits non-zero when DATABASE_URL is not set", async () => {
      const { DATABASE_URL: _, ...env } = process.env;
      const { exited, out } = watch(env);
      const { code, signal } = await exited;
      expect(signal).toBeNull();
      expect(code).not.toBe(0);
      expect(code).not.toBeNull();
      expect(out().stderr).toContain("DATABASE_URL is not set");
    }, 60_000);

    it("exits non-zero when the wait for the database fails", async () => {
      const { server: db, port } = await fakePg({ code: "28P01", message: 'password authentication failed for user "watchtower"' });
      try {
        const { exited, out } = watch({ ...process.env, DATABASE_URL: `postgres://watchtower:secret@127.0.0.1:${port}/watchtower` });
        const { code, signal } = await exited;
        expect(signal).toBeNull();
        expect(code).not.toBe(0);
        expect(code).not.toBeNull();
        expect(out().stderr).toContain(`store: cannot connect to postgres 127.0.0.1:${port}/watchtower`);
        expect(out().stdout).not.toContain("Watch Tower API on");
      } finally {
        db.close();
      }
    }, 60_000);

    // The database passes the wait, then stops before the migrations, for example on `docker compose restart
    // watchtower-db`.
    it("exits non-zero when the database stops after the wait", async () => {
      const { server: db, port, connects } = await fakePg({ upOnce: { code: "57P03", message: "the database system is shutting down" } });
      try {
        const { exited, out } = watch({ ...process.env, DATABASE_URL: `postgres://watchtower:secret@127.0.0.1:${port}/watchtower` });
        const { code, signal } = await exited;
        expect(signal).toBeNull();
        expect(code).not.toBe(0);
        expect(code).not.toBeNull();
        expect(connects()).toBeGreaterThan(1);
        expect(out().stderr).toContain(`store: postgres 127.0.0.1:${port}/watchtower stopped during the start of the api`);
        expect(out().stderr).not.toContain("secret");
        expect(out().stdout).not.toContain("Watch Tower API on");
      } finally {
        db.close();
      }
    }, 60_000);
  });
});
