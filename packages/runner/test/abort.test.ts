import { afterEach, describe, expect, it, vi } from "vitest";
import { sleep } from "../src/abort.ts";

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
