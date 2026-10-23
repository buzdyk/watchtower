import { useCallback, useEffect, useRef, useState } from "react";

export const REFRESH_MS = 5000;

export type Polled<T> = {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  // Changes the local data. A load that started before the change is ignored.
  update: (change: (data: T) => T) => void;
};

// Loads once on mount, then again every intervalMs when it is set.
export function usePolling<T>(load: () => Promise<T>, intervalMs?: number): Polled<T> {
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const loadRef = useRef(load);
  const version = useRef(0);

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    let active = true;
    const run = async () => {
      const started = version.current;
      try {
        const data = await loadRef.current();
        if (active && started === version.current) setState({ data });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (active) setState((prev) => ({ data: prev.data, error }));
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
