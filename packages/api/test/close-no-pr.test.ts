import { describe, expect, it } from "vitest";
import type { Client } from "@watchtower/contract";
import { questionInput, setup } from "./helpers.ts";

// A watch with no PR closes when its work is over. A parent watch closes when its draft is published with a child. A
// check, ops or parent watch that unfiled extractions kept open closes when the last one is filed or dropped.

const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
const members = [
  { key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" },
  { key: "WT-2", updatedAt: "2026-10-21T10:00:00.000Z" },
];
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;
const SHA = "a".repeat(40);
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;

// A running scoping run on WT-1 with an open draft of the epic WT-1 and WT-2.
async function scoping() {
  const t = await setup();
  const { run } = await t.client.watches.create({ issue: "WT-1", kind: "scoping" });
  await t.client.runs.update(run.id, { status: "running" });
  await t.client.drafts.open("WT-1", { runId: run.id, members });
  const save = (doc: Record<string, unknown>) =>
    t.call("PUT", `/drafts/WT-1/docs/${doc.ref}`, { runId: run.id, turn: "t1", title: "A title", markdown: spec, ...doc });
  // The publish of the user, then the runner ends it with step 5.
  const publish = async () => {
    await t.client.drafts.complete("WT-1");
    const [wakeup] = await t.client.wakeups.pending({ team: "WT" });
    return t.client.drafts.published("WT-1", { runId: run.id, wakeupId: wakeup!.id });
  };
  const doneAt = async () => (await t.client.watches.get(run.watchId!)).doneAt;
  return { ...t, run, save, publish, doneAt };
}

// A scoping run with a draft of the root and the child WT-2.
async function epic() {
  const t = await scoping();
  expect((await t.save({ ref: "WT-1", action: "update" })).status).toBe(200);
  expect((await t.save({ ref: "WT-2", action: "update" })).status).toBe(200);
  return t;
}

// A check of a watch with PR 7, a done release with PR 7, and its check run that failed the check and ended. The
// extraction of the failed check keeps the check watch open.
async function failedCheck(client: Client) {
  const source = (await client.watches.create({ issue: "WT-5" })).run;
  await client.runs.update(source.id, { status: "running" });
  await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
  const recorded = await client.checks.record({ runId: source.id, title: "The Asks page lists the asks", body: "GET /asks gives 200." });
  const { run: ops } = await client.ops.start({ action: "release", team: "WT" });
  await client.runs.claim({ kind: "ops", team: "WT" });
  await client.releases.finish(ops.id, { status: "done", sha: SHA, failedStep: null, prs: [{ number: 7, title: "PR 7", url: PR(7) }] });
  await client.runs.update(ops.id, { status: "done" });
  const checkRun = (await client.runs.claim({ team: "WT" }))!;
  expect(checkRun.kind).toBe("check");
  const failed = await client.checks.result(recorded.id, { runId: checkRun.id, result: "failed", body: "GET /asks gave 500." });
  await client.runs.update(checkRun.id, { status: "done" });
  expect((await client.watches.get(checkRun.watchId!)).doneAt).toBeNull();
  return { checkRun, extractionId: failed.extractionId! };
}

describe("close of a parent watch", () => {
  it("closes at the end of the scoping run when the draft is published with a child", async () => {
    const { client, run, publish, doneAt } = await epic();
    await publish();
    expect(await doneAt()).toBeNull();
    const ended = await client.runs.update(run.id, { status: "done" });
    expect(await doneAt()).toEqual(ended.updatedAt);
  });

  it("closes at /publish/done when the scoping run already ended done", async () => {
    const { client, run, publish, doneAt } = await epic();
    await client.runs.update(run.id, { status: "done" });
    expect(await doneAt()).toBeNull();
    const draft = await publish();
    expect(await doneAt()).toEqual(draft.completedAt);
  });

  it("closes when the child is a new issue of the publish", async () => {
    const { client, run, save, publish, doneAt } = await scoping();
    await save({ ref: "WT-1", action: "update" });
    await save({ ref: "new-a", action: "create" });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).not.toBeNull();
  });

  it("stays open with an open question, and with an unfiled extraction until its drop", async () => {
    const { client, run, doneAt } = await epic();
    await client.drafts.complete("WT-1");
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.drafts.published("WT-1", { runId: run.id, wakeupId: wakeup!.id });
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "done" });
    expect(await doneAt()).toBeNull();

    const other = await epic();
    const recorded = await other.client.extractions.record({ runId: other.run.id, ...extraction });
    await other.client.runs.update(other.run.id, { status: "done" });
    await other.publish();
    expect(await other.doneAt()).toBeNull();
    await other.client.extractions.drop(recorded.id);
    expect(await other.doneAt()).not.toBeNull();
  });

  it("stays open at the publish while the scoping run is active", async () => {
    const { client, run, publish, doneAt } = await epic();
    await publish();
    expect(await doneAt()).toBeNull();
    expect((await client.runs.get(run.id)).status).toBe("running");
  });

  it("stays open with a draft of the root alone", async () => {
    const { client, run, save, publish, doneAt } = await scoping();
    await save({ ref: "WT-1", action: "update" });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).toBeNull();
  });

  it("stays open when each child is a cancel", async () => {
    const { client, run, save, publish, doneAt } = await scoping();
    await save({ ref: "WT-1", action: "update" });
    expect((await save({ ref: "WT-2", action: "cancel", markdown: "" })).status).toBe(200);
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).toBeNull();
  });

  it("stays open after the user opens it again, until the close comes again", async () => {
    const { client, run, publish, doneAt } = await epic();
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).not.toBeNull();
    expect((await client.watches.reopen(run.watchId!)).doneAt).toBeNull();
    expect(await doneAt()).toBeNull();
    // A new extraction of the run, then its drop: the watch closes again.
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await doneAt()).toBeNull();
    await client.extractions.drop(recorded.id);
    expect(await doneAt()).not.toBeNull();
  });
});

describe("close after the last unfiled extraction", () => {
  it("closes a check watch when the extraction of the failed check is dropped", async () => {
    const { client } = await setup();
    const { checkRun, extractionId } = await failedCheck(client);
    await client.extractions.drop(extractionId);
    expect((await client.watches.get(checkRun.watchId!)).doneAt).not.toBeNull();
  });

  it("closes a check watch when the extraction of the failed check is filed", async () => {
    const { client } = await setup();
    const { checkRun, extractionId } = await failedCheck(client);
    await client.extractions.link(extractionId, { issue: "WT-9" });
    expect((await client.watches.get(checkRun.watchId!)).doneAt).not.toBeNull();
  });

  it("closes an ops watch only after its last unfiled extraction", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const a = await client.extractions.record({ runId: run.id, ...extraction });
    const b = await client.extractions.record({ runId: run.id, ...extraction, title: "Log the sync" });
    await client.runs.update(run.id, { status: "done" });
    await client.extractions.drop(a.id);
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    await client.extractions.link(b.id, { issue: "WT-9" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
  });

  it("keeps a dev watch with no merged PR open", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "running" });
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.runs.update(run.id, { status: "done" });
    await client.extractions.drop(recorded.id);
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
  });

  it("keeps a scoping watch with no published child open", async () => {
    const { client, run, save, publish, doneAt } = await scoping();
    await save({ ref: "WT-1", action: "update" });
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    await client.extractions.drop(recorded.id);
    expect(await doneAt()).toBeNull();
  });
});
