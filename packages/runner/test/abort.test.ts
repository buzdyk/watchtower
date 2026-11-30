import { afterEach, describe, expect, it, vi } from "vitest";
import { bound, sleep } from "../src/abort.ts";

afterEach(() => vi.useRealTimers());

describe("sleep", () => {
  it("resolves at once on a signal that aborted before the call", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = new AbortController();
    stop.abort();
    let ended = false;
    void sleep(10_000, stop.signal).then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
  });

  it("resolves at once when the signal aborts during the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = new AbortController();
    let ended = false;
    void sleep(10_000, stop.signal).then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(ended).toBe(false);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
  });
});

describe("bound", () => {
  const STOP = new Error("the stop");
  function port() {
    let answer!: (value: number) => void;
    const read = vi.fn(() => new Promise<number>((resolve) => (answer = resolve)));
    return { port: { group: { read } }, read, answer: (value: number) => answer(value) };
  }

  it("gives the port as it is without a signal", () => {
    const { port: p } = port();
    expect(bound(p, undefined)).toBe(p);
  });

  it("resolves a call before the abort with its result", async () => {
    const { port: p, answer } = port();
    const read = bound(p, new AbortController().signal).group.read();
    answer(7);
    expect(await read).toBe(7);
  });

  it("rejects a call in flight at once with the reason at the abort, and its late answer goes nowhere", async () => {
    let fail!: (error: Error) => void;
    const read = vi.fn(() => new Promise<number>((_, reject) => (fail = reject)));
    const abort = new AbortController();
    const call = bound({ group: { read } }, abort.signal).group.read();
    abort.abort(STOP);
    await expect(call).rejects.toBe(STOP);
    fail(new Error("late"));
    await expect(call).rejects.toBe(STOP);
  });

  it("rejects a call after the abort with the reason, and makes no call", async () => {
    const { port: p, read } = port();
    const abort = new AbortController();
    abort.abort(STOP);
    await expect(bound(p, abort.signal).group.read()).rejects.toBe(STOP);
    expect(read).not.toHaveBeenCalled();
  });
});
