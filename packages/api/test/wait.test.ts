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
    const silent = new Error("timeout expired");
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

  const codes = ["57P03", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];
  it.each(codes)("tries again on the error code %s, then starts", async (code) => {
    const { calls, lines, options } = fake([pgError(code, `error ${code}`)]);
    await waitForStore(URL, options);
    expect(calls).toEqual([0, 1_000]);
    expect(lines.at(-1)).toBe("store: postgres watchtower-db:5432/watchtower accepts connections");
  });

  it("names the code when pg gives an AggregateError with no message, as for localhost on dual stack", async () => {
    const refused = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
    const { options } = fake(Array.from({ length: 100 }, () => refused));
    const error = await waitForStore(URL, options).catch((err: Error) => err);
    expect((error as Error).message).toMatch(/did not accept connections in 60 s: ECONNREFUSED$/);
  });

  it("ends by the deadline when each try takes up to 5 s", async () => {
    let time = 0;
    const tries: { start: number; timeout: number }[] = [];
    // Each 8 s a try starts: the try at 56 s has 4 s left.
    const error = await waitForStore(URL, {
      intervalMs: 3_000,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      // As pg does: the try fails when its timeout ends, at most 5 s after it starts.
      check: async (_url, timeout) => {
        tries.push({ start: time, timeout });
        time += Math.min(5_000, timeout);
        throw new Error("timeout expired");
      },
      log: () => {},
    }).catch((err: Error) => err);
    expect((error as Error).message).toMatch(/did not accept connections in 60 s: timeout expired$/);
    expect(time).toBeLessThanOrEqual(60_000);
    for (const { start, timeout } of tries) expect(start + timeout).toBeLessThanOrEqual(60_000);
  });

  it("tries again on a real database that accepts the connection and never answers", async () => {
    const { server, port, connects } = await fakePg("silent");
    try {
      await expect(
        waitForStore(`postgres://x:y@127.0.0.1:${port}/x`, { timeoutMs: 500, intervalMs: 50, tryTimeoutMs: 100, log: () => {} }),
      ).rejects.toThrow(`store: postgres 127.0.0.1:${port}/x did not accept connections in 0.5 s: timeout expired`);
      expect(connects()).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
  });

  it("tries again on a real database that closes the socket during the query", async () => {
    const { server, port, connects } = await fakePg("closeOnQuery");
    try {
      await expect(
        waitForStore(`postgres://x:y@127.0.0.1:${port}/x`, { timeoutMs: 300, intervalMs: 100, log: () => {} }),
      ).rejects.toThrow(
        `store: postgres 127.0.0.1:${port}/x did not accept connections in 0.3 s: Connection terminated unexpectedly`,
      );
      expect(connects()).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
  });

  it("ends by the deadline when the startup of a try completes late and the query gets no answer", async () => {
    // The startup completes 350 ms after the connection, a little before the try timeout of 400 ms ends.
    const { server, port, connects } = await fakePg({ startupOkAfterMs: 350 });
    const started = Date.now();
    try {
      await expect(
        waitForStore(`postgres://x:y@127.0.0.1:${port}/x`, { timeoutMs: 1_200, intervalMs: 50, tryTimeoutMs: 400, log: () => {} }),
      ).rejects.toThrow(`store: postgres 127.0.0.1:${port}/x did not accept connections in 1.2 s`);
      expect(Date.now() - started).toBeLessThan(1_300);
      expect(connects()).toBeGreaterThanOrEqual(2);
    } finally {
      server.close();
    }
  });

  it("tries again on a real refused connection, then fails after the timeout", async () => {
    const lines: string[] = [];
    const started = Date.now();
    await expect(
      waitForStore("postgres://x:y@127.0.0.1:1/x", { timeoutMs: 300, intervalMs: 100, log: (line) => lines.push(line) }),
    ).rejects.toThrow(/^store: postgres 127\.0\.0\.1:1\/x did not accept connections in 0.3 s: .*ECONNREFUSED/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(lines).toHaveLength(1);
  });

  it("tries again on a real 57P03 of the database, then fails after the timeout", async () => {
    const { server, port, connects } = await fakePg({ code: "57P03", message: "the database system is starting up" });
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
