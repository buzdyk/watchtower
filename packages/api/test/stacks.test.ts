import { describe, expect, it, type RunnerTask, type RunnerTestCase, vi } from "vitest";
import { INTERRUPT_LIMIT, type Client, type PutRunStack } from "@watchtower/contract";
import { setup, startRun, syncTodo } from "./helpers.ts";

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

// Ends the run and marks its watch done.
async function endWatch(client: Client, run: { id: string; watchId: string }) {
  await client.runs.update(run.id, { status: "done" });
  await client.watches.done(run.watchId);
}

describe("run stacks", () => {
  // 15_000 is the testTimeout of vitest.config.ts. The pin reads every test of the file, also a test
  // outside this describe.
  it("gives only the test that serves 65536 runs a 120 s timeout", ({ task }) => {
    const tests = (t: RunnerTask): RunnerTestCase[] => (t.type === "suite" ? t.tasks.flatMap(tests) : t.type === "test" ? [t] : []);
    expect(tests(task.file).filter((t) => t.timeout !== 15_000).map((t) => [t.name, t.timeout])).toEqual([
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
    expect((await client.watches.get(run.watchId)).runs[0]!.stack).toEqual(stack);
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
    expect((await client.runs.claim())!.stack).toEqual(stack);
    // The first interrupts give an interrupted run, and the interrupt after INTERRUPT_LIMIT of them a failed run.
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      const interrupted = await client.runs.interrupt(run.id, "The runner stopped.");
      expect(interrupted).toMatchObject({ status: "interrupted", stack });
      for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running" });
    }
    expect(await client.runs.interrupt(run.id, "The runner stopped.")).toMatchObject({ status: "failed", stack });
  });

  it("lists the runs of done watches whose last report has a running service, newest report first", async () => {
    const { client } = await setup();
    const older = await worktreeRun(client, "WT-1");
    const newer = await worktreeRun(client, "WT-2");
    // The older run reports last, so the order of the reports is not the order of the runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
      await client.runs.putStack(newer.id, report());
      vi.setSystemTime(new Date("2026-10-26T10:01:00.000Z"));
      await client.runs.putStack(older.id, report());
    } finally {
      vi.useRealTimers();
    }
    await endWatch(client, older);
    await endWatch(client, newer);

    const stacks = await client.runs.stacks();
    expect(stacks.map((r) => r.id)).toEqual([older.id, newer.id]);
    expect(stacks[0]!.stack).toMatchObject({ project: "watchtower-wt-157" });
  });

  it("leaves out a run of a watch in progress, a run with no report, and a run with no running service", async () => {
    const { client } = await setup();
    const open = await worktreeRun(client, "WT-1");
    await client.runs.putStack(open.id, report());

    const unreported = await worktreeRun(client, "WT-2");
    await endWatch(client, unreported);

    const exited = await worktreeRun(client, "WT-3");
    await client.runs.putStack(exited.id, report({ services: [{ name: "api", state: "exited", health: null }] }));
    await endWatch(client, exited);

    const empty = await worktreeRun(client, "WT-4");
    await client.runs.putStack(empty.id, report({ services: [] }));
    await endWatch(client, empty);

    const failed = await worktreeRun(client, "WT-5");
    await client.runs.putStack(failed.id, report({ services: null, error: "docker compose ps failed" }));
    await endWatch(client, failed);

    // The last report counts: a stack that went down leaves the list.
    const down = await worktreeRun(client, "WT-6");
    await client.runs.putStack(down.id, report());
    await endWatch(client, down);
    expect((await client.runs.stacks()).map((r) => r.id)).toEqual([down.id]);
    await client.runs.putStack(down.id, report({ services: [] }));

    expect(await client.runs.stacks()).toEqual([]);
  });

  // Each run of an issue works in the one worktree of the issue. The runner reports the stack only to the
  // newest run of the worktree (ADR 0010), so the report of an older run is old.
  describe("a worktree with more than one run", () => {
    // A second run in the watch of the run, in the same worktree.
    async function nextRun(client: Client, run: { id: string; watchId: string; worktree: string | null }) {
      await client.runs.update(run.id, { status: "done" });
      await syncTodo(client);
      const next = await client.runs.create({ watchId: run.watchId, kind: "implementation" });
      return client.runs.update(next.id, { status: "running", worktree: run.worktree });
    }

    it("leaves out the stack when the newest run reports it down", async () => {
      const { client } = await setup();
      const older = await worktreeRun(client);
      await client.runs.putStack(older.id, report());
      const newer = await nextRun(client, older);
      await client.runs.putStack(newer.id, report());
      await endWatch(client, newer);
      await client.runs.putStack(newer.id, report({ services: [] }));

      expect(await client.runs.stacks()).toEqual([]);
    });

    it("lists the stack once, with the newest run", async () => {
      const { client } = await setup();
      const older = await worktreeRun(client);
      await client.runs.putStack(older.id, report());
      const newer = await nextRun(client, older);
      await client.runs.putStack(newer.id, report());
      await endWatch(client, newer);

      expect((await client.runs.stacks()).map((r) => r.id)).toEqual([newer.id]);
    });

    // Two runs with the same createdAt: the run that the api stored last is the newest.
    it("lists the stack once when two runs of the worktree have the same createdAt", async () => {
      const { client } = await setup();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
      try {
        const older = await worktreeRun(client);
        await client.runs.putStack(older.id, report());
        const newer = await nextRun(client, older);
        expect(newer.createdAt).toBe(older.createdAt);
        await client.runs.putStack(newer.id, report());
        await endWatch(client, newer);

        expect((await client.runs.stacks()).map((r) => r.id)).toEqual([newer.id]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves out the stack when a watch in progress has the newest run", async () => {
      const { client } = await setup();
      const old = await worktreeRun(client);
      await client.runs.putStack(old.id, report());
      await endWatch(client, old);
      await worktreeRun(client);

      expect(await client.runs.stacks()).toEqual([]);
    });

    // For each report, the query looks for a later run of the worktree. Without an index on runs.worktree,
    // Postgres scans all the runs for each report. With enable_seqscan off, the plan takes an index when the
    // query can use one, also on an empty table.
    it("finds the later runs of a worktree through the index on runs.worktree", async () => {
      const { call, db } = await setup();
      const query = vi.spyOn(db.$client, "query");
      expect((await call("GET", "/runs/stacks")).status).toBe(200);
      const [source, params] = query.mock.calls.map(([source, params]) => [source, params] as const).find(([source]) => source.includes('"later"'))!;
      query.mockRestore();
      expect(source).toBeDefined();

      await db.$client.exec("SET enable_seqscan = off");
      const plan = await db.$client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${source}`, params);
      const later = plan.rows.map((step) => step["QUERY PLAN"]).filter((step) => /\blater\b/.test(step));
      expect(later).toEqual([expect.stringMatching(/Index (Only )?Scan using runs_worktree_idx on runs later/)]);
    });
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
      `insert into runs (id, watch_id, issue, prompt, status, created_at, updated_at)
       select gen_random_uuid()::text, $1, 'WT-1', '', 'done', $2, $2 from generate_series(1, 65535)`,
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
    expect((await call("GET", "/runs/stacks/watchtower-wt-157")).status).toBe(404);
    expect((await call("POST", `/runs/${run.id}/stack`, report())).status).toBe(404);
    expect((await call("DELETE", `/runs/${run.id}/stack`)).status).toBe(404);
  });
});
