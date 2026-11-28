import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type Client, type CreateUsage, MAX_USAGE_TOKENS, type ModelUsage, UsagePr, UsageTotals } from "@watchtower/contract";
import { runUsage } from "../src/db/schema.ts";
import { agentRun, setup, syncTodo } from "./helpers.ts";

const at = "2026-11-14T10:00:00.000Z";
// Three times in order, for the bodies of a session that must not be late.
const times = ["2026-11-14T10:00:00.000Z", "2026-11-14T10:01:00.000Z", "2026-11-14T10:02:00.000Z"];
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
  // A new session for each query, so the body is the usage of the query.
  sessionId: randomUUID(),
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

// The watch with a done scoping run and a running dev run, and the PR of the watch.
async function twoRuns(client: Client) {
  await syncTodo(client);
  const scoping = await agentRun(client, "WT-1");
  await client.runs.update(scoping.id, { status: "done" });
  const watchId = scoping.watchId!;
  const dev = await client.watches.startRun(watchId, { kind: "dev" });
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
    await client.runs.addUsage(run.id, usage({ source: "ops" }));
    expect(await client.runs.addUsage(run.id, usage({ source: "title" }))).toEqual(totals(4));
    expect((await client.runs.get(run.id)).usage).toEqual(totals(4));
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

  it("stores the difference of the totals of the same session: 10 then 25 gives 25", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    await client.runs.addUsage(run.id, usage({ sessionId, models: { m: model({ inputTokens: 10, costUsd: 1 }) } }));
    const after = await client.runs.addUsage(run.id, usage({ sessionId, models: { m: model({ inputTokens: 25, costUsd: 2.5 }) } }));
    expect([after.inputTokens, after.costUsd, after.queries]).toEqual([25, 2.5, 2]);
    // The other fields of the second body do not change, so the second row has zeros for them.
    expect([after.outputTokens, after.cacheReadTokens, after.cacheCreationTokens]).toEqual([20, 300, 40]);
    const rows = await db.select().from(runUsage);
    expect(rows.map((r) => r.inputTokens).sort((a, b) => a - b)).toEqual([10, 15]);
  });

  it("stores the body as it is after a reset of the session: 25 then 5 gives 30", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[0], models: { m: model({ inputTokens: 25 }) } }));
    // A /clear: only inputTokens is below the newest body of the session, and all the fields take the body.
    const after = await client.runs.addUsage(run.id, usage({ sessionId, at: times[1], models: { m: model({ inputTokens: 5 }) } }));
    expect(after).toEqual({ ...totals(2), inputTokens: 30 });
  });

  it("takes the difference to the newest totals of the session after a reset: 25, 5, then 8 gives 33", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    for (const [i, inputTokens] of [25, 5].entries()) {
      await client.runs.addUsage(run.id, usage({ sessionId, at: times[i], models: { m: model({ inputTokens }) } }));
    }
    const after = await client.runs.addUsage(run.id, usage({ sessionId, at: times[2], models: { m: model({ inputTokens: 8 }) } }));
    expect([after.inputTokens, after.queries]).toEqual([33, 3]);
  });

  it("stores the whole body after a reset of one model: {x:10,y:5}, {x:3}, then {x:6,y:8} gives 29", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    const body = (i: number, models: Record<string, number>) =>
      usage({ sessionId, at: times[i], models: Object.fromEntries(Object.entries(models).map(([m, inputTokens]) => [m, model({ inputTokens })])) });
    await client.runs.addUsage(run.id, body(0, { x: 10, y: 5 }));
    // The reset sets all the models back: y starts at zero again, so the next body adds 3 for x and 8 for y.
    await client.runs.addUsage(run.id, body(1, { x: 3 }));
    const after = await client.runs.addUsage(run.id, body(2, { x: 6, y: 8 }));
    expect([after.inputTokens, after.queries]).toEqual([29, 3]);
  });

  it("takes a model of the baseline that is not in the body as a reset: {x:10,y:5}, {x:12}, then {x:15,y:6} gives 36", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    const body = (i: number, models: Record<string, number>) =>
      usage({ sessionId, at: times[i], models: Object.fromEntries(Object.entries(models).map(([m, inputTokens]) => [m, model({ inputTokens })])) });
    await client.runs.addUsage(run.id, body(0, { x: 10, y: 5 }));
    // The SDK keeps each model of a session, so a body with no y is a reset: it stores x as is, and y starts at zero.
    await client.runs.addUsage(run.id, body(1, { x: 12 }));
    const after = await client.runs.addUsage(run.id, body(2, { x: 15, y: 6 }));
    expect([after.inputTokens, after.queries]).toEqual([36, 3]);
  });

  it("stores all the models of the body when one model is below its baseline: {x:10,y:5} then {x:3,y:7} gives 25", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    const body = (i: number, models: Record<string, number>) =>
      usage({ sessionId, at: times[i], models: Object.fromEntries(Object.entries(models).map(([m, inputTokens]) => [m, model({ inputTokens })])) });
    await client.runs.addUsage(run.id, body(0, { x: 10, y: 5 }));
    const after = await client.runs.addUsage(run.id, body(1, { x: 3, y: 7 }));
    expect([after.inputTokens, after.queries]).toEqual([25, 2]);
  });

  it("stores zeros for a body with the same at as the newest body and a field below it: 250 then 100 gives 250", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    await client.runs.addUsage(run.id, usage({ sessionId, models: { m: model({ inputTokens: 250 }) } }));
    const after = await client.runs.addUsage(run.id, usage({ sessionId, models: { m: model({ inputTokens: 100 }) } }));
    expect([after.inputTokens, after.queries]).toEqual([250, 2]);
    const rows = await db.select().from(runUsage);
    expect(rows.map((r) => r.inputTokens).sort((a, b) => a - b)).toEqual([0, 250]);
  });

  it("does not take a late body with the same at as the baseline: 250 at t0, 100 at t0, then 300 at t1 gives 300", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[0], models: { m: model({ inputTokens: 250 }) } }));
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[0], models: { m: model({ inputTokens: 100 }) } }));
    // The late row has the higher seq, but the next body gets the difference to the body of 250.
    const after = await client.runs.addUsage(run.id, usage({ sessionId, at: times[1], models: { m: model({ inputTokens: 300 }) } }));
    expect([after.inputTokens, after.queries]).toEqual([300, 3]);
    const rows = await db.select().from(runUsage);
    expect(rows.map((r) => [r.inputTokens, r.late]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[0, true], [50, false], [250, false]]);
  });

  it("stores zeros for a late body of the session: 250 at t2, then 100 at t1 gives 250", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    const [t1, t2, t3] = ["2026-11-14T10:00:00.000Z", "2026-11-14T10:01:00.000Z", "2026-11-14T10:02:00.000Z"];
    await client.runs.addUsage(run.id, usage({ sessionId, at: t2, models: { m: model({ inputTokens: 250 }) } }));
    const late = await call("POST", `/runs/${run.id}/usage`, usage({ sessionId, at: t1, models: { m: model({ inputTokens: 100 }) } }));
    expect(late.status).toBe(201);
    expect([late.body.inputTokens, late.body.queries]).toEqual([250, 2]);
    const row = (await db.select().from(runUsage)).find((r) => r.at === t1)!;
    expect([row.inputTokens, row.sessionInputTokens]).toEqual([0, 100]);
    // The late row is not the newest: the next body gets the difference to the body at t2.
    const after = await client.runs.addUsage(run.id, usage({ sessionId, at: t3, models: { m: model({ inputTokens: 300 }) } }));
    expect([after.inputTokens, after.queries]).toEqual([300, 3]);
  });

  it("adds up the totals of two sessions of the run, and the models of a session one by one", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const [a, b] = [randomUUID(), randomUUID()];
    await client.runs.addUsage(run.id, usage({ sessionId: a, models: { m: model({ inputTokens: 10 }) } }));
    await client.runs.addUsage(run.id, usage({ sessionId: b, models: { m: model({ inputTokens: 7 }) } }));
    // Session a: m goes on to 12, and n is new in the session.
    await client.runs.addUsage(run.id, usage({ sessionId: a, models: { m: model({ inputTokens: 12 }), n: model({ inputTokens: 3 }) } }));
    const after = await client.runs.addUsage(run.id, usage({ sessionId: b, models: { m: model({ inputTokens: 9 }) } }));
    expect(after.inputTokens).toBe(12 + 9 + 3);
    expect(after.queries).toBe(4);
  });

  it("gives 200 for a retry of a key of a session, and keeps the totals", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    await client.runs.addUsage(run.id, usage({ sessionId, models: { m: model({ inputTokens: 10 }) } }));
    const input = usage({ sessionId, models: { m: model({ inputTokens: 25 }) } });
    expect((await call("POST", `/runs/${run.id}/usage`, input)).status).toBe(201);
    const again = await call("POST", `/runs/${run.id}/usage`, input);
    // The second row has only the difference: 15 input tokens, and zeros for the fields that did not change.
    expect(again).toEqual({ status: 200, body: { ...totals(1), inputTokens: 25, queries: 2 } });
    expect(await db.select().from(runUsage)).toHaveLength(2);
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
    const queued = (await client.watches.create({ issue: "WT-1" }, { team: "WT" })).run;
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

  it("gives 201 for a token field of the body above MAX_USAGE_TOKENS and at most 2^53 - 1", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    for (const field of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"] as const) {
      for (const value of [MAX_USAGE_TOKENS + 1, Number.MAX_SAFE_INTEGER]) {
        expect((await call("POST", `/runs/${run.id}/usage`, usage({ models: { m: model({ [field]: value }) } }))).status).toBe(201);
      }
    }
  });

  it("stores the difference of a session above MAX_USAGE_TOKENS: cacheRead 9e9 then 1.1e10 gives a row of 2e9", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    for (const [i, cacheReadInputTokens] of [9e9, 1.1e10].entries()) {
      const input = usage({ sessionId, at: times[i], models: { m: model({ cacheReadInputTokens }) } });
      expect((await call("POST", `/runs/${run.id}/usage`, input)).status).toBe(201);
    }
    const rows = (await db.select().from(runUsage)).filter((r) => r.at === times[1]);
    expect(rows.map((r) => [r.cacheReadTokens, r.sessionCacheReadTokens])).toEqual([[2e9, 1.1e10]]);
    expect((await client.runs.get(run.id)).usage?.cacheReadTokens).toBe(1.1e10);
  });

  it("clamps each token field of a row that takes the body as is to MAX_USAGE_TOKENS, and keeps the session fields", async () => {
    const { db, client } = await setup();
    const run = await agentRun(client);
    const big = Number.MAX_SAFE_INTEGER;
    const huge = model({ inputTokens: big, outputTokens: big, cacheReadInputTokens: big, cacheCreationInputTokens: big });
    const sessionId = randomUUID();
    // The first body of the session, then a reset: inputTokens goes down.
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[0], models: { m: huge } }));
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[1], models: { m: { ...huge, inputTokens: big - 1 } } }));
    const rows = (await db.select().from(runUsage)).sort((a, b) => a.at.localeCompare(b.at));
    expect(
      rows.map((r) => [
        r.inputTokens,
        r.outputTokens,
        r.cacheReadTokens,
        r.cacheCreationTokens,
        r.sessionInputTokens,
        r.sessionOutputTokens,
        r.sessionCacheReadTokens,
        r.sessionCacheCreationTokens,
      ]),
    ).toEqual([
      [1e10, 1e10, 1e10, 1e10, big, big, big, big],
      [1e10, 1e10, 1e10, 1e10, big - 1, big, big, big],
    ]);
  });

  it("clamps each token field of a difference row to MAX_USAGE_TOKENS", async () => {
    const { db, client } = await setup();
    const run = await agentRun(client);
    const sessionId = randomUUID();
    const step = (n: number) => model({ inputTokens: n, outputTokens: n, cacheReadInputTokens: n, cacheCreationInputTokens: n });
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[0], models: { m: step(1e9) } }));
    await client.runs.addUsage(run.id, usage({ sessionId, at: times[1], models: { m: step(3e10) } }));
    const [row] = (await db.select().from(runUsage)).filter((r) => r.at === times[1]);
    expect([row!.inputTokens, row!.outputTokens, row!.cacheReadTokens, row!.cacheCreationTokens]).toEqual([1e10, 1e10, 1e10, 1e10]);
    expect(row!.sessionCacheReadTokens).toBe(3e10);
  });

  it("gives 400 for a body with no model, no session, a negative number, a number above its bound, a fraction of a token or an unknown cost basis", async () => {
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
      usage({ models: { m: model({ inputTokens: 2 ** 53 }) } }),
      usage({ models: { m: model({ costUsd: 1e308 }) } }),
      { ...usage(), models: { m: { ...model(), costBasis: "free" } } },
      { ...usage(), source: "chat" },
      { ...usage(), key: "" },
      { ...usage(), sessionId: "" },
      (({ sessionId: _, ...rest }) => rest)(usage()),
    ];
    for (const body of bad) expect((await call("POST", `/runs/${run.id}/usage`, body)).status).toBe(400);
    expect(await db.select().from(runUsage)).toEqual([]);
  });
});

