import { afterEach, describe, expect, it, vi } from "vitest";
import { bound, guarded, runStopped, sleep } from "../src/abort.ts";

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

// guarded and bound share the proxy of the port. They differ in the rejection after the abort: guarded rejects with the
// text of runStopped, bound with the reason of the signal.
describe.each([
  ["guarded", guarded, (signal: AbortSignal) => new Error(runStopped(signal))],
  ["bound", bound, (signal: AbortSignal) => signal.reason as unknown],
])("%s", (_name, wrap, rejection) => {
  const port = () => ({ top: vi.fn(async () => 1), group: { nested: vi.fn(async () => 2) } });

  it("gives the port as it is without a signal", () => {
    const p = port();
    expect(wrap(p, undefined)).toBe(p);
  });

  it("makes the call of each function of the port and of its nested objects before the abort, with its result", async () => {
    const p = port();
    const w = wrap(p, new AbortController().signal);
    expect(await w.top()).toBe(1);
    expect(await w.group.nested()).toBe(2);
    expect(p.top).toHaveBeenCalledTimes(1);
    expect(p.group.nested).toHaveBeenCalledTimes(1);
  });

  it("rejects each function of the port and of its nested objects after the abort, and makes no call", async () => {
    const p = port();
    const abort = new AbortController();
    const w = wrap(p, abort.signal);
    abort.abort("The stop.");
    await expect(w.top()).rejects.toEqual(rejection(abort.signal));
    await expect(w.group.nested()).rejects.toEqual(rejection(abort.signal));
    expect(p.top).not.toHaveBeenCalled();
    expect(p.group.nested).not.toHaveBeenCalled();
  });
});

describe("bound", () => {
  const STOP = new Error("the stop");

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
});
