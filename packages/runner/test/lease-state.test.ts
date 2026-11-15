import type { TeamClient } from "../src/team.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, LEASE_TTL_MS } from "@watchtower/contract";
import { createLease, LEASE_RENEW_MS } from "../src/lease.ts";

const A = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
const B = { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 };

type Answer = { held: boolean; lease: { runner: string; pid: number; expiresAt: string } } | Error;

// A client whose runner.lease gives the next answer of the queue, and the last one after that.
function leaseClient(answers: Answer[]) {
  const calls: unknown[] = [];
  const client = {
    runner: {
      lease: async (body: unknown) => {
        calls.push(body);
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  } as unknown as TeamClient;
  return { client, calls };
}

const holds = (who: { runner: string; pid: number }): Answer => ({ held: who === A, lease: { ...who, expiresAt: "2026-11-08T00:00:30.000Z" } });

function leaseOf(answers: Answer[]) {
  const logs: string[] = [];
  const onLapse = vi.fn();
  const { client, calls } = leaseClient(answers);
  const leasing = createLease({ client, lease: A, log: (m) => logs.push(m), onLapse });
  return { leasing, logs, onLapse, calls };
}

afterEach(() => vi.useRealTimers());

describe("createLease", () => {
  it("gives the flags of a held take through its functions", async () => {
    const { leasing, calls } = leaseOf([holds(A)]);
    expect(leasing.held()).toBe(false);
    expect(leasing.heldAge()).toBe(Infinity);
    expect(await leasing.renewLease()).toBe("held");
    expect(calls).toEqual([A]);
    expect(leasing.held()).toBe(true);
    expect(leasing.lapsed()).toBe(false);
    expect(leasing.lost()).toBe(false);
    expect(leasing.heldAge()).toBeLessThan(LEASE_TTL_MS);
    leasing.clearDeadline();
  });

  it("shares one take in flight", async () => {
    const { leasing, calls } = leaseOf([holds(A)]);
    const [a, b] = [leasing.renewLease(), leasing.renewLease()];
    expect(a).toBe(b);
    await a;
    expect(calls).toHaveLength(1);
    leasing.clearDeadline();
  });

  it("is lost after a take of another runner that follows a held take", async () => {
    const { leasing } = leaseOf([holds(A), holds(B)]);
    await leasing.renewLease();
    expect(await leasing.renewLease()).toBe("lost");
    expect(leasing.lost()).toBe(true);
    leasing.clearDeadline();
  });

  it("aborts the lost signal when a take gives lost", async () => {
    const { leasing } = leaseOf([holds(A), holds(B)]);
    await leasing.renewLease();
    expect(leasing.lostSignal.aborted).toBe(false);
    expect(await leasing.renewLease()).toBe("lost");
    expect(leasing.lostSignal.aborted).toBe(true);
    leasing.clearDeadline();
  });

  it.each([
    ["held", [holds(A)]],
    ["waiting", [holds(B)]],
    ["failed", [new Error("down")]],
  ] as const)("does not abort the lost signal when a take gives %s", async (take, answers) => {
    const { leasing } = leaseOf([...answers]);
    expect(await leasing.renewLease()).toBe(take);
    expect(await leasing.renewLease()).toBe(take);
    expect(leasing.lostSignal.aborted).toBe(false);
    leasing.clearDeadline();
  });

  it("does not abort the lost signal when the signal of the work aborts", async () => {
    const { leasing } = leaseOf([holds(A)]);
    await leasing.renewLease();
    const stop = new AbortController();
    const work = leasing.renewDuring(async () => stop.abort(), stop.signal);
    await work;
    expect(stop.signal.aborted).toBe(true);
    expect(leasing.lostSignal.aborted).toBe(false);
    leasing.clearDeadline();
  });

  it("waits, and is not lost, when another runner held the lease from the start", async () => {
    const { leasing, logs } = leaseOf([holds(B)]);
    expect(await leasing.renewLease()).toBe("waiting");
    expect(await leasing.renewLease()).toBe("waiting");
    expect(leasing.lost()).toBe(false);
    expect(logs.filter((l) => l.includes("waits for it"))).toHaveLength(1);
  });

  it("calls onLapse at the abort deadline, and a held renew ends the lapse", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { leasing, onLapse } = leaseOf([holds(A), new Error("down"), holds(A)]);
    await leasing.renewLease();
    expect(await leasing.renewLease()).toBe("failed");
    await vi.advanceTimersByTimeAsync(LEASE_TTL_MS - 1);
    expect(onLapse).not.toHaveBeenCalled();
    expect(leasing.lapsed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(onLapse).toHaveBeenCalledOnce();
    expect(leasing.lapsed()).toBe(true);
    expect(await leasing.renewLease()).toBe("held");
    expect(leasing.lapsed()).toBe(false);
    leasing.clearDeadline();
  });

  it("calls no onLapse after clearDeadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { leasing, onLapse } = leaseOf([holds(A)]);
    await leasing.renewLease();
    leasing.clearDeadline();
    await vi.advanceTimersByTimeAsync(LEASE_TTL_MS * 2);
    expect(onLapse).not.toHaveBeenCalled();
    expect(leasing.lapsed()).toBe(false);
  });

  it("renews each LEASE_RENEW_MS during the work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { leasing, calls } = leaseOf([holds(A)]);
    let finish!: () => void;
    const work = leasing.renewDuring(() => new Promise<void>((r) => (finish = r)), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS * 2);
    expect(calls).toHaveLength(2);
    finish();
    await work;
    leasing.clearDeadline();
  });
});
