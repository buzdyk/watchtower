import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiRequestError, CANCELED_BY_USER, isCanceled, RUN_IS_STOPPED, type Client } from "@watchtower/contract";
import { runs, wakeups, watches } from "../src/db/schema.ts";
import { setup } from "./helpers.ts";

// POST /runs/:id/cancel (WT-925): the user cancels a queued run before a claim.

type Setup = Awaited<ReturnType<typeof setup>>;

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

async function expect409(promise: Promise<unknown>, message: string | RegExp) {
  const err = await errorOf(promise);
  expect(err).toBeInstanceOf(ApiRequestError);
  expect(err).toMatchObject({ status: 409, message });
}

const pendingOf = async (client: Client, runId: string) => (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === runId);

// A queued ops run in a watch without an issue, written to the store.
async function queuedOps({ db }: Setup) {
  const at = new Date().toISOString();
  const watchId = randomUUID();
  await db.insert(watches).values({ id: watchId, issue: null, team: "WT", createdAt: at });
  const id = randomUUID();
  await db.insert(runs).values({ id, watchId, issue: null, kind: "ops", opsAction: "pull", prompt: "", status: "queued", createdAt: at, updatedAt: at, statusAt: at });
  return id;
}

describe("POST /runs/:id/cancel", () => {
  it("fails a queued run with stoppedAt in one write, and the claim does not take it", async () => {
    const { call, client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(run.status).toBe("queued");
    const { status, body } = await call("POST", `/runs/${run.id}/cancel`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "failed", error: CANCELED_BY_USER, stoppedAt: expect.any(String), claimedAt: null });
    expect(body.stoppedAt).toBe(body.updatedAt);
    expect(body.statusAt).toBe(body.updatedAt);
    expect(isCanceled(body)).toBe(true);
    expect(await client.runs.get(run.id)).toEqual(body);
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    expect((await client.runs.get(run.id)).status).toBe("failed");
  });

  it("lets Mark done of the watch go on, which a queued run refuses", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await errorOf(client.watches.done(run.watchId!))) as ApiRequestError).toMatchObject({ status: 409 });
    await client.runs.cancel(run.id);
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });

  it("lets Close of the chat go on", async () => {
    const { client } = await setup();
    const { run } = await client.chats.start({ prompt: "Look into the logs" });
    expect(run.status).toBe("queued");
    await client.runs.cancel(run.id);
    expect((await client.chats.close(run.chatId!)).closedAt).not.toBeNull();
  });

  it("acks each pending wakeup of the run with delivered false, and gives the runner a run-stopped wakeup", async () => {
    const { client, db } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const restarted = randomUUID();
    await db.insert(wakeups).values({ id: restarted, runId: run.id, reason: "runner-restarted", refId: run.id, createdAt: new Date().toISOString() });
    await client.runs.cancel(run.id);
    expect((await db.select().from(wakeups).where(eq(wakeups.id, restarted)))[0]).toMatchObject({ ackedAt: expect.any(String), delivered: false });
    expect(await pendingOf(client, run.id)).toEqual([expect.objectContaining({ reason: "run-stopped", refId: run.id })]);
  });

  it("clears the force and the hold of the run", async () => {
    const { client, db } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.startNow(run.id);
    await db.update(runs).set({ heldBy: ["WT-2"], heldByPaths: [{ issue: "WT-3", paths: ["docs/"] }] }).where(eq(runs.id, run.id));
    expect(await client.runs.cancel(run.id)).toMatchObject({ forcedAt: null, heldBy: [], heldByPaths: [] });
  });

  it("returns 409 with the status when a claim came first, with no write", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await client.runs.claim({ team: "WT" }))?.id).toBe(run.id);
    const before = await client.runs.get(run.id);
    await expect409(client.runs.cancel(run.id), "only a queued run can be canceled; the run is running");
    expect(await client.runs.get(run.id)).toEqual(before);
    expect(await pendingOf(client, run.id)).toEqual([]);
  });

  it.each(["waiting", "done"] as const)("returns 409 for a %s run", async (status) => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "running" });
    await client.runs.update(run.id, { status });
    await expect409(client.runs.cancel(run.id), `only a queued run can be canceled; the run is ${status}`);
  });

  it("returns 409 for a second cancel, and the canceled run does not become active again", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.cancel(run.id);
    await expect409(client.runs.cancel(run.id), "only a queued run can be canceled; the run is failed");
    await expect409(client.runs.update(run.id, { status: "running" }), RUN_IS_STOPPED);
    await expect409(client.runs.update(run.id, { status: "queued" }), RUN_IS_STOPPED);
    expect((await client.runs.get(run.id)).status).toBe("failed");
  });

  it("returns 409 for an ops run, with no write, and 404 for a run that does not exist", async () => {
    const t = await setup();
    const id = await queuedOps(t);
    const before = await t.client.runs.get(id);
    await expect409(t.client.runs.cancel(id), "an ops run cannot be canceled");
    expect(await t.client.runs.get(id)).toEqual(before);
    expect((await t.call("POST", `/runs/${randomUUID()}/cancel`)).status).toBe(404);
  });

  it("gives the feed a run-failed event of the user with the text canceled", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.cancel(run.id);
    const page = await client.feed({ actor: "user" });
    expect(page.events.find((e) => e.id === `run:${run.id}-failed`)).toMatchObject({
      actor: "user",
      via: null,
      kind: "run-failed",
      text: "Scoping run canceled.",
      detail: CANCELED_BY_USER,
    });
  });

  it("gives the feed a run-failed event of the agent with the text failed, for a run that fails with the cancel error and no stop", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await client.runs.claim({ team: "WT" }))?.id).toBe(run.id);
    await client.runs.update(run.id, { status: "failed", error: CANCELED_BY_USER });
    expect((await client.runs.get(run.id)).stoppedAt).toBeNull();
    const page = await client.feed({});
    const event = page.events.find((e) => e.id === `run:${run.id}-failed`);
    expect(event).toMatchObject({ actor: "agent", kind: "run-failed", detail: CANCELED_BY_USER });
    expect(event?.text).toMatch(/run failed/);
  });
});
