import { describe, expect, it, vi } from "vitest";
import { createSlots } from "../src/slots.ts";
import { deferred, settled } from "./fakes.ts";

describe("createSlots", () => {
  it("counts the claimed runs and the resume turns against maxRuns", () => {
    const slots = createSlots({ maxRuns: 2, wake: () => {} });
    expect(slots.free()).toBe(true);
    slots.claim("WT-1", "run-1", () => new Promise(() => {}), () => {});
    expect(slots.free()).toBe(true);
    slots.resumeStarted("run-2");
    expect(slots.free()).toBe(false);
    slots.resumeEnded("run-2");
    expect(slots.free()).toBe(true);
  });

  it("frees the slot of a claimed run at the end of its work, after end", async () => {
    const wake = vi.fn();
    const slots = createSlots({ maxRuns: 1, wake });
    const work = deferred();
    const order: string[] = [];
    slots.claim("WT-1", "run-1", () => work.promise, () => order.push(slots.working("WT-1") ? "end with the slot" : "end without"));
    expect(slots.working("WT-1")).toBe(true);
    expect(slots.claimed("run-1")).toBe(true);
    expect(slots.claimTask("run-1")).toBeDefined();
    expect(slots.claimTasks()).toHaveLength(1);
    expect(slots.stopSignal("run-1")?.aborted).toBe(false);
    work.resolve();
    await settled();
    expect(order).toEqual(["end with the slot"]);
    expect(slots.working("WT-1")).toBe(false);
    expect(slots.claimed("run-1")).toBe(false);
    expect(slots.claimTask("run-1")).toBeUndefined();
    expect(slots.stopSignal("run-1")).toBeUndefined();
    expect(slots.free()).toBe(true);
    // No wakeup waited for a slot, so the free slot does not wake serve.
    expect(wake).not.toHaveBeenCalled();
  });

  it("wakes serve when a slot frees and a wakeup waits for one", () => {
    const wake = vi.fn();
    const slots = createSlots({ maxRuns: 1, wake });
    slots.wait();
    expect(slots.waiting()).toBe(true);
    slots.slotFreed();
    expect(wake).toHaveBeenCalledOnce();
    slots.clearWait();
    slots.slotFreed();
    expect(wake).toHaveBeenCalledOnce();
  });

  it("aborts the work of a claimed run with the reason of the stop", () => {
    const slots = createSlots({ maxRuns: 1, wake: () => {} });
    let signal: AbortSignal | undefined;
    slots.claim("WT-1", "run-1", (s) => ((signal = s), new Promise(() => {})), () => {});
    slots.abort("run-1", "stopped");
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe("stopped");
  });

  it("keeps the controller of a later start of the run", () => {
    const slots = createSlots({ maxRuns: 1, wake: () => {} });
    const first = slots.runStop("run-1");
    const second = slots.runStop("run-1");
    slots.dropRunStop("run-1", first);
    expect(slots.stopSignal("run-1")).toBe(second.signal);
    slots.dropRunStop("run-1", second);
    expect(slots.stopSignal("run-1")).toBeUndefined();
  });
});
