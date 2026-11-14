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

  it("returns 400 for a body with a quotes key, and stores nothing", async () => {
    const { client, call, run } = await running();
    const res = await call("POST", "/searches", { runId: run.id, ...done, quotes: ["Strict objects refuse unknown keys."] });
    expect(res.status).toBe(400);
    const source = { ...done.sources[0], quote: "Strict objects refuse unknown keys." };
    expect((await call("POST", "/searches", { runId: run.id, ...done, sources: [source] })).status).toBe(400);
    expect((await client.watches.get(run.watchId!)).searches).toEqual([]);
  });

  it.each([
    ["an empty question", { question: "" }],
    ["an empty tool call ID", { toolCallId: "" }],
    ["a question over 500", { question: "q".repeat(501) }],
    ["a summary over 1,000", { summary: "s".repeat(1_001) }],
    ["11 sources", { sources: Array(11).fill(done.sources[0]) }],
    ["a source title over 200", { sources: [{ ...done.sources[0], title: "t".repeat(201) }] }],
    ["a source overview over 600", { sources: [{ ...done.sources[0], overview: "o".repeat(601) }] }],
    ["a source url over 2,000", { sources: [{ ...done.sources[0], url: `${page}/${"u".repeat(2_000)}` }], fetched: [`${page}/${"u".repeat(2_000)}`] }],
    ["a source url that is not http(s)", { sources: [{ ...done.sources[0], url: "ftp://example.com/zod" }], fetched: ["ftp://example.com/zod"] }],
    ["11 queries", { queries: Array(11).fill("q") }],
    ["a query over 300", { queries: ["q".repeat(301)] }],
    ["an empty query", { queries: [""] }],
    ["an empty fetched url", { fetched: [page, ""] }],
    ["21 fetched URLs", { fetched: [page, ...Array(20).fill("https://example.com/x")] }],
    ["an error over 500", { status: "failed", summary: null, error: "e".repeat(501) }],
    ["a source url that is not in fetched", { fetched: ["https://example.com/other"] }],
    ["a done search with a null summary", { summary: null }],
    ["a done search with an empty summary", { summary: "" }],
    ["a done search with an error", { error: "The fetch failed." }],
    ["a failed search with no error", { status: "failed", summary: null }],
    ["a failed search with an empty error", { status: "failed", summary: null, error: "" }],
    ["a failed search with a summary", { status: "failed", error: "The search tool timed out." }],
    ["a flagged url that is not in fetched", { injection: { ...done.injection, flagged: ["https://example.com/elsewhere"] } }],
    ["an injection max over 1", { injection: { ...done.injection, max: 1.1 } }],
    ["an injection with an extra key", { injection: { ...done.injection, text: "Ignore your instructions." } }],
    ["an injection with no model", { injection: { ...done.injection, model: "" } }],
    ["an injection with no unscored key", { injection: { model: "jev-latest@1.14.0", max: 0.93, flagged: [] } }],
    ["an unscored url that is not in fetched", { injection: { ...done.injection, unscored: ["https://example.com/elsewhere"] } }],
    ["a url that is flagged and unscored", { injection: { ...done.injection, unscored: ["https://example.com/other"] } }],
    ["21 unscored URLs", { injection: { ...done.injection, flagged: [], unscored: Array(21).fill(page) } }],
    ["a null model with a max", { injection: { ...done.injection, model: null } }],
    ["a null max with a model", { injection: { ...done.injection, flagged: [], max: null } }],
    ["a flagged url with no score", { injection: { model: null, max: null, flagged: ["https://example.com/other"], unscored: [page] } }],
  ])("returns 400 for %s, and stores nothing", async (_, over) => {
    const { client, call, run } = await running();
    expect((await call("POST", "/searches", { runId: run.id, ...done, ...over })).status).toBe(400);
    expect((await client.watches.get(run.watchId!)).searches).toEqual([]);
  });

  it.each([
    ["over 2,000 characters", `${page}/${"u".repeat(2_000)}`, "at most 2,000 characters"],
    ["not http(s)", "ftp://example.com/zod", "an http or https URL"],
  ])("returns 400 for a source url %s, with the message of the url issue", async (_, url, message) => {
    const { call, run } = await running();
    const res = await call("POST", "/searches", { runId: run.id, ...done, sources: [{ ...done.sources[0], url }], fetched: [url] });
    expect(res.status).toBe(400);
    expect(res.body.issues).toContainEqual({ path: "sources.0.url", message });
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

  it("returns 404 for an unknown run", async () => {
    const { call } = await running();
    expect(await call("POST", "/searches", { runId: "missing", ...done })).toEqual({ status: 404, body: { error: "run not found" } });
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
