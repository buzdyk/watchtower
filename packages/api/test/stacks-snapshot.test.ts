import { describe, expect, it, vi } from "vitest";
import type { Client, PutStacks } from "@watchtower/contract";
import { setup, startRun } from "./helpers.ts";

type Stack = NonNullable<PutStacks["stacks"]>[number];

const stack = (over: Partial<Stack> = {}): Stack => ({
  project: "watchtower-wt-157",
  worktree: "/repo/.worktrees/wt-157",
  runId: null,
  services: [
    { name: "api", state: "running", health: "healthy" },
    { name: "web", state: "exited", health: null },
  ],
  error: null,
  ...over,
});

// A run on the issue with a worktree, as the runner sets it when it claims the run.
async function worktreeRun(client: Client, issue = "WT-1") {
  const run = await startRun(client, issue);
  return client.runs.update(run.id, { status: "running", worktree: `/repo/.worktrees/${issue.toLowerCase()}` });
}

describe("stacks snapshot", () => {
  it("gives no snapshot before the first PUT", async () => {
    const { client } = await setup();
    expect(await client.stacks.get({ team: "WT" })).toEqual({ reportedAt: null, error: null, stacks: [] });
  });

  it("stores a snapshot with the time of the API, in the order of project, and joins the run", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const a = stack({ project: "watchtower-wt-1", worktree: "/repo/.worktrees/wt-1", runId: run.id });
    const b = stack({ project: "watchtower-person", worktree: "/repo/.worktrees/person", services: null, error: "docker compose ps failed" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T10:00:00.000Z"));
    let put;
    try {
      put = await client.stacks.put({ stacks: [a, b], error: null }, { team: "WT" });
    } finally {
      vi.useRealTimers();
    }
    const runOf = { id: run.id, watchId: run.watchId, issue: "WT-1", kind: run.kind, status: "running", watchDone: false };
    expect(put).toEqual({
      reportedAt: "2026-11-10T10:00:00.000Z",
      error: null,
      stacks: [
        { ...b, run: null },
        { ...a, run: runOf },
      ],
    });
    expect(await client.stacks.get({ team: "WT" })).toEqual(put);
  });

  it("replaces the last snapshot as a whole", async () => {
    const { client } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    let first;
    let second;
    try {
      vi.setSystemTime(new Date("2026-11-10T10:00:00.000Z"));
      first = await client.stacks.put({ stacks: [stack({ project: "a" }), stack({ project: "b" })], error: null }, { team: "WT" });
      vi.setSystemTime(new Date("2026-11-10T10:05:00.000Z"));
      second = await client.stacks.put({ stacks: [stack({ project: "c" })], error: null }, { team: "WT" });
    } finally {
      vi.useRealTimers();
    }
    expect(first.reportedAt).toBe("2026-11-10T10:00:00.000Z");
    expect(second.reportedAt).toBe("2026-11-10T10:05:00.000Z");
    expect(second.stacks.map((s) => s.project)).toEqual(["c"]);
    expect(await client.stacks.get({ team: "WT" })).toEqual(second);

    const empty = await client.stacks.put({ stacks: [], error: null }, { team: "WT" });
    expect(empty).toEqual({ reportedAt: expect.any(String), error: null, stacks: [] });
  });

  it("stores the error of docker compose ls, with no stacks", async () => {
    const { client } = await setup();
    await client.stacks.put({ stacks: [stack()], error: null }, { team: "WT" });
    const error = "docker compose ls failed: cannot connect to the Docker daemon";
    const put = await client.stacks.put({ stacks: null, error }, { team: "WT" });
    expect(put).toEqual({ reportedAt: expect.any(String), error, stacks: [] });
    expect(await client.stacks.get({ team: "WT" })).toEqual(put);
  });

  it("rejects a snapshot that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.stacks.put({ stacks: [stack()], error: null }, { team: "WT" });
    for (const body of [
      { stacks: [stack()], error: "docker compose ls failed" },
      { stacks: null, error: null },
      {},
      { stacks: [stack({ error: "both" })], error: null },
      { stacks: [stack({ services: null })], error: null },
      { stacks: [{ ...stack(), action: "down" }], error: null },
      { stacks: [stack({ services: [{ name: "api", state: "running", health: null, container: "x" } as never] })], error: null },
      { stacks: [stack()], error: null, action: "down" },
      { stacks: [stack(), stack({ worktree: "/repo/.worktrees/other" })], error: null },
      { stacks: [stack({ project: "" })], error: null },
      { stacks: [stack({ error: "x".repeat(501), services: null })], error: null },
      { stacks: null, error: "x".repeat(501) },
    ]) {
      expect((await call("PUT", "/stacks?team=WT", body)).status, JSON.stringify(body).slice(0, 200)).toBe(400);
    }
    expect(await client.stacks.get({ team: "WT" })).toEqual(first);
  });

  it("stores a run id that is not a run as null, and keeps the other stacks", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const put = await client.stacks.put({
      stacks: [stack({ project: "a", runId: "no-such-run" }), stack({ project: "b", runId: run.id })],
      error: null,
    }, { team: "WT" });
    expect(put.stacks.map((s) => [s.project, s.runId, s.run?.id ?? null])).toEqual([
      ["a", null, null],
      ["b", run.id, run.id],
    ]);
    expect(await client.stacks.get({ team: "WT" })).toEqual(put);
  });

  it("gives watchDone for a run of a done watch, and the run as it is now", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    await client.stacks.put({ stacks: [stack({ runId: run.id })], error: null }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(run.watchId!);
    const [got] = (await client.stacks.get({ team: "WT" })).stacks;
    expect(got!.run).toMatchObject({ id: run.id, status: "done", watchDone: true });
  });

  it("keeps one snapshot for each team, and reads WT with no team", async () => {
    const { client } = await setup();
    const ns = await client.stacks.put({ stacks: [stack({ project: "novel-ns-1" })], error: null }, { team: "NS" });
    const wt = await client.stacks.put({ stacks: null, error: "docker compose ls failed" }, { team: "WT" });
    expect(await client.stacks.get({ team: "NS" })).toEqual(ns);
    expect(ns.stacks.map((s) => s.project)).toEqual(["novel-ns-1"]);
    expect(await client.stacks.get({ team: "WT" })).toEqual(wt);
    expect(await client.stacks.get({ team: "WT" })).toEqual(wt);
    expect(await client.stacks.get({ team: "OPS" })).toEqual({ reportedAt: null, error: null, stacks: [] });
  });

  it("answers 400 for a team that is not a team key", async () => {
    const { call } = await setup();
    for (const team of ["wt", "1W", ""]) {
      expect((await call("GET", `/stacks?team=${team}`)).status).toBe(400);
      expect((await call("PUT", `/stacks?team=${team}`, { stacks: [], error: null })).status).toBe(400);
    }
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/stacks?team=WT", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/stacks?team=WT", { stacks: [], error: null }, null)).status).toBe(401);
  });
});
