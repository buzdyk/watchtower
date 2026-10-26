import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNow, usePolling } from "./usePolling.ts";

// A load whose promise the test settles by hand.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("usePolling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps the result of a newer load when an older load finishes after it", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const load = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => vi.advanceTimersByTime(5000));
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => b.resolve("done"));
    expect(result.current.data).toBe("done");
    await act(async () => a.resolve("in progress"));
    expect(result.current.data).toBe("done");
  });

  it("drops the error of an older load that fails after a newer load", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const load = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => vi.advanceTimersByTime(5000));
    await act(async () => b.resolve("done"));
    await act(async () => a.reject(new Error("timeout")));
    expect(result.current.data).toBe("done");
    expect(result.current.error).toBeUndefined();
  });

  it("shows the data of an older load that finishes after a newer load fails", async () => {
    const b = deferred<string>();
    const c = deferred<string>();
    const load = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockReturnValueOnce(b.promise)
      .mockReturnValueOnce(c.promise);
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => {});
    await act(async () => vi.advanceTimersByTime(10000));
    expect(load).toHaveBeenCalledTimes(3);
    await act(async () => c.reject(new Error("down")));
    await act(async () => b.resolve("second"));
    expect(result.current.data).toBe("second");
    expect(result.current.error?.message).toBe("down");
  });

  it("shows each result when the loads finish in order", async () => {
    const load = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => {});
    expect(result.current.data).toBe("first");
    await act(async () => vi.advanceTimersByTime(5000));
    expect(result.current.data).toBe("second");
  });

  it("keeps the data and shows the error of a newer load that fails", async () => {
    const load = vi.fn().mockResolvedValueOnce("first").mockRejectedValueOnce(new Error("down"));
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => {});
    await act(async () => vi.advanceTimersByTime(5000));
    expect(result.current.data).toBe("first");
    expect(result.current.error?.message).toBe("down");
  });

  it("drops a load that started before a local update", async () => {
    const a = deferred<string>();
    const load = vi.fn().mockResolvedValueOnce("first").mockReturnValueOnce(a.promise);
    const { result } = renderHook(() => usePolling(load, 5000));

    await act(async () => {});
    await act(async () => vi.advanceTimersByTime(5000));
    act(() => result.current.update(() => "local"));
    await act(async () => a.resolve("stale"));
    expect(result.current.data).toBe("local");
  });
});

describe("useNow", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gives the new time after each interval, and stops the clock on unmount", async () => {
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const { result, unmount } = renderHook(() => useNow(5000));
    expect(result.current).toBe(Date.parse("2026-10-20T12:00:00.000Z"));

    await act(async () => vi.advanceTimersByTime(5000));
    expect(result.current).toBe(Date.parse("2026-10-20T12:00:05.000Z"));

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
