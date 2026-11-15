import { guarded } from "./abort.ts";
import type { GitHubPort } from "./github.ts";

// Work that writes the refs of the repo runs one at a time, in one queue: the worktrees share the refs, and two
// writes at a time can fail on a ref lock.
export function createFetchQueue(github: GitHubPort) {
  let fetching: Promise<unknown> = Promise.resolve();

  // Runs the work after the work in the queue. A work that fails does not stop the next one.
  function inFetchQueue<T>(work: () => Promise<T>): Promise<T> {
    const next = fetching.then(work);
    fetching = next.catch(() => {});
    return next;
  }

  function fetchOrigin(cwd: string): Promise<void> {
    return inFetchQueue(() => github.fetch({ cwd }));
  }

  // The port with push and pushHead in the queue: a push writes refs/remotes/origin/<branch>. With the signal of a
  // turn, each function checks it when it starts: a push that waits in the queue at the abort makes no call (WT-711).
  function queued(port: GitHubPort, signal?: AbortSignal): GitHubPort {
    const checked = guarded(port, signal);
    return {
      ...checked,
      push: (input) => inFetchQueue(() => checked.push(input)),
      pushHead: (input) => inFetchQueue(() => checked.pushHead(input)),
    };
  }

  // The github port with push and pushHead in the queue.
  const queuedGithub = queued(github);

  return { inFetchQueue, fetchOrigin, queued, queuedGithub };
}

export type FetchQueue = ReturnType<typeof createFetchQueue>;
