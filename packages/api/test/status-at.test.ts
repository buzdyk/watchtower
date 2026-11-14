import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client, PutRunStack } from "@watchtower/contract";
import { agentRun, questionInput, setup, syncTodo } from "./helpers.ts";

// Each write of a test is one minute after the one before it, so a statusAt that a write sets differs from each
// earlier time.
let clock = Date.parse("2026-11-01T10:00:00.000Z");
const tick = () => {
  clock += 60_000;
  vi.setSystemTime(new Date(clock));
  return new Date(clock).toISOString();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  tick();
});

afterEach(() => {
  vi.useRealTimers();
});

const report: PutRunStack = { project: "watchtower-wt-1", services: [], worktreeRunnerPid: null, error: null };

// The statusAt of the run in each read: GET /runs/:id, GET /runs, and GET /in-progress for a run of a watch.
async function statusAtOf(client: Client, id: string): Promise<string> {
  const run = await client.runs.get(id);
  expect((await client.runs.list()).find((r) => r.id === id)?.statusAt).toBe(run.statusAt);
  if (run.watchId !== null) {
    const row = (await client.inProgress.list()).find((r) => r.latestRun?.id === id);
    if (row) expect(row.latestRun!.statusAt).toBe(run.statusAt);
  }
  return run.statusAt;
}

describe("statusAt of a new run", () => {
  it("is the createdAt of the queued run of a watch, of POST /runs, of a chat and of an ops run", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    expect(run).toMatchObject({ status: "queued", statusAt: run.createdAt });
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    const dev = await client.runs.create({ watchId: watch.id, kind: "dev" });
    expect(dev).toMatchObject({ status: "queued", statusAt: dev.createdAt });
    const { run: chat } = await client.chats.start({ prompt: "Look into the logs" });
    expect(chat).toMatchObject({ status: "queued", statusAt: chat.createdAt });
    const { run: ops } = await client.ops.start({ action: "pull", team: "WT" });
    expect(ops).toMatchObject({ status: "queued", statusAt: ops.createdAt });
    for (const r of [dev, chat, ops]) expect(await statusAtOf(client, r.id)).toBe(r.createdAt);
  });
});

describe("statusAt on a change of status", () => {
  it("is the time of the claim, of each PATCH that changes the status, and of an interrupt", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" });
    let at = tick();
    const claimed = await client.runs.claim({ team: "WT" });
    expect(claimed).toMatchObject({ id: run.id, status: "running", statusAt: at });
    for (const status of ["waiting", "running", "done", "running", "failed", "queued"] as const) {
      at = tick();
      expect(await client.runs.update(run.id, { status })).toMatchObject({ status, statusAt: at });
      expect(await statusAtOf(client, run.id)).toBe(at);
    }
    await client.runs.update(run.id, { status: "running" });
    at = tick();
    expect(await client.runs.interrupt(run.id, "The runner stopped.")).toMatchObject({ status: "interrupted", statusAt: at });
    expect(await statusAtOf(client, run.id)).toBe(at);
  });

  it("is the time of the fail at the interrupt limit", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) {
      await client.runs.interrupt(run.id, "The runner stopped.");
      for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    const at = tick();
    expect(await client.runs.interrupt(run.id, "The runner stopped.")).toMatchObject({ status: "failed", statusAt: at });
  });

  it("is the time of a stop", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const at = tick();
    expect(await client.runs.stop(run.id)).toMatchObject({ status: "failed", statusAt: at });
    expect(await statusAtOf(client, run.id)).toBe(at);
  });

  it("is the time of the close of a chat that ends its waiting run", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "running" });
    tick();
    await client.runs.update(run.id, { status: "waiting" });
    const at = tick();
    await client.chats.close(chat.id);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done", statusAt: at });
  });

  it("is the time of Mark done that ends a run that waits for the publish of its draft", async () => {
    const { client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    tick();
    await client.runs.update(run.id, { status: "waiting" });
    const at = tick();
    await client.watches.done(run.watchId!);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done", statusAt: at });
  });
});

describe("statusAt on a write that keeps the status", () => {
  it("does not change on a heartbeat, a stack report, a start now or a PATCH with no status", async () => {
    const { client } = await setup();
    const { watch, run: first } = await client.watches.create({ issue: "WT-1" });
    tick();
    await client.runs.update(first.id, { status: "done" });
    const queued = await client.runs.create({ watchId: watch.id, kind: "scoping" });
    tick();
    expect((await client.runs.startNow(queued.id)).statusAt).toBe(queued.statusAt);
    const at = tick();
    await client.runs.update(queued.id, { status: "running", worktree: "/repos/watchtower/.worktrees/wt-1" });
    tick();
    const beat = await client.runs.heartbeat(queued.id);
    expect(beat.lastHeartbeatAt).not.toBe(at);
    expect(beat.statusAt).toBe(at);
    tick();
    expect((await client.runs.putStack(queued.id, report)).statusAt).toBe(at);
    tick();
    const patched = await client.runs.update(queued.id, { sdkSessionId: "sdk-1" });
    expect(patched.updatedAt).not.toBe(at);
    expect(patched.statusAt).toBe(at);
    expect(await statusAtOf(client, queued.id)).toBe(at);
  });

  it("does not change on a PATCH with the same status", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (const status of ["done", "failed", "queued"] as const) {
      const at = tick();
      await client.runs.update(run.id, { status });
      tick();
      const same = await client.runs.update(run.id, { status, error: "again" });
      expect(same).toMatchObject({ status, error: "again", statusAt: at });
      expect(same.updatedAt).not.toBe(at);
    }
  });

  it("does not change at the end of a chat turn whose status is that of chatBefore, with no change", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.questions.create(questionInput(run.id));
    const at = tick();
    await client.runs.update(run.id, { status: "waiting" });
    // The end of a turn that leaves the run waiting: a waiting run stays waiting.
    tick();
    expect((await client.runs.update(run.id, { status: "waiting" })).statusAt).toBe(at);
    // A turn that ends done on a run that is done, with the status and the error of chatBefore.
    const done = tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    expect((await client.runs.update(run.id, { status: "done", error: null })).statusAt).toBe(done);
    expect(await statusAtOf(client, run.id)).toBe(done);
  });
});
