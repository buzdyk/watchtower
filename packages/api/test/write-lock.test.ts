import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Api, api, type Db, type Store } from "../src/db/index.ts";
import { uniqueConflict } from "../src/http.ts";
import { agentRun, freshDb, questionInput, setup } from "./helpers.ts";

// A route gets an Api: it reads, and writes only through write. The expect-error lines fail the typecheck
// when Api gets a write method.
function writesOutsideWrite(db: Api) {
  // @ts-expect-error a route inserts only in write
  void db.insert;
  // @ts-expect-error a route updates only in write
  void db.update;
  // @ts-expect-error a route deletes only in write
  void db.delete;
  // @ts-expect-error a route runs SQL only in write
  void db.execute;
  // @ts-expect-error a route opens a transaction only through write
  void db.transaction;
}

describe("the write lock", () => {
  it("gives the routes the reads and write, and no other method", async () => {
    expect(writesOutsideWrite).toBeTypeOf("function");
    expect(Object.keys(api(await freshDb())).sort()).toEqual(["$count", "select", "selectDistinct", "selectDistinctOn", "write"]);
  });

  it("holds the advisory lock in the transaction of write, and not after it", async () => {
    const db = await freshDb();
    const advisory = sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`;
    const count = async (store: Store) =>
      ((await store.execute(advisory)) as unknown as { rows: { n: number }[] }).rows[0]!.n;
    expect(await api(db).write((tx) => count(tx))).toBe(1);
    expect(await count(db)).toBe(0);
  });

  it("rolls the write back when fn throws", async () => {
    const { db, client } = await setup();
    const run = await agentRun(client);
    const failed = api(db).write(async (tx) => {
      await tx.execute(sql`UPDATE runs SET error = 'Kept?' WHERE id = ${run.id}`);
      throw new Error("It broke.");
    });
    await expect(failed).rejects.toThrow("It broke.");
    expect((await client.runs.get(run.id)).error).toBeNull();
  });
});

describe("uniqueConflict", () => {
  // A write that skips the check of the routes: it inserts a queued run with SQL. drizzle puts the error of
  // the driver in the cause.
  async function insertQueuedRun(db: Db, watchId: string, issue: string | null): Promise<unknown> {
    const err = await api(db)
      .write((tx) =>
        tx.execute(
          sql`INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at)
            VALUES ('second', ${watchId}, ${issue}, 'scoping', '', 'queued', now()::text, now()::text)`,
        ),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    return err;
  }

  it("gives 409 for a second active run in a watch, from runs_active_watch_unique", async () => {
    const { db, client } = await setup();
    const run = await agentRun(client, null);
    expect(uniqueConflict(await insertQueuedRun(db, run.watchId, null))).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
    });
  });

  it("gives 409 for a second active run of an issue, from runs_active_issue_unique", async () => {
    const { db, client } = await setup();
    await agentRun(client, "WT-1");
    // A watch without an issue and without an active run: only the index of the issue breaks.
    const idle = await agentRun(client, null);
    await client.runs.update(idle.id, { status: "done" });
    expect(uniqueConflict(await insertQueuedRun(db, idle.watchId, "WT-1"))).toMatchObject({
      status: 409,
      body: { error: "the issue already has a queued, running, waiting or interrupted run" },
    });
  });

  it("gives nothing for another unique index or another error", async () => {
    const { db, client } = await setup();
    const run = await agentRun(client);
    await client.questions.create({ ...questionInput(run.id), toolCallId: "call-1" });
    // A second row with the same tool call ID breaks questions_tool_call_idx.
    const other = await db
      .execute(
        sql`INSERT INTO questions (id, run_id, issue, question, options, recommendation, context, status, tool_call_id, created_at)
          SELECT 'q2', run_id, issue, question, options, recommendation, context, status, tool_call_id, created_at FROM questions`,
      )
      .catch((e: unknown) => e);
    expect(other).toBeInstanceOf(Error);
    expect(uniqueConflict(other)).toBeUndefined();
    expect(uniqueConflict(Object.assign(new Error("x"), { code: "23503", constraint: "runs_active_issue_unique" }))).toBeUndefined();
    expect(uniqueConflict("not an error")).toBeUndefined();
  });
});
