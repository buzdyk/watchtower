import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { migrationsFolder } from "../src/db/index.ts";
import { migrate, readMigrations } from "../src/db/migrate.ts";
import { pgliteDb } from "./pglite.ts";

// The backfill of the migration 20261202080000_remove_release_checks (WT-1220). A later PR removes this test
// (docs/migrations.md).
const MIGRATION = "20261202080000_remove_release_checks";

const dirs: string[] = [];
const clients: PGlite[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

// A copy of the migrations folder with the migrations before (or up to, with upTo) the migration.
function folder(upTo: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-remove-release-checks-"));
  dirs.push(dir);
  for (const { name } of readMigrations(migrationsFolder)) {
    if (upTo ? name <= MIGRATION : name < MIGRATION) cpSync(join(migrationsFolder, `${name}.sql`), join(dir, `${name}.sql`));
  }
  return dir;
}

const AT = "2026-12-01T00:00:00.000Z";
const ERROR = "WT-1220: the release checks ended.";

type Rows<T> = { rows: T[] };

describe(`migration ${MIGRATION}`, { timeout: 60_000 }, () => {
  it("dismisses the open asks of check runs, stops the open check runs and ends their watches, ends the open test watches, and drops the table and the column", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = pgliteDb(client);
    await migrate(db, folder(false), () => {});
    const watch = (id: string, over: { issue?: string; testPr?: boolean; done?: boolean } = {}) =>
      db.execute(
        sql`INSERT INTO watches (id, issue, team, created_at, test_pr, done_at, done_by) VALUES (${id}, ${over.issue ?? null}, 'WT', ${AT}, ${over.testPr ?? false}, ${over.done ? AT : null}, ${over.done ? "user" : null})`,
      );
    const run = (id: string, watchId: string, kind: string, status: string) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at) VALUES (${id}, ${watchId}, NULL, ${kind}, '', ${status}, ${AT}, ${AT}, ${AT})`,
      );
    const ask = (id: string, watchId: string, runId: string, status = "open") =>
      db.execute(sql`INSERT INTO asks (id, watch_id, run_id, title, body, status, created_at) VALUES (${id}, ${watchId}, ${runId}, 'T', 'B', ${status}, ${AT})`);
    const wakeup = (id: string, runId: string, reason: string) =>
      db.execute(sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at) VALUES (${id}, ${runId}, ${reason}, ${runId}, ${AT})`);

    // A queued check run, a running check run with a pending wakeup, a done check run on a done watch with an open ask,
    // a dev watch with an open ask, an open test watch with a done run and a running run, and a done test watch.
    await watch("wq");
    await run("rq", "wq", "check", "queued");
    await watch("wr");
    await run("rr", "wr", "check", "running");
    await wakeup("k1", "rr", "chat-reply");
    await ask("a-run", "wr", "rr");
    await watch("wd", { done: true });
    await run("rd", "wd", "check", "done");
    await ask("a-done", "wd", "rd");
    await ask("a-closed", "wd", "rd", "done");
    await watch("wdev", { issue: "WT-1" });
    await run("rdev", "wdev", "dev", "running");
    await ask("a-dev", "wdev", "rdev");
    await watch("wt", { issue: "WT-2", testPr: true });
    await run("rt1", "wt", "handoff", "failed");
    await run("rt2", "wt", "dev", "running");
    await wakeup("k2", "rt2", "chat-reply");
    await watch("wtd", { issue: "WT-3", testPr: true, done: true });
    await db.execute(sql`INSERT INTO checks (id, watch_id, run_id, title, body, status, created_at) VALUES ('c1', 'wr', 'rr', 'T', 'B', 'waiting', ${AT})`);

    const lines: string[] = [];
    await migrate(db, folder(true), (line) => lines.push(line));

    const asks = (await db.execute(sql`SELECT id, status, closed_at FROM asks ORDER BY id`)) as Rows<{ id: string; status: string; closed_at: string | null }>;
    expect(asks.rows.map((a) => [a.id, a.status, a.closed_at !== null])).toEqual([
      ["a-closed", "done", false],
      ["a-dev", "open", false],
      ["a-done", "dismissed", true],
      ["a-run", "dismissed", true],
    ]);

    const runs = (await db.execute(sql`SELECT id, status, error, stopped_by, stopped_at FROM runs ORDER BY id`)) as Rows<{
      id: string;
      status: string;
      error: string | null;
      stopped_by: string | null;
      stopped_at: string | null;
    }>;
    const of = (id: string) => runs.rows.find((r) => r.id === id)!;
    for (const id of ["rq", "rr", "rt2"]) expect(of(id), id).toMatchObject({ status: "failed", error: ERROR, stopped_by: "watchtower", stopped_at: expect.anything() });
    expect(of("rd")).toMatchObject({ status: "done", error: null, stopped_by: null });
    expect(of("rdev")).toMatchObject({ status: "running", stopped_by: null });
    expect(of("rt1")).toMatchObject({ status: "failed", error: null, stopped_by: null });

    const wakeups = (await db.execute(sql`SELECT id, run_id, reason, acked_at, delivered FROM wakeups ORDER BY run_id, reason`)) as Rows<{
      id: string;
      run_id: string;
      reason: string;
      acked_at: string | null;
      delivered: boolean;
    }>;
    const pending = wakeups.rows.filter((w) => w.acked_at === null).map((w) => [w.run_id, w.reason]);
    expect(pending).toEqual([["rq", "run-stopped"], ["rr", "run-stopped"], ["rt2", "run-stopped"]]);
    expect(wakeups.rows.filter((w) => ["k1", "k2"].includes(w.id)).map((w) => [w.acked_at !== null, w.delivered])).toEqual([[true, false], [true, false]]);

    const watches = (await db.execute(sql`SELECT id, done_at, done_by, done_via FROM watches ORDER BY id`)) as Rows<{
      id: string;
      done_at: string | null;
      done_by: string | null;
      done_via: string | null;
    }>;
    expect(watches.rows.map((w) => [w.id, w.done_at !== null, w.done_by])).toEqual([
      ["wd", true, "user"],
      ["wdev", false, null],
      ["wq", true, "watchtower"],
      ["wr", true, "watchtower"],
      ["wt", true, "watchtower"],
      ["wtd", true, "user"],
    ]);
    expect(watches.rows.every((w) => w.done_via === null)).toBe(true);

    expect(lines.filter((l) => l.startsWith("migration: ask ")).length).toBe(2);
    expect(lines.filter((l) => l.startsWith("migration: release check run")).length).toBe(2);
    expect(lines.filter((l) => /with a test PR becomes done/.test(l)).length).toBe(1);

    const gone = (await db.execute(sql`SELECT to_regclass('public.checks') AS t, (SELECT count(*) FROM information_schema.columns WHERE table_name = 'watches' AND column_name = 'test_pr') AS c`)) as Rows<{
      t: string | null;
      c: string | number;
    }>;
    expect(gone.rows[0]!.t).toBeNull();
    expect(Number(gone.rows[0]!.c)).toBe(0);
  });
});
