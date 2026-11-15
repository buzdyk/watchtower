// Rejects when the signal aborts, also when the promise does not settle.
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// Resolves after ms, or at once when the signal aborts. A signal that aborted before the call also resolves at once.
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

// The text of a tool error after the abort of the turn. A string reason is the reason of the stop: STOPPED_BY_USER or
// LEASE_LAPSED. A stop of the runner aborts with no reason.
export function runStopped(signal: AbortSignal): string {
  const reason = typeof signal.reason === "string" ? signal.reason : "The runner stopped before the turn ended.";
  return `The run stopped: ${reason.replace(/\.$/, "")}.`;
}

// A port, the api client or one of its groups, whose functions reject with runStopped after the abort of the signal,
// and make no call. A call that started before the abort runs to its end. Without a signal, the port as it is.
export function guarded<T extends object>(port: T, signal: AbortSignal | undefined): T {
  if (!signal) return port;
  const groups = new WeakMap<object, unknown>();
  const wrap = <U extends object>(target: U): U =>
    new Proxy(target, {
      get(obj, key, receiver) {
        const value: unknown = Reflect.get(obj, key, receiver);
        if (typeof value === "function") {
          return (...args: unknown[]) =>
            signal.aborted ? Promise.reject(new Error(runStopped(signal))) : Reflect.apply(value, obj, args);
        }
        if (value !== null && typeof value === "object") {
          if (!groups.has(value)) groups.set(value, wrap(value));
          return groups.get(value);
        }
        return value;
      },
    });
  return wrap(port);
}
