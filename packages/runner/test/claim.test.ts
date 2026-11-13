import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type Client, type Run, UnreadableRunError } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { createClaim } from "../src/claim.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import type { createOrder } from "../src/order.ts";
import { createSlots } from "../src/slots.ts";
import { fakeGitHub, fakeLinear, run, settled, STACK_TARGETS, wakeup } from "./fakes.ts";

const T0 = Date.parse("2026-10-28T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function unreadableRun(runId: string | null): UnreadableRunError {
  const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
  return new UnreadableRunError(runId, { id: runId, kind: "scoping" }, parsed.error!);
}

function claimOf({ claims = [] as (Run | null | Error)[], maxRuns = 2 } = {}) {
  const client = {
    health: vi.fn(async () => ({ contract: CONTRACT_VERSION })),
    runner: { report: vi.fn(async () => {}) },
    wakeups: { pending: vi.fn(async () => []) },
    runs: {
      listReadable: vi.fn(async () => ({ runs: [], unreadable: [] })),
      claim: vi.fn(async () => {
        const next = claims.shift() ?? null;
        if (next instanceof Error) throw next;
        return next;
      }),
      failUnreadable: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
    },
  };
  const slots = createSlots({ maxRuns, wake: () => {} });
  const startRun = vi.fn(async () => "done" as const);
  const lines: string[] = [];
  const clock = { now: T0 };
  const claim = createClaim({
    client: client as unknown as Client,
    linear: fakeLinear() as unknown as LinearPort,
    github: fakeGitHub() as unknown as GitHubPort,
    order: { check: () => async () => ({ heldBy: [] }) } as unknown as ReturnType<typeof createOrder>,
    slots,
    root: "/repo",
    prBase: "main",
    env: {},
    runner: "runner-1",
    claimRetryMs: 60_000,
    leaseGone: () => false,
    diskHeld: async () => false,
    updateCheckout: async () => {},
    fetchOrigin: async () => {},
    ensureWorktree: async () => "/repo/.worktrees/wt-12",
    targets: async () => STACK_TARGETS,
    watchPr: async () => ({ url: "https://github.com/buzdyk/watchtower/pull/9", base: "main", createdAt: iso(T0) }) as never,
    mergeBaseError: () => null,
    noteAtInit: () => async () => {},
    beat: () => () => {},
    startRun,
    now: () => clock.now,
    log: (line) => lines.push(line),
  });
  return { claim, client, slots, startRun, lines, clock };
}

describe("createClaim", () => {
  it("claims a run and starts its turn through startRun", async () => {
    const claimed = run({ kind: "chat", issue: null });
    const { claim, client, slots, startRun } = claimOf({ claims: [claimed] });
    await claim.claim();
    expect(client.runs.claim).toHaveBeenCalledTimes(2);
    expect(slots.claimed(claimed.id)).toBe(true);
    await Promise.all(slots.claimTasks());
    expect(startRun).toHaveBeenCalledWith(claimed, expect.objectContaining({ kind: "chat", cwd: "/repo" }), expect.any(Function));
    await settled();
    expect(slots.claimed(claimed.id)).toBe(false);
  });

  it("claims no run while a wakeup waits for a slot", async () => {
    const { claim, client, slots } = claimOf({ claims: [run()] });
    slots.wait();
    await claim.claim();
    expect(client.runs.claim).not.toHaveBeenCalled();
  });

  it("claims no run during the pause of a pending usage-limit wakeup, and reports the pause", async () => {
    const { claim, client, lines } = claimOf({ claims: [run()] });
    const limit = wakeup({ reason: "usage-limit", createdAt: iso(T0 - 60_000), dueAt: iso(T0 + 60 * 60_000) });
    claim.readPause([limit]);
    await claim.claim();
    expect(client.runs.claim).not.toHaveBeenCalled();
    expect(client.wakeups.pending).not.toHaveBeenCalled();
    expect(client.runner.report).toHaveBeenCalledWith({
      claimStop: null,
      usageLimit: { since: iso(T0 - 60_000), resetsAt: iso(T0 + 60 * 60_000), limit: null },
    });
    expect(lines).toContain(`usage limit: the runner claims no run and resumes no run until ${iso(T0 + 60 * 60_000)}.`);
  });

  it("holds the claims at the usage limit of a turn", async () => {
    const { claim, client } = claimOf({ claims: [run()] });
    claim.holdUsage(T0 + 60_000, "five_hour");
    expect(claim.usagePaused()).toBe(true);
    await claim.claim();
    expect(client.runs.claim).not.toHaveBeenCalled();
  });

  it("fails an unreadable run, and tries again at the next claim when the fail fails", async () => {
    const { claim, client } = claimOf({ claims: [unreadableRun("run-9")] });
    client.runs.failUnreadable.mockRejectedValueOnce(new Error("down"));
    await claim.claim();
    expect(claim.unfailed("run-9")).toBe(true);
    await claim.claim();
    expect(client.runs.failUnreadable).toHaveBeenCalledTimes(2);
    expect(claim.unfailed("run-9")).toBe(false);
  });

  it("stops the claims on a claimed run with no readable ID until the retry", async () => {
    const claimed = run();
    const { claim, client, slots, clock } = claimOf({ claims: [unreadableRun(null), claimed] });
    await claim.claim();
    await claim.claim();
    expect(client.runs.claim).toHaveBeenCalledOnce();
    expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ claimStop: expect.objectContaining({ retryAt: iso(T0 + 60_000) }) }));
    clock.now = T0 + 60_000;
    await claim.claim();
    expect(client.runs.claim).toHaveBeenCalledTimes(3);
    expect(slots.claimed(claimed.id)).toBe(true);
    expect(client.runner.report).toHaveBeenLastCalledWith({ claimStop: null, usageLimit: null });
    await Promise.all(slots.claimTasks());
    await settled();
  });

  it("logs an unreadable run once", () => {
    const { claim, lines } = claimOf();
    claim.skipUnreadable("resume", unreadableRun("run-9"));
    claim.skipUnreadable("heartbeat check", unreadableRun("run-9"));
    expect(lines).toHaveLength(1);
  });
});
