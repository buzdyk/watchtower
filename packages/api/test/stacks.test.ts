import { describe, expect, it, type RunnerTask, type RunnerTestCase, vi } from "vitest";
import { INTERRUPT_LIMIT, type Client, type PutRunStack } from "@watchtower/contract";
import { setup, startRun } from "./helpers.ts";

const report = (over: Partial<PutRunStack> = {}): PutRunStack => ({
  project: "watchtower-wt-157",
  services: [
    { name: "api", state: "running", health: "healthy" },
    { name: "web", state: "exited", health: null },
  ],
  worktreeRunnerPid: null,
  error: null,
  ...over,
});

// A run on the issue with a worktree, as the runner sets it when it claims the run.
async function worktreeRun(client: Client, issue = "WT-1") {
  const run = await startRun(client, issue);
  return client.runs.update(run.id, { status: "running", worktree: `/repo/.worktrees/${issue.toLowerCase()}` });
}

describe("run stacks", () => {
  // The pin has the testTimeout of the run, and it reads every test of the file, also a test
  // outside this describe.
  it("gives only the test that serves 65536 runs a 120 s timeout", ({ task }) => {
    const tests = (t: RunnerTask): RunnerTestCase[] => (t.type === "suite" ? t.tasks.flatMap(tests) : t.type === "test" ? [t] : []);
    expect(tests(task.file).filter((t) => t.timeout !== task.timeout).map((t) => [t.name, t.timeout])).toEqual([
      ["serves the stacks of more than 65535 runs", 120_000],
    ]);
  });

  it("stores a report for a run with a worktree, with the time of the api", async () => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
    try {
      const { status, body } = await call("PUT", `/runs/${run.id}/stack`, report());
      expect(status).toBe(200);
      expect(body.stack).toEqual({ ...report(), reportedAt: "2026-10-26T10:00:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
    expect((await client.runs.get(run.id)).stack).toEqual({ ...report(), reportedAt: expect.any(String) });
  });

  it("replaces the last report of the run", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const error = "docker compose ps failed: cannot connect to the Docker daemon";
    const second = report({ project: "watchtower-wt-157-b", services: null, error, worktreeRunnerPid: 4321 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
      await client.runs.putStack(run.id, report());
      vi.setSystemTime(new Date("2026-10-26T10:01:00.000Z"));
      await client.runs.putStack(run.id, second);
    } finally {
      vi.useRealTimers();
    }
    const { stack } = await client.runs.get(run.id);
    expect(stack).toEqual({ ...second, reportedAt: "2026-10-26T10:01:00.000Z" });
  });

  it("stores an empty service list: the project has no container", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const { stack } = await client.runs.putStack(run.id, report({ services: [] }));
    expect(stack).toMatchObject({ services: [], error: null });
  });

  it("returns 404 when the run does not exist", async () => {
    const { call } = await setup();
    const { status, body } = await call("PUT", "/runs/00000000-0000-4000-8000-000000000000/stack", report());
    expect(status).toBe(404);
    expect(body).toEqual({ error: "run not found" });
  });

  it("returns 409 for a run without a worktree, and stores nothing", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const { status, body } = await call("PUT", `/runs/${run.id}/stack`, report());
    expect(status).toBe(409);
    expect(body).toEqual({ error: "the run has no worktree" });
    expect((await client.runs.get(run.id)).stack).toBeNull();
  });

  it.each([
    ["both null", { services: null, error: null }],
    ["both set", { error: "it failed" }],
  ])("returns 400 when services and error are %s", async (_, over) => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    const { status } = await call("PUT", `/runs/${run.id}/stack`, report(over));
    expect(status).toBe(400);
    expect((await client.runs.get(run.id)).stack).toBeNull();
  });

  it("stores an error of 500 characters", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const error = "e".repeat(500);
    expect((await client.runs.putStack(run.id, report({ services: null, error }))).stack).toMatchObject({ error });
  });

  const service = { name: "api", state: "running", health: null };
  it.each([
    ["an empty error", { services: null, error: "" }],
    ["an error of 501 characters", { services: null, error: "e".repeat(501) }],
    ["a worktreeRunnerPid of 0", { worktreeRunnerPid: 0 }],
    ["a negative worktreeRunnerPid", { worktreeRunnerPid: -1 }],
    ["a worktreeRunnerPid that is not an integer", { worktreeRunnerPid: 1.5 }],
    ["a worktreeRunnerPid larger than an integer column", { worktreeRunnerPid: 3000000000 }],
    ["an empty project", { project: "" }],
    ["an empty service name", { services: [{ ...service, name: "" }] }],
    ["an empty service state", { services: [{ ...service, state: "" }] }],
    ["a reportedAt from the client", { reportedAt: "2026-10-26T10:00:00.000Z" }],
  ])("returns 400 for %s, and stores nothing", async (_, over) => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    const { status } = await call("PUT", `/runs/${run.id}/stack`, { ...report(), ...over });
    expect(status).toBe(400);
    expect((await client.runs.get(run.id)).stack).toBeNull();
  });

  // docker compose ps gives an empty Health for a service without a healthcheck. The api takes null for it, not an empty string.
  it("returns 400 for an empty health, and stores nothing", async () => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    const services = [{ name: "api", state: "running", health: "" }];
    const { status } = await call("PUT", `/runs/${run.id}/stack`, report({ services }));
    expect(status).toBe(400);
    expect((await client.runs.get(run.id)).stack).toBeNull();
  });

  it.each([
    ["the report", { ...report(), action: "stop" }],
    ["a service", { ...report(), services: [{ name: "api", state: "running", health: null, action: "stop" }] }],
  ])("returns 400 for a field that the schema does not have, in %s", async (_, body) => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    const res = await call("PUT", `/runs/${run.id}/stack`, body);
    expect(res.status).toBe(400);
    expect((await client.runs.get(run.id)).stack).toBeNull();
  });

  it("serves the stack with each read of a run, a watch and the In progress list", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const other = await worktreeRun(client, "WT-2");
    const { stack } = await client.runs.putStack(run.id, report());
    expect(stack).not.toBeNull();

    expect((await client.runs.get(run.id)).stack).toEqual(stack);
    expect((await client.runs.list()).map((r) => [r.id, r.stack])).toEqual([
      [other.id, null],
      [run.id, stack],
    ]);
    expect((await client.runs.heartbeat(run.id)).stack).toEqual(stack);
    expect((await client.runs.update(run.id, { branch: "wt-1" })).stack).toEqual(stack);
    expect((await client.watches.get(run.watchId!)).runs[0]!.stack).toEqual(stack);
    const list = await client.inProgress.list();
    expect(list.find((w) => w.id === run.watchId)!.latestRun!.stack).toEqual(stack);
    expect(list.find((w) => w.id === other.watchId)!.latestRun!.stack).toBeNull();
  });

  it("serves the stack with the run of a claim and of an interrupt", async () => {
    const { client } = await setup();
    const run = await worktreeRun(client);
    const { stack } = await client.runs.putStack(run.id, report());
    expect(stack).not.toBeNull();

    await client.runs.update(run.id, { status: "queued" });
    expect((await client.runs.claim({ team: "WT" }))!.stack).toEqual(stack);
    // The first interrupts give an interrupted run, and the interrupt after INTERRUPT_LIMIT of them a failed run.
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      const interrupted = await client.runs.interrupt(run.id, "The runner stopped.");
      expect(interrupted).toMatchObject({ status: "interrupted", stack });
      for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running" });
    }
    expect(await client.runs.interrupt(run.id, "The runner stopped.")).toMatchObject({ status: "failed", stack });
  });

  // Postgres takes at most 65535 parameters in one statement.
  // The test inserts 65535 runs, and two routes each send a body of 65536 runs. In a full run on a
  // loaded host, this can take more than 60 s.
  it("serves the stacks of more than 65535 runs", async () => {
    const { call, db, client } = await setup();
    const first = await worktreeRun(client);
    const stack = (await client.runs.putStack(first.id, report())).stack;
    await client.runs.update(first.id, { status: "done" });
    await db.$client.query(
      `insert into runs (id, watch_id, issue, prompt, status, created_at, updated_at, status_at)
       select gen_random_uuid()::text, $1, 'WT-1', '', 'done', $2, $2, $2 from generate_series(1, 65535)`,
      [first.watchId, "2026-10-01T00:00:00.000Z"],
    );

    const runs = await call("GET", "/runs");
    expect(runs.status).toBe(200);
    expect(runs.body).toHaveLength(65536);
    expect(runs.body[0]).toMatchObject({ id: first.id, stack });
    const watch = await call("GET", `/watches/${first.watchId}`);
    expect(watch.status).toBe(200);
    expect(watch.body.runs).toHaveLength(65536);
    expect(watch.body.runs.at(-1)).toMatchObject({ id: first.id, stack });
  }, 120_000);

  it("has no route that takes a project name or acts on a stack", async () => {
    const { call, client } = await setup();
    const run = await worktreeRun(client);
    expect((await call("GET", "/runs/stacks")).status).toBe(404);
    expect((await call("GET", "/runs/stacks/watchtower-wt-157")).status).toBe(404);
    expect((await call("POST", `/runs/${run.id}/stack`, report())).status).toBe(404);
    expect((await call("DELETE", `/runs/${run.id}/stack`)).status).toBe(404);
  });
});
