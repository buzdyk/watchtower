import { describe, expect, it } from "vitest";
import { waitForStore } from "../src/db/wait.ts";
import { fakePg } from "./fake-pg.ts";

const URL = "postgres://watchtower:secret@watchtower-db:5432/watchtower";

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

// A clock that sleep moves forward, and a check that fails with each error of `errors`, then succeeds.
function fake(errors: unknown[]) {
  let time = 0;
  const calls: number[] = [];
  const lines: string[] = [];
  return {
    calls,
    lines,
    options: {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
      check: async () => {
        calls.push(time);
        const err = errors.shift();
        if (err) throw err;
      },
      log: (line: string) => lines.push(line),
    },
  };
}

describe("the wait for the store at the start of the api", () => {
  it("connects at once when the database accepts connections, and logs nothing", async () => {
    const { calls, lines, options } = fake([]);
    await waitForStore(URL, options);
    expect(calls).toEqual([0]);
    expect(lines).toEqual([]);
  });

  it("tries again while the database is starting up or refuses connections, then starts", async () => {
    const starting = pgError("57P03", "the database system is starting up");
    const refused = pgError("ECONNREFUSED", "connect ECONNREFUSED 172.18.0.2:5432");
    const noName = pgError("ENOTFOUND", "getaddrinfo ENOTFOUND watchtower-db");
    const closed = new Error("Connection terminated unexpectedly");
    const silent = new Error("Connection terminated due to connection timeout");
    const { calls, lines, options } = fake([noName, refused, starting, closed, silent]);
    await waitForStore(URL, options);
    expect(calls).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000]);
    expect(lines[0]).toContain("store: postgres watchtower-db:5432/watchtower is not up");
    expect(lines.at(-1)).toBe("store: postgres watchtower-db:5432/watchtower accepts connections");
  });

  it("fails with an error that names the database when it does not accept connections in 60 s", async () => {
    const starting = pgError("57P03", "the database system is starting up");
    const { calls, options } = fake(Array.from({ length: 1_000 }, () => starting));
    const error = await waitForStore(URL, options).catch((err: Error) => err);
    expect((error as Error).message).toBe(
      "store: postgres watchtower-db:5432/watchtower did not accept connections in 60 s: the database system is starting up",
    );
    expect((error as Error).message).not.toContain("secret");
    expect(calls.at(-1)).toBeLessThanOrEqual(60_000);
    expect(calls.length).toBeGreaterThan(50);
  });

  it("fails at once on an error that a wait does not fix, for example a wrong password", async () => {
    const { calls, options } = fake([pgError("28P01", 'password authentication failed for user "watchtower"')]);
    await expect(waitForStore(URL, options)).rejects.toThrow(
      'store: cannot connect to postgres watchtower-db:5432/watchtower: password authentication failed for user "watchtower"',
    );
    expect(calls).toEqual([0]);
  });

  it("tries again on a real refused connection, then fails after the timeout", async () => {
    const lines: string[] = [];
    const started = Date.now();
    await expect(
      waitForStore("postgres://x:y@127.0.0.1:1/x", { timeoutMs: 300, intervalMs: 100, log: (line) => lines.push(line) }),
    ).rejects.toThrow(/^store: postgres 127\.0\.0\.1:1\/x did not accept connections in 0.3 s: .*ECONNREFUSED/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(lines).toHaveLength(1);
  });

  it("tries again on a real 57P03 of the database, then fails after the timeout", async () => {
    const { server, port, connects } = await fakePg("57P03", "the database system is starting up");
    try {
      await expect(
        waitForStore(`postgres://x:y@127.0.0.1:${port}/x`, { timeoutMs: 300, intervalMs: 100, log: () => {} }),
      ).rejects.toThrow(`store: postgres 127.0.0.1:${port}/x did not accept connections in 0.3 s: the database system is starting up`);
      expect(connects()).toBeGreaterThanOrEqual(3);
    } finally {
      server.close();
    }
  });
});
