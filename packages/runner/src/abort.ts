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

// Runs work after before settles, in a queue. run: the slot of the queue, which settles when work settles. result: the
// result for the caller. An abort of the signal before the start rejects result at once with the reason, and the slot
// then skips work: the next slot starts. After the start, result is the result of work: work gets the signal and ends
// on it.
export function queued<T>(before: Promise<unknown>, work: () => Promise<T>, signal?: AbortSignal): { run: Promise<T>; result: Promise<T> } {
  let started = false;
  const run = before.then(() => {
    signal?.throwIfAborted();
    started = true;
    return work();
  });
  if (!signal) return { run, result: run };
  const result = new Promise<T>((resolve, reject) => {
    const abort = () => {
      if (!started) reject(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
  return { run, result };
}

// A step of the setup of a claimed run, for the log line of a runner stop during the setup: its name, and the signal
// that the stop sends to its process. null: the stop sends no signal to a process of the step, e.g. a wait in a queue,
// an API call, or a gh or git command that the stop lets finish. The stop only aborts the wait for the step.
export type SetupStep = { name: string; signal: "SIGTERM" | null };

// The text of a tool error after the abort of the turn. A string reason is the reason of the stop: STOPPED_BY_USER or
// LEASE_LAPSED. A stop of the runner aborts with no reason.
export function runStopped(signal: AbortSignal): string {
  const reason = typeof signal.reason === "string" ? signal.reason : "The runner stopped before the turn ended.";
  return `The run stopped: ${reason.replace(/\.$/, "")}.`;
}

// A port whose functions, also those of its nested objects, reject with runStopped after the abort of the signal, and
// make no call. A call that started before the abort runs to its end. Without a signal, the port as it is.
export function guarded<T extends object>(port: T, signal: AbortSignal | undefined): T {
  if (!signal) return port;
  return proxied(port, (call) => (signal.aborted ? Promise.reject(new Error(runStopped(signal))) : call()));
}

// A port as guarded, whose calls reject with the reason of the signal, and whose awaits also reject with it at the
// abort: abortable. A call after the abort makes no call. A call in flight runs to its end, and its result goes
// nowhere. Without a signal, the port as it is.
export function bound<T extends object>(port: T, signal: AbortSignal | undefined): T {
  if (!signal) return port;
  return proxied(port, (call) => (signal.aborted ? Promise.reject(signal.reason) : abortable(Promise.resolve(call()), signal)));
}

// The port with each of its functions, also those of its nested objects, through around. call makes the call of the
// port.
function proxied<T extends object>(port: T, around: (call: () => unknown) => unknown): T {
  const groups = new WeakMap<object, unknown>();
  const wrap = <U extends object>(target: U): U =>
    new Proxy(target, {
      get(obj, key, receiver) {
        const value: unknown = Reflect.get(obj, key, receiver);
        if (typeof value === "function") return (...args: unknown[]) => around(() => Reflect.apply(value, obj, args));
        if (value !== null && typeof value === "object") {
          if (!groups.has(value)) groups.set(value, wrap(value));
          return groups.get(value);
        }
        return value;
      },
    });
  return wrap(port);
}
