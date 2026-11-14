import { afterEach, describe, expect, it, vi } from "vitest";
import { RunDocument } from "@watchtower/contract";
import { agentRun, setup } from "./helpers.ts";

const doc = (n: number) => ({ issue: "WT-1", url: `https://linear.app/wt/document/plan-${n}`, title: `Plan ${n}`, action: "created" as const });

// The clock moves on between two saves, so that updatedAt orders them.
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("run documents", () => {
  afterEach(() => vi.useRealTimers());

  it("the first PUT for the run and the document makes a row with the action of the body", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const res = await call("PUT", `/runs/${run.id}/documents/doc-1`, { ...doc(1), action: "updated" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      runId: run.id,
      watchId: run.watchId,
      issue: "WT-1",
      documentId: "doc-1",
      url: doc(1).url,
      title: "Plan 1",
      action: "updated",
      createdAt: expect.any(String),
      updatedAt: res.body.createdAt,
    });
    expect(RunDocument.parse(res.body)).toEqual(res.body);
    expect(res.body).not.toHaveProperty("seq");
    expect(await client.runs.documents(run.id)).toEqual([res.body]);
  });

  it("a second PUT for the same run and document changes title, url and updatedAt, and keeps the action and the issue", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const first = await client.runs.putDocument(run.id, "doc-1", doc(1));
    await tick();
    const second = await client.runs.putDocument(run.id, "doc-1", {
      issue: "WT-2",
      url: "https://linear.app/wt/document/plan-new",
      title: "Plan new",
      action: "updated",
    });
    expect(second).toEqual({
      ...first,
      url: "https://linear.app/wt/document/plan-new",
      title: "Plan new",
      action: "created",
      updatedAt: expect.any(String),
    });
    expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(await client.runs.documents(run.id)).toEqual([second]);
  });

  it("the same document in two runs makes two rows", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const a = await client.runs.putDocument(run.id, "doc-1", doc(1));
    await client.runs.update(run.id, { status: "done" });
    const later = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
    await tick();
    const b = await client.runs.putDocument(later.id, "doc-1", { ...doc(1), action: "updated" });
    expect(b).toMatchObject({ runId: later.id, action: "updated" });
    expect(await client.runs.documents(run.id)).toEqual([a]);
    expect(await client.watches.documents(run.watchId!)).toEqual([b, a]);
  });

  it("a PUT trims the spaces around the URL and the title", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const res = await call("PUT", `/runs/${run.id}/documents/doc-1`, {
      ...doc(1),
      url: "  https://linear.app/wt/document/plan-1  ",
      title: "  Plan 1  ",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ url: "https://linear.app/wt/document/plan-1", title: "Plan 1" });
    expect(await client.runs.documents(run.id)).toEqual([res.body]);
  });

  it("a PUT for a run that does not exist gets 404", async () => {
    const { call } = await setup();
    expect(await call("PUT", "/runs/nope/documents/doc-1", doc(1))).toEqual({ status: 404, body: { error: "run not found" } });
  });

  it.each([
    ["an empty title", { title: "" }],
    ["a blank title", { title: "  " }],
    ["an empty URL", { url: "" }],
    ["a URL that is not a URL", { url: "plan" }],
    ["a URL that is not http or https", { url: "data:text/html,hi" }],
    ["an issue that is not an issue key", { issue: "wt 1" }],
    ["an action that is not created or updated", { action: "deleted" }],
  ])("a PUT with %s gets 400 and writes nothing", async (_, over) => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    expect((await call("PUT", `/runs/${run.id}/documents/doc-1`, { ...doc(1), ...over })).status).toBe(400);
    expect(await client.runs.documents(run.id)).toEqual([]);
  });

  it("GET for a run or a watch with no rows gets 200 and []", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    expect(await call("GET", `/runs/${run.id}/documents`)).toEqual({ status: 200, body: [] });
    expect(await call("GET", `/watches/${run.watchId}/documents`)).toEqual({ status: 200, body: [] });
  });

  it("GET lists the newest updatedAt first, and only the rows of the run or the watch", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const other = await agentRun(client, "WT-2");
    await client.runs.putDocument(other.id, "doc-9", { ...doc(9), issue: "WT-2" });
    await client.runs.putDocument(run.id, "doc-1", doc(1));
    await tick();
    const two = await client.runs.putDocument(run.id, "doc-2", doc(2));
    await tick();
    // The second save of doc-1 makes it the newest.
    const one = await client.runs.putDocument(run.id, "doc-1", { ...doc(1), title: "Plan 1 b" });
    expect(await client.runs.documents(run.id)).toEqual([one, two]);
    expect(await client.watches.documents(run.watchId!)).toEqual([one, two]);
  });

  it("GET lists the row of the later first save first when two rows have the same updatedAt", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
    await client.runs.putDocument(run.id, "doc-1", doc(1));
    const two = await client.runs.putDocument(run.id, "doc-2", doc(2));
    // The second save of doc-1 is the last save, but the first save of doc-2 is later than the first save of doc-1.
    const one = await client.runs.putDocument(run.id, "doc-1", { ...doc(1), title: "Plan 1 b" });
    expect(two.updatedAt).toBe(one.updatedAt);
    expect(await client.runs.documents(run.id)).toEqual([two, one]);
    expect(await client.watches.documents(run.watchId!)).toEqual([two, one]);
  });
});
