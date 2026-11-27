import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiRequestError, INTERRUPT_LIMIT, type Run } from "@watchtower/contract";
import { runs, watches } from "../src/db/schema.ts";
import { setup, startRun } from "./helpers.ts";

type Setup = Awaited<ReturnType<typeof setup>>;

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

async function expect409(promise: Promise<unknown>, message: string) {
  const err = await errorOf(promise);
  expect(err).toBeInstanceOf(ApiRequestError);
  expect(err).toMatchObject({ status: 409, message });
}

// A queued ops run in a watch without an issue, written to the store.
async function queuedOps({ db }: Setup) {
  const at = new Date().toISOString();
  const watchId = randomUUID();
  await db.insert(watches).values({ id: watchId, issue: null, team: "WT", createdAt: at });
  const id = randomUUID();
  await db.insert(runs).values({ id, watchId, issue: null, kind: "ops", opsAction: "pull", prompt: "", status: "queued", createdAt: at, updatedAt: at, statusAt: at });
  return id;
}

describe("POST /runs/:id/start-now", () => {
  it("sets forcedAt on a queued run", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    expect(run.forcedAt).toBeNull();
    const { status, body } = await call("POST", `/runs/${run.id}/start-now`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "queued", forcedAt: expect.any(String) });
    expect((body as Run).forcedAt).toBe((body as Run).updatedAt);
    expect(await client.runs.get(run.id)).toEqual(body);
  });

  it("keeps the forcedAt of a forced queued run on a second press", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    const first = await client.runs.startNow(run.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await client.runs.startNow(run.id);
    expect(second.forcedAt).toBe(first.forcedAt);
    expect(second).toEqual(first);
  });

  it("returns 409 for a run that is not queued, with no write", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });
    await expect409(client.runs.startNow(run.id), "only a queued run can start now; the run is running");
    expect((await client.runs.get(run.id)).forcedAt).toBeNull();
  });

  it("returns 409 for an ops run, with no write", async () => {
    const t = await setup();
    const id = await queuedOps(t);
    await expect409(t.client.runs.startNow(id), "an ops run cannot start now");
    expect((await t.client.runs.get(id)).forcedAt).toBeNull();
  });

  it("returns 404 for a run that does not exist", async () => {
    const { call } = await setup();
    expect((await call("POST", `/runs/${randomUUID()}/start-now`)).status).toBe(404);
  });

  it("keeps forcedAt while the run waits, and clears it when the run ends", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    const { forcedAt } = await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT" });
    expect((await client.runs.update(run.id, { status: "waiting" })).forcedAt).toBe(forcedAt);
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.update(run.id, { status: "done" })).forcedAt).toBeNull();
  });

  it("clears forcedAt on a stop", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT" });
    expect((await client.runs.stop(run.id)).forcedAt).toBeNull();
  });

  it("clears forcedAt when the run fails", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT" });
    expect((await client.runs.update(run.id, { status: "failed", error: "The agent failed." })).forcedAt).toBeNull();
  });

  it("clears forcedAt when the close of the chat ends its waiting run", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT", chat: true });
    expect((await client.runs.update(run.id, { status: "waiting" })).forcedAt).not.toBeNull();
    await client.chats.close(chat.id);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done", forcedAt: null });
  });

  it("clears forcedAt and the hold when Mark done ends the run that waits for the publish of its draft", async () => {
    const { client, db } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT" });
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    expect((await client.runs.update(run.id, { status: "waiting" })).forcedAt).not.toBeNull();
    await db.update(runs).set({ heldBy: ["WT-2"], heldByPaths: [{ issue: "WT-3", paths: ["docs/"] }] }).where(eq(runs.id, run.id));
    await client.watches.done(run.watchId!);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done", forcedAt: null, heldBy: [], heldByPaths: [] });
  });

  it("clears forcedAt when the run fails at the limit of the interrupts in a row", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.startNow(run.id);
    await client.runs.claim({ team: "WT" });
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      expect((await client.runs.interrupt(run.id, "The runner stopped.")).forcedAt).not.toBeNull();
      for (const w of (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id)) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    expect(await client.runs.interrupt(run.id, "The runner stopped.")).toMatchObject({ status: "failed", forcedAt: null });
  });
});

describe("the claim of forced runs", () => {
  it("gives the forced runs first, the oldest force first, then the other runs", async () => {
    const { client } = await setup();
    const a = await startRun(client, "WT-1");
    const b = await startRun(client, "WT-2");
    const c = await startRun(client, "WT-3");
    await client.runs.startNow(c.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await client.runs.startNow(b.id);
    const order = [];
    for (let i = 0; i < 3; i++) order.push((await client.runs.claim({ team: "WT" }))!.id);
    expect(order).toEqual([c.id, b.id, a.id]);
  });

  it("gives only a forced run to a claim with forced=true", async () => {
    const { call, client } = await setup();
    const a = await startRun(client, "WT-1");
    const b = await startRun(client, "WT-2");
    expect(await client.runs.claim({ team: "WT", forced: true })).toBeNull();
    await client.runs.startNow(b.id);
    expect(await client.runs.claim({ team: "WT", forced: true })).toMatchObject({ id: b.id, status: "running" });
    expect(await call("POST", "/runs/claim?team=WT&forced=true")).toEqual({ status: 204, body: null });
    expect((await client.runs.get(a.id)).status).toBe("queued");
    expect((await call("POST", "/runs/claim?team=WT&forced=yes")).status).toBe(400);
  });

  it("skips a forced run that a blocker holds, as any held run", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.update(run.id, { heldBy: ["WT-7"] });
    await client.runs.startNow(run.id);
    expect(await client.runs.claim({ team: "WT", forced: true })).toBeNull();
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    await client.runs.update(run.id, { heldBy: [] });
    expect(await client.runs.claim({ team: "WT", forced: true })).toMatchObject({ id: run.id });
  });

  // A forced run is not held for an overlap of paths (ADR 0042): the claim does not wait for the runner to clear it.
  it("claims a forced run that an overlap of paths holds", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.update(run.id, { heldByPaths: [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }] });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    await client.runs.startNow(run.id);
    expect(await client.runs.claim({ team: "WT", forced: true })).toMatchObject({ id: run.id, status: "running", heldByPaths: [] });
  });
});
