import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { openDb, storeLabel } from "../src/db/index.ts";
import { agentRun, freshDb, questionInput, setup } from "./helpers.ts";

describe("the store", () => {
  // The routes that check, then write, run in one transaction each. On PGlite the transactions run one at a
  // time, so the second sees the write of the first.
  it("runs two requests that check, then write, one after the other", async () => {
    const { call, client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-96", prompt: "Look into the logs" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });

    const results = await Promise.all([
      call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" }),
      call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" }),
    ]);
    expect(results.map((r) => r.status).toSorted()).toEqual([201, 409]);
    expect((await client.watches.get(watch.id)).runs.filter((r) => r.status === "queued")).toHaveLength(1);
  });

  // The write lock, not the pool, runs the writes one at a time (ADR 0014).
  it("opens a pool of four connections, and ends it when the migrations fail", async () => {
    const Pool = vi.spyOn(pg, "Pool");
    const end = vi.spyOn(pg.Pool.prototype, "end");
    try {
      await expect(openDb("postgres://127.0.0.1:1/x")).rejects.toThrow();
      expect(Pool).toHaveBeenCalledWith(expect.objectContaining({ max: 4 }));
      expect(end).toHaveBeenCalled();
    } finally {
      Pool.mockRestore();
      end.mockRestore();
    }
  });

  // The database or the role can set a DateStyle that puts the day first: "27/10/2026 05:43:33.43 UTC". The
  // tests reach only PGlite, which has one session, so the test sets the DateStyle on the session. Then it
  // gives the session to the connect listener of the pool of openDb.
  it("reads times as ISO strings when the database sets DateStyle 'SQL, DMY'", async () => {
    const { db, call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-97", prompt: "Look into the logs" }, { team: "WT" });
    await db.$client.exec("SET DateStyle = 'SQL, DMY'");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call("GET", `/watches/${watch.id}`)).status).toBe(500);
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/^store: a timestamptz in a text form that is not DateStyle ISO: "\d\d\/\d\d\/\d{4} /) }));
    } finally {
      error.mockRestore();
    }

    const Pool = vi.spyOn(pg, "Pool");
    try {
      await expect(openDb("postgres://127.0.0.1:1/x")).rejects.toThrow();
      const pool = Pool.mock.results[0]!.value as pg.Pool;
      // A pg client for the listeners: `on` for the error listener, `query` on the PGlite of the test.
      pool.emit("connect", { on: () => {}, query: (text: string) => db.$client.query(text) });
    } finally {
      Pool.mockRestore();
    }
    expect((await client.watches.get(watch.id)).createdAt).toBe(watch.createdAt);
    expect(watch.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("names the store for the log without the password, for a URL and for a socket path", () => {
    expect(storeLabel("postgres://watchtower:secret@db:5432/watchtower")).toBe("postgres db:5432/watchtower");
    expect(storeLabel("/var/run/postgresql watchtower")).toBe("postgres /var/run/postgresql/watchtower");
    expect(storeLabel("postgres:///watchtower?host=/var/run/postgresql")).toBe("postgres /var/run/postgresql/watchtower");
  });

  it("stores one question for two calls with the same tool call ID at the same time", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const input = { ...questionInput(run.id), toolCallId: "call-1" };

    const results = await Promise.all([call("POST", "/questions", input), call("POST", "/questions", input)]);
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 201]);
    expect(results[0]!.body.id).toBe(results[1]!.body.id);
    expect(await client.questions.list({ runId: run.id })).toHaveLength(1);
  });

});

// The first setup() of a test gets the shared store of the file. The reset after the test empties it to the seed: the
// rows and the sequence values of the public tables after the migrations. The two tests run in this order.
describe("the shared store of the file", () => {
  let shared: PGlite | undefined;
  // The rows of each public table and the values of the sequences: equal on the shared store after the reset and on a
  // fresh store.
  const contents = async (client: PGlite) => {
    const { rows: tables } = await client.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const rows: Record<string, unknown> = {};
    for (const { name } of tables) rows[name] = (await client.query(`SELECT * FROM "${name}"`)).rows;
    const { rows: sequences } = await client.query("SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1");
    return { rows, sequences };
  };
  const timezone = async (client: PGlite) => (await client.query<{ TimeZone: string }>("SHOW timezone")).rows[0]!.TimeZone;

  it("gives a later setup() of the test, and an isolated store, a fresh PGlite database", async () => {
    const one = await setup();
    const two = await setup();
    const three = await freshDb(undefined, { isolated: true });
    expect(one.db.$client).toBeInstanceOf(PGlite);
    expect(new Set([one.db.$client, two.db.$client, three.$client]).size).toBe(3);
    shared = one.db.$client;
    await one.client.watches.create({ prompt: "Only in one", issue: "WT-1" }, { team: "WT" });
    expect((await one.call("POST", "/questions", questionInput((await agentRun(one.client, "WT-2")).id))).status).toBe(201);
    expect(await one.client.watches.list()).toHaveLength(2);
    expect(await two.client.watches.list()).toEqual([]);
    await one.db.$client.exec("SET timezone = 'Asia/Tokyo'");
    expect(await timezone(one.db.$client)).toBe("Asia/Tokyo");
  });

  it("empties the shared store to the seed, and resets the session settings, after each test", async () => {
    // No team row of setup(): the store keeps only the seed of the migrations, the row of WT.
    const { db, client } = await setup({ teams: [] });
    const fresh = await freshDb(undefined, { isolated: true });
    expect(db.$client).toBe(shared);
    expect(await client.watches.list()).toEqual([]);
    expect(await contents(db.$client)).toEqual(await contents(fresh.$client));
    expect((await contents(db.$client)).rows.team_settings_versions).not.toEqual([]);
    expect((await contents(db.$client)).rows.teams).toEqual([{ team: "WT", created_at: expect.anything() }]);
    expect(await timezone(db.$client)).toBe(await timezone(fresh.$client));
  });
});
