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

  // The runner reports to the newest run of a worktree, over all watches (ADR 0010). An older run keeps its last
  // report in the store, and the api gives it null (Run.stack).
  describe("gives the stack only on the newest run of its worktree", () => {
    const worktree = "/repo/.worktrees/shared";
    // The stack of each run, by GET /runs/:id, GET /runs and GET /watches/:id.
    async function stacks(client: Client, ids: string[]) {
      const byId = await Promise.all(ids.map(async (id) => (await client.runs.get(id)).stack));
      const listed = new Map((await client.runs.list()).map((r) => [r.id, r.stack]));
      const watched = new Map<string, unknown>();
      for (const id of ids) {
        const { watchId } = await client.runs.get(id);
        for (const r of (await client.watches.get(watchId!)).runs) watched.set(r.id, r.stack);
      }
      expect(ids.map((id) => listed.get(id))).toEqual(byId);
      expect(ids.map((id) => watched.get(id))).toEqual(byId);
      return byId;
    }

    it("covers each case with two watches on one worktree", async () => {
      const { client, db } = await setup();
      // Watch A: a1, then a2 on the same worktree. Each gets a report.
      const a1 = await client.runs.update((await startRun(client, "WT-1")).id, { status: "running", worktree });
      const a1Stack = (await client.runs.putStack(a1.id, report({ project: "a1" }))).stack;
      expect(a1Stack).toMatchObject({ project: "a1" });
      await client.runs.update(a1.id, { status: "done" });
      const a2 = await client.runs.update((await client.runs.create({ watchId: a1.watchId!, kind: "scoping" })).id, {
        status: "running",
        worktree,
      });
      // The newest run of its worktree, no report yet: null. The older run with a report: null.
      expect(await stacks(client, [a1.id, a2.id])).toEqual([null, null]);
      const a2Stack = (await client.runs.putStack(a2.id, report({ project: "a2" }))).stack;
      expect(a2Stack).toMatchObject({ project: "a2" });
      expect(await stacks(client, [a1.id, a2.id])).toEqual([null, a2Stack]);
      await client.runs.update(a2.id, { status: "done" });
      await client.watches.done(a1.watchId!);

      // Watch B starts on the worktree of done watch A. A run with no worktree gets null.
      const none = await startRun(client, "WT-3");
      const b1 = await client.runs.update((await startRun(client, "WT-2")).id, { status: "running", worktree });
      expect(await stacks(client, [none.id, a1.id, a2.id, b1.id])).toEqual([null, null, null, null]);
      const b1Stack = (await client.runs.putStack(b1.id, report({ project: "b1" }))).stack;
      expect(b1Stack).toMatchObject({ project: "b1" });
      expect(await stacks(client, [none.id, a1.id, a2.id, b1.id])).toEqual([null, null, null, b1Stack]);

      // A report to an older run stays in the store, and the response of the put gives null.
      expect((await client.runs.putStack(a2.id, report({ project: "late" }))).stack).toBeNull();
      const { rows } = await db.$client.query<{ project: string }>(`select project from run_stacks where run_id = $1`, [
        a2.id,
      ]);
      expect(rows[0]!.project).toBe("late");
      expect(await stacks(client, [a1.id, a2.id, b1.id])).toEqual([null, null, b1Stack]);
    });

    it("orders runs with the same createdAt by seq", async () => {
      const { client, db } = await setup();
      const a = await client.runs.update((await startRun(client, "WT-1")).id, { status: "running", worktree });
      const b = await client.runs.update((await startRun(client, "WT-2")).id, { status: "running", worktree });
      await client.runs.putStack(a.id, report());
      const bStack = (await client.runs.putStack(b.id, report())).stack;
      await db.$client.query(`update runs set created_at = $1 where id in ($2, $3)`, ["2026-10-01T00:00:00.000Z", a.id, b.id]);
      expect(await stacks(client, [a.id, b.id])).toEqual([null, bStack]);
    });
  });

  // The runner finds a worktree by its name, the last segment of the path (ADR 0010). Two strings can name one
  // directory: a symlink and its target, or the two paths of scripts/worktree. The api groups the runs by the name
  // (WT-899). Each row: the worktree of run A, then of run B (B is newer), and the runs that give their stack.
  describe("groups the runs of a worktree by its name", () => {
    it.each([
      ["a symlink, then its target", "/repo/.worktrees/wt-5", "/real/repo/.worktrees/wt-5", [false, true]],
      ["a target, then its symlink", "/real/repo/.worktrees/wt-5", "/repo/.worktrees/wt-5", [false, true]],
      ["two worktree names", "/repo/.worktrees/wt-5", "/repo/.worktrees/wt-6", [true, true]],
      ["a worktree, then no worktree", "/repo/.worktrees/wt-5", null, [true, false]],
      ["the same string", "/repo/.worktrees/wt-5", "/repo/.worktrees/wt-5", [false, true]],
      ["two repos, one worktree name", "/x/.worktrees/wt-5", "/y/.worktrees/wt-5", [false, true]],
    ] as const)("%s", async (_, aWorktree, bWorktree, gives) => {
      const { client } = await setup();
      const a = await client.runs.update((await startRun(client, "WT-1")).id, { status: "running", worktree: aWorktree });
      const aStack = (await client.runs.putStack(a.id, report({ project: "a" }))).stack;
      expect(aStack).toMatchObject({ project: "a" });
      let b = await startRun(client, "WT-2");
      let bStack = null;
      if (bWorktree !== null) {
        b = await client.runs.update(b.id, { status: "running", worktree: bWorktree });
        bStack = (await client.runs.putStack(b.id, report({ project: "b" }))).stack;
        expect(bStack).toMatchObject({ project: "b" });
      }
      const expected = [gives[0] ? aStack : null, gives[1] ? bStack : null];
      expect(await Promise.all([a.id, b.id].map(async (id) => (await client.runs.get(id)).stack))).toEqual(expected);
      const listed = new Map((await client.runs.list()).map((r) => [r.id, r.stack]));
      expect([a.id, b.id].map((id) => listed.get(id))).toEqual(expected);
    });
  });

  // The check of the newest run of a worktree uses the index runs_worktree_name_newest_idx (WT-722, WT-899). It does not scan and
  // sort all the runs on each read of a run or a watch. The store has 4000 runs over 1000 worktrees, each with a
  // report, and ANALYZE gives the planner their statistics. Thus the plan is the plan of a store that has many runs.
  // The test explains the queries that the routes send, not a copy of them.
  it("finds the newest run of a worktree through the index, with no scan and sort of all the runs", async () => {
    const sent: { query: string; params: unknown[] }[] = [];
    const { client, db } = await setup({ logger: { logQuery: (query, params) => sent.push({ query, params }) } });
    const { rows: indexes } = await db.$client.query<{ indexdef: string }>(
      `select indexdef from pg_indexes where tablename = 'runs' and indexname like 'runs_worktree%'`,
    );
    expect(indexes.map((i) => i.indexdef)).toEqual([
      "CREATE INDEX runs_worktree_name_newest_idx ON public.runs USING btree (regexp_replace(worktree, '^.*/'::text, ''::text), created_at, seq)",
    ]);

    const run = await worktreeRun(client);
    const stack = (await client.runs.putStack(run.id, report())).stack;
    const other = await startRun(client, "WT-2");
    await client.runs.update(other.id, { status: "done" });
    await db.$client.query(
      `insert into runs (id, watch_id, issue, prompt, status, worktree, created_at, updated_at, status_at)
       select gen_random_uuid()::text, $1, 'WT-2', '', 'done', '/repo/.worktrees/w' || (i % 1000),
              t, t, t
       from generate_series(1, 4000) i, lateral (select '2026-10-01T00:00:00Z'::timestamptz + i * interval '1 second' t) c`,
      [other.watchId],
    );
    await db.$client.query(
      `insert into run_stacks (run_id, project, services, reported_at)
       select id, 'p', '[]'::jsonb, created_at from runs where watch_id = $1 and worktree is not null`,
      [other.watchId],
    );
    await db.$client.query(`analyze`);

    // The read of a run (withStack) and the read of a watch (selectRuns), with the newest-run check of each.
    sent.length = 0;
    expect((await client.runs.get(run.id)).stack).toEqual(stack);
    expect((await client.watches.get(run.watchId!)).runs.map((r) => r.stack)).toEqual([stack]);
    const checks = sent.filter(({ query }) => query.includes(`"newer_runs"`) || /regexp_replace\("runs"\."worktree"/.test(query));
    expect(checks).toHaveLength(2);
    for (const { query, params } of checks) {
      const { rows } = await db.$client.query<{ "QUERY PLAN": string }>(`explain ${query}`, params);
      const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(plan).toContain("runs_worktree_name_newest_idx");
      expect(plan).not.toMatch(/Seq Scan on runs\b/);
      expect(plan).not.toMatch(/Sort Key: [^\n]*worktree/);
    }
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
