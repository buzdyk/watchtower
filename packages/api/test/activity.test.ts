import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateActivity } from "@watchtower/contract";
import { parseRetentionDays } from "../src/routes/activity.ts";
import { agentRun, setup, syncTodo } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

const HASH = "a".repeat(64);

const toolCall = (over: Partial<CreateActivity> = {}): CreateActivity => ({
  kind: "tool",
  tool: "Bash",
  summary: "pnpm test",
  status: "ok",
  durationMs: 1200,
  inputHash: HASH,
  outputHash: HASH,
  toolUseId: "toolu_1",
  at: "2026-10-26T09:00:00.000Z",
  ...over,
});

describe("run activity", () => {
  it("stores a tool call and lists it on the run and on the watch", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);

    const { status, body } = await call("POST", `/runs/${run.id}/activity`, toolCall());
    expect(status).toBe(201);
    expect(body).toMatchObject({ runId: run.id, kind: "tool", tool: "Bash", summary: "pnpm test", status: "ok", agent: null });

    expect(await client.runs.activity(run.id)).toEqual([body]);
    expect(await client.watches.activity(run.watchId!)).toEqual([body]);
  });

  it("keeps the subagent of an activity", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const agent = { id: "agent-1", type: "Explore" };

    const stored = await client.runs.addActivity(run.id, { kind: "subagent-start", agent, at: "2026-10-26T09:00:00.000Z" });
    expect(stored).toMatchObject({ kind: "subagent-start", tool: null, status: null, agent });
  });

  it("lists the newest activity first, at most limit rows", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    // The runner can send an activity late: the time of the event orders the list, not the time of the post.
    await client.runs.addActivity(run.id, toolCall({ tool: "Read", at: "2026-10-26T09:00:02.000Z" }));
    await client.runs.addActivity(run.id, toolCall({ tool: "Edit", at: "2026-10-26T09:00:01.000Z" }));
    await client.runs.addActivity(run.id, { kind: "stop", at: "2026-10-26T09:00:03.000Z" });

    expect((await client.runs.activity(run.id)).map((a) => a.tool)).toEqual([null, "Read", "Edit"]);
    expect((await client.runs.activity(run.id, { limit: 2 })).map((a) => a.kind)).toEqual(["stop", "tool"]);
  });

  it("lists the activity of all the runs of the watch, and only of that watch", async () => {
    const { client } = await setup();
    const first = await agentRun(client, "WT-1");
    const other = await agentRun(client, "WT-2");
    await client.runs.update(first.id, { status: "done" });
    await syncTodo(client);
    const second = (await client.runs.create({ watchId: first.watchId!, kind: "implementation" }));
    await client.runs.addActivity(first.id, toolCall({ at: "2026-10-26T09:00:00.000Z" }));
    await client.runs.addActivity(second.id, toolCall({ at: "2026-10-26T09:00:01.000Z" }));
    await client.runs.addActivity(other.id, toolCall());

    expect((await client.watches.activity(first.watchId!)).map((a) => a.runId)).toEqual([second.id, first.id]);
  });

  it("takes the activity of a run that ended", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.runs.update(run.id, { status: "done" });

    await expect(client.runs.addActivity(run.id, { kind: "stop", at: "2026-10-26T09:00:00.000Z" })).resolves.toBeDefined();
  });

  it("rejects an activity that does not parse, and an unknown run or watch", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);

    expect((await call("POST", `/runs/${run.id}/activity`, toolCall({ status: null }))).status).toBe(400);
    expect((await call("POST", `/runs/${run.id}/activity`, toolCall({ summary: "x".repeat(201) }))).status).toBe(400);
    expect((await call("POST", `/runs/${run.id}/activity`, toolCall({ durationMs: 3000000000 }))).status).toBe(400);
    expect((await call("POST", "/runs/nope/activity", toolCall())).status).toBe(404);
    expect((await call("GET", "/runs/nope/activity")).status).toBe(404);
    expect((await call("GET", "/watches/nope/activity")).status).toBe(404);
    expect((await call("GET", `/runs/${run.id}/activity?limit=0`)).status).toBe(400);
  });

  it("deletes the activity that is older than the retention limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup({ activityRetentionDays: 2 });
    const run = await agentRun(client);

    vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Old" }));
    vi.setSystemTime(new Date("2026-10-21T09:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Kept" }));

    // Two days and one hour after the first row.
    vi.setSystemTime(new Date("2026-10-22T10:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "New" }));
    expect((await client.runs.activity(run.id)).map((a) => a.tool).sort()).toEqual(["Kept", "New"]);
  });

  it("lists no activity that is older than the retention limit, also when no activity comes in after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup({ activityRetentionDays: 2 });
    const run = await agentRun(client);

    vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Old" }));
    vi.setSystemTime(new Date("2026-10-22T10:00:00.000Z"));
    expect(await client.runs.activity(run.id)).toEqual([]);
    expect(await client.watches.activity(run.watchId!)).toEqual([]);
  });

  it("keeps the activity for 30 days when no limit is set", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    const run = await agentRun(client);

    vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Old" }));
    vi.setSystemTime(new Date("2026-09-30T23:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Day 29" }));
    expect(await client.runs.activity(run.id)).toHaveLength(2);

    vi.setSystemTime(new Date("2026-10-01T01:00:00.000Z"));
    await client.runs.addActivity(run.id, toolCall({ tool: "Day 30" }));
    expect((await client.runs.activity(run.id)).map((a) => a.tool).sort()).toEqual(["Day 29", "Day 30"]);
  });
});

describe("parseRetentionDays", () => {
  it("is undefined when the value is not set", () => {
    expect(parseRetentionDays(undefined)).toBeUndefined();
    expect(parseRetentionDays("")).toBeUndefined();
  });

  it("parses a number of days", () => {
    expect(parseRetentionDays("7")).toBe(7);
    expect(parseRetentionDays("36500")).toBe(36_500);
  });

  it.each(["0", "-1", "abc", "1e9", "36501"])("stops the start for %j", (value) => {
    expect(() => parseRetentionDays(value)).toThrow(/WATCHTOWER_ACTIVITY_RETENTION_DAYS/);
  });
});
