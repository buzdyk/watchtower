import type { GitHubPort } from "./github.ts";
import { prOf } from "./pr-url.ts";

// True when the open PR of a branch is the PR of the watch: the same number in the same repo. After a rename or a move,
// the repo of the watch URL has the old name, and GitHub gives its current name. The cache keeps that name, or null for
// a 404. The first read comes from repoInfo, which keeps a name for an hour. A name that is not the repo of the open PR
// gets one fresh read: the name can come from the hourly cache of repoInfo, and the repo can have moved again. A failed
// read throws and is not cached.
export function createSamePrOfRepo({ github, cwd }: { github: Pick<GitHubPort, "repoInfo">; cwd: string }) {
  // The lower-case owner/repo of a watch URL to its current owner/repo on GitHub in lower case, or null for a 404.
  const names = new Map<string, Promise<string | null>>();

  // The cached name, else a read. With stale, a fresh read, unless another check replaced the stale promise first.
  function read(repo: string, stale?: Promise<string | null>): Promise<string | null> {
    const cached = names.get(repo);
    if (cached && cached !== stale) return cached;
    const name = github.repoInfo({ cwd, repo, ...(stale && { fresh: true }) }).then((info) => info?.fullName ?? null);
    names.set(repo, name);
    name.catch(() => {
      if (names.get(repo) === name) names.delete(repo);
    });
    return name;
  }

  return async function samePrOfRepo(open: string, watch: string): Promise<boolean> {
    const o = parsed(open);
    const w = parsed(watch);
    if (!o || !w || o.pr !== w.pr) return false;
    if (o.repo === w.repo) return true;
    const first = read(w.repo);
    if ((await first) === o.repo) return true;
    return (await read(w.repo, first)) === o.repo;
  };
}

export type SamePrOfRepo = ReturnType<typeof createSamePrOfRepo>;

// The lower-case repo and the number of a PR URL. Undefined for a URL that is not a PR.
function parsed(url: string): { repo: string; pr: number } | undefined {
  try {
    const { repo, pr } = prOf(url);
    return { repo: repo.toLowerCase(), pr };
  } catch {
    return undefined;
  }
}