describe("the totals of the reads", () => {
  it("gives usage null on a run with no row, and its totals after a row, in each read of a run", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const chat = await agentRun(client, null);
    const { run: ops } = await client.ops.start({ action: "runner", team: "WT" });
    // Each read of the api that gives a Run, for the run, the chat run and the ops run.
    const reads = async () => ({
      get: (await client.runs.get(run.id)).usage,
      list: new Map((await client.runs.list()).map((r) => [r.id, r.usage])).get(run.id),
      watch: (await client.watches.get(run.watchId!)).runs.map((r) => r.usage),
      inProgress: (await client.inProgress.list()).find((w) => w.id === run.watchId)?.latestRun?.usage,
      chat: (await client.chats.get(chat.chatId!)).runs.map((r) => r.usage),
      ops: (await client.ops.get({ team: "WT" })).last.runner?.usage,
    });
    expect([run.usage, chat.usage, ops.usage]).toEqual([null, null, null]);
    expect(await reads()).toEqual({ get: null, list: null, watch: [null], inProgress: null, chat: [null], ops: null });
    for (const id of [run.id, chat.id, ops.id]) await client.runs.addUsage(id, usage());
    const one = totals(1);
    expect(await reads()).toEqual({ get: one, list: one, watch: [one], inProgress: one, chat: [one], ops: one });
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
