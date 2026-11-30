import { describe, expect, it, vi } from "vitest";
import { createCheckout } from "../../src/checkout.ts";
import type { ExecFn } from "../../src/worktree.ts";
import {
  deferred,
  fakeCheckout,
  init,
  issue,
  result,
  run,
  RUNNER_ID,
  settled,
  wakeup,
  watchWithRuns,
  WT,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

describe("the primary checkout", () => {
  const scoping = issue({ status: "Scoping" });

  it("updates before a scoping run starts its agent", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.options.cwd).toBe("/repo");
  });

  // make worktree skips its own fetch: the runner fetches in the root in the queue of the fetches, so that two
  // fetches do not lock the same ref.
  it("makes the worktree of a dev run only after an update of the checkout settles, and with fetched", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "current", commit: "3333333cccc" };
    });
    const { runner, linear, worktrees, github, calls } = setup({ checkout });
    const update = runner.updateCheckout(true);
    await runner.claim();
    await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalledWith("WT-12"));
    await settled();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    pending.resolve();
    await update;
    await runner.idle();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }]]);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(github.fetch.mock.invocationCallOrder[0]!);
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(calls).toHaveLength(1);
  });

  it("logs a failed fetch before make worktree as a WARN line, and makes the worktree on the refs that it has", async () => {
    const log = vi.fn();
    const { runner, worktrees, github, calls, runUpdates } = setup({ log, env: { GH_TOKEN: "ghp_secret" } });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: cannot lock ref ghp_secret"));
    await runner.claim();
    await runner.idle();
    expect(log).toHaveBeenCalledWith("make worktree NAME=wt-12: WARN: git fetch origin failed: git fetch failed: cannot lock ref [redacted]");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(calls).toHaveLength(1);
    expect(runUpdates().filter(([, u]) => (u as { status?: string }).status === "failed")).toEqual([]);
  });

  it("pushes for open_pr only after an update of the checkout settles: the push writes the refs of origin", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "current", commit: "3333333cccc" };
    });
    let pushedBeforeUpdate: boolean | undefined;
    const { runner, github } = setup({
      checkout,
      script: async function* ({ call }) {
        yield init("sdk-1");
        const update = runner.updateCheckout(true);
        const open = call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await settled();
        pushedBeforeUpdate = github.push.mock.calls.length > 0;
        pending.resolve();
        await update;
        await open;
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(pushedBeforeUpdate).toBe(false);
    expect(github.push).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder.at(-1)).toBeLessThan(github.push.mock.invocationCallOrder[0]!);
  });

  it("gives the masked error of a failed fetch in the error of the run when make worktree then fails", async () => {
    const { runner, worktrees, github, calls, runUpdates } = setup({ env: { GH_TOKEN: "ghp_secret" } });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: cannot lock ref ghp_secret"));
    worktrees.ensureWorktree.mockRejectedValueOnce(new Error("BASE 'origin/x' is not a commit."));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().filter(([, u]) => (u as { status?: string }).status === "failed")).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: "BASE 'origin/x' is not a commit. (before make worktree, git fetch origin failed: git fetch failed: cannot lock ref [redacted])",
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("does not update for a run in a worktree", async () => {
    const checkout = fakeCheckout();
    const { runner } = setup({ checkout });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).not.toHaveBeenCalled();
  });

  it("does not update while a turn runs in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    const { runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    checkout.update.mockClear();
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
    gate.resolve();
    await runner.idle();
    await runner.updateCheckout(true);
    expect(checkout.update).toHaveBeenCalledTimes(1);
  });

  it("reports a skip, and fast-forwards nothing, while a turn runs in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    checkout.update.mockClear();
    fake.checkout.report.mockClear();
    await runner.updateCheckout(true);
    await vi.waitFor(() =>
      expect(fake.checkout.report).toHaveBeenCalledWith({
        status: "skipped",
        base: "main",
        commit: "3333333cccc",
        behind: 2,
        reason: "a turn runs in the checkout",
      }, WT),
    );
    expect(checkout.check).toHaveBeenCalledWith("a turn runs in the checkout");
    expect(checkout.update).not.toHaveBeenCalled();
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.stop();
  });

  it("checks at most once in checkoutMs during a turn in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    let clock = 1_000_000;
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      checkoutMs: 60_000,
      now: () => clock,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    // The update before the run is older than checkoutMs, so the serve tick checks the checkout.
    clock += 60_000;
    await runner.updateCheckout();
    await vi.waitFor(() => expect(checkout.check).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "a turn runs in the checkout" }), WT));
    await settled();
    await runner.updateCheckout();
    await settled();
    expect(checkout.check).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.stop();
  });

  it("starts the update only after a check that runs ends", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    await runner.updateCheckout(true);
    expect(checkout.check).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.idle();
    checkout.update.mockClear();
    const update = runner.updateCheckout(true);
    await settled();
    expect(checkout.update).not.toHaveBeenCalled();
    fetch.resolve();
    await update;
    expect(checkout.update).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("stop waits for a check that runs", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    await runner.updateCheckout(true);
    expect(checkout.check).toHaveBeenCalledTimes(1);
    fake.checkout.report.mockClear();
    gate.resolve();
    let stopped = false;
    const stop = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    fetch.resolve();
    await stop;
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "a turn runs in the checkout" }), WT);
  });

  it("does not hold a turn in the checkout while a check runs", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { fake, runner, calls } = setup({
      found: scoping,
      checkout,
      maxRuns: 2,
      queue: [run({ id: "r1", issue: "WT-1" })],
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    // The second run starts while the turn of the first runs in the checkout: it starts a check, and its
    // agent does not wait for the check.
    fake.runs.claim.mockResolvedValueOnce(run({ id: "r2", issue: "WT-2" }));
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(checkout.check).toHaveBeenCalledTimes(1);
    fetch.resolve();
    gate.resolve();
    await runner.stop();
  });

  it("starts a turn in the checkout only after an update that runs ends", async () => {
    const pending = deferred();
    const order: string[] = [];
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      order.push("update");
      return { status: "current", commit: "3333333cccc" };
    });
    const { fake, runner, stored } = setup({
      checkout,
      script: async function* () {
        order.push("agent");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "scoping" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    const update = runner.updateCheckout(true);
    await runner.poll();
    // The turn starts after the change to running. Its agent waits for the update.
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }));
    await settled();
    expect(order).toEqual([]);
    pending.resolve();
    await update;
    await runner.idle();
    expect(order).toEqual(["update", "agent"]);
  });

  it("starts a turn in the checkout after an update whose docker compose ls timed out", async () => {
    const hung = deferred();
    const order: string[] = [];
    // A docker that hangs until execFile kills it at the timeout. Git answers at once.
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") {
        await hung.promise;
        order.push("docker killed");
        throw Object.assign(new Error("Command failed: docker compose ls --format json"), { killed: true, signal: null, code: 255 });
      }
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : `${args[1] === "HEAD" ? "1111111aaaa" : "2222222bbbb"}\n`, stderr: "" };
      if (args[0] === "rev-list") return { stdout: "3\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, stored } = setup({
      checkout,
      script: async function* () {
        order.push("agent");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "scoping" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    const update = runner.updateCheckout(true);
    await runner.poll();
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }));
    await settled();
    expect(order).toEqual([]);
    hung.resolve();
    await update;
    await runner.idle();
    // blocked() throws at the timeout. The error is a blocker, so docker runs one time and the agent
    // does not wait for the fetch.
    expect(order).toEqual(["docker killed", "agent"]);
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 3,
      reason: "docker compose ls timed out after 15s",
    }, WT);
    const steps = exec.mock.calls.map(([file, args]) => (file === "docker" ? "docker" : args[0]));
    expect(steps.filter((step) => step === "docker")).toHaveLength(1);
    expect(steps.indexOf("fetch")).toBeLessThan(steps.indexOf("rev-list"));
    expect(steps).not.toContain("merge");
  });

  it("skips a checkout at origin/main when the read of the stacks times out, and starts the agent before the fetch settles", async () => {
    const fetched = deferred();
    // A docker that execFile kills at the timeout. HEAD is at origin/main, and the fetch waits for fetched.
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") {
        throw Object.assign(new Error("Command failed: docker compose ls --format json"), { killed: true, signal: null, code: 255 });
      }
      if (args[0] === "fetch") await fetched.promise;
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : "1111111aaaa\n", stderr: "" };
      if (args[0] === "rev-list") return { stdout: "0\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.idle();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledTimes(1);
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 0,
      reason: "docker compose ls timed out after 15s",
    }, WT);
  });

  // A git that answers at once, except a fetch that waits for fetched. Docker lists a stack of the checkout that is up.
  function stackUpExec(fetched: Promise<void>, fetchError?: Error) {
    return vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") return { stdout: JSON.stringify([{ Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" }]), stderr: "" };
      if (args[0] === "fetch") {
        await fetched;
        if (fetchError) throw fetchError;
      }
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : `${args[1] === "HEAD" ? "1111111aaaa" : "2222222bbbb"}\n`, stderr: "" };
      if (args[0] === "rev-list") return { stdout: "3\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
  }

  it("starts a scoping run before the fetch settles when a compose stack of the checkout is up, and reports the count after the fetch", async () => {
    const fetched = deferred();
    const exec = stackUpExec(fetched.promise);
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.idle();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 3,
      reason: "a compose stack of the checkout is up, and new files would restart it",
    }, WT);
    expect(exec.mock.calls.map(([, args]) => args[0])).not.toContain("merge");
  });

  it("returns at once on a local blocker when the fetch fails, and reports a skip with no count and the error of the fetch", async () => {
    const fetched = deferred();
    const exec = stackUpExec(fetched.promise, Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }));
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: null,
      reason: "a compose stack of the checkout is up, and new files would restart it; git fetch failed: fatal: unable to access",
    }, WT);
  });

  it("runs the skip of a local blocker in the queue of the fetches, and starts no second update while it runs", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockResolvedValue("the checkout has uncommitted changes");
    checkout.skip.mockImplementation(async (reason) => {
      await pending.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    expect(checkout.skip).toHaveBeenCalledTimes(1);
    expect(checkout.update).not.toHaveBeenCalled();
    let stopped = false;
    const stop = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    pending.resolve();
    await stop;
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "the checkout has uncommitted changes", behind: 2 }), WT);
  });

  it("waits for the fetch and the update when no local blocker stops the fast-forward", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "updated", from: "1111111aaaa", to: "2222222bbbb" };
    });
    const { runner } = setup({ checkout });
    let done = false;
    const update = runner.updateCheckout(true).then(() => (done = true));
    await settled();
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    pending.resolve();
    await update;
    expect(checkout.skip).not.toHaveBeenCalled();
    expect(checkout.update).toHaveBeenCalledTimes(1);
  });

  it("returns at once when the read of the local blockers fails, and skips with the error in the queue of the fetches", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockRejectedValue(new Error("docker compose ls timed out after 15s"));
    checkout.skip.mockImplementation(async (reason) => {
      await pending.promise;
      return { status: "skipped", reason, commit: "1111111aaaa", behind: 3 };
    });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
    expect(checkout.skip).toHaveBeenCalledWith("docker compose ls timed out after 15s", true);
    expect(fake.checkout.report).not.toHaveBeenCalled();
    pending.resolve();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "docker compose ls timed out after 15s", behind: 3 }), WT);
  });

  it("updates at most once in checkoutMs on the serve tick, and logs a skip with the same reason once", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout(async () => ({
      status: "skipped",
      reason: "the checkout has uncommitted changes",
      commit: "1111111aaaa",
      behind: 2,
    }));
    const { runner } = setup({ checkout, log });
    await runner.updateCheckout();
    await runner.updateCheckout();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    await runner.updateCheckout(true);
    expect(checkout.update).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.filter(([line]) => String(line).startsWith("checkout:"))).toEqual([
      ["checkout: not updated: the checkout has uncommitted changes"],
    ]);
  });

  it("updates on the serve tick after the clock steps back past the last update", async () => {
    const clock = { now: 100_000 };
    const checkout = fakeCheckout(async () => ({ status: "current", commit: "1111111aaaa" }));
    const { runner } = setup({ checkout, now: () => clock.now, checkoutMs: 60_000 });
    await runner.updateCheckout();
    clock.now = 1000;
    await runner.updateCheckout();
    expect(checkout.update).toHaveBeenCalledTimes(2);
  });

  it("logs a fast-forward with the short commits", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout(async () => ({ status: "updated", from: "1111111aaaa", to: "2222222bbbb" }));
    const { runner } = setup({ checkout, log });
    await runner.updateCheckout(true);
    expect(log).toHaveBeenCalledWith("checkout: fast-forwarded /repo from 1111111 to 2222222");
  });

  it("reports each update to the API, a skip too, with the base, the commit and the count", async () => {
    const results = [
      { status: "updated" as const, from: "1111111aaaa", to: "2222222bbbb" },
      { status: "current" as const, commit: "2222222bbbb" },
      { status: "skipped" as const, reason: "the checkout has uncommitted changes", commit: "2222222bbbb", behind: 4 },
      { status: "skipped" as const, reason: "fatal: not a git repository", commit: null, behind: null },
    ];
    const checkout = fakeCheckout();
    for (const r of results) checkout.update.mockResolvedValueOnce(r);
    const { fake, runner } = setup({ checkout });
    for (const _ of results) await runner.updateCheckout(true);
    await runner.stop();
    expect(fake.checkout.report.mock.calls.map(([input]) => input)).toEqual([
      { status: "updated", base: "main", commit: "2222222bbbb", behind: 0, reason: null },
      { status: "current", base: "main", commit: "2222222bbbb", behind: 0, reason: null },
      { status: "skipped", base: "main", commit: "2222222bbbb", behind: 4, reason: "the checkout has uncommitted changes" },
      { status: "skipped", base: "main", commit: null, behind: null, reason: "fatal: not a git repository" },
    ]);
  });

  it("reports the reason of a skip without the secret values", async () => {
    const checkout = fakeCheckout(async () => ({
      status: "skipped",
      reason: "git fetch failed: fatal: Authentication failed for token gh-secret-1",
      commit: "1111111aaaa",
      behind: null,
    }));
    const { fake, runner } = setup({ checkout, env: { GH_TOKEN: "gh-secret-1", PATH: "/bin" } });
    await runner.updateCheckout(true);
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "git fetch failed: fatal: Authentication failed for token [redacted]" }), WT,
    );
  });

  it("sends the reports one after the other, so the API keeps the newest", async () => {
    const checkout = fakeCheckout();
    checkout.update
      .mockResolvedValueOnce({ status: "current", commit: "1111111aaaa" })
      .mockResolvedValueOnce({ status: "current", commit: "2222222bbbb" });
    const { fake, runner } = setup({ checkout });
    const api = deferred();
    fake.checkout.report.mockImplementationOnce(async (input) => {
      await api.promise;
      return { report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } };
    });
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    await settled();
    expect(fake.checkout.report).toHaveBeenCalledTimes(1);
    api.resolve();
    await runner.stop();
    expect(fake.checkout.report.mock.calls.map(([input]) => input.commit)).toEqual(["1111111aaaa", "2222222bbbb"]);
  });

  it("logs a report that fails, and goes on", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout();
    const { fake, runner } = setup({ checkout, log });
    fake.checkout.report.mockRejectedValueOnce(new Error("The API is down"));
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    await runner.stop();
    expect(log).toHaveBeenCalledWith("checkout: report failed: Error: The API is down");
    expect(fake.checkout.report).toHaveBeenCalledTimes(2);
  });

  it("does not hold a turn in the checkout while a report waits for the API", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    const api = deferred();
    fake.checkout.report.mockImplementationOnce(async (input) => {
      await api.promise;
      return { report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } };
    });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    api.resolve();
    await runner.idle();
  });

  it("does not update after stop", async () => {
    const checkout = fakeCheckout();
    const { runner } = setup({ checkout });
    await runner.stop();
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
  });

  // The fetch of a merge run waits in the queue of the fetches behind a fetch of the checkout. The
  // checkout fetch ends with a result or with an error: the merge run fetches after it in both cases.
  describe.each([
    { end: "ends", fail: false },
    { end: "fails", fail: true },
  ])("a merge run while a fetch of the checkout runs and then $end", ({ fail }) => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    const mergeRun = run({ id: "r2", kind: "merge" });

    const error = "git fetch failed: cannot lock ref";
    const failure = `checkout: Error: ${error}`;

    // A checkout fetch that settles only when the test lets it go. It records its end before the error.
    function held() {
      const gate = deferred();
      const checkoutFetch = {
        release: gate.resolve,
        ended: false,
        settle: async () => {
          await gate.promise;
          checkoutFetch.ended = true;
          if (fail) throw new Error(error);
        },
      };
      return checkoutFetch;
    }

    // Each fetch of the merge run records if the checkout fetch has ended at its start.
    function recordFetches(s: ReturnType<typeof setup>, checkoutFetch: ReturnType<typeof held>) {
      const endedAtFetch: boolean[] = [];
      s.github.fetch.mockImplementation(async () => {
        endedAtFetch.push(checkoutFetch.ended);
      });
      return endedAtFetch;
    }

    // The merge run reads its issue just before the fetch in the root that comes before make worktree. After
    // settled(), a fetch that does not wait in the queue has started.
    async function expectNoFetch(s: ReturnType<typeof setup>, agents: number) {
      await vi.waitFor(() => expect(s.linear.getIssue).toHaveBeenCalledWith("WT-12"));
      await settled();
      expect(s.github.fetch).not.toHaveBeenCalled();
      expect(s.worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(s.calls).toHaveLength(agents);
    }

    it("fetches in its worktree and starts its agent only after an update of the checkout settles", async () => {
      const checkoutFetch = held();
      const checkout = fakeCheckout(async () => {
        await checkoutFetch.settle();
        return { status: "current", commit: "3333333cccc" };
      });
      const log = vi.fn();
      const s = setup({ queue: [mergeRun], found: issue({ status: "In Review" }), checkout, log });
      s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      const endedAtFetch = recordFetches(s, checkoutFetch);
      const update = s.runner.updateCheckout(true);
      await s.runner.claim();
      await expectNoFetch(s, 0);
      checkoutFetch.release();
      await update;
      await s.runner.idle();
      expect(checkout.update).toHaveBeenCalledTimes(1);
      expect(s.github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
      expect(endedAtFetch).toEqual([true, true]);
      expect(log.mock.calls.filter(([m]) => m === failure)).toHaveLength(fail ? 1 : 0);
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    });

    it("fetches in its worktree and starts its agent only after a check of the checkout during a turn settles", async () => {
      const checkoutFetch = held();
      const checkout = fakeCheckout();
      checkout.check.mockImplementation(async (reason) => {
        await checkoutFetch.settle();
        return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
      });
      const gate = deferred();
      const started = deferred();
      const log = vi.fn();
      const s = setup({
        found: scoping,
        checkout,
        log,
        maxRuns: 2,
        queue: [run({ id: "r1", issue: "WT-1" })],
        script: async function* ({ options }) {
          yield init("sdk-1");
          // Only the scoping run holds its turn in the checkout.
          if (options.cwd === "/repo") {
            started.resolve();
            await gate.promise;
          }
          yield result();
        },
      });
      s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      const endedAtFetch = recordFetches(s, checkoutFetch);
      // A failed assertion must not leave the turn or the checkout fetch open.
      try {
        await s.runner.claim();
        await started.promise;
        // The turn runs in the checkout: the update of the checkout is a check.
        await s.runner.updateCheckout(true);
        expect(checkout.check).toHaveBeenCalledTimes(1);
        s.fake.runs.claim.mockResolvedValueOnce(mergeRun);
        await s.runner.claim();
        await expectNoFetch(s, 1);
        checkoutFetch.release();
        await vi.waitFor(() => expect(s.calls).toHaveLength(2));
        expect(s.github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
        expect(endedAtFetch).toEqual([true, true]);
        expect(log.mock.calls.filter(([m]) => m === failure)).toHaveLength(fail ? 1 : 0);
        expect(s.calls[1]!.options.cwd).toBe("/repo/.worktrees/wt-12");
      } finally {
        checkoutFetch.release();
        gate.resolve();
        await s.runner.stop();
      }
    });
  });
});
