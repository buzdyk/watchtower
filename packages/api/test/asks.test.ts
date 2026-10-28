import { describe, expect, it } from "vitest";
import { agentRun, setup } from "./helpers.ts";

const ask = { title: "Merge PR #12", body: "The checks pass. Only you can merge it." } as const;

// A watch on WT-1 with a running run.
async function running() {
  const t = await setup();
  const run = await agentRun(t.client, "WT-1");
  return { ...t, run };
}

describe("asks", () => {
  it("records an open ask on the watch of the run, and the run does not pause", async () => {
    const { client, call, run } = await running();
    const { status, body } = await call("POST", "/asks", { runId: run.id, ...ask });
    expect(status).toBe(201);
    expect(body).toEqual({
      id: expect.any(String),
      watchId: run.watchId,
      runId: run.id,
      ...ask,
      status: "open",
      createdAt: expect.any(String),
      closedAt: null,
    });
    expect((await client.runs.get(run.id)).status).toBe("running");
    const second = await client.asks.record({ runId: run.id, title: "Set LINEAR_TOKEN", body: "Put the token in .env." });
    expect((await client.watches.asks(run.watchId)).map((a) => a.id)).toEqual([body.id, second.id]);
  });

  it("lists the asks of all the watches, newest first, and filters them by status", async () => {
    const { client, call, run } = await running();
    const first = await client.asks.record({ runId: run.id, ...ask });
    const other = await agentRun(client, "WT-2");
    const second = await client.asks.record({ runId: other.id, ...ask, title: "Log in to Fly" });
    const third = await client.asks.record({ runId: run.id, ...ask, title: "Check the proof" });
    await client.asks.done(first.id);
    expect((await client.asks.list()).map((a) => [a.id, a.watchId, a.status])).toEqual([
      [third.id, run.watchId, "open"],
      [second.id, other.watchId, "open"],
      [first.id, run.watchId, "done"],
    ]);
    expect((await client.asks.list({ status: "open" })).map((a) => a.id)).toEqual([third.id, second.id]);
    expect((await call("GET", "/asks?status=other")).status).toBe(400);
  });

  it("returns the stored ask for a tool call ID it has, and makes no second row", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, ...ask, toolCallId: "toolu_1" };
    const first = await call("POST", "/asks", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/asks", { ...input, title: "Other" });
    expect(again).toEqual({ status: 200, body: first.body });
    expect(await client.watches.asks(run.watchId)).toHaveLength(1);
  });

  it("returns the stored ask for a tool call ID it has, also when the watch is done now", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, ...ask, toolCallId: "toolu_1" };
    const first = await call("POST", "/asks", input);
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId);
    expect(await call("POST", "/asks", input)).toEqual({ status: 200, body: first.body });
  });

  it("returns 409 for an ask from a run whose watch is done, as for an extraction", async () => {
    const { client, call, run } = await running();
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId);
    const res = await call("POST", "/asks", { runId: run.id, ...ask });
    expect(res).toEqual({ status: 409, body: { error: "the watch is done" } });
    expect(await client.watches.asks(run.watchId)).toEqual([]);
  });

  it("returns 404 for an unknown run, ask or watch, and 400 for an empty title or no steps", async () => {
    const { call, run } = await running();
    expect(await call("POST", "/asks", { runId: "missing", ...ask })).toEqual({ status: 404, body: { error: "run not found" } });
    expect(await call("POST", "/asks/missing/done")).toEqual({ status: 404, body: { error: "ask not found" } });
    expect(await call("POST", "/asks/missing/dismiss")).toEqual({ status: 404, body: { error: "ask not found" } });
    expect((await call("GET", "/watches/missing/asks")).status).toBe(404);
    expect((await call("POST", "/asks", { runId: run.id, title: "  ", body: ask.body })).status).toBe(400);
    expect((await call("POST", "/asks", { runId: run.id, title: ask.title })).status).toBe(400);
    expect((await call("POST", "/asks", { runId: run.id, title: ask.title, body: "  " })).status).toBe(400);
  });

  it("marks an ask done with closedAt, and it leaves the open list", async () => {
    const { client, run } = await running();
    const recorded = await client.asks.record({ runId: run.id, ...ask });
    const done = await client.asks.done(recorded.id);
    expect(done).toMatchObject({ id: recorded.id, status: "done", closedAt: expect.any(String) });
    expect(Date.parse(done.closedAt!)).toBeGreaterThanOrEqual(Date.parse(recorded.createdAt));
    expect(await client.asks.list({ status: "open" })).toEqual([]);
    expect(await client.watches.asks(run.watchId)).toEqual([done]);
  });

  it("dismisses an ask with closedAt, and it leaves the open list", async () => {
    const { client, run } = await running();
    const recorded = await client.asks.record({ runId: run.id, ...ask });
    const dismissed = await client.asks.dismiss(recorded.id);
    expect(dismissed).toMatchObject({ id: recorded.id, status: "dismissed", closedAt: expect.any(String) });
    expect(await client.asks.list({ status: "open" })).toEqual([]);
  });

  it("returns 409 for Done or Dismiss on an ask that is not open, and keeps the ask as it is", async () => {
    const { client, call, run } = await running();
    const done = await client.asks.done((await client.asks.record({ runId: run.id, ...ask })).id);
    const dismissed = await client.asks.dismiss((await client.asks.record({ runId: run.id, ...ask })).id);
    for (const [a, status] of [
      [done, "done"],
      [dismissed, "dismissed"],
    ] as const) {
      for (const action of ["done", "dismiss"]) {
        expect(await call("POST", `/asks/${a.id}/${action}`)).toEqual({ status: 409, body: { error: `ask is already ${status}` } });
      }
    }
    expect(await client.watches.asks(run.watchId)).toEqual([done, dismissed]);
  });

  it("does not block Mark done: the open asks stay open, and the user can still close them", async () => {
    const { client, run } = await running();
    const recorded = await client.asks.record({ runId: run.id, ...ask });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.done(run.watchId)).doneAt).not.toBeNull();
    expect(await client.asks.list({ status: "open" })).toEqual([recorded]);
    expect((await client.asks.done(recorded.id)).status).toBe("done");
  });
});
