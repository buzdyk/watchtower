import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesProvider } from "./changes.tsx";
import { fakeChanges } from "./test/render.tsx";
import { CLOCK_MS, FALLBACK_LOAD_MS, useLive, useNow } from "./useLive.ts";

let source = fakeChanges();
const wrapper = ({ children }: { children: ReactNode }) => createElement(ChangesProvider, { source, children });
const live = <T>(load: () => Promise<T>, topics?: Parameters<typeof useLive>[1]) =>
  renderHook(() => useLive(load, topics), { wrapper });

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

describe("useLive", () => {
  beforeEach(() => void (source = fakeChanges()));

  it("keeps the result of a newer load when an older load finishes after it", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const load = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result } = live(load, ["runs"]);

    await act(async () => source.change("runs"));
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
    const { result } = live(load, ["runs"]);

    await act(async () => source.change("runs"));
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
    const { result } = live(load, ["runs"]);

    await act(async () => {});
    await act(async () => source.change("runs"));
    await act(async () => source.change("runs"));
    expect(load).toHaveBeenCalledTimes(3);
    await act(async () => c.reject(new Error("down")));
    await act(async () => b.resolve("second"));
    expect(result.current.data).toBe("second");
    expect(result.current.error?.message).toBe("down");
  });

  it("shows each result when the loads finish in order", async () => {
    const load = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const { result } = live(load, ["runs"]);

    await act(async () => {});
    expect(result.current.data).toBe("first");
    await act(async () => source.change("runs"));
    expect(result.current.data).toBe("second");
  });

  it("keeps the data and shows the error of a newer load that fails", async () => {
    const load = vi.fn().mockResolvedValueOnce("first").mockRejectedValueOnce(new Error("down"));
    const { result } = live(load, ["runs"]);

    await act(async () => {});
    await act(async () => source.change("runs"));
    expect(result.current.data).toBe("first");
    expect(result.current.error?.message).toBe("down");
  });

  it("drops a load that started before a local update", async () => {
    const a = deferred<string>();
    // The load after the update does not finish.
    const load = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(new Promise(() => {}));
    const { result } = live(load, ["runs"]);

    await act(async () => {});
    await act(async () => source.change("runs"));
    act(() => result.current.update(() => "local"));
    await act(async () => a.resolve("stale"));
    expect(result.current.data).toBe("local");
  });

  it("loads again when update drops a load that a change started", async () => {
    const a = deferred<string[]>();
    const load = vi
      .fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(["q1", "q2"])
      .mockReturnValueOnce(a.promise)
      .mockResolvedValueOnce(["q3"]);
    const { result } = live(load, ["questions"]);

    await act(async () => {});
    await act(async () => source.change("questions"));
    act(() => result.current.update((data) => data.filter((q) => q !== "q1")));
    await act(async () => a.resolve(["q2", "q3"]));
    expect(load).toHaveBeenCalledTimes(3);
    expect(result.current.data).toEqual(["q3"]);
  });

  it("starts one new load when update drops more than one load", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const c = deferred<string>();
    const load = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise)
      .mockReturnValueOnce(c.promise);
    const { result } = live(load, ["runs"]);

    await act(async () => {});
    await act(async () => source.change("runs"));
    await act(async () => source.change("runs"));
    act(() => result.current.update(() => "local"));
    await act(async () => b.resolve("stale"));
    await act(async () => a.resolve("stale"));
    expect(load).toHaveBeenCalledTimes(4);
    expect(result.current.data).toBe("local");
    await act(async () => c.resolve("new"));
    expect(load).toHaveBeenCalledTimes(4);
    expect(result.current.data).toBe("new");
  });

  it("loads again on ready, and on a change of a topic it reads, and not on another topic", async () => {
    const load = vi.fn().mockResolvedValue("data");
    live(load, ["runs", "questions"]);
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(1);
    act(() => source.change("watches", "issues"));
    expect(load).toHaveBeenCalledTimes(1);
    act(() => source.change("watches", "questions"));
    expect(load).toHaveBeenCalledTimes(2);
    act(() => source.ready());
    expect(load).toHaveBeenCalledTimes(3);
    act(() => source.lost());
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("loads once and listens to nothing without topics", async () => {
    const load = vi.fn().mockResolvedValue("data");
    const { result } = live(load);
    await act(async () => {});
    expect(result.current.data).toBe("data");
    expect(source.listeners).toBe(0);
    act(() => source.ready());
    expect(load).toHaveBeenCalledTimes(1);
  });

  describe("fallback load", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("loads again after 60 s with no change", async () => {
      const load = vi.fn().mockResolvedValue("data");
      const { unmount } = live(load, ["runs"]);
      await act(async () => {});
      expect(FALLBACK_LOAD_MS).toBe(60_000);
      await act(async () => vi.advanceTimersByTime(59_999));
      expect(load).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(1));
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(load).toHaveBeenCalledTimes(3);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a change restarts the 60 s fallback", async () => {
      const load = vi.fn().mockResolvedValue("data");
      live(load, ["runs"]);
      await act(async () => {});
      await act(async () => vi.advanceTimersByTime(30_000));
      await act(async () => source.change("runs"));
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(load).toHaveBeenCalledTimes(3);
    });

    it("does not load again without topics", async () => {
      const load = vi.fn().mockResolvedValue("data");
      live(load);
      await act(async () => {});
      await act(async () => vi.advanceTimersByTime(FALLBACK_LOAD_MS));
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  it("stops listening on unmount, and keeps one listener over renders", async () => {
    const load = vi.fn().mockResolvedValue("data");
    const { rerender, unmount } = live(load, ["runs"]);
    await act(async () => {});
    rerender();
    expect(source.listeners).toBe(1);
    unmount();
    expect(source.listeners).toBe(0);
  });

  it("a change of key drops the data of the old key and a late load of the old key", async () => {
    const late = deferred<string>();
    const b = deferred<string>();
    const load = vi.fn().mockResolvedValueOnce("A").mockReturnValueOnce(late.promise).mockReturnValueOnce(b.promise);
    const { result, rerender } = renderHook(({ key }) => useLive(load, ["runs"], key), { wrapper, initialProps: { key: "A" } });
    await act(async () => {});
    expect(result.current.data).toBe("A");
    await act(async () => source.change("runs"));
    rerender({ key: "B" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.loading).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
    await act(async () => late.resolve("late A"));
    expect(result.current.data).toBeUndefined();
    await act(async () => b.resolve("B"));
    expect(result.current.data).toBe("B");
  });

  // Outside act, React runs the passive effects of a render in a later task, as in the browser. A load of the old key
  // that ends after the render with the new key and before the cleanup of the effect of the old key does not become
  // the data of the new key.
  it("drops a load of the old key that ends after the render with the new key and before the cleanup of its effect", async () => {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const actEnvironment = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    const late = deferred<string>();
    const b = deferred<string>();
    const load = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("A")
      .mockReturnValueOnce(late.promise)
      .mockReturnValueOnce(b.promise);
    const seen: { key: string; data: string | undefined; loading: boolean }[] = [];
    function Probe({ id }: { id: string }) {
      const { data, loading } = useLive(load, ["runs"], id);
      seen.push({ key: id, data, loading });
      // The layout effect runs in the commit of the new key, before the cleanup of the effect of the old key.
      useLayoutEffect(() => {
        if (id === "B") late.resolve("late A");
      }, [id]);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const show = (id: string) => root.render(createElement(ChangesProvider, { source, children: createElement(Probe, { id }) }));
    try {
      show("A");
      await waitFor(() => expect(seen.at(-1)).toEqual({ key: "A", data: "A", loading: false }));
      source.change("runs");
      expect(load).toHaveBeenCalledTimes(2);
      show("B");
      await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
      await late.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen.filter((s) => s.key === "B" && s.data !== undefined)).toEqual([]);
      expect(seen.at(-1)).toEqual({ key: "B", data: undefined, loading: true });
      b.resolve("B");
      await waitFor(() => expect(seen.at(-1)).toEqual({ key: "B", data: "B", loading: false }));
    } finally {
      root.unmount();
      env.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
  });
});

describe("useNow", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gives the new time after each tick of the clock, and stops the clock on unmount", async () => {
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const { result, unmount } = renderHook(() => useNow());
    expect(result.current).toBe(Date.parse("2026-10-20T12:00:00.000Z"));

    await act(async () => vi.advanceTimersByTime(CLOCK_MS));
    expect(result.current).toBe(Date.parse("2026-10-20T12:00:05.000Z"));

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares one timer between the clocks of the page", async () => {
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const first = renderHook(() => useNow());
    const second = renderHook(() => useNow());
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => vi.advanceTimersByTime(CLOCK_MS));
    expect(first.result.current).toBe(Date.parse("2026-10-20T12:00:05.000Z"));
    expect(second.result.current).toBe(Date.parse("2026-10-20T12:00:05.000Z"));

    first.unmount();
    expect(vi.getTimerCount()).toBe(1);
    second.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
