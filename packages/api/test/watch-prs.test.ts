import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { watchPrFields, watchPrs } from "../src/db/schema.ts";
import { agentRun, setup } from "./helpers.ts";

describe("the PR log of a watch", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const other = "https://github.com/buzdyk/watchtower/pull/10";
  const openedAt = "2026-10-28T08:00:00.000Z";
  const mergedAt = "2026-10-28T09:00:00.000Z";
  const closedAt = "2026-10-28T10:00:00.000Z";

  async function withPr() {
    const t = await setup();
    const run = await agentRun(t.client, "WT-1");
    const watch = await t.client.watches.setPr(run.watchId!, { prUrl: pr, openedAt });
    const log = () => t.db.select(watchPrFields).from(watchPrs).where(eq(watchPrs.watchId, watch.id)).orderBy(asc(watchPrs.seq));
    return { ...t, watch, run, log };
  }

  it("gives a new PR of the watch a new row with openedAt = prOpenedAt", async () => {
    const { client, watch, log } = await withPr();
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt: null }]);
    const next = await client.watches.setPr(watch.id, { prUrl: other });
    expect(await log()).toEqual([
      { url: pr, openedAt, mergedAt: null, closedAt: null },
      { url: other, openedAt: next.prOpenedAt, mergedAt: null, closedAt: null },
    ]);
  });

  it("gives the same PR again no new row, and moves the row of a new URL of the same PR", async () => {
    const { client, watch, log } = await withPr();
    await client.watches.setPr(watch.id, { prUrl: pr, openedAt: closedAt });
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt: null }]);
    const renamed = "https://github.com/buzdyk/tower/pull/9";
    await client.watches.setPr(watch.id, { prUrl: renamed });
    expect(await log()).toEqual([{ url: renamed, openedAt, mergedAt: null, closedAt: null }]);
    await client.watches.setPr(watch.id, { prUrl: other });
    await client.watches.setPr(watch.id, { prUrl: renamed });
    expect((await log()).map((r) => r.url)).toEqual([renamed, other]);
  });

  it("moves only the row of the previous URL: a PR of another repo with the same number gets its own row", async () => {
    const { client, watch, run, log } = await withPr();
    await client.watches.merged(watch.id, { prUrl: pr, mergedAt });
    await client.watches.setPr(watch.id, { prUrl: other });
    const elsewhere = "https://github.com/buzdyk/tower/pull/9";
    const next = await client.watches.setPr(watch.id, { prUrl: elsewhere });
    expect(await log()).toEqual([
      { url: pr, openedAt, mergedAt, closedAt: null },
      { url: other, openedAt: expect.any(String), mergedAt: null, closedAt: null },
      { url: elsewhere, openedAt: next.prOpenedAt, mergedAt: null, closedAt: null },
    ]);
    expect(next.prOpenedAt).not.toBe(openedAt);
    const later = "2026-10-28T11:00:00.000Z";
    await client.runs.update(run.id, { status: "done" });
    await client.watches.merged(watch.id, { prUrl: elsewhere, mergedAt: later });
    expect((await log()).map((r) => [r.url, r.mergedAt])).toEqual([
      [pr, mergedAt],
      [other, null],
      [elsewhere, later],
    ]);
  });

  it("writes no row when expectedPrUrl does not hold", async () => {
    const { client, watch, log } = await withPr();
    await client.watches.setPr(watch.id, { prUrl: other, expectedPrUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    expect((await log()).map((r) => r.url)).toEqual([pr]);
  });

  it("writes no row when a null expectedPrUrl does not hold, and a row when it holds", async () => {
    const { client, db, watch, log } = await withPr();
    await client.watches.setPr(watch.id, { prUrl: other, expectedPrUrl: null });
    expect((await log()).map((r) => r.url)).toEqual([pr]);
    const { watch: empty } = await client.watches.create({ issue: "WT-2" });
    const set = await client.watches.setPr(empty.id, { prUrl: other, openedAt, expectedPrUrl: null });
    expect(await db.select(watchPrFields).from(watchPrs).where(eq(watchPrs.watchId, empty.id))).toEqual([{ url: other, openedAt: set.prOpenedAt, mergedAt: null, closedAt: null }]);
  });

  it("gives the row of the PR the mergedAt that the api stores, and keeps the first one", async () => {
    const { client, watch, log } = await withPr();
    // The run is still running, so the watch stays open: the api stores only prMergedAt.
    const { blocked } = await client.watches.merged(watch.id, { prUrl: pr, mergedAt });
    expect(blocked).not.toBeNull();
    await client.watches.merged(watch.id, { prUrl: pr, mergedAt: closedAt });
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt, closedAt: null }]);
  });

  it("gives the row mergedAt when the merge marks the watch done", async () => {
    const { client, watch, run, log } = await withPr();
    await client.runs.update(run.id, { status: "done" });
    const { watch: done } = await client.watches.merged(watch.id, { prUrl: pr, mergedAt });
    expect(done.mergeDoneAt).not.toBeNull();
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt, closedAt: null }]);
  });

  it("writes no mergedAt for a merge of a PR that is not the PR of the watch", async () => {
    const { client, watch, log } = await withPr();
    await client.watches.merged(watch.id, { prUrl: other, mergedAt });
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt: null }]);
  });

  it("sets closedAt once on a close", async () => {
    const { client, watch, log } = await withPr();
    expect(await client.watches.prState(watch.id, { prUrl: pr, state: "closed", at: closedAt })).toEqual({
      url: pr,
      openedAt,
      mergedAt: null,
      closedAt,
    });
    const later = "2026-10-28T11:00:00.000Z";
    expect((await client.watches.prState(watch.id, { prUrl: pr, state: "closed", at: later })).closedAt).toBe(closedAt);
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt }]);
  });

  it("sets closedAt back to null when the PR opens again", async () => {
    const { client, watch, log } = await withPr();
    await client.watches.prState(watch.id, { prUrl: pr, state: "closed", at: closedAt });
    expect((await client.watches.prState(watch.id, { prUrl: pr, state: "open", at: mergedAt })).closedAt).toBeNull();
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt: null }]);
    // An open PR that opens again stays as it is.
    expect((await client.watches.prState(watch.id, { prUrl: pr, state: "open", at: mergedAt })).closedAt).toBeNull();
  });

  it("returns 404 and writes nothing for a URL that is not a row of the watch, or an unknown watch", async () => {
    const { call, watch, log } = await withPr();
    expect(await call("POST", `/watches/${watch.id}/pr-state`, { prUrl: other, state: "closed", at: closedAt })).toMatchObject({
      status: 404,
      body: { error: "PR of the watch not found" },
    });
    expect((await call("POST", "/watches/nope/pr-state", { prUrl: pr, state: "closed", at: closedAt })).status).toBe(404);
    expect(await log()).toEqual([{ url: pr, openedAt, mergedAt: null, closedAt: null }]);
  });

  it("returns 400 for a body that is not a state of a PR", async () => {
    const { call, watch } = await withPr();
    for (const body of [{}, { prUrl: pr, state: "merged", at: closedAt }, { prUrl: pr, state: "closed", at: "now" }, { prUrl: "x", state: "open", at: closedAt }]) {
      expect((await call("POST", `/watches/${watch.id}/pr-state`, body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});
