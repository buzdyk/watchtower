import { CHANGE_TOPICS, type RecordSearch } from "@watchtower/contract";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeFeed, type Listen } from "../src/changes.ts";
import type { Db } from "../src/db/index.ts";
import { agentRun, issueInput, setup, TOKEN } from "./helpers.ts";

type Frame = { event: string; data: string } | { comment: string };

// An open GET /events stream. next(n) reads the next n frames: an event or a comment. Without pings, it skips
// the ping events.
async function connect(app: Awaited<ReturnType<typeof setup>>["app"], token: string | null = TOKEN) {
  const res = await app.request("/events", { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  streams.push(reader);
  let buffer = "";
  const frames: Frame[] = [];
  const shown = (f: Frame, pings: boolean) => pings || !("event" in f) || f.event !== "ping";
  async function next(n = 1, { pings = false } = {}): Promise<Frame[]> {
    const wanted = () => frames.filter((f) => shown(f, pings)).length >= n;
    while (!wanted()) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the stream ended");
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.startsWith(":")) frames.push({ comment: block.slice(1).trim() });
        else {
          const field = (name: string) =>
            block
              .split("\n")
              .find((line) => line.startsWith(`${name}:`))
              ?.slice(name.length + 1)
              .trim() ?? "";
          frames.push({ event: field("event"), data: field("data") });
        }
      }
    }
    const taken: Frame[] = [];
    while (taken.length < n) {
      const frame = frames.shift()!;
      if (shown(frame, pings)) taken.push(frame);
    }
    return taken;
  }
  return { res, next, cancel: () => reader.cancel() };
}

const streams: ReadableStreamDefaultReader<string>[] = [];
afterEach(async () => {
  await Promise.all(streams.splice(0).map((reader) => reader.cancel().catch(() => {})));
});

const ready = { event: "ready", data: "{}" };
const ping = { event: "ping", data: "{}" };
const change = (topic: string) => ({ event: "change", data: JSON.stringify({ topic }) });

