// A background job of the runner: at most one run at a time, at most one start each `every` ms, and a stop that
// aborts the run and waits for it.
export type Job<T = void> = {
  // Starts the job when no run of it is active, it is not stopped, and `every` has passed since the last start.
  // force skips the wait. Returns the active run, or a promise that resolves with undefined. A run that rejects
  // also gives undefined.
  kick(opts?: { force?: boolean }): Promise<T | undefined>;
  // True while a run of the job is active.
  readonly active: boolean;
  // Aborts the signal of the active run, blocks new runs, and resolves when the active run ends.
  stop(): Promise<void>;
};

export function periodic<T = void>({
  name,
  every,
  run,
  now = Date.now,
  log,
}: {
  name: string;
  // The least time in ms between two starts. 0 is no wait. After the clock steps back, the wait has passed.
  every: number;
  run: (signal: AbortSignal) => Promise<T>;
  now?: () => number;
  // Gets "<name>: <err>" when a run rejects, but not after stop().
  log: (message: string) => void;
}): Job<T> {
  const stopped = new AbortController();
  let running: Promise<T | undefined> | undefined;
  let lastStart = -Infinity;
  return {
    kick({ force = false } = {}) {
      if (running) return running;
      // A start in the future means that the clock stepped back. The wait then has passed.
      const since = now() - lastStart;
      if (stopped.signal.aborted || (!force && since >= 0 && since < every)) return Promise.resolve(undefined);
      lastStart = now();
      let started: Promise<T>;
      try {
        started = run(stopped.signal);
      } catch (err) {
        started = Promise.reject(err);
      }
      const current = started
        .catch((err: unknown) => {
          if (!stopped.signal.aborted) log(`${name}: ${err}`);
          return undefined;
        })
        .finally(() => (running = undefined));
      running = current;
      return current;
    },
    get active() {
      return running !== undefined;
    },
    async stop() {
      stopped.abort();
      await running;
    },
  };
}
