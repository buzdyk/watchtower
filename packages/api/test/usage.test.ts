import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type Client, type CreateUsage, type ModelUsage, UsagePr, UsageTotals } from "@watchtower/contract";
import { runUsage } from "../src/db/schema.ts";
import { agentRun, setup, syncTodo } from "./helpers.ts";

const at = "2026-11-14T10:00:00.000Z";
const pr = "https://github.com/buzdyk/watchtower/pull/7";

const model = (over: Partial<ModelUsage> = {}): ModelUsage => ({
  inputTokens: 10,
  outputTokens: 20,
  cacheReadInputTokens: 300,
  cacheCreationInputTokens: 40,
  costUsd: 0.5,
  costBasis: "list",
  ...over,
});

const usage = (over: Partial<CreateUsage> = {}): CreateUsage => ({
  key: randomUUID(),
  source: "turn",
  models: { "claude-opus-5-5": model() },
  at,
  ...over,
});

// The totals of n queries, each with one model() row.
const totals = (n: number) => ({
  inputTokens: 10 * n,
  outputTokens: 20 * n,
  cacheReadTokens: 300 * n,
  cacheCreationTokens: 40 * n,
  costUsd: 0.5 * n,
  queries: n,
});

// The watch with a done scoping run and a running implementation run, and the PR of the watch.
async function twoRuns(client: Client) {
  await syncTodo(client);
  const scoping = await agentRun(client, "WT-1");
  await client.runs.update(scoping.id, { status: "done" });
  const watchId = scoping.watchId!;
  const dev = await client.watches.startRun(watchId, { kind: "implementation" });
  await client.runs.update(dev.id, { status: "running" });
  return { watchId, scoping, dev };
}

describe("POST /runs/:id/usage", () => {
  it("gives 201 for a new key, with one row for each model, and the totals of the run", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const input = usage({
      models: { "claude-opus-5-5": model(), "claude-haiku-5-5": model({ inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUsd: 0.25, costBasis: "managed" }) },
    });
    const { status, body } = await call("POST", `/runs/${run.id}/usage`, input);
    expect(status).toBe(201);
    const expected = { inputTokens: 11, outputTokens: 22, cacheReadTokens: 303, cacheCreationTokens: 44, costUsd: 0.75, queries: 1 };
    expect(body).toEqual(expected);
    expect(UsageTotals.parse(body)).toEqual(body);
    const rows = await db.select().from(runUsage);
    expect(rows.map((r) => [r.runId, r.key, r.model, r.source, r.costBasis, r.at]).sort()).toEqual([
      [run.id, input.key, "claude-haiku-5-5", "turn", "managed", at],
      [run.id, input.key, "claude-opus-5-5", "turn", "list", at],
    ]);
    expect((await client.runs.get(run.id)).usage).toEqual(expected);
  });

  it("adds up the queries of the run, one query for each key", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.runs.addUsage(run.id, usage());
    await client.runs.addUsage(run.id, usage({ source: "search" }));
    expect(await client.runs.addUsage(run.id, usage({ source: "ops" }))).toEqual(totals(3));
    expect((await client.runs.get(run.id)).usage).toEqual(totals(3));
  });

  it("gives 200 for the same run and key again, adds no row, and keeps the totals", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const input = usage();
    expect((await call("POST", `/runs/${run.id}/usage`, input)).status).toBe(201);
    const again = await call("POST", `/runs/${run.id}/usage`, { ...input, models: { "claude-opus-5-5": model({ inputTokens: 999 }), other: model() } });
    expect(again).toEqual({ status: 200, body: totals(1) });
    expect(await db.select().from(runUsage)).toHaveLength(1);
    expect((await client.runs.get(run.id)).usage).toEqual(totals(1));
  });

  it("takes the same key on another run as a new query", async () => {
    const { call, client } = await setup();
    const a = await agentRun(client, "WT-1");
    const b = await agentRun(client, "WT-2");
    const input = usage();
    expect((await call("POST", `/runs/${a.id}/usage`, input)).status).toBe(201);
    expect((await call("POST", `/runs/${b.id}/usage`, input)).status).toBe(201);
  });

  it("gives 404 for an unknown run", async () => {
    const { call, db } = await setup();
    const { status, body } = await call("POST", "/runs/nope/usage", usage());
    expect(status).toBe(404);
    expect(body.error).toMatch(/run/);
    expect(await db.select().from(runUsage)).toEqual([]);
  });

  it("gives 201 for a run in each status: queued, waiting, done, failed, and stopped by the user", async () => {
    const { call, client } = await setup();
    const queued = (await client.watches.create({ issue: "WT-1" })).run;
    const waiting = await agentRun(client, "WT-2");
    await client.runs.update(waiting.id, { status: "waiting" });
    const done = await agentRun(client, "WT-3");
    await client.runs.update(done.id, { status: "done" });
    const failed = await agentRun(client, "WT-4");
    await client.runs.update(failed.id, { status: "failed", error: "boom" });
    const stopped = await agentRun(client, "WT-5");
    await client.runs.stop(stopped.id);
    for (const run of [queued, waiting, done, failed, stopped]) {
      expect((await call("POST", `/runs/${run.id}/usage`, usage())).status).toBe(201);
      expect((await client.runs.get(run.id)).usage).toEqual(totals(1));
    }
  });

  it("gives 400 for a body with no model, a negative number, a fraction of a token or an unknown cost basis", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const bad = [
      usage({ models: {} }),
      usage({ models: { m: model({ inputTokens: -1 }) } }),
      usage({ models: { m: model({ outputTokens: -1 }) } }),
      usage({ models: { m: model({ cacheReadInputTokens: -1 }) } }),
      usage({ models: { m: model({ cacheCreationInputTokens: -1 }) } }),
      usage({ models: { m: model({ costUsd: -0.01 }) } }),
      usage({ models: { m: model({ inputTokens: 1.5 }) } }),
      { ...usage(), models: { m: { ...model(), costBasis: "free" } } },
      { ...usage(), source: "chat" },
      { ...usage(), key: "" },
    ];
    for (const body of bad) expect((await call("POST", `/runs/${run.id}/usage`, body)).status).toBe(400);
    expect(await db.select().from(runUsage)).toEqual([]);
  });
});

