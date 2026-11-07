// The repo and the number of a GitHub PR URL. The test tools use them for their gate (ADR 0027), so this file is a
// merge hold path.

// The repo (owner/name) and the number of a GitHub PR URL.
export function prOf(url: string): { repo: string; pr: number } {
  const found = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(url);
  if (!found) throw new Error(`${url} is not the URL of a GitHub PR.`);
  return { repo: found[1]!, pr: Number(found[2]) };
}

// True when url is the URL of PR pr in repo. repo is the owner/repo in lower case. With repo null, the number only.
export function isTestPrUrl(url: string | null, pr: number, repo: string | null): boolean {
  if (!url) return false;
  try {
    const of = prOf(url);
    return of.pr === pr && (repo === null || of.repo.toLowerCase() === repo);
  } catch {
    return false;
  }
}