const at = "2026-01-01T00:00:00.000Z";
// An issue has one open watch at most, so a second watch takes another issue.
const addWatch = (db: Pick<Db, "execute">, id: string, issue = "WT-1") =>
  db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES (${id}, ${issue}, 'WT', ${at})`);
// A change of another table: the events before it are all the events of the changes before it.
const mark = (db: Db) =>
  db.execute(
    sql`INSERT INTO issue_sync (team, first_sync_at) VALUES ('WT', ${at}) ON CONFLICT (team) DO UPDATE SET first_sync_at = excluded.first_sync_at`,
  );
const addReport = (db: Pick<Db, "execute">) =>
  db.execute(sql`INSERT INTO checkout_report (team, status, base, reported_at) VALUES ('WT', 'updated', 'main', ${at})`);

describe("GET /events", () => {
  it("sends ready first, then a change after the commit of each insert, update and delete", async () => {
    const { app, db } = await setup();
    const stream = await connect(app);
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(await stream.next()).toEqual([ready]);
    await addWatch(db, "w1");
    expect(await stream.next()).toEqual([change("watches")]);
    await db.execute(sql`UPDATE watches SET issue = 'WT-2' WHERE id = 'w1'`);
    expect(await stream.next()).toEqual([change("watches")]);
    await db.execute(sql`DELETE FROM watches WHERE id = 'w1'`);
    expect(await stream.next()).toEqual([change("watches")]);
  });

  it("sends a change from a route of the api", async () => {
    const { app, db, client } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await mark(db);
    const topics: string[] = [];
    while (topics.at(-1) !== "issue_sync") topics.push(...(await stream.next()).map((f) => JSON.parse((f as { data: string }).data).topic));
    expect(topics).toEqual(expect.arrayContaining(["watches", "runs"]));
  });

  it("sends the changes of the runs and the wakeups from POST /runs/:id/stop", async () => {
    const { app, db, client } = await setup();
    const run = await agentRun(client, "WT-1");
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await client.runs.stop(run.id);
    await mark(db);
    const topics: string[] = [];
    while (topics.at(-1) !== "issue_sync") topics.push(...(await stream.next()).map((f) => JSON.parse((f as { data: string }).data).topic));
    expect(topics).toEqual(expect.arrayContaining(["runs", "wakeups"]));
  });

  it("sends the change of the searches from POST /searches", async () => {
    const { app, db, client } = await setup();
    const run = await agentRun(client, "WT-1");
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    const search = { question: "Q?", status: "failed", summary: null, sources: [], queries: [], fetched: [], error: "No result." } satisfies Omit<RecordSearch, "runId">;
    await client.searches.record({ runId: run.id, ...search });
    await mark(db);
    const topics: string[] = [];
    while (topics.at(-1) !== "issue_sync") topics.push(...(await stream.next()).map((f) => JSON.parse((f as { data: string }).data).topic));
    expect(topics).toEqual(["searches", "issue_sync"]);
  });

  it("sends the change of the stacks snapshot from PUT /stacks", async () => {
    const { app, db, client } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await client.stacks.put({ stacks: null, error: "docker compose ls failed" }, { team: "WT" });
    await client.stacks.put({ stacks: [], error: null }, { team: "WT" });
    await mark(db);
    expect(await stream.next(3)).toEqual([change("stacks_report"), change("stacks_report"), change("issue_sync")]);
  });

  it("sends one change for each table of a transaction", async () => {
    const { app, db } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await db.transaction(async (tx) => {
      await addWatch(tx, "w1");
      await addWatch(tx, "w2", "WT-2");
      await tx.execute(sql`UPDATE watches SET done_at = ${at}`);
      await tx.execute(sql`DELETE FROM watches WHERE id = 'w1'`);
      await addReport(tx);
      await tx.execute(sql`UPDATE checkout_report SET behind = 2`);
    });
    await mark(db);
    expect(await stream.next(3)).toEqual([change("watches"), change("checkout_report"), change("issue_sync")]);
  });

  it("sends nothing for a statement that changes no row", async () => {
    const { app, db } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await db.execute(sql`UPDATE watches SET issue = 'WT-2' WHERE id = 'none'`);
    await db.execute(sql`DELETE FROM drafts`);
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) SELECT 'w1', 'WT-1', 'WT', ${at} WHERE false`);
    await mark(db);
    expect(await stream.next()).toEqual([change("issue_sync")]);
  });

  // The runner ticks on a change of runs, and each tick claims. An empty claim that sent a change would
  // make the runner claim again at once, in a loop.
  it("sends no change of the runs for a claim with no queued run", async () => {
    const { app, db, client } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    await mark(db);
    expect(await stream.next()).toEqual([change("issue_sync")]);
  });

  // The client sends a change to waiting again after a timeout. The api leaves the waiting run as it is.
  it("sends no change of the runs for a change to waiting of a waiting run", async () => {
    const { app, db, client } = await setup();
    const run = await agentRun(client);
    await client.runs.update(run.id, { status: "waiting" });
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    expect((await client.runs.update(run.id, { status: "waiting" })).status).toBe("waiting");
    await mark(db);
    expect(await stream.next()).toEqual([change("issue_sync")]);
  });

  it("sends nothing for a transaction that rolls back", async () => {
    const { app, db } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await expect(
      db.transaction(async (tx) => {
        await addWatch(tx, "w1");
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await mark(db);
    expect(await stream.next()).toEqual([change("issue_sync")]);
  });

  it("does not send a change from before the connection", async () => {
    const { app, db } = await setup();
    const before = await connect(app);
    expect(await before.next()).toEqual([ready]);
    await addWatch(db, "w1");
    expect(await before.next()).toEqual([change("watches")]);
    const stream = await connect(app);
    await mark(db);
    expect(await stream.next(2)).toEqual([ready, change("issue_sync")]);
  });

  it("sends each change to each open stream, and ready again to a stream that connects again", async () => {
    const { app, db } = await setup();
    const one = await connect(app);
    const two = await connect(app);
    expect(await one.next()).toEqual([ready]);
    expect(await two.next()).toEqual([ready]);
    await addWatch(db, "w1");
    expect(await one.next()).toEqual([change("watches")]);
    expect(await two.next()).toEqual([change("watches")]);
    await two.cancel();
    const again = await connect(app);
    await mark(db);
    expect(await one.next()).toEqual([change("issue_sync")]);
    expect(await again.next(2)).toEqual([ready, change("issue_sync")]);
  });

  // An EventSource does not see a comment, so the ping is an event with data: the web knows a dead stream by it.
  it("sends a ping event when no change comes", async () => {
    const { app } = await setup({ eventPingMs: 20 });
    const stream = await connect(app);
    expect(await stream.next(3, { pings: true })).toEqual([ready, ping, ping]);
  });

  it("sends ping events every 15 s by default", async () => {
    const { app, db } = await setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stream = await connect(app);
      expect(await stream.next()).toEqual([ready]);
      // No ping before 15 s: the change comes first.
      vi.advanceTimersByTime(14_999);
      await mark(db);
      expect(await stream.next(1, { pings: true })).toEqual([change("issue_sync")]);
      vi.advanceTimersByTime(1);
      expect(await stream.next(1, { pings: true })).toEqual([ping]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("connects again when the LISTEN connection drops, and sends ready on each open stream", async () => {
    const { app, db, listener } = await setup();
    const one = await connect(app);
    const two = await connect(app);
    expect(await one.next()).toEqual([ready]);
    expect(await two.next()).toEqual([ready]);
    // The first two connects after the drop fail: the feed tries again.
    listener.state.fail = 2;
    const connects = listener.state.connects;
    listener.drop();
    expect(await one.next()).toEqual([ready]);
    expect(await two.next()).toEqual([ready]);
    expect(listener.state.connects).toBe(connects + 3);
    await addWatch(db, "w1");
    // One change: the old connection listens no more.
    await mark(db);
    expect(await one.next(2)).toEqual([change("watches"), change("issue_sync")]);
    expect(await two.next(2)).toEqual([change("watches"), change("issue_sync")]);
  });

  // pg can emit an error and then an end for one drop.
  it("a drop that pg reports twice connects again once", async () => {
    let connects = 0;
    let drop!: (err: Error) => void;
    const listen: Listen = async (handlers) => {
      connects += 1;
      drop = handlers.drop;
      return { close: async () => {} };
    };
    const feed = new ChangeFeed(listen, { retryMs: 1, log: () => {} });
    await feed.start();
    const readies = [vi.fn(), vi.fn()];
    for (const ready of readies) feed.subscribe({ change: () => {}, ready, end: () => {} });
    const dropped = drop;
    dropped(new Error("terminating connection"));
    dropped(new Error("the connection ended"));
    await vi.waitFor(() => expect(readies[1]).toHaveBeenCalled());
    // Time for a second connect, if one starts.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connects).toBe(2);
    for (const ready of readies) expect(ready).toHaveBeenCalledTimes(1);
    await feed.close();
  });

  it("ends each open stream when the feed closes", async () => {
    const { app, changes } = await setup();
    const stream = await connect(app);
    expect(await stream.next()).toEqual([ready]);
    await changes.close();
    await expect(stream.next()).rejects.toThrow("the stream ended");
  });

  // A client can connect again on its kept-alive socket during the shutdown of the api.
  it("answers 503 with no stream after the feed closes", async () => {
    const { call, changes } = await setup();
    await changes.close();
    expect(await call("GET", "/events")).toEqual({ status: 503, body: { error: "the api shuts down" } });
  });

  it("ends a subscriber of a closed feed at once", async () => {
    const { changes } = await setup();
    await changes.close();
    const end = vi.fn();
    changes.subscribe({ change: () => {}, ready: () => {}, end });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("answers 401 with no token or a wrong token", async () => {
    const { call } = await setup();
    expect(await call("GET", "/events", undefined, null)).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(await call("GET", "/events", undefined, "nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
  });

  it("serves the stream with no token when the api has no token", async () => {
    const { app } = await setup({ token: "" });
    const stream = await connect(app, null);
    expect(await stream.next()).toEqual([ready]);
  });
});

// The topics of the changes after the set, up to the mark.
async function topicsOf(app: Awaited<ReturnType<typeof setup>>["app"], db: Db, set: () => Promise<unknown>) {
  const stream = await connect(app);
  expect(await stream.next()).toEqual([ready]);
  await set();
  await mark(db);
  const topics: string[] = [];
  while (topics.at(-1) !== "issue_sync") topics.push(...(await stream.next()).map((f) => JSON.parse((f as { data: string }).data).topic));
  await stream.cancel();
  return topics;
}

describe("POST /watches/:id/full-handoff on GET /events", () => {
  it("sends no watches change for a second POST /watches/:id/full-handoff of the same value", async () => {
    const { app, db, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await topicsOf(app, db, () => client.watches.setFullHandoff(watch.id, { fullHandoff: false }))).toEqual(["issue_sync"]);
    expect(await topicsOf(app, db, () => client.watches.setFullHandoff(watch.id, { fullHandoff: true }))).toContain("watches");
    expect(await topicsOf(app, db, () => client.watches.setFullHandoff(watch.id, { fullHandoff: true }))).toEqual(["issue_sync"]);
  });
});

describe("POST /watches/:id/pr-state on GET /events", () => {
  it("sends a watch_prs change for the first close only: an open PR that opens, or a closed PR that closes, sends none", async () => {
    const { app, db, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    await client.watches.setPr(watch.id, { prUrl });
    const state = (state: "open" | "closed", at: string) => () => client.watches.prState(watch.id, { prUrl, state, at });
    expect(await topicsOf(app, db, state("open", at))).toEqual(["issue_sync"]);
    expect(await topicsOf(app, db, state("closed", at))).toEqual(["watch_prs", "issue_sync"]);
    expect(await topicsOf(app, db, state("closed", "2026-01-02T00:00:00.000Z"))).toEqual(["issue_sync"]);
  });
});

// The runner sets the blockers on each Linear sync. A set with no change must send no change, or the web app
// loads its views again on each sync.
describe("PUT /issues/blockers on GET /events", () => {
  const open = { key: "WT-2", status: "In Progress", closedAt: null };
  const done = { key: "NS-9", status: "Done", closedAt: "2026-10-02T00:00:00.000Z" };
  const other = { key: "OPS-3", status: "Todo", closedAt: null };

  it("sends no change for a second set of the same blockers", async () => {
    const { app, db, client } = await setup();
    const input = [
      { issue: "WT-1", blocker: open },
      { issue: "WT-1", blocker: done },
    ];
    expect(await topicsOf(app, db, () => client.issues.setBlockers(input, { team: "WT" }))).toEqual(["issue_blockers", "issue_sync"]);
    let stored: unknown;
    expect(await topicsOf(app, db, async () => (stored = await client.issues.setBlockers(input, { team: "WT" })))).toEqual(["issue_sync"]);
    expect(stored).toEqual([
      { issue: "WT-1", blocker: done },
      { issue: "WT-1", blocker: open },
    ]);
  });

  it("sends no change for a set with a closedAt in another form of the same time", async () => {
    const { app, db, client } = await setup();
    await client.issues.setBlockers([{ issue: "WT-1", blocker: done }], { team: "WT" });
    const same = { ...done, closedAt: "2026-10-02T00:00:00Z" };
    expect(await topicsOf(app, db, () => client.issues.setBlockers([{ issue: "WT-1", blocker: same }], { team: "WT" }))).toEqual(["issue_sync"]);
  });

  it("sends no change for an empty set on an empty store", async () => {
    const { app, db, client } = await setup();
    let stored: unknown;
    expect(await topicsOf(app, db, async () => (stored = await client.issues.setBlockers([], { team: "WT" })))).toEqual(["issue_sync"]);
    expect(stored).toEqual([]);
  });

  it("inserts a relation that is not stored, and sends a change", async () => {
    const { app, db, client } = await setup();
    await client.issues.setBlockers([{ issue: "WT-1", blocker: open }], { team: "WT" });
    let stored: unknown;
    const set = async () => (stored = await client.issues.setBlockers([{ issue: "WT-1", blocker: open }, { issue: "WT-1", blocker: other }], { team: "WT" }));
    expect(await topicsOf(app, db, set)).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([
      { issue: "WT-1", blocker: other },
      { issue: "WT-1", blocker: open },
    ]);
  });

  it("deletes a stored relation that is not in the input, and sends a change", async () => {
    const { app, db, client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-3" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: open }, { issue: "WT-3", blocker: other }], { team: "WT" });
    let stored: unknown;
    const set = async () => (stored = await client.issues.setBlockers([{ issue: "WT-1", blocker: open }], { team: "WT" }));
    expect(await topicsOf(app, db, set)).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([{ issue: "WT-1", blocker: open }]);
    expect(await topicsOf(app, db, async () => (stored = await client.issues.setBlockers([], { team: "WT" })))).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([]);
  });

  it("updates a stored relation with another status or closedAt, and sends a change", async () => {
    const { app, db, client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-3" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: open }, { issue: "WT-1", blocker: done }], { team: "WT" });
    let stored: unknown;
    const closed = { ...open, status: "Done", closedAt: "2026-10-05T00:00:00.000Z" };
    const set = async (blockers: (typeof open | typeof done)[]) =>
      (stored = await client.issues.setBlockers(blockers.map((blocker) => ({ issue: "WT-1", blocker })), { team: "WT" }));
    expect(await topicsOf(app, db, () => set([closed, done]))).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([
      { issue: "WT-1", blocker: done },
      { issue: "WT-1", blocker: closed },
    ]);
    // Only the closedAt changes.
    const later = { ...closed, closedAt: "2026-10-06T00:00:00.000Z" };
    expect(await topicsOf(app, db, () => set([later, done]))).toEqual(["issue_blockers", "issue_sync"]);
    // Only the status changes, and the closedAt goes to null.
    expect(await topicsOf(app, db, () => set([open, done]))).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([
      { issue: "WT-1", blocker: done },
      { issue: "WT-1", blocker: open },
    ]);
  });

  it("stores a relation that comes twice once, with the first value, and sends a change as for one relation", async () => {
    const { app, db, client } = await setup();
    const twice = [
      { issue: "WT-1", blocker: open },
      { issue: "WT-1", blocker: { ...open, status: "Done" } },
    ];
    let stored: unknown;
    expect(await topicsOf(app, db, async () => (stored = await client.issues.setBlockers(twice, { team: "WT" })))).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([{ issue: "WT-1", blocker: open }]);
    // The second value is not a change of the stored row.
    expect(await topicsOf(app, db, async () => (stored = await client.issues.setBlockers(twice, { team: "WT" })))).toEqual(["issue_sync"]);
    expect(stored).toEqual([{ issue: "WT-1", blocker: open }]);
  });

  it("inserts, deletes and updates in one set, and sends one change", async () => {
    const { app, db, client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-3" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: open }, { issue: "WT-1", blocker: done }], { team: "WT" });
    const reopened = { ...done, status: "Todo", closedAt: null };
    let stored: unknown;
    const set = async () =>
      (stored = await client.issues.setBlockers([{ issue: "WT-1", blocker: reopened }, { issue: "WT-1", blocker: other }], { team: "WT" }));
    expect(await topicsOf(app, db, set)).toEqual(["issue_blockers", "issue_sync"]);
    expect(stored).toEqual([
      { issue: "WT-1", blocker: reopened },
      { issue: "WT-1", blocker: other },
    ]);
  });
});

describe("the change triggers", () => {
  const tables = async (db: Db) =>
    ((await db.execute(sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)) as {
      rows: { name: string }[];
    }).rows.map((r) => r.name);

  it("have a topic in CHANGE_TOPICS for each table of the store, and no other topic", async () => {
    const { db } = await setup();
    const missing = (await tables(db)).filter((t) => !(CHANGE_TOPICS as readonly string[]).includes(t));
    expect(missing, "Add each table to CHANGE_TOPICS in @watchtower/contract.").toEqual([]);
    expect([...CHANGE_TOPICS].sort()).toEqual(await tables(db));
  });

  // tgtype: 1 row, 2 before, 4 insert, 8 delete, 16 update. A statement trigger has no row bit. Each one has
  // its transition table: the new rows of an insert or an update, the old rows of a delete.
  it("are on each table of the store: after each insert, update and delete statement, with the changed rows", async () => {
    const { db } = await setup();
    const { rows } = (await db.execute(sql`
      SELECT c.relname AS name, t.tgtype AS type, t.tgnewtable AS "new", t.tgoldtable AS "old" FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE p.proname = 'watchtower_notify_change' AND NOT t.tgisinternal ORDER BY c.relname, t.tgtype`)) as {
      rows: { name: string; type: number; new: string | null; old: string | null }[];
    };
    const expected = (await tables(db)).flatMap((name) => [
      { name, type: 4, new: "changed", old: null },
      { name, type: 8, new: null, old: "changed" },
      { name, type: 16, new: "changed", old: null },
    ]);
    expect(rows, "Add the three change triggers of each new table in its migration. See docs/migrations.md.").toEqual(expected);
  });
});

describe("the runner report on GET /events (WT-893)", () => {
  const A = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
  const B = "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02";
  const report = { claimStop: null, usageLimit: null };

  it("sends a runner_report change for the report of the holder, and none for a 409", async () => {
    const { app, db, client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    expect(await topicsOf(app, db, () => client.runner.report({ ...report, runner: A.runner }, { team: "WT" }))).toContain("runner_report");
    const rejected = () => expect(client.runner.report({ ...report, runner: B }, { team: "WT" })).rejects.toMatchObject({ status: 409 });
    expect(await topicsOf(app, db, rejected)).toEqual(["issue_sync"]);
  });
});

describe("the drain record of the runner on GET /events", () => {
  const runner = "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01";

  it("sends a runner_report change on each write of the record, and none for a DELETE with no record", async () => {
    const { app, db, client } = await setup();
    expect(await topicsOf(app, db, () => client.runner.drain({ opsRunId: null, runner }, { team: "WT" }))).toContain("runner_report");
    expect(await topicsOf(app, db, () => client.runner.endDrain({ team: "WT" }))).toContain("runner_report");
    expect(await topicsOf(app, db, () => client.runner.endDrain({ team: "WT" }))).toEqual(["issue_sync"]);
  });

  it("sends no change for a DELETE with a since that is not the since of the record", async () => {
    const { app, db, client } = await setup();
    const drain = await client.runner.drain({ opsRunId: null, runner }, { team: "WT" });
    const since = new Date(Date.parse(drain.since) - 1_000).toISOString();
    expect(await topicsOf(app, db, () => client.runner.endDrain({ team: "WT", since }))).toEqual(["issue_sync"]);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(drain);
    expect(await topicsOf(app, db, () => client.runner.endDrain({ team: "WT", since: drain.since }))).toContain("runner_report");
  });

  it("sends a runner_report change when the end of its ops run clears the record", async () => {
    const { app, db, client } = await setup();
    const { run } = await client.ops.start({ action: "runner", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runner.drain({ opsRunId: run.id, runner }, { team: "WT" });
    expect(await topicsOf(app, db, () => client.runs.update(run.id, { status: "done" }))).toContain("runner_report");
  });
});
