import { afterEach, describe, expect, it, vi } from "vitest";
import { openPool } from "../src/db/index.ts";
import { fakePg } from "./fake-pg.ts";

describe("the pool of the store", () => {
  afterEach(() => vi.restoreAllMocks());

  // pg-pool takes its error listener off a checked-out client. Without a listener of the store, the drop is an
  // unhandled 'error' event, and the api exits (WT-673). Vitest fails the run on such an error.
  it("keeps the process up when the connection of a checked-out client drops during a query", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, port } = await fakePg("closeOnQuery");
    const pool = openPool(`postgres://watchtower@127.0.0.1:${port}/watchtower`);
    try {
      const client = await pool.connect();
      await expect(client.query("SELECT 1")).rejects.toThrow();
      client.release(true);
      expect(log).toHaveBeenCalledWith("store: connection error:", expect.any(String));
    } finally {
      await pool.end();
      server.close();
    }
  });
});
