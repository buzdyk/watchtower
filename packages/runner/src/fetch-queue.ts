import type { GitHubPort } from "./github.ts";

// The fetches and pushes of the runner and the updates and checks of the checkout run one at a time, in one
// queue: the worktrees share the refs of the repo, and two of them at a time can fail on a ref lock.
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

  // The github port with push and pushHead in the queue: a push writes refs/remotes/origin/<branch>.
  const queuedGithub: GitHubPort = {
    ...github,
    push: (input) => inFetchQueue(() => github.push(input)),
    pushHead: (input) => inFetchQueue(() => github.pushHead(input)),
  };

  return { inFetchQueue, fetchOrigin, queuedGithub };
}

export type FetchQueue = ReturnType<typeof createFetchQueue>;
