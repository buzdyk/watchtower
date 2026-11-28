import type { RecordSearch } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { agentRun, setup } from "./helpers.ts";

const page = "https://example.com/zod";
const done: Omit<RecordSearch, "runId"> = {
  question: "Does zod 4 keep .strict() on objects?",
  status: "done",
  summary: "Yes. z.object().strict() still refuses unknown keys in zod 4.",
  sources: [{ url: page, title: "Zod 4 objects", overview: "The page says that strict objects refuse unknown keys." }],
  queries: ["zod 4 strict object"],
  fetched: [page, "https://example.com/other"],
  error: null,
  injection: { model: "jev-latest@1.14.0", max: 0.93, flagged: ["https://example.com/other"], unscored: [page] },
};
const failed: Omit<RecordSearch, "runId"> = {
  question: "What is the release date of the next Postgres?",
  status: "failed",
  summary: null,
  sources: [],
  queries: ["postgres next release date"],
  fetched: [],
  error: "The search tool timed out.",
};

// A watch on WT-1 with a running run.
async function running() {
  const t = await setup();
  const run = await agentRun(t.client, "WT-1");
  return { ...t, run };
}

describe("searches", () => {
  it("records a search on the watch of the run, and the watch read gives the searches oldest first", async () => {
    const { client, call, run } = await running();
    const { status, body } = await call("POST", "/searches", { runId: run.id, ...done });
    expect(status).toBe(201);
    expect(body).toEqual({ id: expect.any(String), watchId: run.watchId, chatId: null, runId: run.id, ...done, createdAt: expect.any(String) });
    const second = await client.searches.record({ runId: run.id, ...failed });
    expect((await client.watches.get(run.watchId!)).searches).toEqual([body, second]);
  });

  it("records a search of a chat run on the chat, and the chat read gives it", async () => {
    const { client, call } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "running" });
    const { status, body } = await call("POST", "/searches", { runId: run.id, ...done });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: null, chatId: chat.id, runId: run.id });
    expect((await client.chats.get(chat.id)).searches).toEqual([body]);
  });

  it("stores a search with no injection key as null", async () => {
    const { client, run } = await running();
    const { injection: _, ...noInjection } = done;
    expect((await client.searches.record({ runId: run.id, ...noInjection })).injection).toBeNull();
  });

  it("stores a record with no score: a null model and max, and each fetched URL unscored", async () => {
    const { client, call, run } = await running();
    const injection = { model: null, max: null, flagged: [], unscored: done.fetched };
    const { status, body } = await call("POST", "/searches", { runId: run.id, ...done, injection });
    expect(status).toBe(201);
    expect(body.injection).toEqual(injection);
    expect((await client.watches.get(run.watchId!)).searches).toEqual([body]);
  });

  it("gives a watch with no search an empty list", async () => {
    const { client, run } = await running();
    expect((await client.watches.get(run.watchId!)).searches).toEqual([]);
  });

  it("returns 400 for a body with a quotes key or a nested issue, and stores nothing, and 404 for an unknown run", async () => {
    const { client, call, run } = await running();
    const res = await call("POST", "/searches", { runId: run.id, ...done, quotes: ["Strict objects refuse unknown keys."] });
    expect(res.status).toBe(400);
    const source = { ...done.sources[0], quote: "Strict objects refuse unknown keys." };
    expect((await call("POST", "/searches", { runId: run.id, ...done, sources: [source] })).status).toBe(400);
    // The api writes the path of a nested issue as a dotted string. The contract tests have each url that RecordSearch refuses.
    const ftp = "ftp://example.com/zod";
    const nested = await call("POST", "/searches", { runId: run.id, ...done, sources: [{ ...done.sources[0], url: ftp }], fetched: [ftp] });
    expect(nested.body.issues).toContainEqual({ path: "sources.0.url", message: "an http or https URL" });
    expect((await client.watches.get(run.watchId!)).searches).toEqual([]);
    expect(await call("POST", "/searches", { runId: "missing", ...done })).toEqual({ status: 404, body: { error: "run not found" } });
  });

  it("takes each field at its cap", async () => {
    const { call, run } = await running();
    const url = (i: number) => `${page}/${i}`.padEnd(2_000, "x");
    const fetched = Array.from({ length: 20 }, (_, i) => url(i));
    const sources = fetched.slice(0, 10).map((u) => ({ url: u, title: "t".repeat(200), overview: "o".repeat(600) }));
    const injection = { model: "m".repeat(100), max: 1, flagged: fetched, unscored: [] };
    const noScore = { model: null, max: null, flagged: [], unscored: fetched };
    const body = { question: "q".repeat(500), summary: "s".repeat(1_000), queries: Array(10).fill("q".repeat(300)), sources, fetched, injection };
    expect((await call("POST", "/searches", { runId: run.id, ...done, ...body })).status).toBe(201);
    expect((await call("POST", "/searches", { runId: run.id, ...done, ...body, injection: noScore })).status).toBe(201);
    expect((await call("POST", "/searches", { runId: run.id, ...failed, error: "e".repeat(500) })).status).toBe(201);
  });

  it("returns the stored search for a tool call ID it has, and makes no second row", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, ...done, toolCallId: "toolu_1" };
    const first = await call("POST", "/searches", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/searches", { ...input, question: "Other" });
    expect(again).toEqual({ status: 200, body: first.body });
    const { searches } = await client.watches.get(run.watchId!);
    expect(searches).toEqual([first.body]);
    expect(searches[0]).not.toHaveProperty("toolCallId");
  });

  it("returns the stored search for a tool call ID it has, also when the run ended now", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, ...done, toolCallId: "toolu_1" };
    const first = await call("POST", "/searches", input);
    await client.runs.update(run.id, { status: "done" });
    expect(await call("POST", "/searches", input)).toEqual({ status: 200, body: first.body });
  });

  it("stores a second search for another tool call ID", async () => {
    const { client, call, run } = await running();
    expect((await call("POST", "/searches", { runId: run.id, ...done, toolCallId: "toolu_1" })).status).toBe(201);
    expect((await call("POST", "/searches", { runId: run.id, ...done, toolCallId: "toolu_2" })).status).toBe(201);
    expect((await client.watches.get(run.watchId!)).searches).toHaveLength(2);
  });

  it.each(["done", "failed"] as const)("returns 409 for a run that is %s, and stores nothing", async (status) => {
    const { client, call, run } = await running();
    await client.runs.update(run.id, { status });
    expect(await call("POST", "/searches", { runId: run.id, ...done })).toEqual({ status: 409, body: { error: `the run is ${status}` } });
    expect((await client.watches.get(run.watchId!)).searches).toEqual([]);
  });
});
