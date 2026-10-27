import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Api, api, type Store } from "../src/db/index.ts";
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
  it("gives 409 for a unique violation of an index that backs a check, in the cause of the error", () => {
    const pgError = Object.assign(new Error("duplicate key"), { code: "23505", constraint: "runs_active_watch_unique" });
    const wrapped = new Error("Failed query", { cause: pgError });
    expect(uniqueConflict(wrapped)).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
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
