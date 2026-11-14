import { describe, expect, it, vi } from "vitest";
import type { Client } from "@watchtower/contract";
import { createAcks, STOP_ACK_TIMEOUT_MS } from "../src/acks.ts";
import { deferred, settled, wakeup } from "./fakes.ts";

function acksOf(ack: (id: string) => Promise<void> = async () => {}) {
  const client = { wakeups: { ack: vi.fn(ack) } };
  const lines: string[] = [];
  const acks = createAcks({ client: client as unknown as Client, log: (line) => lines.push(line) });
  return { acks, client, lines };
}

describe("createAcks", () => {
  it("sends one ack of a delivered wakeup at a time, then forgets the wakeup", async () => {
    const gate = deferred();
    const { acks, client } = acksOf(() => gate.promise);
    const w = wakeup({ id: "w1" });
    acks.add(w);
    const first = acks.ackDelivered(w);
    const second = acks.ackDelivered(w);
    expect(second).toBe(first);
    expect(client.wakeups.ack).toHaveBeenCalledTimes(1);
    expect(client.wakeups.ack).toHaveBeenCalledWith("w1", undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
    gate.resolve();
    await first;
    expect(acks.has("w1")).toBe(false);
  });

  it("keeps a wakeup delivered when its ack fails, and logs the failure", async () => {
    const { acks, lines } = acksOf(async () => {
      throw new Error("api down");
    });
    const w = wakeup({ id: "w1", reason: "chat-reply", refId: "m1" });
    acks.add(w);
    await acks.ackDelivered(w);
    expect(acks.has("w1")).toBe(true);
    expect(lines).toEqual(["ack chat-reply m1: Error: api down"]);
  });

  // The agent of the turn did not start: the retry of the ack keeps delivered false (WT-813).
  it("retries the ack of a wakeup whose agent did not start with delivered false", async () => {
    const { acks, client } = acksOf();
    const w = wakeup({ id: "w1", reason: "chat-reply", refId: "m1" });
    acks.add(w, false);
    await acks.ackDelivered(w);
    expect(client.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false }, { timeoutMs: STOP_ACK_TIMEOUT_MS });
    expect(acks.has("w1")).toBe(false);
  });

  it("forgets the delivered wakeups that are not pending", () => {
    const { acks } = acksOf();
    acks.add(wakeup({ id: "w1" }));
    acks.add(wakeup({ id: "w2" }));
    acks.prune(new Set(["w2"]));
    expect(acks.has("w1")).toBe(false);
    expect(acks.has("w2")).toBe(true);
  });

  it("acks at the stop the wakeups that a turn delivered during idle", async () => {
    const { acks, client } = acksOf();
    acks.add(wakeup({ id: "w1" }));
    const idle = async () => {
      await settled();
      acks.add(wakeup({ id: "w2" }));
    };
    await acks.ackAtStop(idle);
    expect(client.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["w1", "w2"]);
    expect(acks.has("w1")).toBe(false);
    expect(acks.has("w2")).toBe(false);
  });
});
