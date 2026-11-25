import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeTopic } from "@watchtower/contract";
import { useChanges } from "./changes.tsx";

// The interval of the clock of the page.
export const CLOCK_MS = 5000;

// With topics, a view loads again when it had no load for this long. The stream can lose a change.
export const FALLBACK_LOAD_MS = 60_000;

export type Live<T> = {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  // Changes the local data. A load that started before the change is dropped, and a new load starts.
  update: (change: (data: T) => T) => void;
};

// Loads once on mount. With topics, it loads again on each ready or loss of the stream of GET /events,
// on each change of one of the topics, and after FALLBACK_LOAD_MS with no load. A load can take longer
// than the next signal, so loads overlap and can finish out of order. Each load gets a number. Data from
// a load older than the data on the page is dropped, and so is an error older than the data or the error.
// A change of key (the team of a shared load) drops the data and the error of the old key, and loads again.
export function useLive<T>(load: () => Promise<T>, topics?: readonly ChangeTopic[], key?: string): Live<T> {
  const changes = useChanges();
  // The effect runs again when the topics change, not when the array is a new one with the same topics.
  const topicsKey = topics?.join(",");
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const [stateKey, setStateKey] = useState(key);
  if (stateKey !== key) {
    setStateKey(key);
    setState({});
  }
  const loadRef = useRef(load);
  const version = useRef(0);
  const started = useRef(0);
  // The version at the start of the newest load.
  const startedAt = useRef(0);
  const dataSeq = useRef(0);
  const errorSeq = useRef(0);

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    let active = true;
    let fallback: ReturnType<typeof setTimeout> | undefined;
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
        setState((prev) => ({ data, error: seq < errorSeq.current ? prev.error : undefined }));
      } catch (err) {
        if (!active || seq < dataSeq.current || seq < errorSeq.current) return;
        errorSeq.current = seq;
        const error = err instanceof Error ? err : new Error(String(err));
        setState((prev) => ({ data: prev.data, error }));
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

  const update = useCallback((change: (data: T) => T) => {
    version.current += 1;
    setState((prev) => (prev.data === undefined ? prev : { ...prev, data: change(prev.data) }));
  }, []);

  return {
    data: state.data,
    error: state.error,
    loading: state.data === undefined && state.error === undefined,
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
