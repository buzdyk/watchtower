import { guarded, queued as queuedWork, type SetupStep } from "./abort.ts";
import type { GitHubPort } from "./github.ts";

// Work that writes the refs of the repo runs one at a time, in one queue: the worktrees share the refs, and two
// writes at a time can fail on a ref lock.
export function createFetchQueue(github: GitHubPort) {
  let fetching: Promise<unknown> = Promise.resolve();

  // Runs the work after the work in the queue. A work that fails does not stop the next one. An abort of the signal
  // while the work waits rejects at once, and the work does not start (queued).
  function inFetchQueue<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const { run, result } = queuedWork(fetching, work, signal);
    fetching = run.catch(() => {});
    return result;
  }

  // signal: the stop of the run. An abort while git fetch runs sends SIGTERM to git, and the call rejects after git
  // exits. onStep: called when git fetch starts, after the wait in the queue.
  function fetchOrigin(cwd: string, signal?: AbortSignal, onStep?: (step: SetupStep) => void): Promise<void> {
    return inFetchQueue(() => {
      onStep?.({ name: "git fetch", signal: "SIGTERM" });
      return github.fetch({ cwd, ...(signal ? { signal } : {}) });
    }, signal);
  }

  // The port with fetch, push and pushHead in the queue: a fetch writes refs/remotes/origin/*, and a push writes
  // refs/remotes/origin/<branch>. With the signal of a turn, each function checks it when it starts: a push that waits
  // in the queue at the abort makes no call (WT-711). An abort of the signal of a fetch while it waits rejects at once.
  // A caller in the queue (inFetchQueue, fetchOrigin) fetches with the raw port: a fetch of this port in the queue
  // waits for its own entry.
  function queued(port: GitHubPort, signal?: AbortSignal): GitHubPort {
    const checked = guarded(port, signal);
    return {
      ...checked,
      fetch: (input) => inFetchQueue(() => checked.fetch(input), input.signal),
      push: (input) => inFetchQueue(() => checked.push(input)),
      pushHead: (input) => inFetchQueue(() => checked.pushHead(input)),
    };
  }

  const queuedGithub = queued(github);

  return { inFetchQueue, fetchOrigin, queued, queuedGithub };
}

export type FetchQueue = ReturnType<typeof createFetchQueue>;
