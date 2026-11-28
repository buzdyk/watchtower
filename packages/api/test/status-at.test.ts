import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatBefore, Client, PutRunStack } from "@watchtower/contract";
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
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch, run: first } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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

  it("is the time before a chat turn on a done run that ends done after writes that keep the status, and the change to running during the turn", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const t1 = tick();
    await client.runs.update(run.id, { status: "done" });
    const t2 = tick();
    const worktree = "/repos/watchtower/.worktrees/wt-1";
    const turn = await client.runs.update(run.id, { status: "running", error: null, worktree, chatBefore: { status: "done", error: null } });
    expect(turn.statusAt).toBe(t2);
    expect(await statusAtOf(client, run.id)).toBe(t2);
    // A write during the turn that keeps the status does not change statusAt.
    tick();
    expect((await client.runs.update(run.id, { sdkSessionId: "sdk-1" })).statusAt).toBe(t2);
    tick();
    expect((await client.runs.putStack(run.id, report)).statusAt).toBe(t2);
    tick();
    expect((await client.runs.update(run.id, { status: "done", error: null })).statusAt).toBe(t1);
    expect(await statusAtOf(client, run.id)).toBe(t1);
  });

  it("does not take the time before the turn from the body of the change to running", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const t1 = tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    const sent = { status: "done", error: null, statusAt: "2020-01-01T00:00:00.000Z", turnAt: "2020-01-01T00:00:00.000Z" } as ChatBefore;
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: sent });
    tick();
    expect((await client.runs.update(run.id, { status: "done" })).statusAt).toBe(t1);
  });

  it("is the time before a chat turn on a waiting run that ends waiting", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.questions.create(questionInput(run.id));
    const t1 = tick();
    await client.runs.update(run.id, { status: "waiting" });
    const t2 = tick();
    const turn = await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "waiting", error: null } });
    expect(turn.statusAt).toBe(t2);
    tick();
    expect((await client.runs.update(run.id, { status: "waiting" })).statusAt).toBe(t1);
    expect(await statusAtOf(client, run.id)).toBe(t1);
  });

  it("is the time before the chat turn at the end of its restart turn after an interrupt", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const t1 = tick();
    await client.runs.update(run.id, { status: "failed", error: "boom" });
    tick();
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "failed", error: "boom" } });
    const cut = tick();
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).statusAt).toBe(cut);
    const t4 = tick();
    const restart = await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "failed", error: "boom" } });
    expect(restart.statusAt).toBe(t4);
    tick();
    expect((await client.runs.update(run.id, { status: "failed", error: "boom" })).statusAt).toBe(t1);
  });
});

describe("chatBefore in a run of the api", () => {
  it("has only status and error in each read of the run after a chat turn changes to running", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    const sent = { status: "running", error: null, chatBefore: { status: "done", error: null } };
    const shown = { status: "done", error: null };
    expect((await call("PATCH", `/runs/${run.id}`, sent)).body.chatBefore).toEqual(shown);
    expect((await call("GET", `/runs/${run.id}`)).body.chatBefore).toEqual(shown);
    expect((await call("GET", "/runs")).body.find((r: { id: string }) => r.id === run.id).chatBefore).toEqual(shown);
    expect((await call("GET", `/watches/${run.watchId}`)).body.runs[0].chatBefore).toEqual(shown);
    const row = (await call("GET", "/in-progress")).body.find((r: { latestRun: { id: string } | null }) => r.latestRun?.id === run.id);
    expect(row.latestRun.chatBefore).toEqual(shown);
  });
});

describe("statusAt at the end of a turn that changes the status", () => {
  it("is the time of the end of a chat turn that ends in a status other than that of chatBefore", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "done", error: null } });
    const t3 = tick();
    expect((await client.runs.update(run.id, { status: "failed", error: "boom" })).statusAt).toBe(t3);
    expect(await statusAtOf(client, run.id)).toBe(t3);
  });

  it("is the time of the end of a turn of a claim, after a chat turn that ended in the status of chatBefore", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.claim({ team: "WT" });
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "done", error: null } });
    tick();
    await client.runs.update(run.id, { status: "queued" });
    tick();
    await client.runs.claim({ team: "WT" });
    const end = tick();
    expect((await client.runs.update(run.id, { status: "done" })).statusAt).toBe(end);
  });

  it("is the time of the end of a turn with no chatBefore, after a chat turn", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "done", error: null } });
    tick();
    await client.runs.update(run.id, { status: "done" });
    tick();
    await client.runs.update(run.id, { status: "running", error: null });
    const end = tick();
    expect((await client.runs.update(run.id, { status: "done" })).statusAt).toBe(end);
  });
});