describe("the totals of the reads", () => {
  it("gives usage null on a run with no row, in each read of the run", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    expect(run.usage).toBeNull();
    expect((await client.runs.get(run.id)).usage).toBeNull();
    expect((await client.runs.list()).map((r) => r.usage)).toEqual([null]);
    expect((await client.watches.get(run.watchId!)).runs.map((r) => r.usage)).toEqual([null]);
  });

  it("gives usage null on a watch whose runs have no row", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    expect((await client.watches.get(run.watchId!)).usage).toBeNull();
  });

  it("gives each run its own totals in the lists, and the watch the totals of all its runs", async () => {
    const { client } = await setup();
    const { watchId, scoping, dev } = await twoRuns(client);
    await client.runs.addUsage(scoping.id, usage());
    await client.runs.addUsage(dev.id, usage());
    await client.runs.addUsage(dev.id, usage());
    // A run of another watch does not count.
    const other = await agentRun(client, "WT-2");
    await client.runs.addUsage(other.id, usage());

    const watch = await client.watches.get(watchId);
    expect(watch.usage).toEqual(totals(3));
    expect(watch.runs.map((r) => [r.id, r.usage])).toEqual([
      [scoping.id, totals(1)],
      [dev.id, totals(2)],
    ]);
    const listed = new Map((await client.runs.list()).map((r) => [r.id, r.usage]));
    expect(listed).toEqual(new Map([[scoping.id, totals(1)], [dev.id, totals(2)], [other.id, totals(1)]]));
  });

  it("gives a chat run its totals in the chat", async () => {
    const { client } = await setup();
    const run = await agentRun(client, null);
    await client.runs.addUsage(run.id, usage());
    expect((await client.chats.get(run.chatId!)).runs.map((r) => r.usage)).toEqual([totals(1)]);
  });
});

describe("GET /usage/prs", () => {
  it("gives one row for a watch with prMergedAt, with the totals of all the runs of the watch", async () => {
    const { call, client } = await setup();
    const { watchId, scoping, dev } = await twoRuns(client);
    await client.runs.addUsage(scoping.id, usage());
    await client.runs.addUsage(dev.id, usage());
    await client.watches.setPr(watchId, { prUrl: pr });
    await client.watches.merged(watchId, { prUrl: pr, mergedAt: at });
    const { status, body } = await call("GET", "/usage/prs");
    expect(status).toBe(200);
    expect(body).toEqual([{ watchId, issue: "WT-1", prUrl: pr, mergedAt: at, usage: totals(2) }]);
    expect(body.map((row: unknown) => UsagePr.parse(row))).toEqual(body);
    expect(await client.usage.prs()).toEqual(body);
  });

  it("gives zeros for a merged watch with no row, leaves out a watch with no merged PR, and puts the newest merge first", async () => {
    const { client } = await setup();
    const older = await agentRun(client, "WT-1");
    const newer = await agentRun(client, "WT-2");
    const open = await agentRun(client, "WT-3");
    await client.runs.addUsage(older.id, usage());
    await client.runs.addUsage(open.id, usage());
    for (const [run, n] of [[older, 1], [newer, 2], [open, 3]] as const) {
      await client.watches.setPr(run.watchId!, { prUrl: `https://github.com/buzdyk/watchtower/pull/${n}` });
    }
    await client.watches.merged(older.watchId!, { prUrl: "https://github.com/buzdyk/watchtower/pull/1", mergedAt: "2026-11-13T10:00:00.000Z" });
    await client.watches.merged(newer.watchId!, { prUrl: "https://github.com/buzdyk/watchtower/pull/2", mergedAt: "2026-11-14T10:00:00.000Z" });

    expect(await client.usage.prs()).toEqual([
      { watchId: newer.watchId, issue: "WT-2", prUrl: "https://github.com/buzdyk/watchtower/pull/2", mergedAt: "2026-11-14T10:00:00.000Z", usage: totals(0) },
      { watchId: older.watchId, issue: "WT-1", prUrl: "https://github.com/buzdyk/watchtower/pull/1", mergedAt: "2026-11-13T10:00:00.000Z", usage: totals(1) },
    ]);
  });

  it("gives an empty list with no merged PR", async () => {
    const { client } = await setup();
    await agentRun(client);
    expect(await client.usage.prs()).toEqual([]);
  });
});
