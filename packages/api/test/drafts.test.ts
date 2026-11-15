import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ISSUE_LEFT_TEAM, PUBLISH_ISSUE_LEFT_TEAM, RUN_IS_STOPPED, type PublishFailure } from "@watchtower/contract";
import { and, eq } from "drizzle-orm";
import { draftDocs, wakeups } from "../src/db/schema.ts";
import { addWakeup } from "../src/routes/wakeups.ts";
import { END_RUNNER, agentRun, issueInput, questionInput, setup, syncTodo } from "./helpers.ts";

const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
const members = [
  { key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" },
  { key: "WT-2", updatedAt: "2026-10-21T10:00:00.000Z" },
  { key: "WT-3", updatedAt: "2026-10-22T10:00:00.000Z" },
];

// A scoping run on WT-1 with an open draft of the epic WT-1, WT-2 and WT-3.
async function opened() {
  const t = await setup();
  const run = await agentRun(t.client, "WT-1");
  const draft = await t.client.drafts.open("WT-1", { runId: run.id, members });
  const save = (doc: Record<string, unknown>, turn = "t1", runId = run.id) =>
    t.call("PUT", `/drafts/WT-1/docs/${doc.ref}`, { runId, turn, title: "A title", markdown: spec, ...doc });
  // A later scoping run on WT-1 in a new watch, after the first one ended and its watch is done.
  const later = async () => {
    await t.client.runs.update(run.id, { status: "done" });
    await t.client.watches.done(run.watchId!);
    return agentRun(t.client, "WT-1");
  };
  // A publish that waits for the runner: a step of the runner needs it.
  const waiting = () => addWakeup(t.db, { reason: "scoping-complete", runId: run.id, refId: "WT-1" });
  // The runner ends the publish.
  const ended = () => t.db.update(wakeups).set({ ackedAt: new Date().toISOString() }).where(eq(wakeups.reason, "scoping-complete"));
  // The spec of the root: a publish needs it.
  const rooted = () => save({ ref: "WT-1", action: "update" });
  // The publish of the user, then the runner ends it with step 5.
  const publish = async (runId = run.id) => {
    if (!(await t.client.drafts.get("WT-1")).docs.some((d) => d.ref === "WT-1")) await rooted();
    await t.client.drafts.complete("WT-1");
    const [wakeup] = await t.client.wakeups.pending({ team: "WT" });
    return t.client.drafts.published("WT-1", { runId, wakeupId: wakeup!.id });
  };
  return { ...t, run, draft, save, rooted, later, publish, waiting, ended };
}

describe("drafts", () => {
  it("opens a draft with the members and no docs", async () => {
    const { draft, run, call } = await opened();
    expect(draft).toMatchObject({ root: "WT-1", runId: run.id, members, docs: [], completedAt: null });
    expect(await call("GET", "/drafts/WT-1")).toEqual({ status: 200, body: draft });
  });

  it("reopens a draft of an earlier run: new run and members, docs kept, completedAt cleared", async () => {
    const { client, save, later, publish } = await opened();
    await save({ ref: "WT-2", action: "update" });
    expect((await publish()).completedAt).not.toBeNull();
    const next = await later();
    const reopened = await client.drafts.open("WT-1", { runId: next.id, members: members.slice(0, 2) });
    expect(reopened).toMatchObject({ runId: next.id, members: members.slice(0, 2), completedAt: null });
    expect(reopened.docs.map((d) => d.ref)).toEqual(["WT-2", "WT-1"]);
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

  it("returns 409 for PUT, DELETE and the publish steps with a runId that is not the draft's", async () => {
    const { call, client, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    expect((await save({ ref: "WT-2", action: "update" }, "t1", "other")).status).toBe(409);
    expect((await call("DELETE", "/drafts/WT-1/docs/new-a", { runId: "other" })).status).toBe(409);
    const mark = { runId: "other", step: "write" };
    expect((await call("POST", "/drafts/WT-1/docs/WT-2/publish", mark)).status).toBe(409);
    // A pending wakeup, so the 409 comes from the runId and not from a publish that already ended.
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(202);
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const end = { runId: "other", wakeupId: wakeup!.id };
    expect((await call("POST", "/drafts/WT-1/publish/done", end)).status).toBe(409);
    const failure = { step: "check", ref: null, error: "x", changed: [] };
    expect((await call("POST", "/drafts/WT-1/publish/fail", { ...end, failure })).status).toBe(409);
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.id)).toEqual([wakeup!.id]);
    expect(await client.drafts.get("WT-1")).toMatchObject({ publishing: true, publishFailure: null, completedAt: null });
  });

  it("returns 409 for the run that a reopen took the draft from", async () => {
    const { call, client, save, run, later } = await opened();
    const next = await later();
    await client.drafts.open("WT-1", { runId: next.id, members });
    expect((await save({ ref: "WT-2", action: "update" }, "t1", run.id)).status).toBe(409);
    expect((await call("POST", "/drafts/WT-1/publish/done", { runId: run.id, wakeupId: "w" })).status).toBe(409);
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
        writtenAt: null,
        relatedAt: null,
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


  it("returns 404 for an open with an unknown run", async () => {
    const { call } = await setup();
    const res = await call("POST", "/drafts/WT-1", { runId: "missing", members });
    expect(res).toEqual({ status: 404, body: { error: "run not found" } });
  });
});

// POST /drafts/{root}/complete: the user publishes the draft. The runner does the steps.
describe("draft publish", () => {
  it("returns 202 and makes a scoping-complete wakeup for the run of the draft", async () => {
    const { call, client, run, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    const res = await call("POST", "/drafts/WT-1/complete");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ root: "WT-1", publishing: true, completedAt: null, publishFailure: null });
    expect(await client.wakeups.pending({ team: "WT" })).toMatchObject([{ reason: "scoping-complete", runId: run.id, refId: "WT-1" }]);
    expect((await client.drafts.get("WT-1")).publishing).toBe(true);
  });

  it("returns 409 with the refs and their problems when a doc has problems", async () => {
    const { call, client, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    await save({ ref: "new-a", action: "create", markdown: "## What\nOnly this." });
    const res = await call("POST", "/drafts/WT-1/complete");
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("fix the problems of new-a");
    expect(res.body.issues.length).toBeGreaterThan(0);
    expect(res.body.issues.every((i: { path: string }) => i.path === "new-a")).toBe(true);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("returns 409 while a question of the issue is open", async () => {
    const { call, client, run, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    await client.questions.create(questionInput(run.id));
    const res = await call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({ status: 409, body: { error: "answer the open questions of WT-1 first" } });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("checks only the open questions of the root, not one of another issue", async () => {
    const { call, client, run, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    const other = await client.questions.create(questionInput((await agentRun(client, "WT-2")).id));
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(202);
    expect(other.status).toBe("open");
  });

  it("returns 409 when the draft has no spec of the root", async () => {
    const { call, client, save } = await opened();
    await save({ ref: "WT-2", action: "update" });
    const res = await call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({ status: 409, body: { error: "ask the agent for the spec of WT-1 first" } });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  // A draft of the child WT-2 of WT-1, with the spec of WT-2, that is not published.
  async function childDraft(t: Awaited<ReturnType<typeof opened>>) {
    const run = await agentRun(t.client, "WT-2");
    await t.client.drafts.open("WT-2", { runId: run.id, members: [members[1]!] });
    const doc = { runId: run.id, turn: "t1", ref: "WT-2", action: "update", title: "T", markdown: spec };
    expect((await t.call("PUT", "/drafts/WT-2/docs/WT-2", doc)).status).toBe(200);
    // The publish of the child, then the runner ends it with step 5.
    const publish = async () => {
      expect((await t.call("POST", "/drafts/WT-2/complete")).status).toBe(202);
      const wakeup = (await t.client.wakeups.pending({ team: "WT" })).find((w) => w.refId === "WT-2");
      await t.client.drafts.published("WT-2", { runId: run.id, wakeupId: wakeup!.id });
    };
    return { run, publish };
  }

  it("returns 409 for the parent while a child has its own draft that is not published", async () => {
    const t = await opened();
    await t.rooted();
    await childDraft(t);
    const res = await t.call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({
      status: 409,
      body: { error: "WT-2 has its own draft that is not published: publish it first" },
    });
    expect((await t.client.wakeups.pending({ team: "WT" })).filter((w) => w.refId === "WT-1")).toEqual([]);
  });

  it("returns 409 for the parent while the draft of a child belongs to a waiting run", async () => {
    const t = await opened();
    await t.rooted();
    const child = await childDraft(t);
    await t.client.runs.update(child.run.id, { status: "waiting" });
    const res = await t.call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({
      status: 409,
      body: { error: "WT-2 has its own draft that is not published: publish it first" },
    });
  });

  // The statuses of a run that ended: the run of the draft cannot publish it.
  for (const status of ["done", "failed"] as const) {
    it(`returns 202 for the parent while the draft of a child belongs to a run that ended: ${status}`, async () => {
      const t = await opened();
      await t.rooted();
      const child = await childDraft(t);
      await t.client.runs.update(child.run.id, { status, ...(status === "failed" ? { error: "It broke." } : {}) });
      expect((await t.call("POST", "/drafts/WT-1/complete")).status).toBe(202);
    });
  }

  it("returns 202 for the parent while the draft of a child belongs to a stopped run", async () => {
    const t = await opened();
    await t.rooted();
    const child = await childDraft(t);
    await t.client.runs.stop(child.run.id);
    expect((await t.call("POST", "/drafts/WT-1/complete")).status).toBe(202);
  });

  it("returns 409 RUN_IS_STOPPED for the draft of a stopped run, with no wakeup", async () => {
    const t = await opened();
    await t.rooted();
    await t.client.runs.stop(t.run.id);
    expect(await t.call("POST", "/drafts/WT-1/complete")).toEqual({ status: 409, body: { error: RUN_IS_STOPPED } });
    expect((await t.client.wakeups.pending({ team: "WT" })).map((w) => w.reason)).toEqual(["run-stopped"]);
  });

  it("returns 409 for the parent again when a new run on the child opens its draft", async () => {
    const t = await opened();
    await t.rooted();
    const child = await childDraft(t);
    await t.client.runs.update(child.run.id, { status: "done" });
    await t.client.watches.done(child.run.watchId!);
    const next = await agentRun(t.client, "WT-2");
    await t.client.drafts.open("WT-2", { runId: next.id, members: [members[1]!] });
    expect((await t.call("POST", "/drafts/WT-1/complete")).status).toBe(409);
  });

  it("returns 202 for the child while the draft of its parent is not published", async () => {
    const t = await opened();
    await t.rooted();
    await childDraft(t);
    expect((await t.call("POST", "/drafts/WT-2/complete")).status).toBe(202);
  });

  it("returns 202 for the parent after the draft of the child is published", async () => {
    const t = await opened();
    await t.rooted();
    const child = await childDraft(t);
    await child.publish();
    expect((await t.call("POST", "/drafts/WT-1/complete")).status).toBe(202);
  });

  it("returns 404 for a root without a draft", async () => {
    const { call } = await opened();
    expect(await call("POST", "/drafts/WT-9/complete")).toEqual({ status: 404, body: { error: "draft not found" } });
  });

  it("is out of date after a dev, handoff, merge or answer run on the root starts, and returns 409 for the publish", async () => {
    for (const [kind, noun] of [["dev", "a dev"], ["answer", "an answer"]] as const) {
      const { call, client, run, rooted } = await opened();
      await rooted();
      expect((await client.drafts.get("WT-1")).outdated).toBeNull();
      await client.runs.update(run.id, { status: "done" });
      await syncTodo(client);
      await client.runs.create({ watchId: run.watchId!, kind });
      const outdated = `${noun} run on WT-1 started after the scoping run`;
      expect((await client.drafts.get("WT-1")).outdated).toBe(outdated);
      const res = await call("POST", "/drafts/WT-1/complete");
      expect(res).toEqual({ status: 409, body: { error: `the draft is out of date: ${outdated}` } });
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    }
  });

  it("is not out of date for a dev run that started before the scoping run of the draft", async () => {
    const { client, run, later } = await opened();
    await client.runs.update(run.id, { status: "done" });
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    await client.runs.update(dev.id, { status: "done", runner: END_RUNNER });
    const next = await later();
    await client.drafts.open("WT-1", { runId: next.id, members });
    expect((await client.drafts.get("WT-1")).outdated).toBeNull();
  });

  it("is out of date while the root is closed in Linear", async () => {
    const { call, client, rooted } = await opened();
    await rooted();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Done" })]);
    expect((await client.drafts.get("WT-1")).outdated).toBe("WT-1 is Done in Linear");
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(409);
  });

  it("is not out of date when it is published", async () => {
    const { client, publish } = await opened();
    await publish();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Done" })]);
    expect((await client.drafts.get("WT-1")).outdated).toBeNull();
  });

  it("returns 409 when completedAt is set", async () => {
    const { call, publish } = await opened();
    await publish();
    const res = await call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({ status: 409, body: { error: "the draft is published: Linear holds the epic" } });
  });

  it("returns 409 for a save and a drop after the publish ended", async () => {
    const { call, run, save, publish } = await opened();
    await save({ ref: "new-a", action: "create" });
    await publish();
    const published = { status: 409, body: { error: "the draft is published: Linear holds the epic" } };
    expect(await save({ ref: "WT-2", action: "update" })).toEqual(published);
    expect(await call("DELETE", "/drafts/WT-1/docs/new-a", { runId: run.id })).toEqual(published);
  });

  it("returns 409 while a publish waits for the runner", async () => {
    const { call, rooted } = await opened();
    await rooted();
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(202);
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(409);
  });

  it("stores the result of each step on the doc", async () => {
    const { client, run, save, waiting } = await opened();
    await waiting();
    await save({ ref: "new-a", action: "create" });
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "create", linearKey: "WT-40" });
    for (const step of ["write", "relate", "move"] as const) {
      await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step });
    }
    const [doc] = (await client.drafts.get("WT-1")).docs;
    expect(doc).toMatchObject({ linearKey: "WT-40" });
    expect([doc!.writtenAt, doc!.relatedAt, doc!.publishedAt].every((t) => t !== null)).toBe(true);
  });

  it("returns 400 for a create step without linearKey, and 404 for a ref that is not in the draft", async () => {
    const { call, run, save, waiting } = await opened();
    await waiting();
    await save({ ref: "new-a", action: "create" });
    expect((await call("POST", "/drafts/WT-1/docs/new-a/publish", { runId: run.id, step: "create" })).status).toBe(400);
    const res = await call("POST", "/drafts/WT-1/docs/new-b/publish", { runId: run.id, step: "write" });
    expect(res.status).toBe(404);
  });

  it("clears the written, related and published steps on a save, and keeps the created issue", async () => {
    const { client, run, save, waiting } = await opened();
    await waiting();
    await save({ ref: "new-a", action: "create" });
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "create", linearKey: "WT-40" });
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "write" });
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "move" });
    await save({ ref: "new-a", action: "create", title: "Another title" });
    const [doc] = (await client.drafts.get("WT-1")).docs;
    expect(doc).toMatchObject({ linearKey: "WT-40", writtenAt: null, relatedAt: null, publishedAt: null });
  });

  it.each(["update", "cancel"])("returns 400 for the action %s on the issue that the publish made for a create doc", async (action) => {
    const { client, run, save, waiting } = await opened();
    await waiting();
    await save({ ref: "new-a", action: "create" });
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "create", linearKey: "WT-200" });
    // A chat turn after a drift reads the epic with the new child.
    const at = "2026-10-25T10:00:00.000Z";
    await client.drafts.open("WT-1", { runId: run.id, members: [...members, { key: "WT-200", updatedAt: at }] });
    const res = await save({ ref: "WT-200", action });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].message).toBe("WT-200 is the issue of new-a: save new-a");
    expect((await client.drafts.get("WT-1")).docs.map((d) => d.ref)).toEqual(["new-a"]);
  });

  // A proposed child that the publish made in Linear as WT-200.
  async function created() {
    const t = await opened();
    await t.waiting();
    await t.save({ ref: "new-a", action: "create" });
    await t.client.drafts.markDoc("WT-1", "new-a", { runId: t.run.id, step: "create", linearKey: "WT-200" });
    await t.ended();
    return t;
  }

  it("returns 409 for a drop of a proposed child that is in Linear", async () => {
    const { call, client, run } = await created();
    const res = await call("DELETE", "/drafts/WT-1/docs/new-a", { runId: run.id });
    expect(res).toEqual({ status: 409, body: { error: "WT-200 is in Linear: save new-a with the action cancel" } });
    expect((await client.drafts.get("WT-1")).docs.map((d) => d.ref)).toEqual(["new-a"]);
  });

  it("saves a cancel of a proposed child that is in Linear, and keeps its key through a reopen", async () => {
    const { client, run, save } = await created();
    const res = await save({ ref: "new-a", action: "cancel", markdown: "" });
    expect(res.status).toBe(200);
    expect(res.body.docs).toMatchObject([{ ref: "new-a", action: "cancel", markdown: "", linearKey: "WT-200" }]);
    await client.drafts.open("WT-1", { runId: run.id, members: [...members, { key: "WT-200", updatedAt: "2026-10-23T10:00:00.000Z" }] });
    expect((await client.drafts.get("WT-1")).docs).toMatchObject([{ ref: "new-a", action: "cancel", linearKey: "WT-200" }]);
  });

  it("reopens without the issue of a proposed child: deletes its doc and removes it from the blockedBy of the other docs", async () => {
    const { client, run, save, waiting } = await created();
    await save({ ref: "new-b", action: "create", blockedBy: ["new-a"] });
    await save({ ref: "new-c", action: "create" });
    await waiting();
    await client.drafts.markDoc("WT-1", "new-c", { runId: run.id, step: "create", linearKey: "WT-201" });
    await save({ ref: "WT-2", action: "update", blockedBy: ["new-a", "new-c"] });
    const reopened = await client.drafts.open("WT-1", {
      runId: run.id,
      members: [...members, { key: "WT-201", updatedAt: "2026-10-23T10:00:00.000Z" }],
    });
    expect(reopened.docs.map((d) => [d.ref, d.linearKey, d.blockedBy])).toEqual([
      ["new-b", null, []],
      ["new-c", "WT-201", []],
      ["WT-2", null, ["new-c"]],
    ]);
  });

  it("returns 400 for a cancel of a proposed child that is not in Linear", async () => {
    const { client, save } = await opened();
    await save({ ref: "new-a", action: "create" });
    const res = await save({ ref: "new-a", action: "cancel", markdown: "" });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].message).toBe("new-a is not in Linear: drop it");
    expect((await save({ ref: "new-b", action: "cancel", markdown: "" })).body.issues[0].message).toBe(
      "new-b is not in Linear: drop it",
    );
    expect((await client.drafts.get("WT-1")).docs).toMatchObject([{ ref: "new-a", action: "create" }]);
  });

  it("stores a blocker by the key of a new- doc as the new- ref", async () => {
    const { save } = await created();
    const { status, body } = await save({ ref: "new-b", action: "create", blockedBy: ["WT-200"] });
    expect(status).toBe(200);
    expect(body.docs[1]).toMatchObject({ ref: "new-b", blockedBy: ["new-a"] });
  });

  it("stores a blocker by the key and by the new- ref of the same doc once", async () => {
    const { save } = await created();
    const { status, body } = await save({ ref: "new-b", action: "create", blockedBy: ["WT-200", "new-a"] });
    expect(status).toBe(200);
    expect(body.docs[1]).toMatchObject({ ref: "new-b", blockedBy: ["new-a"] });
  });

  it("returns 400 for a new- doc blocked by its own key", async () => {
    const { save } = await created();
    const res = await save({ ref: "new-a", action: "create", blockedBy: ["WT-200"] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toMatchObject({ path: "blockedBy", message: "a cycle: new-a -> new-a" });
  });

  it("returns 400 for a cycle through the key of a new- doc", async () => {
    const { save } = await created();
    expect((await save({ ref: "new-b", action: "create" })).status).toBe(200);
    expect((await save({ ref: "new-a", action: "create", blockedBy: ["new-b"] })).status).toBe(200);
    const res = await save({ ref: "new-b", action: "create", blockedBy: ["WT-200"] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toMatchObject({ path: "blockedBy", message: "a cycle: new-a -> new-b -> new-a" });
  });

  it("returns 400 for a blocker whose doc is a cancel, also by the key of a new- doc", async () => {
    const { save } = await created();
    await save({ ref: "WT-3", action: "cancel", markdown: "" });
    await save({ ref: "new-a", action: "cancel", markdown: "" });
    const res = await save({ ref: "WT-2", action: "update", blockedBy: ["WT-3"] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toEqual({ path: "blockedBy", message: "WT-3 is canceled" });
    const byKey = await save({ ref: "WT-2", action: "update", blockedBy: ["WT-200"] });
    expect(byKey.body.issues[0]).toEqual({ path: "blockedBy", message: "new-a is canceled" });
  });

  it("returns 400 with each canceled blocker", async () => {
    const { save } = await opened();
    await save({ ref: "WT-2", action: "cancel", markdown: "" });
    await save({ ref: "WT-3", action: "cancel", markdown: "" });
    const res = await save({ ref: "new-a", action: "create", blockedBy: ["WT-2", "WT-3"] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toEqual({ path: "blockedBy", message: "WT-2 and WT-3 are canceled" });
  });

  it("stores no blockers for a cancel", async () => {
    const { client, save } = await opened();
    expect((await save({ ref: "WT-3", action: "cancel", markdown: "", blockedBy: ["WT-2"] })).status).toBe(200);
    expect((await save({ ref: "WT-2", action: "cancel", markdown: "" })).status).toBe(200);
    expect((await client.drafts.get("WT-1")).docs.map((d) => [d.ref, d.blockedBy])).toEqual([
      ["WT-3", []],
      ["WT-2", []],
    ]);
  });

  it("saves a cancel blocked by a cancel", async () => {
    const { save } = await opened();
    expect((await save({ ref: "WT-2", action: "cancel", markdown: "" })).status).toBe(200);
    const res = await save({ ref: "WT-3", action: "cancel", markdown: "", blockedBy: ["WT-2"] });
    expect(res.status).toBe(200);
    expect(res.body.docs.map((d: { ref: string; blockedBy: string[] }) => [d.ref, d.blockedBy])).toEqual([
      ["WT-2", []],
      ["WT-3", []],
    ]);
  });

  it("saves a cancel of a ref that a stored cancel doc has as a blocker", async () => {
    const { db, save } = await opened();
    await save({ ref: "WT-3", action: "cancel", markdown: "" });
    await db.update(draftDocs).set({ blockedBy: ["WT-2"] }).where(and(eq(draftDocs.root, "WT-1"), eq(draftDocs.ref, "WT-3")));
    expect((await save({ ref: "WT-2", action: "cancel", markdown: "" })).status).toBe(200);
  });

  // A save of new-b blocked by WT-200 before new-a holds WT-200 stores WT-200 as it is.
  async function blockedByKey() {
    const t = await opened();
    await t.waiting();
    await t.client.drafts.open("WT-1", { runId: t.run.id, members: [...members, { key: "WT-200", updatedAt: "2026-10-23T10:00:00.000Z" }] });
    await t.save({ ref: "new-a", action: "create" });
    expect((await t.save({ ref: "new-b", action: "create", blockedBy: ["WT-200"] })).body.docs[1]).toMatchObject({
      ref: "new-b",
      blockedBy: ["WT-200"],
    });
    await t.client.drafts.markDoc("WT-1", "new-a", { runId: t.run.id, step: "create", linearKey: "WT-200" });
    return t;
  }

  it("returns 400 for a cycle through a key that another doc stored before the create", async () => {
    const { save } = await blockedByKey();
    const res = await save({ ref: "new-a", action: "create", blockedBy: ["new-b"] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toEqual({ path: "blockedBy", message: "a cycle: new-a -> new-b -> new-a" });
  });

  it("returns 400 for a cancel of a new- doc that another doc stored by its key before the create", async () => {
    const { save } = await blockedByKey();
    const res = await save({ ref: "new-a", action: "cancel", markdown: "" });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toEqual({ path: "ref", message: "new-a blocks new-b" });
  });

  it("returns 400 for a cancel of a ref that another doc is blocked by", async () => {
    const { client, save } = await created();
    await save({ ref: "WT-2", action: "update", blockedBy: ["WT-3"] });
    await save({ ref: "WT-3", action: "update", blockedBy: ["WT-200"] });
    const res = await save({ ref: "WT-3", action: "cancel", markdown: "" });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toEqual({ path: "ref", message: "WT-3 blocks WT-2" });
    const byKey = await save({ ref: "new-a", action: "cancel", markdown: "" });
    expect(byKey.body.issues[0]).toEqual({ path: "ref", message: "new-a blocks WT-3" });
    expect((await client.drafts.get("WT-1")).docs.every((d) => d.action !== "cancel")).toBe(true);
  });

  it("returns 409 for the parent while a child draft on the issue of a new- doc is not published", async () => {
    const t = await created();
    await t.rooted();
    const run = await agentRun(t.client, "WT-200");
    await t.client.drafts.open("WT-200", { runId: run.id, members: [{ key: "WT-200", updatedAt: members[0]!.updatedAt }] });
    const res = await t.call("POST", "/drafts/WT-1/complete");
    expect(res).toEqual({
      status: 409,
      body: { error: "WT-200 has its own draft that is not published: publish it first" },
    });
  });

  it("keeps the updatedAt of a write of the publish as linearUpdatedAt when the doc is saved again", async () => {
    const { client, run, save, waiting } = await opened();
    await waiting();
    await save({ ref: "WT-2", action: "update" });
    const written = "2026-10-25T10:00:00.000Z";
    await client.drafts.markDoc("WT-1", "WT-2", { runId: run.id, step: "write", linearUpdatedAt: written });
    expect((await client.drafts.get("WT-1")).docs[0]).toMatchObject({ linearUpdatedAt: written });
    await save({ ref: "WT-2", action: "update", title: "Another title" });
    expect((await client.drafts.get("WT-1")).docs[0]).toMatchObject({ linearUpdatedAt: written, writtenAt: null });
  });

  it("gives the textHash of a write to the member of the doc, and a mark with no textHash keeps it", async () => {
    const { client, run, save, waiting } = await created();
    await waiting();
    const read = "a".repeat(64);
    await client.drafts.open("WT-1", {
      runId: run.id,
      members: [...members.map((m) => ({ ...m, textHash: read })), { key: "WT-200", updatedAt: members[0]!.updatedAt, textHash: read }],
    });
    await save({ ref: "WT-2", action: "update" });
    const written = "b".repeat(64);
    await client.drafts.markDoc("WT-1", "WT-2", { runId: run.id, step: "write", textHash: written });
    // The member of a "new-" doc is the issue that the publish made for it.
    await client.drafts.markDoc("WT-1", "new-a", { runId: run.id, step: "write", textHash: "c".repeat(64) });
    await client.drafts.markDoc("WT-1", "WT-2", { runId: run.id, step: "relate" });
    await client.drafts.markDoc("WT-1", "WT-2", { runId: run.id, step: "write" });
    const hashes = (await client.drafts.get("WT-1")).members.map((m) => [m.key, m.textHash]);
    expect(hashes).toEqual([
      ["WT-1", read],
      ["WT-2", written],
      ["WT-3", read],
      ["WT-200", "c".repeat(64)],
    ]);
  });

  // PGlite runs one transaction at a time, so no test can make an open and a mark overlap. The test pins the
  // SQL: the mark reads the row of the draft with FOR UPDATE before it writes the members. It does not prove
  // that Postgres makes a concurrent open wait.
  it("locks the row of the draft before a mark writes the members", async () => {
    const sent: string[] = [];
    const t = await setup({ logger: { logQuery: (query) => sent.push(query) } });
    const run = await agentRun(t.client, "WT-1");
    await t.client.drafts.open("WT-1", { runId: run.id, members });
    await t.call("PUT", "/drafts/WT-1/docs/WT-2", { runId: run.id, turn: "t1", ref: "WT-2", action: "update", title: "A title", markdown: spec });
    await addWakeup(t.db, { reason: "scoping-complete", runId: run.id, refId: "WT-1" });
    sent.length = 0;
    await t.client.drafts.markDoc("WT-1", "WT-2", { runId: run.id, step: "write", textHash: "b".repeat(64) });
    const draftRow = sent.findIndex((q) => /^select .* from "drafts" where/.test(q));
    expect(sent[draftRow]).toMatch(/ for update$/);
    const write = sent.findIndex((q) => /^update "drafts" set "members"/.test(q));
    expect(write).toBeGreaterThan(draftRow);
  });

  it("returns 400 for a textHash on a step other than write, or one that is not a sha256 hex", async () => {
    const { call, run, save } = await opened();
    await save({ ref: "WT-2", action: "update" });
    const mark = (body: Record<string, unknown>) => call("POST", "/drafts/WT-1/docs/WT-2/publish", { runId: run.id, ...body });
    expect((await mark({ step: "move", textHash: "a".repeat(64) })).status).toBe(400);
    expect((await mark({ step: "write", textHash: "not a hash" })).status).toBe(400);
  });

  it("fails a publish that waits for the runner when the issue leaves its team, then stops the run", async () => {
    const { call, client, run, rooted } = await opened();
    await rooted();
    await client.drafts.complete("WT-1");
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-1"], updatedAt: "2026-10-30T00:00:00.000Z" }),
    ]);

    expect(await client.drafts.get("WT-1")).toMatchObject({
      publishing: false,
      completedAt: null,
      publishFailure: { step: "check", ref: null, error: PUBLISH_ISSUE_LEFT_TEAM, changed: [] },
    });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "failed", error: ISSUE_LEFT_TEAM });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.reason)).toEqual(["run-stopped"]);
    // The publish ended: the runner gets 409 for its next step.
    const end = await call("POST", "/drafts/WT-1/publish/fail", {
      runId: run.id,
      wakeupId: wakeup!.id,
      failure: { step: "relate", ref: "WT-2", error: "late", changed: [] },
    });
    expect(end.status).toBe(409);
  });

  it("fails the publish of a done run of the watch when the issue leaves its team", async () => {
    const { client, run, rooted } = await opened();
    await rooted();
    await client.runs.update(run.id, { status: "done" });
    await client.drafts.complete("WT-1");
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.reason)).toEqual(["scoping-complete"]);
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-1"], updatedAt: "2026-10-30T00:00:00.000Z" }),
    ]);

    expect(await client.drafts.get("WT-1")).toMatchObject({
      publishing: false,
      publishFailure: { step: "check", ref: null, error: PUBLISH_ISSUE_LEFT_TEAM, changed: [] },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done" });
  });

  it("gives 409 for a publish step after the publish ended", async () => {
    const { call, client, run, save, rooted } = await opened();
    await rooted();
    await save({ ref: "WT-2", action: "update" });
    await client.drafts.complete("WT-1");
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const step = () => call("POST", "/drafts/WT-1/docs/WT-2/publish", { runId: run.id, step: "write" });
    expect((await step()).status).toBe(200);

    // The runner reported the end of the publish.
    await client.drafts.failPublish("WT-1", { runId: run.id, wakeupId: wakeup!.id, failure: { step: "relate", ref: "WT-2", error: "Linear is down", changed: [] } });
    expect(await step()).toEqual({ status: 409, body: { error: "the publish of the draft ended" } });

    // The issue left its team: the publish ended (failPublishesOf) and the run stopped.
    await client.drafts.complete("WT-1");
    expect((await step()).status).toBe(200);
    await client.issues.upsert([issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-1"], updatedAt: "2026-10-30T00:00:00.000Z" })]);
    expect((await step()).status).toBe(409);
  });

  it("gives 409 for a publish step of a stopped run, also with a publish that waits", async () => {
    const { call, client, db, run, save } = await opened();
    await save({ ref: "WT-2", action: "update" });
    await client.runs.update(run.id, { status: "waiting" });
    await client.runs.stop(run.id);
    await db.insert(wakeups).values({ id: randomUUID(), reason: "scoping-complete", runId: run.id, refId: "WT-1", createdAt: new Date().toISOString() });
    const res = await call("POST", "/drafts/WT-1/docs/WT-2/publish", { runId: run.id, step: "write" });
    expect(res).toMatchObject({ status: 409, body: { error: RUN_IS_STOPPED } });
  });

  it("stores a failure and acks the wakeup; a new click clears it, and a reopen of a later run clears it", async () => {
    const { call, client, run, later, rooted } = await opened();
    await rooted();
    await client.drafts.complete("WT-1");
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const failure: PublishFailure = { step: "relate", ref: "WT-2", error: "Linear is down", changed: [] };
    const failed = await client.drafts.failPublish("WT-1", { runId: run.id, wakeupId: wakeup!.id, failure });
    expect(failed).toMatchObject({ publishing: false, publishFailure: failure, completedAt: null });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    // The wakeup is acked: a second report gets 409.
    const again = await call("POST", "/drafts/WT-1/publish/fail", { runId: run.id, wakeupId: wakeup!.id, failure });
    expect(again.status).toBe(409);
    expect((await client.drafts.complete("WT-1")).publishFailure).toBeNull();
    const [next] = await client.wakeups.pending({ team: "WT" });
    await client.drafts.failPublish("WT-1", { runId: run.id, wakeupId: next!.id, failure });
    const after = await later();
    expect((await client.drafts.open("WT-1", { runId: after.id, members })).publishFailure).toBeNull();
  });

  it("keeps the changes of a check through a click and a reopen of the same run, until the run read them", async () => {
    const { call, client, run, rooted } = await opened();
    await rooted();
    await client.drafts.complete("WT-1");
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const failure: PublishFailure = { step: "check", ref: null, error: "WT-2 changed.", changed: ["WT-2"] };
    await client.drafts.failPublish("WT-1", { runId: run.id, wakeupId: wakeup!.id, failure });
    expect((await client.drafts.open("WT-1", { runId: run.id, members })).publishFailure).toEqual(failure);
    expect((await client.drafts.complete("WT-1")).publishFailure).toEqual(failure);
    expect((await call("POST", "/drafts/WT-1/publish/read", { runId: "other" })).status).toBe(409);
    expect((await client.drafts.readChanges("WT-1", { runId: run.id })).publishFailure).toBeNull();
  });

  it("sets completedAt and acks the wakeup at step 5", async () => {
    const { client, publish } = await opened();
    const done = await publish();
    expect(done).toMatchObject({ publishing: false, publishFailure: null });
    expect(done.completedAt).not.toBeNull();
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });
});
