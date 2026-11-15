import type { GitHubPort } from "./github.ts";
import { prOf } from "./pr-url.ts";

// True when the open PR of a branch (from findOpenPr, in the target repo) is the PR of the watch: the same number in
// the same repo. samePr of the contract compares only the number, so a PR of another repo with the same number
// would match (WT-693). After a rename or a move of the repo, gh gives the new name, and the watch keeps the old
// one: the old name of the watch goes to GitHub, which gives the current name. One repoName call for each repo for
// the life of the runner. A failed call throws and is not cached, so the next check asks again.
export function createSamePrOfRepo({ github, cwd }: { github: Pick<GitHubPort, "repoName">; cwd: string }) {
  // The lower-case owner/repo of a watch URL to its current owner/repo on GitHub, in lower case.
  const names = new Map<string, Promise<string | null>>();

  function currentName(repo: string): Promise<string | null> {
    let name = names.get(repo);
    if (!name) {
      name = github.repoName({ cwd, repo });
      names.set(repo, name);
      name.catch(() => names.delete(repo));
    }
    return name;
  }

  return async function samePrOfRepo(open: string, watch: string): Promise<boolean> {
    const o = parsed(open);
    const w = parsed(watch);
    if (!o || !w || o.pr !== w.pr) return false;
    if (o.repo === w.repo) return true;
    return (await currentName(w.repo)) === o.repo;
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
