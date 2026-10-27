import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { issueInput, setup } from "./helpers.ts";

// The form of toISOString().
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

// The timestamp columns are timestamptz. The routes send and get the ISO strings of toISOString().
describe("timestamps", () => {
  // A store in a session that is not in UTC: the Postgres text form of a time would have +05:30.
  async function store() {
    const s = await setup();
    await s.db.execute(sql`SET timezone = 'Asia/Kolkata'`);
    return s;
  }

  it("come back from a route as ISO strings, also from a raw select, in a session that is not in UTC", async () => {
    const { client } = await store();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    expect(watch.createdAt).toMatch(ISO);
    expect((await client.runs.get(run.id)).createdAt).toMatch(ISO);

    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-01T05:43:33.430Z" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: { key: "NS-9", status: "Done", closedAt: "2026-10-02T00:00:00.000Z" } }]);
    const issue = await client.issues.get("WT-1");
    expect(issue.updatedAt).toBe("2026-10-01T05:43:33.430Z");
    // The blockers come from a jsonb select.
    expect(issue.blockers).toEqual([{ key: "NS-9", title: null, status: "Done", closedAt: "2026-10-02T00:00:00.000Z" }]);
    // The cursor comes from a max().
    expect(await client.issues.cursor()).toEqual({ at: "2026-10-01T05:43:33.430Z", keys: ["WT-1"] });
  });

  it("are times to Postgres: a column refuses a value that is not a time", async () => {
    const { db } = await store();
    await expect(db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', 'soon')`)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/invalid input syntax for type timestamp with time zone/) },
    });
  });
});
