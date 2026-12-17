import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { ChangeFeed } from "../src/changes.ts";
import { api, type Db, migrationsFolder, openDb, WRITE_LOCK } from "../src/db/index.ts";
import { LOCK_KEY, migrate, readMigrations } from "../src/db/migrate.ts";
import { uniqueConflict } from "../src/http.ts";
import * as schema from "../src/db/schema.ts";
import { activity } from "../src/db/schema.ts";
import { insertRun } from "../src/store/runs.ts";
import { requireWatch } from "../src/store/watches.ts";

// The api on a real Postgres, with two connections or more. PGlite has one connection, so it cannot show a
// race. TEST_DATABASE_URL is a Postgres URL with the right to create a database. The tests create a database
// of their own on it and drop it after. Without TEST_DATABASE_URL, they skip, but not in CI: there the file fails.
const serverUrl = process.env.TEST_DATABASE_URL;
if (process.env.CI && !serverUrl) throw new Error("CI is set and TEST_DATABASE_URL is not: the concurrency tests cannot run.");

type App = ReturnType<typeof createApp>;

async function call(app: App, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as any };
}

// Settles to "pending" when the promise has not settled after ms.
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms))]);

describe.skipIf(!serverUrl)("the api on one Postgres, from two api processes", () => {
  const name = `wt_test_${randomUUID().replaceAll("-", "")}`;
  let admin: pg.Client;
  let url: string;
  // Two api processes: each has its own pool, as openDb opens it. Only the write lock keeps their writes apart.
  let one: Db & { $client: pg.Pool };
  let two: Db & { $client: pg.Pool };
  const apps = {} as { one: App; two: App };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: serverUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const parsed = new URL(serverUrl!);
    parsed.pathname = `/${name}`;
    url = parsed.toString();
    // The two processes start at the same time: the lock of the migrator makes the second apply nothing.
    [one, two] = await Promise.all([openDb(url), openDb(url)]);
    // The tests do not call GET /events, so the feed does not start and opens no LISTEN connection.
    const changes = new ChangeFeed(() => Promise.reject(new Error("The concurrency tests do not listen.")));
    apps.one = createApp({ db: one, changes, activityRetentionDays: 1 });
    apps.two = createApp({ db: two, changes, activityRetentionDays: 1 });
  });

  afterAll(async () => {
    await Promise.all([one, two].filter(Boolean).map((db) => db.$client.end()));
    if (admin) {
      // end() of pg-pool resolves before the sockets of its clients close. DROP DATABASE WITH (FORCE) ends each
      // backend that is still open, and its client gets an error (57P01) that no listener takes. Then vitest
      // fails the run. So the drop waits until the database has no backend.
      for (let i = 0; i < 100; i++) {
        const { rows } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [name]);
        if (rows[0]!.n === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    const { rows } = await one.$client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    await one.$client.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} CASCADE`);
    // The TRUNCATE also removes the row of WT that the migration makes. A lease of a team with no row gets 400.
    await one.$client.query("INSERT INTO teams (team, created_at) VALUES ('WT', now())");
  });

  // A watch on an issue whose first run is done: it takes a new run. An issue has one watch that is not done at most, so
  // each watch gets an issue of its own: nextIssue gives a new key at each call.
  let issues = 0;
  const nextIssue = () => `WT-${++issues}`;
  async function idleWatch(app: App): Promise<string> {
    const { body } = await call(app, "POST", "/watches?team=WT", { issue: nextIssue(), prompt: "Look into the logs" });
    expect((await call(app, "PATCH", `/runs/${body.run.id}`, { status: "done" })).status).toBe(200);
    return body.watch.id;
  }

  // The pairs of apps that write at the same time: two processes, and two requests of one process on its pool.
  const pairs: [string, () => [App, App]][] = [
    ["two api processes", () => [apps.one, apps.two]],
    ["one api process", () => [apps.one, apps.one]],
  ];

  for (const [label, pair] of pairs) {
    describe(label, () => {
      // No index backs the check of done: without the lock, done does not see the run of the open
      // transaction, and marks the watch done next to a queued run.
      it("runs the second write after the commit of the first, on its data", async () => {
        const [first, second] = pair();
        const watchId = await idleWatch(first);
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let queued!: () => void;
        const inserted = new Promise<void>((resolve) => (queued = resolve));
        // The first write queues a run in the watch and holds its transaction open.
        const held = api(one).write(async (tx) => {
          await insertRun(tx, await requireWatch(tx, watchId), "scoping", "First", { fromSighting: false });
          queued();
          await released;
        });
        await inserted;
        const done = call(second, "POST", `/watches/${watchId}/done`);
        expect(await within(done, 300)).toBe("pending");
        release();
        await held;
        expect(await done).toMatchObject({
          status: 409,
          body: { error: "the watch has a queued, running, waiting or interrupted run" },
        });
        expect((await call(first, "GET", `/watches/${watchId}`)).body).toMatchObject({ id: watchId, doneAt: null });
      });

      it("gives 201 to one of two new runs of one watch at the same time, and 409 to the other", async () => {
        const [first, second] = pair();
        for (let i = 0; i < 10; i++) {
          const watchId = await idleWatch(first);
          const results = await Promise.all(
            [first, second].map((app) => call(app, "POST", `/watches/${watchId}/runs`, { kind: "scoping", prompt: "Again" })),
          );
          expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        }
      });

      it("gives one queued run to one of two claims at the same time, and 204 to the other", async () => {
        const [first, second] = pair();
        for (let i = 0; i < 10; i++) {
          const { body } = await call(first, "POST", "/watches?team=WT", { issue: nextIssue(), prompt: `Look into the logs ${i}` });
          const results = await Promise.all([first, second].map((app) => call(app, "POST", "/runs/claim?team=WT")));
          expect(results.map((r) => r.status).sort()).toEqual([200, 204]);
          expect(results.find((r) => r.status === 200)!.body).toMatchObject({ id: body.run.id, status: "running" });
        }
      });

      // The upsert and the read of the holder run in one write. A read of the holder outside the write lets
      // both takes see no holder, and both get 200.
      it("gives the lease to one of two runners that take it at the same time, and 409 with that lease to the other", async () => {
        const [first, second] = pair();
        const runners = [
          { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 },
          { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 },
        ];
        for (let i = 0; i < 10; i++) {
          const results = await Promise.all([first, second].map((app, j) => call(app, "PUT", "/runner/lease?team=WT", runners[j])));
          expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
          const taken = results.find((r) => r.status === 200)!.body;
          // The lease of the 200 is the lease of the runner that got the 200.
          expect(taken).toMatchObject(runners[results.findIndex((r) => r.status === 200)]!);
          expect(results.find((r) => r.status === 409)!.body).toEqual(taken);
          // The holder releases the lease, so the next round starts with no lease. DELETE gives 204 also when it
          // clears nothing, so the row shows that the release cleared the lease.
          expect((await call(first, "DELETE", "/runner/lease?team=WT", { runner: taken.runner })).status).toBe(204);
          const { rows } = await one.$client.query("SELECT lease_runner, lease_pid, lease_expires_at FROM runner_report");
          expect(rows).toEqual([{ lease_runner: null, lease_pid: null, lease_expires_at: null }]);
        }
      });

      // The check of the active ops run and the inserts run in one write. A check outside the write lets both
      // presses see no active ops run, and both get 201.
      it("gives 201 to one of two ops presses at the same time, and 409 with that run to the other", async () => {
        const [first, second] = pair();
        for (let i = 0; i < 10; i++) {
          const results = await Promise.all(
            [first, second].map((app, j) => call(app, "POST", "/ops", { action: j ? "up" : "pull", team: "WT" })),
          );
          expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
          const started = results.find((r) => r.status === 201)!.body;
          expect(results.find((r) => r.status === 409)!.body).toEqual(started);
          const { rows } = await one.$client.query("SELECT id FROM runs WHERE kind = 'ops' AND status = 'queued'");
          expect(rows).toEqual([{ id: started.id }]);
          // The run ends, so the next round starts with no active ops run.
          expect((await call(first, "PATCH", `/runs/${started.id}`, { status: "done" })).status).toBe(200);
        }
      });

      // The read of the chat of the item and the insert run in one write. The write lock runs the two requests one at a
      // time, so the second reads the chat of the first: 201 to one, 200 to the other.
      it("gives one chat to two Chat requests of an extraction at the same time", async () => {
        const [first, second] = pair();
        for (let i = 0; i < 10; i++) {
          const { body: started } = await call(first, "POST", "/watches?team=WT", { issue: nextIssue(), prompt: "Look into the logs" });
          const { body: e } = await call(first, "POST", "/extractions", { runId: started.run.id, title: "Retry", team: "WT" });
          const results = await Promise.all([first, second].map((app) => call(app, "POST", `/extractions/${e.id}/chat`)));
          expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
          expect(results[0]!.body.chat.id).toBe(results[1]!.body.chat.id);
          const { rows } = await one.$client.query("SELECT id FROM chats WHERE extraction_id = $1", [e.id]);
          expect(rows).toHaveLength(1);
        }
      });

      // The read of the current version and the insert run in one write. A read outside the write lets both
      // writes see no version, and the second breaks bundle_versions_bundle_number_unique.
      it("gives 201 to one of two bundle writes on the same base at the same time, and 409 to the other", async () => {
        const [first, second] = pair();
        const files = [{ path: "a.md", content: "a", executable: false }];
        for (let i = 0; i < 10; i++) {
          const name = `b${i}`;
          expect((await call(first, "POST", "/bundles", { name })).status).toBe(201);
          const results = await Promise.all(
            [first, second].map((app, j) => call(app, "POST", `/bundles/${name}/versions`, { base: null, note: `${j}`, files })),
          );
          expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
          expect((await call(first, "GET", `/bundles/${name}/versions`)).body).toHaveLength(1);
        }
      });

      it("commits each of the activity inserts that sweep the same old rows", async () => {
        const [first, second] = pair();
        const { body } = await call(first, "POST", "/watches?team=WT", { issue: nextIssue(), prompt: "Look into the logs" });
        const old = "2020-01-01T00:00:00.000Z";
        await one.insert(activity).values(
          Array.from({ length: 200 }, () => ({
            id: randomUUID(),
            runId: body.run.id,
            kind: "stop" as const,
            summary: "Old",
            at: old,
            createdAt: old,
          })),
        );
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            call(i % 2 ? second : first, "POST", `/runs/${body.run.id}/activity`, { kind: "stop", summary: `New ${i}`, at: old }),
          ),
        );
        expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
        const rows = await one.select({ summary: activity.summary }).from(activity);
        expect(rows).toHaveLength(10);
        expect(rows.every((r) => r.summary.startsWith("New"))).toBe(true);
      });
    });
  }

  it("serves a read route while another connection holds the write lock, and holds a write until it ends", async () => {
    const watchId = await idleWatch(apps.one);
    const holder = await two.$client.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK]);
      const read = await within(call(apps.one, "GET", `/watches/${watchId}`), 2000);
      expect(read).toMatchObject({ status: 200, body: { id: watchId } });
      const write = call(apps.one, "POST", `/watches/${watchId}/done`);
      expect(await within(write, 300)).toBe("pending");
      await holder.query("COMMIT");
      expect((await write).status).toBe(200);
    } finally {
      holder.release();
    }
  });

  it("gives 409, not 500, for a write that breaks a unique index", async () => {
    const issue = "WT-1";
    expect((await call(apps.one, "POST", "/watches?team=WT", { issue })).status).toBe(201);
    // No route breaks the index under the write lock, so a raw insert of a second open watch breaks it.
    const err = await api(two)
      .write((tx) => tx.insert(schema.watches).values({ id: randomUUID(), issue, team: "WT", createdAt: new Date().toISOString() }))
      .catch((e: unknown) => e);
    expect(uniqueConflict(err)).toMatchObject({
      status: 409,
      body: { error: "the issue already has a watch that is not done" },
    });
  });

  it("applies each migration once when two api processes start at the same time", async () => {
    const { rows } = await one.$client.query<{ name: string }>(`SELECT name FROM migrations.applied ORDER BY name`);
    expect(rows.map((r) => r.name)).toEqual(readMigrations(migrationsFolder).map((m) => m.name));
  });

  // The CREATE TABLE of the new migration fails when it runs twice, so two migrators that both resolve applied it once.
  it("applies a new migration once when two migrators wait on the same lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watchtower-migrations-"));
    try {
      cpSync(migrationsFolder, dir, { recursive: true });
      writeFileSync(join(dir, "20990101000000_concurrency_once.sql"), `CREATE TABLE "concurrency_once" ("id" text);`);
      let both: Promise<unknown>;
      const holder = await two.$client.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
        both = Promise.all([migrate(one, dir, () => {}), migrate(two, dir, () => {})]);
        expect(await within(both, 300)).toBe("pending");
        await holder.query("COMMIT");
      } finally {
        holder.release();
      }
      // Each migrator waited on the lock of the holder, then took it in turn.
      expect(await both).toEqual([undefined, undefined]);
      const { rows } = await one.$client.query(`SELECT name FROM migrations.applied WHERE name = '20990101000000_concurrency_once'`);
      expect(rows).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates while another connection holds the write lock: the migrator has a key of its own", async () => {
    expect(LOCK_KEY).not.toBe(WRITE_LOCK);
    const holder = await two.$client.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK]);
      expect(await within(migrate(one, migrationsFolder, () => {}), 2000)).toBeUndefined();
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
  });

  it("takes the write lock in the transaction of write, and holds it until the commit", async () => {
    const advisory = "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = $1 AND granted";
    const { pid, n } = await api(one).write(async (tx) => {
      const { rows } = (await tx.execute(
        sql`SELECT pg_backend_pid() AS pid, count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted`,
      )) as unknown as { rows: { pid: number; n: number }[] };
      return rows[0]!;
    });
    expect(n).toBe(1);
    // The backend of the write after the commit: it holds no lock.
    const { rows } = await admin.query<{ n: number }>(advisory, [pid]);
    expect(rows[0]!.n).toBe(0);
  });
});
