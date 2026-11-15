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
