import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { isoFromDriver } from "../src/db/schema.ts";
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
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(watch.createdAt).toMatch(ISO);
    expect((await client.runs.get(run.id)).createdAt).toMatch(ISO);

    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-01T05:43:33.430Z" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: { key: "NS-9", status: "Done", closedAt: "2026-10-02T00:00:00.000Z" } }], { team: "WT" });
    const issue = await client.issues.get("WT-1");
    expect(issue.updatedAt).toBe("2026-10-01T05:43:33.430Z");
    // The blockers come from a jsonb select.
    expect(issue.blockers).toEqual([{ key: "NS-9", title: null, status: "Done", closedAt: "2026-10-02T00:00:00.000Z" }]);
    // The cursor comes from a max().
    expect(await client.issues.cursor({ team: "WT" })).toEqual({ at: "2026-10-01T05:43:33.430Z", keys: ["WT-1"], noSpans: ["WT-1"], project: null, rescoping: false, linearTeam: null });
  });

  it("come back as the same ISO string for a year before 100, in a session that is not in UTC", async () => {
    const { client } = await store();
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "0050-06-01T00:00:00.000Z" })]);
    await client.issues.setBlockers([{ issue: "WT-1", blocker: { key: "NS-9", status: "Done", closedAt: "0050-06-02T00:00:00.000Z" } }], { team: "WT" });
    const issue = await client.issues.get("WT-1");
    expect(issue.updatedAt).toBe("0050-06-01T00:00:00.000Z");
    expect(issue.blockers[0]!.closedAt).toBe("0050-06-02T00:00:00.000Z");
  });

  it("read the text form of Postgres, with an offset in hours, minutes or seconds", () => {
    expect(isoFromDriver("2026-10-27 05:43:33.43+00")).toBe("2026-10-27T05:43:33.430Z");
    expect(isoFromDriver("2026-10-27 11:13:33.123456+05:30")).toBe("2026-10-27T05:43:33.123Z");
    expect(isoFromDriver("2026-10-26 23:43:33-06")).toBe("2026-10-27T05:43:33.000Z");
    expect(isoFromDriver("1900-01-01 05:21:10+05:21:10")).toBe("1900-01-01T00:00:00.000Z");
    expect(isoFromDriver("0050-06-01 00:00:00+00")).toBe("0050-06-01T00:00:00.000Z");
    expect(isoFromDriver("0001-01-01 00:00:00+00 BC")).toBe(new Date("0000-01-01T00:00:00.000Z").toISOString());
    expect(isoFromDriver(new Date("2026-10-27T05:43:33.430Z"))).toBe("2026-10-27T05:43:33.430Z");
    expect(isoFromDriver("2026-10-27T05:43:33.430Z")).toBe("2026-10-27T05:43:33.430Z");
    // openDb sets DateStyle ISO. A different DateStyle can put the day first, so a different form is an error.
    expect(() => isoFromDriver("27/10/2026 05:43:33.43 UTC")).toThrow(/not DateStyle ISO: "27\/10\/2026/);
  });

  it("are times to Postgres: a column refuses a value that is not a time", async () => {
    const { db } = await store();
    await expect(db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w1', 'WT-1', 'soon')`)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/invalid input syntax for type timestamp with time zone/) },
    });
  });
});
