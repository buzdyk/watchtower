import { useCallback, useEffect, useRef, useState } from "react";

export const REFRESH_MS = 5000;

export type Polled<T> = {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  // Changes the local data. A load that started before the change is ignored.
  update: (change: (data: T) => T) => void;
};

// Loads once on mount, then again every intervalMs when it is set. A load can take longer than the
// interval, so loads overlap and can finish out of order. Each load gets a number. Data from a load
// older than the data on the page is dropped, and so is an error older than the data or the error.
export function usePolling<T>(load: () => Promise<T>, intervalMs?: number): Polled<T> {
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const loadRef = useRef(load);
  const version = useRef(0);
  const started = useRef(0);
  const dataSeq = useRef(0);
  const errorSeq = useRef(0);

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    let active = true;
    const run = async () => {
      const at = version.current;
      const seq = ++started.current;
      try {
        const data = await loadRef.current();
        if (!active || seq < dataSeq.current || at !== version.current) return;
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
    if (intervalMs === undefined) return () => void (active = false);
    const timer = setInterval(run, intervalMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [intervalMs]);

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

// The time now, in ms. It changes every intervalMs, so a relative time on the page grows also when no
// load ends.
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
