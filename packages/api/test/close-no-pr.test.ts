import { describe, expect, it } from "vitest";
import type { Client } from "@watchtower/contract";
import { END_RUNNER, questionInput, setup, startChecks, syncTodo } from "./helpers.ts";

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

// A running scoping run on WT-1 with an open draft of the epic WT-1 and WT-2. prior: makes the watch of WT-1 and
// gives its ID, and the scoping run is a new run of that watch.
async function scoping(prior?: (client: Client) => Promise<string>) {
  const t = await setup();
  const run = prior
    ? await t.client.runs.create({ watchId: await prior(t.client), kind: "scoping" })
    : (await t.client.watches.create({ issue: "WT-1", kind: "scoping" }, { team: "WT" })).run;
  await t.client.runs.update(run.id, { status: "running" });
  await t.client.drafts.open("WT-1", { runId: run.id, members });
  const save = (doc: Record<string, unknown>) =>
    t.call("PUT", `/drafts/WT-1/docs/${doc.ref}`, { runId: run.id, turn: "t1", title: "A title", markdown: spec, ...doc });
  // The publish of the user, then the publish/done call of the runner.
  const publish = async () => {
    await t.client.drafts.complete("WT-1");
    const wakeup = (await t.client.wakeups.pending({ team: "WT" })).find((w) => w.reason === "scoping-complete");
    return t.client.drafts.published("WT-1", { runId: run.id, wakeupId: wakeup!.id });
  };
  const doneAt = async () => (await t.client.watches.get(run.watchId!)).doneAt;
  return { ...t, run, save, publish, doneAt };
}

// A scoping run with a draft of the root and the child WT-2.
async function epic(prior?: (client: Client) => Promise<string>) {
  const t = await scoping(prior);
  expect((await t.save({ ref: "WT-1", action: "update" })).status).toBe(200);
  expect((await t.save({ ref: "WT-2", action: "update" })).status).toBe(200);
  return t;
}

// A scoping run of a new watch of WT-1 that sets the PR and ends done. Gives the ID of the watch.
async function withPr(client: Client): Promise<string> {
  const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
  await client.runs.update(run.id, { status: "running" });
  await client.watches.setPr(run.watchId!, { prUrl: PR(7) });
  await client.runs.update(run.id, { status: "done" });
  return run.watchId!;
}

// A dev run in the watch that sets the PR prUrl. extract: the run records an extraction, and gives its ID. The run
// ends done.
async function devRun(client: Client, watchId: string, prUrl: string, extract = false): Promise<string | null> {
  await syncTodo(client);
  const dev = await client.runs.create({ watchId, kind: "dev" });
  await client.runs.update(dev.id, { status: "running" });
  await client.watches.setPr(watchId, { prUrl });
  const recorded = extract ? await client.extractions.record({ runId: dev.id, ...extraction }) : null;
  await client.runs.update(dev.id, { status: "done", runner: END_RUNNER });
  return recorded?.id ?? null;
}

