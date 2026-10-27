import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { agentRun, questionInput, setup } from "./helpers.ts";

describe("the store", () => {
  // The routes that check, then write, run in one transaction each. The transactions run one at a
  // time, on the one connection of the pool of the api and on PGlite, so the second sees the write of
  // the first, as on SQLite.
  it("runs two requests that check, then write, one after the other", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "done" });

    const results = await Promise.all([
      call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" }),
      call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" }),
    ]);
    expect(results.map((r) => r.status).toSorted()).toEqual([201, 409]);
    expect((await client.watches.get(watch.id)).runs.filter((r) => r.status === "queued")).toHaveLength(1);
  });

  it("stores one question for two calls with the same tool call ID at the same time", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const input = { ...questionInput(run.id), toolCallId: "call-1" };

    const results = await Promise.all([call("POST", "/questions", input), call("POST", "/questions", input)]);
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 201]);
    expect(results[0]!.body.id).toBe(results[1]!.body.id);
    expect(await client.questions.list({ runId: run.id })).toHaveLength(1);
  });

  it("gives each test a fresh PGlite database", async () => {
    const one = await setup();
    const two = await setup();
    expect(one.db.$client).toBeInstanceOf(PGlite);
    await one.client.watches.create({ prompt: "Only in one" });
    expect(await one.client.watches.list()).toHaveLength(1);
    expect(await two.client.watches.list()).toEqual([]);
  });
});
