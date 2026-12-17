// The repo (owner/name) and the number of a GitHub PR URL.
export function prOf(url: string): { repo: string; pr: number } {
  const found = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(url);
  if (!found) throw new Error(`${url} is not the URL of a GitHub PR.`);
  return { repo: found[1]!, pr: Number(found[2]) };
}