// A check of a watch with PR 7, a done release with PR 7, and its check run that failed the check and ended. The
// extraction of the failed check keeps the check watch open.
async function failedCheck(client: Client) {
  const source = (await client.watches.create({ issue: "WT-5" }, { team: "WT" })).run;
  await client.runs.update(source.id, { status: "running" });
  await client.watches.setPr(source.watchId!, { prUrl: PR(7) });
  const recorded = await client.checks.record({ runId: source.id, title: "The Asks page lists the asks", body: "GET /asks gives 200." });
  const { run: ops } = await client.ops.start({ action: "release", team: "WT" });
  await client.runs.claim({ kind: "ops", team: "WT" });
  await startChecks(client, await client.releases.finish(ops.id, { status: "done", sha: SHA, failedStep: null, prs: [{ number: 7, title: "PR 7", url: PR(7) }] }));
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

  it("does not close at the publish before the scoping run ends", async () => {
    const { client, run, publish, doneAt } = await epic();
    await publish();
    expect(await doneAt()).toBeNull();
    expect((await client.runs.get(run.id)).status).toBe("running");
  });

  it("stays open at /publish/done while a second run of the watch is queued, and closes when that run ends done", async () => {
    const { client, run, publish, doneAt } = await epic();
    await client.runs.update(run.id, { status: "done" });
    const second = await client.runs.create({ watchId: run.watchId!, kind: "scoping" });
    await publish();
    expect(await doneAt()).toBeNull();
    await client.runs.update(second.id, { status: "running" });
    const ended = await client.runs.update(second.id, { status: "done" });
    expect(await doneAt()).toEqual(ended.updatedAt);
  });

  it("keeps a watch with a PR open after the publish of its scoping run", async () => {
    const { client, run, publish, doneAt } = await epic(withPr);
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).toBeNull();
    const { watch } = await client.watches.merged(run.watchId!, { prUrl: PR(7), mergedAt: "2026-10-28T09:00:00.000Z" });
    expect(watch.mergeDoneAt).not.toBeNull();
  });

  it("keeps a parent watch with a dev run open after the last extraction", async () => {
    // The extraction of the scoping run keeps the watch open, then a dev run of the watch sets a PR.
    const { client, run, publish, doneAt } = await epic();
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).toBeNull();
    await devRun(client, run.watchId!, PR(8));
    await client.extractions.drop(recorded.id);
    expect(await doneAt()).toBeNull();

    // The parent watch closed, the user opens it again, and a dev run sets a PR and records an extraction.
    const other = await epic();
    await other.client.runs.update(other.run.id, { status: "done" });
    await other.publish();
    expect(await other.doneAt()).not.toBeNull();
    await other.client.watches.reopen(other.run.watchId!);
    const extractionId = await devRun(other.client, other.run.watchId!, PR(9), true);
    await other.client.extractions.drop(extractionId!);
    expect(await other.doneAt()).toBeNull();
  });

  it("keeps a parent watch with a dev run and no PR open after the last extraction", async () => {
    // The extraction of the scoping run keeps the watch open. A dev run of the watch fails and sets no PR.
    const { client, run, publish, doneAt } = await epic();
    const recorded = await client.extractions.record({ runId: run.id, ...extraction });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).toBeNull();
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    await client.runs.update(dev.id, { status: "running" });
    await client.runs.update(dev.id, { status: "failed" });
    expect((await client.watches.get(run.watchId!)).prUrl).toBeNull();
    await client.extractions.drop(recorded.id);
    expect(await doneAt()).toBeNull();
  });

  it("a parent watch that closes drops its waiting checks with the no-pr reason", async () => {
    const { client, run, publish, doneAt } = await epic();
    const recorded = await client.checks.record({ runId: run.id, title: "The Asks page lists the asks", body: "GET /asks gives 200." });
    await client.runs.update(run.id, { status: "done" });
    await publish();
    expect(await doneAt()).not.toBeNull();
    expect(await client.watches.checks(run.watchId!)).toEqual([
      expect.objectContaining({ id: recorded.id, status: "dropped", resultBody: "The watch closed with no PR, so no release brings it." }),
    ]);
  });

  // A chat-reply wakeup with no ack is a blocker of Mark done (messageWaits), so closeWaits finds no such wakeup at the
  // close. The resume of the run gives the message to the agent, and the end of the run closes the watch.
  it("stays open while a chat-reply wakeup has no ack, and closes when the resumed run ends done", async () => {
    const { client, run, publish, doneAt } = await epic();
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    const message = await client.watches.addMessage(run.watchId!, { text: "Also check the logs." });
    await publish();
    expect(await doneAt()).toBeNull();
    const [reply] = await client.wakeups.pending({ team: "WT" });
    expect(reply).toMatchObject({ reason: "chat-reply", runId: run.id, refId: message.id });
    await client.wakeups.ack(reply!.id, { delivered: true });
    await client.runs.update(run.id, { status: "running" });
    const ended = await client.runs.update(run.id, { status: "done" });
    expect(await doneAt()).toEqual(ended.updatedAt);
  });

  // A failed ack is sent again on a later poll, also after the end of the turn. The delivered ack then closes the
  // watch (closeWatchAfterAck).
  it("closes at the ack of a chat-reply wakeup that comes after the end of the resumed run", async () => {
    const { client, run, publish, doneAt } = await epic();
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.addMessage(run.watchId!, { text: "Also check the logs." });
    await publish();
    const [reply] = await client.wakeups.pending({ team: "WT" });
    expect(reply).toMatchObject({ reason: "chat-reply", runId: run.id });
    await client.runs.update(run.id, { status: "running", wakeupId: reply!.id });
    await client.runs.update(run.id, { status: "done" });
    expect(await doneAt()).toBeNull();
    await client.wakeups.ack(reply!.id, { delivered: true });
    expect(await doneAt()).not.toBeNull();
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
    await client.extractions.file(extractionId);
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
    await client.extractions.file(b.id);
    await client.extractions.link(b.id, { issue: "WT-9" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
  });

  it("keeps a dev watch with no merged PR open", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
