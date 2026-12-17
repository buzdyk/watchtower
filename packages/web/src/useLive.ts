import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeTopic } from "@watchtower/contract";
import { useChanges } from "./changes.tsx";
import { savedLive, saveLive } from "./liveCache.ts";

// The call sites take the key of a load and the direct write of the cache from here.
export { liveKey, saveLive } from "./liveCache.ts";

// The interval of the clock of the page.
export const CLOCK_MS = 5000;

// With topics, a view loads again when it had no load for this long. The stream can lose a change.
export const FALLBACK_LOAD_MS = 60_000;

export type Live<T> = {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  // True while the data is the saved data of the key (liveCache.ts) and no load of this mount gave data for the key.
  // A failed load and an update do not end it: the data is still from an earlier mount. False with no data and with
  // no key. While it is true, a reader that compares a time of the data to the time now shows no result, as for the
  // old data after a failed load: the data does not tell what came since it was saved. loaded() gives the data without it.
  saved: boolean;
  // Changes the local data. A load that started before the change is dropped, and a new load starts.
  update: (change: (data: T) => T) => void;
};

const saved = <T>(key: string | undefined): T | undefined => (key === undefined ? undefined : savedLive<T>(key));

// The data of a load of this mount: undefined while the data is the saved data of an earlier mount. For a reader that
// takes its first data as the start state, for example to tell which items a later load adds.
export const loaded = <T>(live: Pick<Live<T>, "data" | "saved">): T | undefined => (live.saved ? undefined : live.data);

// The state of a mount with the key, or of a change to it: the saved data of the key, if the cache has it.
function start<T>(key: string | undefined): { key?: string; data?: T; saved?: boolean } {
  const data = saved<T>(key);
  return { key, data, saved: data !== undefined };
}

// Loads once on mount. With topics, it loads again on each ready or loss of the stream of GET /events,
// on each change of one of the topics, and after FALLBACK_LOAD_MS with no load. A load can take longer
// than the next signal, so loads overlap and can finish out of order. Each load gets a number. Data from
// a load older than the data on the page is dropped, and so is an error older than the data or the error.
// A change of key drops the data and the error of the old key, and loads again. A load of the old key that ends after
// the render with the new key is dropped, also before the cleanup of its effect.
// key: the name of the load and each of its parameters (team, ID, filters), for example liveKey("done", "WT", 50).
// It is unique in the web app. The cache (liveCache.ts) saves the last data of the key. A mount with the key, or a
// change to it, shows the saved data at once, and the load replaces it. With no key, the load saves nothing.
export function useLive<T>(load: () => Promise<T>, topics?: readonly ChangeTopic[], key?: string): Live<T> {
  const changes = useChanges();
  // The effect runs again when the topics change, not when the array is a new one with the same topics.
  const topicsKey = topics?.join(",");
  // The state records the key of its data and its error. A load sets the state only for the key that it started with.
  // saved: the data is the saved data of the key, and no load of this mount gave data for the key.
  const [state, setState] = useState<{ key?: string; data?: T; error?: Error; saved?: boolean }>(() => start<T>(key));
  if (state.key !== key) setState(start<T>(key));
  const loadRef = useRef(load);
  const version = useRef(0);
  const started = useRef(0);
  // The version at the start of the newest load.
  const startedAt = useRef(0);
  const dataSeq = useRef(0);
  const errorSeq = useRef(0);
  // True after the unmount. It is false before the first effect, so an update in a layout effect of the mount, or in
  // an effect of a child, is an update of a mounted hook.
  const unmounted = useRef(false);
  // The key of the data of the last render: undefined with no key, and before the data of the key.
  const dataKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    let active = true;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    // A render with a new key can come before the cleanup of this effect, so a load checks its key in the state too.
    const own = (prev: typeof state) => prev.key === key;
    const run = async () => {
      // Each load starts the wait for the fallback load again.
      if (topicsKey !== undefined) {
        clearTimeout(fallback);
        fallback = setTimeout(() => void run(), FALLBACK_LOAD_MS);
      }
      const at = version.current;
      const seq = ++started.current;
      startedAt.current = at;
      try {
        const data = await loadRef.current();
        if (!active || seq < dataSeq.current) return;
        if (at !== version.current) {
          // The load can miss the change of the update. One new load starts after the update, so it reads the change.
          if (startedAt.current !== version.current) void run();
          return;
        }
        dataSeq.current = seq;
        // An error from a newer load stays on the page.
        setState((prev) => (own(prev) ? { key, data, error: seq < errorSeq.current ? prev.error : undefined } : prev));
      } catch (err) {
        if (!active || seq < dataSeq.current || seq < errorSeq.current) return;
        errorSeq.current = seq;
        const error = err instanceof Error ? err : new Error(String(err));
        setState((prev) => (own(prev) ? { ...prev, error } : prev));
      }
    };
    void run();
    if (topicsKey === undefined) return () => void (active = false);
    const wanted = new Set(topicsKey.split(","));
    const unsubscribe = changes.subscribe((signal) => {
      if (signal.kind !== "change" || [...signal.topics].some((topic) => wanted.has(topic))) void run();
    });
    return () => {
      active = false;
      clearTimeout(fallback);
      unsubscribe();
    };
  }, [changes, topicsKey, key]);

  // A layout effect, so an update in a later layout effect of the component reads the key of this render.
  useLayoutEffect(() => {
    dataKey.current = state.data === undefined ? undefined : state.key;
  }, [state.key, state.data]);

  // Each new data of the key goes to the cache: the data of a load and the change of an update. A load that ends
  // after the unmount sets no state, so the cache keeps what it had.
  useEffect(() => {
    if (state.key !== undefined && state.data !== undefined) saveLive(state.key, state.data);
  }, [state.key, state.data]);

  // StrictMode runs the cleanup and then the effect again: the hook is mounted after it.
  useEffect(() => {
    unmounted.current = false;
    return () => void (unmounted.current = true);
  }, []);

  const update = useCallback((change: (data: T) => T) => {
    version.current += 1;
    if (!unmounted.current) setState((prev) => (prev.data === undefined ? prev : { ...prev, data: change(prev.data) }));
    // The change also goes to the saved data of the key at once. After the unmount, no state takes the change. An
    // unmount in the batch of the update drops the change of the state before the effect saves it.
    const key = dataKey.current;
    const data = saved<T>(key);
    if (key !== undefined && data !== undefined) saveLive(key, change(data));
  }, []);

  // The hook gives no data and no error of another key.
  const data = state.key === key ? state.data : undefined;
  const error = state.key === key ? state.error : undefined;
  return {
    data,
    error,
    loading: data === undefined && error === undefined,
    saved: data !== undefined && state.saved === true,
    update,
  };
}

// The listeners of the clock of the page. One timer serves each relative time on the page.
const clockListeners = new Set<(now: number) => void>();
let stopClock: (() => void) | null = null;

function subscribeClock(listener: (now: number) => void): () => void {
  clockListeners.add(listener);
  if (!stopClock) {
    // Keep the clearInterval of the start: a test can change the timers while the clock runs.
    const clear = clearInterval;
    const timer = setInterval(() => {
      const now = Date.now();
      for (const l of clockListeners) l(now);
    }, CLOCK_MS);
    stopClock = () => clear(timer);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && stopClock) {
      stopClock();
      stopClock = null;
    }
  };
}

// The time now, in ms. The component renders again on each tick of the clock of the page, so a relative time on
// the page grows also when no load ends. The timers of the clock can stop (a hidden tab, a sleep), so the time is
// the later of the last tick and the time now.
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => subscribeClock(setNow), []);
  return Math.max(now, Date.now());
}
