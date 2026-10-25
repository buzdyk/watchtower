import { describe, expect, it } from "vitest";
import { agentRun, setup } from "./helpers.ts";

const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
const members = [
  { key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" },
  { key: "WT-2", updatedAt: "2026-10-21T10:00:00.000Z" },
  { key: "WT-3", updatedAt: "2026-10-22T10:00:00.000Z" },
];

// A scoping run on WT-1 with an open draft of the epic WT-1, WT-2 and WT-3.
async function opened() {
  const t = setup();
  const run = await agentRun(t.client, "WT-1");
  const draft = await t.client.drafts.open("WT-1", { runId: run.id, members });
  const save = (doc: Record<string, unknown>, turn = "t1", runId = run.id) =>
    t.call("PUT", `/drafts/WT-1/docs/${doc.ref}`, { runId, turn, title: "A title", markdown: spec, ...doc });
  // A later scoping run on WT-1, after the first one ended.
  const later = async () => {
    await t.client.runs.update(run.id, { status: "done" });
    return agentRun(t.client, "WT-1");
  };
  return { ...t, run, draft, save, later };
}

describe("drafts", () => {
  it("opens a draft with the members and no docs", async () => {
    const { draft, run, call } = await opened();
    expect(draft).toMatchObject({ root: "WT-1", runId: run.id, members, docs: [], completedAt: null });
    expect(await call("GET", "/drafts/WT-1")).toEqual({ status: 200, body: draft });
  });

  it("reopens a draft of an earlier run: new run and members, docs kept, completedAt cleared", async () => {
    const { client, run, save, later } = await opened();
    await save({ ref: "WT-2", action: "update" });
    await client.drafts.complete("WT-1", { runId: run.id });
    const next = await later();
    const reopened = await client.drafts.open("WT-1", { runId: next.id, members: members.slice(0, 2) });
    expect(reopened).toMatchObject({ runId: next.id, members: members.slice(0, 2), completedAt: null });
    expect(reopened.docs.map((d) => d.ref)).toEqual(["WT-2"]);
  });

  it("reopens without a member: deletes its doc and removes it from the blockedBy of the other docs", async () => {
    const { client, save, later } = await opened();
    await save({ ref: "WT-3", action: "update" });
    await save({ ref: "WT-2", action: "update", blockedBy: ["WT-3"] });
    await save({ ref: "new-a", action: "create", blockedBy: ["WT-3", "WT-2"] });
    const next = await later();
    const reopened = await client.drafts.open("WT-1", { runId: next.id, members: members.slice(0, 2) });
    expect(reopened.docs.map((d) => [d.ref, d.blockedBy])).toEqual([
      ["WT-2", []],
      ["new-a", ["WT-2"]],
    ]);
    const blocked = await save({ ref: "WT-2", action: "update", blockedBy: ["WT-3"] }, "t1", next.id);
    expect(blocked.status).toBe(400);
  });

  it("reopens without a member: deletes its cancel doc", async () => {
    const { client, save, later } = await opened();
    await save({ ref: "WT-3", action: "cancel", markdown: "" });
    const next = await later();
    const reopened = await client.drafts.open("WT-1", { runId: next.id, members: members.slice(0, 2) });
    expect(reopened.docs).toEqual([]);
  });

  it("rejects an open whose first member is not the root", async () => {
    const { call, run } = await opened();
    const res = await call("POST", "/drafts/WT-1", { runId: run.id, members: members.slice(1) });
    expect(res.status).toBe(400);
  });

  it("returns 404 for GET, PUT and DELETE on a root without a draft", async () => {
    const { call, run } = await opened();
    expect((await call("GET", "/drafts/WT-9")).status).toBe(404);
    const put = await call("PUT", "/drafts/WT-9/docs/WT-9", {
      runId: run.id,
      turn: "t1",
      ref: "WT-9",
      action: "update",
      title: "T",
      markdown: spec,
    });
    expect(put.status).toBe(404);
    expect((await call("DELETE", "/drafts/WT-9/docs/new-a", { runId: run.id })).status).toBe(404);
  });

  it("returns 409 for PUT, DELETE and complete with a runId that is not the draft's", async () => {
    const { call, save } = await opened();
    expect((await save({ ref: "WT-2", action: "update" }, "t1", "other")).status).toBe(409);
    expect((await call("DELETE", "/drafts/WT-1/docs/new-a", { runId: "other" })).status).toBe(409);
    expect((await call("POST", "/drafts/WT-1/complete", { runId: "other" })).status).toBe(409);
  });

  it("returns 409 for the run that a reopen took the draft from", async () => {
    const { call, client, save, run, later } = await opened();
    const next = await later();
    await client.drafts.open("WT-1", { runId: next.id, members });
    expect((await save({ ref: "WT-2", action: "update" }, "t1", run.id)).status).toBe(409);
    expect((await call("POST", "/drafts/WT-1/complete", { runId: run.id })).status).toBe(409);
    expect((await save({ ref: "WT-2", action: "update" }, "t1", next.id)).status).toBe(200);
  });

  it("adds a doc for a new ref with previous null, and the linearUpdatedAt of the member", async () => {
    const { save } = await opened();
    const { status, body } = await save({ ref: "WT-2", action: "update", title: "Store", blockedBy: [] });
    expect(status).toBe(200);
    expect(body.docs).toEqual([
      {
        ref: "WT-2",
        action: "update",
        title: "Store",
        markdown: spec,
        blockedBy: [],
        problems: [],
        linearKey: null,
        publishedAt: null,
        previous: null,
        linearUpdatedAt: members[1]!.updatedAt,
      },
    ]);
  });

  it("copies linearUpdatedAt for a cancel, stores no markdown, and none for a create", async () => {
    const { save } = await opened();
    const cancel = await save({ ref: "WT-3", action: "cancel", markdown: spec });
    expect(cancel.body.docs[0]).toMatchObject({ markdown: "", problems: [], linearUpdatedAt: members[2]!.updatedAt });
    const create = await save({ ref: "new-retry", action: "create" });
    expect(create.body.docs[1]).toMatchObject({ ref: "new-retry", linearUpdatedAt: null, previous: null });
  });

  it("replaces a doc for a ref that exists, in its place", async () => {
    const { save } = await opened();
    await save({ ref: "WT-1", action: "update" });
    await save({ ref: "WT-2", action: "update" });
    const { body } = await save({ ref: "WT-1", action: "update", title: "New title" }, "t2");
    expect(body.docs.map((d: { ref: string }) => d.ref)).toEqual(["WT-1", "WT-2"]);
    expect(body.docs[0]).toMatchObject({ title: "New title" });
  });

  it("keeps in previous the markdown from before the first save of the turn", async () => {
    const { save } = await opened();
    await save({ ref: "WT-2", action: "update", markdown: "v1" }, "t1");
    const sameTurn = await save({ ref: "WT-2", action: "update", markdown: "v2" }, "t1");
    expect(sameTurn.body.docs[0]).toMatchObject({ markdown: "v2", previous: null });
    await save({ ref: "WT-2", action: "update", markdown: "v3" }, "t2");
    const again = await save({ ref: "WT-2", action: "update", markdown: "v4" }, "t2");
    expect(again.body.docs[0]).toMatchObject({ markdown: "v4", previous: "v2" });
  });

  it.each([
    ["create with an issue key", { ref: "WT-2", action: "create" }],
    ["update with a new- ref", { ref: "new-a", action: "update" }],
    ["cancel with a new- ref", { ref: "new-a", action: "cancel" }],
    ["update of a key that is not in the epic", { ref: "WT-9", action: "update" }],
    ["cancel of a key that is not in the epic", { ref: "WT-9", action: "cancel" }],
    ["cancel of the root", { ref: "WT-1", action: "cancel" }],
    ["blockedBy with a ref that is not in the draft", { ref: "WT-2", action: "update", blockedBy: ["new-missing"] }],
    ["a doc blocked by itself", { ref: "WT-2", action: "update", blockedBy: ["WT-2"] }],
    ["a duplicate blocker", { ref: "WT-2", action: "update", blockedBy: ["WT-3", "WT-3"] }],
  ])("returns 400 for %s", async (_name, doc) => {
    const { save, call } = await opened();
    expect((await save(doc)).status).toBe(400);
    expect((await call("GET", "/drafts/WT-1")).body.docs).toEqual([]);
  });

  it("returns 400 for a blocker cycle across docs", async () => {
    const { save } = await opened();
    expect((await save({ ref: "new-a", action: "create", blockedBy: ["WT-2"] })).status).toBe(200);
    const cycle = await save({ ref: "WT-2", action: "update", blockedBy: ["new-a"] });
    expect(cycle.status).toBe(400);
    expect(cycle.body.issues[0].message).toContain("cycle");
  });

  it("accepts blockers that are members or docs of the draft", async () => {
    const { save } = await opened();
    await save({ ref: "new-a", action: "create" });
    const { status, body } = await save({ ref: "WT-2", action: "update", blockedBy: ["new-a", "WT-3"] });
    expect(status).toBe(200);
    expect(body.docs[1].blockedBy).toEqual(["new-a", "WT-3"]);
  });

  it("saves markdown that fails checkSpec with the problems", async () => {
    const { save } = await opened();
    const { status, body } = await save({ ref: "WT-2", action: "update", markdown: "## What\nStore runs." });
    expect(status).toBe(200);
    expect(body.docs[0].problems).toEqual([
      'The spec has no "## Scope" section.',
      'The spec has no "## Done when" section.',
      'The spec has no "## Open" section.',
    ]);
  });

  it("drops a proposed child", async () => {
    const { save, client, run } = await opened();
    await save({ ref: "new-a", action: "create" });
    const draft = await client.drafts.drop("WT-1", "new-a", { runId: run.id });
    expect(draft.docs).toEqual([]);
  });

  it("returns 400 for a DELETE of an issue key", async () => {
    const { save, call, run } = await opened();
    await save({ ref: "WT-2", action: "update" });
    expect((await call("DELETE", "/drafts/WT-1/docs/WT-2", { runId: run.id })).status).toBe(400);
  });

  it("returns 400 for a DELETE of a new- ref that another doc is blocked by", async () => {
    const { save, call, run } = await opened();
    await save({ ref: "new-a", action: "create" });
    await save({ ref: "WT-2", action: "update", blockedBy: ["new-a"] });
    const res = await call("DELETE", "/drafts/WT-1/docs/new-a", { runId: run.id });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].message).toBe("new-a blocks WT-2");
  });

  it("completes the draft", async () => {
    const { client, run } = await opened();
    const draft = await client.drafts.complete("WT-1", { runId: run.id });
    expect(draft.completedAt).not.toBeNull();
  });

  it("returns 404 for an open with an unknown run", async () => {
    const { call } = setup();
    const res = await call("POST", "/drafts/WT-1", { runId: "missing", members });
    expect(res).toEqual({ status: 404, body: { error: "run not found" } });
  });
});
