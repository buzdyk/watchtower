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
    const watch = (id: string, over: { issue?: string; testPr?: boolean; done?: boolean; prUrl?: string } = {}) =>
      db.execute(
        sql`INSERT INTO watches (id, issue, team, created_at, test_pr, done_at, done_by, pr_url) VALUES (${id}, ${over.issue ?? null}, 'WT', ${AT}, ${over.testPr ?? false}, ${over.done ? AT : null}, ${over.done ? "user" : null}, ${over.prUrl ?? null})`,
      );
    // held: the run has a turn_runner, held_by, held_by_paths and exchange_head.
    const run = (id: string, watchId: string, kind: string, status: string, held = false) =>
      db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at, turn_runner, held_by, held_by_paths, exchange_head) VALUES (${id}, ${watchId}, NULL, ${kind}, '', ${status}, ${AT}, ${AT}, ${AT}, ${held ? "runner-1" : null}, ${held ? '["WT-9"]' : "[]"}::jsonb, ${held ? '[{"issue":"WT-9","paths":["a.ts"]}]' : "[]"}::jsonb, ${held ? "abc" : null})`,
      );
    const ask = (id: string, watchId: string, runId: string, status = "open") =>
      db.execute(sql`INSERT INTO asks (id, watch_id, run_id, title, body, status, created_at) VALUES (${id}, ${watchId}, ${runId}, 'T', 'B', ${status}, ${AT})`);
    const wakeup = (id: string, runId: string, reason: string, refId = runId) =>
      db.execute(sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at) VALUES (${id}, ${runId}, ${reason}, ${refId}, ${AT})`);
    // An open turn 1 and an open exchange 1 of the run, with a part that runs since AT.
    const openTurn = async (runId: string, watchId: string) => {
      await db.execute(sql`INSERT INTO run_turns (run_id, n, queued_at, started_at) VALUES (${runId}, 1, ${AT}, ${AT})`);
      await db.execute(
        sql`INSERT INTO exchanges (id, run_id, watch_id, n, input, input_text, activity_seq, message_seq, question_seq, duration_ms, part_started_at, started_at) VALUES (${`x-${runId}`}, ${runId}, ${watchId}, 1, 'start', '', 0, 0, 0, 1000, ${AT}, ${AT})`,
      );
    };
    const act = (id: string, runId: string, kind: string, tool: string | null, status: string | null, summary: string) =>
      db.execute(
        sql`INSERT INTO activity (id, run_id, kind, tool, status, summary, at, created_at) VALUES (${id}, ${runId}, ${kind}, ${tool}, ${status}, ${summary}, ${AT}, ${AT})`,
      );
    const message = (id: string, watchId: string, author: string, runId: string | null, text: string) =>
      db.execute(sql`INSERT INTO messages (id, watch_id, author, run_id, text, created_at) VALUES (${id}, ${watchId}, ${author}, ${runId}, ${text}, ${AT})`);

    // A queued check run, a waiting check run, a running check run with a pending wakeup, an open turn and an open
    // exchange, a done check run on a done watch with an open ask, a dev watch with an open ask, an open test watch with
    // a done run with a pending answer and a running run with an open turn, an open exchange and a Fix here message that
    // waits, an open test watch with an interrupted run, an open test watch with a running run and a Fix here message
    // that the agent already got (its chat-reply wakeup has an ack with delivered true), and a done test watch.
    await watch("wq");
    await run("rq", "wq", "check", "queued");
    await watch("ww");
    await run("rw", "ww", "check", "waiting");
    await watch("wr");
    await run("rr", "wr", "check", "running", true);
    await openTurn("rr", "wr");
    await act("t1", "rr", "tool", "Edit", "ok", "a.ts");
    await act("t2", "rr", "tool", "Bash", "error", "git push");
    await act("t3", "rr", "subagent-start", null, null, "");
    await message("m-reply", "wr", "agent", "rr", "Done.");
    await wakeup("k1", "rr", "chat-reply");
    await ask("a-run", "wr", "rr");
    await watch("wd", { done: true });
    await run("rd", "wd", "check", "done");
    await ask("a-done", "wd", "rd");
    await ask("a-closed", "wd", "rd", "done");
    await watch("wdev", { issue: "WT-1" });
    await run("rdev", "wdev", "dev", "running");
    await ask("a-dev", "wdev", "rdev");
    await watch("wt", { issue: "WT-2", testPr: true, prUrl: "https://github.com/o/r/pull/7" });
    await run("rt1", "wt", "handoff", "failed");
    await wakeup("k3", "rt1", "question-answered");
    await run("rt2", "wt", "dev", "running");
    await wakeup("k2", "rt2", "chat-reply");
    await openTurn("rt2", "wt");
    await message("m-fix", "wt", "user", null, "Fix here");
    await wakeup("k4", "rt2", "chat-reply", "m-fix");
    await db.execute(
      sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, fix_message_id, decided_by, created_at) VALUES ('x1', 'wt', 'rt1', 'T', 'B', 'WT', 'fixing', 'm-fix', 'user', ${AT})`,
    );
    await watch("wt2", { issue: "WT-4", testPr: true });
    await run("rt3", "wt2", "dev", "interrupted", true);
    await watch("wt3", { issue: "WT-5", testPr: true });
    await run("rt4", "wt3", "dev", "running");
    await message("m-fix2", "wt3", "user", null, "Fix here");
    await db.execute(sql`INSERT INTO wakeups (id, run_id, reason, ref_id, created_at, acked_at, delivered) VALUES ('k5', 'rt4', 'chat-reply', 'm-fix2', ${AT}, ${AT}, true)`);
    await db.execute(
      sql`INSERT INTO extractions (id, watch_id, run_id, title, body, team, status, fix_message_id, decided_by, created_at) VALUES ('x2', 'wt3', 'rt4', 'T', 'B', 'WT', 'fixing', 'm-fix2', 'user', ${AT})`,
    );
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

    const runs = (await db.execute(
      sql`SELECT id, status, error, stopped_by, stopped_at, turn_runner, held_by, held_by_paths, exchange_head FROM runs ORDER BY id`,
    )) as Rows<{
      id: string;
      status: string;
      error: string | null;
      stopped_by: string | null;
      stopped_at: string | null;
      turn_runner: string | null;
      held_by: string[];
      held_by_paths: unknown[];
      exchange_head: string | null;
    }>;
    const of = (id: string) => runs.rows.find((r) => r.id === id)!;
    for (const id of ["rq", "rr", "rt2", "rt3", "rt4", "rw"]) expect(of(id), id).toMatchObject({ status: "failed", error: ERROR, stopped_by: "watchtower", stopped_at: expect.anything() });
    expect(of("rd")).toMatchObject({ status: "done", error: null, stopped_by: null });
    expect(of("rdev")).toMatchObject({ status: "running", stopped_by: null });
    expect(of("rt1")).toMatchObject({ status: "failed", error: null, stopped_by: null });
    // As stopRun: held_by and held_by_paths become empty, an interrupted run loses its turn_runner, a running run keeps
    // it for the commits of its turn, and the close of the exchange clears exchange_head.
    expect(of("rr")).toMatchObject({ turn_runner: "runner-1", held_by: [], held_by_paths: [], exchange_head: null });
    expect(of("rt3")).toMatchObject({ turn_runner: null, held_by: [], held_by_paths: [], exchange_head: "abc" });

    const turns = (await db.execute(sql`SELECT run_id, ended_at, end_status FROM run_turns ORDER BY run_id`)) as Rows<{
      run_id: string;
      ended_at: string | null;
      end_status: string | null;
    }>;
    expect(turns.rows.map((t) => [t.run_id, t.ended_at !== null, t.end_status])).toEqual([
      ["rr", true, "failed"],
      ["rt2", true, "failed"],
    ]);
    const exchanges = (await db.execute(sql`SELECT run_id, reply_text, facts, "end", ended_at, duration_ms, part_started_at FROM exchanges ORDER BY run_id`)) as Rows<{
      run_id: string;
      reply_text: string | null;
      facts: Record<string, unknown> | null;
      end: string | null;
      ended_at: string | null;
      duration_ms: string | number;
      part_started_at: string | null;
    }>;
    expect(exchanges.rows.map((x) => [x.run_id, x.end, x.ended_at !== null, x.part_started_at, Number(x.duration_ms) > 1000])).toEqual([
      ["rr", "failed", true, null, true],
      ["rt2", "failed", true, null, true],
    ]);
    expect(exchanges.rows[0]!.reply_text).toBe("Done.");
    expect(exchanges.rows[0]!.facts).toEqual({
      toolCalls: 2,
      toolErrors: 1,
      denied: 0,
      filesEdited: ["a.ts"],
      subagents: 1,
      durationMs: Number(exchanges.rows[0]!.duration_ms),
      trail: ["Edit a.ts", "Bash ✗ git push"],
      commits: null,
      partial: false,
    });
    // The exchange ends at the stop time of its run: steps 2 and 3 run in the same transaction.
    const same = (await db.execute(sql`SELECT e.ended_at = r.stopped_at AS same FROM exchanges e JOIN runs r ON r.id = e.run_id WHERE e.run_id = 'rr'`)) as Rows<{
      same: boolean;
    }>;
    expect(same.rows).toEqual([{ same: true }]);
    expect(exchanges.rows[1]!).toMatchObject({ reply_text: "", facts: { toolCalls: 0, filesEdited: [], trail: [], commits: null } });

    const fix = (await db.execute(
      sql`SELECT x.id, x.status, x.decided_by, m.withdrawn_at FROM extractions x JOIN messages m ON m.id = x.fix_message_id ORDER BY x.id`,
    )) as Rows<{ id: string; status: string; decided_by: string | null; withdrawn_at: string | null }>;
    // x2: the agent already got its Fix here message, so the extraction stays fixing and the message is not withdrawn.
    expect(fix.rows.map((r) => [r.id, r.status, r.decided_by, r.withdrawn_at !== null])).toEqual([
      ["x1", "unfiled", null, true],
      ["x2", "fixing", "user", false],
    ]);

    const wakeups = (await db.execute(sql`SELECT id, run_id, reason, acked_at, delivered FROM wakeups ORDER BY run_id, reason`)) as Rows<{
      id: string;
      run_id: string;
      reason: string;
      acked_at: string | null;
      delivered: boolean;
    }>;
    const pending = wakeups.rows.filter((w) => w.acked_at === null).map((w) => [w.run_id, w.reason]);
    expect(pending).toEqual([["rq", "run-stopped"], ["rr", "run-stopped"], ["rt2", "run-stopped"], ["rt3", "run-stopped"], ["rt4", "run-stopped"], ["rw", "run-stopped"]]);
    // k3: a wakeup of a run of the test watch that is not active.
    expect(wakeups.rows.filter((w) => ["k1", "k2", "k3", "k4", "k5"].includes(w.id)).map((w) => [w.id, w.acked_at !== null, w.delivered]).sort()).toEqual([
      ["k1", true, false],
      ["k2", true, false],
      ["k3", true, false],
      ["k4", true, false],
      ["k5", true, true],
    ]);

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
      ["wt2", true, "watchtower"],
      ["wt3", true, "watchtower"],
      ["wtd", true, "user"],
      ["ww", true, "watchtower"],
    ]);
    expect(watches.rows.every((w) => w.done_via === null)).toBe(true);

    expect(lines.filter((l) => l.startsWith("migration: ask ")).length).toBe(2);
    expect(lines.filter((l) => l.startsWith("migration: release check run")).length).toBe(3);
    expect(lines.filter((l) => /with a test PR becomes done/.test(l))).toEqual([
      "migration: watch wt of WT-2 with a test PR becomes done: the runner does not merge its PR https://github.com/o/r/pull/7. Close the PR of the branch watchtower/release-checks by hand.",
      "migration: watch wt2 of WT-4 with a test PR becomes done: the runner does not merge its PR. Close the PR of the branch watchtower/release-checks by hand.",
      "migration: watch wt3 of WT-5 with a test PR becomes done: the runner does not merge its PR. Close the PR of the branch watchtower/release-checks by hand.",
    ]);

    const gone = (await db.execute(sql`SELECT to_regclass('public.checks') AS t, (SELECT count(*) FROM information_schema.columns WHERE table_name = 'watches' AND column_name = 'test_pr') AS c`)) as Rows<{
      t: string | null;
      c: string | number;
    }>;
    expect(gone.rows[0]!.t).toBeNull();
    expect(Number(gone.rows[0]!.c)).toBe(0);
  });
});
