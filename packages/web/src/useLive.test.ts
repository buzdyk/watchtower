import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesProvider } from "./changes.tsx";
import { fakeChanges } from "./test/render.tsx";
import { LIVE_CACHE_LIMIT, savedLive, saveLive } from "./liveCache.ts";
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

// The cache of the keyed loads (liveCache.ts). The setup of the web tests clears it after each test.
describe("useLive with saved data", () => {
  beforeEach(() => void (source = fakeChanges()));

  const keyed = <T>(load: () => Promise<T>, key?: string) =>
    renderHook((props: { key?: string }) => useLive(load, ["runs"], props.key), { wrapper, initialProps: { key } });
  // Mounts a load of the key that ends with the data, then unmounts it: the cache has the data.
  const save = async <T>(key: string, data: T) => {
    const first = keyed(() => Promise.resolve(data), key);
    await act(async () => {});
    first.unmount();
  };

  it("shows the saved data of the key from the first render, starts a load, and saves the new data", async () => {
    await save("done:WT:50", "old");
    const next = deferred<string>();
    const load = vi.fn(() => next.promise);
    const renders: { data: string | undefined; loading: boolean }[] = [];
    const { result, unmount } = renderHook(
      () => {
        const { data, loading } = useLive(load, ["runs"], "done:WT:50");
        renders.push({ data, loading });
        return { data, loading };
      },
      { wrapper },
    );
    expect(renders[0]).toEqual({ data: "old", loading: false });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => next.resolve("new"));
    expect(result.current.data).toBe("new");
    unmount();
    const again = keyed(() => new Promise<string>(() => {}), "done:WT:50");
    expect(again.result.current.data).toBe("new");
  });

  it("keeps the saved data and sets the error when the load fails", async () => {
    await save("done:WT:50", "old");
    const { result } = keyed(() => Promise.reject(new Error("down")), "done:WT:50");
    await act(async () => {});
    expect(result.current).toMatchObject({ data: "old", loading: false });
    expect(result.current.error?.message).toBe("down");
  });

  it.each([
    ["a key that has no saved data", "done:WT:100"],
    ["the same load of another team", "done:NS:50"],
    ["no key", undefined],
  ])("loads with no data on a mount with %s", async (_, key) => {
    await save("done:WT:50", "old");
    const { result } = keyed(() => Promise.resolve("new"), key);
    expect(result.current).toMatchObject({ data: undefined, loading: true });
    await act(async () => {});
    expect(result.current).toMatchObject({ data: "new", loading: false });
  });

  it("saves nothing with no key", async () => {
    // The cache is at its limit, so one more entry drops k0.
    for (let n = 0; n < LIVE_CACHE_LIMIT; n++) saveLive(`k${n}`, n);
    const first = keyed(() => Promise.resolve("old"));
    await act(async () => {});
    expect(first.result.current.data).toBe("old");
    first.unmount();
    expect(savedLive("k0")).toBe(0);
  });

  it("a change of key drops the data of the old key and shows the saved data of the new key", async () => {
    await save("B", "saved B");
    const load = vi.fn().mockResolvedValueOnce("A").mockReturnValue(new Promise(() => {}));
    const { result, rerender } = keyed(load, "A");
    await act(async () => {});
    expect(result.current.data).toBe("A");
    rerender({ key: "B" });
    expect(result.current).toMatchObject({ data: "saved B", loading: false });
    expect(load).toHaveBeenCalledTimes(2);
    rerender({ key: "C" });
    expect(result.current).toMatchObject({ data: undefined, loading: true });
  });

  it("update changes the state and the saved data", async () => {
    const { result, unmount } = keyed(() => Promise.resolve(["a"]), "list");
    await act(async () => {});
    act(() => result.current.update((list) => [...list, "b"]));
    expect(result.current.data).toEqual(["a", "b"]);
    unmount();
    expect(keyed(() => new Promise<string[]>(() => {}), "list").result.current.data).toEqual(["a", "b"]);
  });

  it("update after the unmount changes the saved data, and saves nothing for a key with no data", async () => {
    const { result, unmount } = keyed(() => Promise.resolve(["a"]), "list");
    await act(async () => {});
    unmount();
    result.current.update((list) => [...list, "b"]);
    expect(keyed(() => new Promise<string[]>(() => {}), "list").result.current.data).toEqual(["a", "b"]);

    const pending = keyed(() => new Promise<string[]>(() => {}), "other");
    pending.unmount();
    pending.result.current.update(() => ["x"]);
    expect(keyed(() => new Promise<string[]>(() => {}), "other").result.current.data).toBeUndefined();
  });

  it("update in a layout effect of the mount changes the saved data that the hook shows", async () => {
    await save("list", ["a"]);
    const { result } = renderHook(
      () => {
        const state = useLive(() => new Promise<string[]>(() => {}), ["runs"], "list");
        const { update } = state;
        useLayoutEffect(() => update((list) => [...list, "b"]), [update]);
        return state;
      },
      { wrapper },
    );
    expect(result.current.data).toEqual(["a", "b"]);
  });

  it("update and the unmount in one batch change the saved data", async () => {
    const { result, unmount } = keyed(() => Promise.resolve(["a"]), "list");
    await act(async () => {});
    act(() => {
      result.current.update((list) => [...list, "b"]);
      unmount();
    });
    expect(keyed(() => new Promise<string[]>(() => {}), "list").result.current.data).toEqual(["a", "b"]);
  });

  it("saved is false on a first mount and with no key, and true on a later mount until a load gives data", async () => {
    const first = keyed(() => Promise.resolve("old"), "done:WT:50");
    expect(first.result.current.saved).toBe(false);
    await act(async () => {});
    expect(first.result.current).toMatchObject({ data: "old", saved: false });
    first.unmount();
    const none = keyed(() => Promise.resolve("old"));
    await act(async () => {});
    expect(none.result.current).toMatchObject({ data: "old", saved: false });

    const next = deferred<string>();
    const { result } = keyed(() => next.promise, "done:WT:50");
    expect(result.current).toMatchObject({ data: "old", saved: true });
    await act(async () => next.resolve("new"));
    expect(result.current).toMatchObject({ data: "new", saved: false });
  });

  it("saved stays true after a failed load and after an update, until a load gives data", async () => {
    await save("list", ["a"]);
    const next = deferred<string[]>();
    const load = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new Error("down")).mockReturnValue(next.promise);
    const { result } = keyed(load, "list");
    await act(async () => {});
    expect(result.current).toMatchObject({ data: ["a"], saved: true });
    expect(result.current.error?.message).toBe("down");
    act(() => result.current.update((list) => [...list, "b"]));
    expect(result.current).toMatchObject({ data: ["a", "b"], saved: true });
    await act(async () => source.change("runs"));
    await act(async () => next.resolve(["c"]));
    expect(result.current).toMatchObject({ data: ["c"], saved: false, error: undefined });
  });

  it("a change to a key with saved data sets saved, and a change to a key with no saved data does not", async () => {
    await save("B", "saved B");
    const b = deferred<string>();
    const load = vi.fn().mockResolvedValueOnce("A").mockReturnValueOnce(b.promise).mockReturnValue(new Promise(() => {}));
    const { result, rerender } = keyed(load, "A");
    await act(async () => {});
    rerender({ key: "B" });
    expect(result.current).toMatchObject({ data: "saved B", saved: true });
    await act(async () => b.resolve("B"));
    expect(result.current).toMatchObject({ data: "B", saved: false });
    rerender({ key: "C" });
    expect(result.current).toMatchObject({ data: undefined, saved: false });
  });

  it("drops a load that ends after the unmount, and the cache keeps what it had", async () => {
    await save("done:WT:50", "old");
    const late = deferred<string>();
    const { unmount } = keyed(() => late.promise, "done:WT:50");
    unmount();
    await act(async () => late.resolve("late"));
    expect(keyed(() => new Promise<string>(() => {}), "done:WT:50").result.current.data).toBe("old");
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
