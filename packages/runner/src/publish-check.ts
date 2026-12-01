import { type Client, GithubReleaseUrl, type PutPublish, type Release, type Team } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import type { RunnerRepos } from "./repos.ts";
import { isWorktreeCheckout } from "./stacks.ts";
import { isWatchTowerTeam } from "./team.ts";

// The checkout that gh of the publish check runs in, or undefined: no publish. The runner of each team publishes the
// releases of its team in its checkout (ADR 0033). A runner that runs from a git worktree has its own database, so its
// releases are not the releases of the primary runner. It publishes no release, and logs one line.
export function publishCwdFromCheckout(checkout: string, log: (message: string) => void = console.error): string | undefined {
  if (!isWorktreeCheckout(checkout)) return checkout;
  log(`publish: the runner runs from the worktree ${checkout}: it publishes no release. Only the primary runner publishes.`);
  return undefined;
}

// The publish check (ADR 0026): for each done release with no publishedAt, oldest first, the runner makes the GitHub
// release with the tag release-<number> on the sha of the release, and then one Linear comment on each distinct issue
// of its PRs. It reports each step with PUT /releases/:id/publish. gh runs in the checkout of the runner process with
// its GH_TOKEN, and Linear gets the LINEAR_TOKEN of the runner. No agent publishes. Only the releases of the team of the
// runner (ADR 0033). The tag, the title and the notes name no Watch Tower: in a project repo, the GitHub release is of
// the project. The runner of a project publishes only when the origin of its checkout is its target repo (repoError).
export function createPublishCheck({
  client,
  team,
  github,
  linear,
  root,
  repos,
  stopped,
  log,
}: {
  client: Client;
  team: Team;
  github: GitHubPort;
  linear: LinearPort;
  // The checkout of the runner process, not WATCHTOWER_REPO: the GitHub release goes to its repo.
  root: string;
  // The target repo of the runner: the origin of WATCHTOWER_REPO. The runner of a project compares it with the origin
  // of root.
  repos: RunnerRepos | undefined;
  stopped: () => boolean;
  log: (message: string) => void;
}) {
  // The last error line of each release. The same line logs once.
  const lines = new Map<string, string>();
  // The last line of repoError. The same line logs once.
  let repoLine: string | null = null;

  // One pass over the unpublished releases. An error on one release does not stop the pass, and the next pass tries
  // again.
  async function check(): Promise<void> {
    const releases = await client.releases.unpublished({ team });
    const ids = new Set(releases.map((r) => r.id));
    for (const id of lines.keys()) if (!ids.has(id)) lines.delete(id);
    const repo = releases.length ? await repoError() : null;
    if (repo && repoLine !== repo) log(`publish: ${repo}`);
    repoLine = repo;
    for (const r of releases) {
      if (stopped()) return;
      let line: string | null;
      try {
        line = repo === null ? await publish(r) : await skip(r, repo);
      } catch (err) {
        line = `publish release ${r.id}: ${err}`;
      }
      if (line && lines.get(r.id) !== line) log(line);
      if (line) lines.set(r.id, line);
      else lines.delete(r.id);
    }
  }

  // Null when the runner can publish in root. The runner of WT publishes in its checkout (ADR 0026). The runner of a
  // project can run from a checkout of another repo, for example the devcontainer of Watch Tower with
  // WATCHTOWER_TEAM=NS: a release there would take the tags and the Latest release of that repo. So it publishes only
  // when the origin of root is its target repo, else the error names the two repos. Each pass reads the origin again.
  async function repoError(): Promise<string | null> {
    if (isWatchTowerTeam(team)) return null;
    const target = repos?.target() ?? null;
    const origin = repos ? await repos.origin(root) : null;
    const of = `the origin of the checkout ${root} (${origin ?? "unknown"})`;
    if (target === null) return `the runner cannot read the repo of the origin of WATCHTOWER_REPO, so it cannot compare it with ${of}: it publishes no release`;
    if (origin !== target) return `${of} is not the repo of the runner (${target}): it publishes no release`;
    return null;
  }

  // Publishes nothing for the release, and sets publishError once. Check logs the line once for the pass.
  async function skip(r: Release, error: string): Promise<null> {
    if (r.publishError !== error) await report(r, { tag: null, githubUrl: null, commentedIssues: [], done: false, error });
    return null;
  }

  // The line to log when the publish failed, else null. A stop between two steps returns null: the next pass goes on.
  async function publish(r: Release): Promise<string | null> {
    // The API lists only a release with a number. A tag release-null is never made.
    if (r.number === null || r.sha === null) {
      const error = r.number === null ? "the release has no number" : "the release has no SHA";
      if (r.publishError !== error) await report(r, { tag: null, githubUrl: null, commentedIssues: [], done: false, error });
      return `publish release ${r.id}: ${error}`;
    }
    const tag = `release-${r.number}`;
    const sha = r.sha;
    const name = `publish ${tag}`;

    // The GitHub release. A stored tag and URL say that it exists.
    let githubUrl = r.tag === tag ? r.githubUrl : null;
    if (githubUrl === null) {
      let url: string;
      try {
        url = await githubRelease(tag, r.number, sha, r);
      } catch (err) {
        // No comment goes out without the GitHub release.
        const error = err instanceof Error ? err.message : String(err);
        await report(r, { tag: null, githubUrl: null, commentedIssues: [], done: false, error });
        return `${name}: ${error}`;
      }
      githubUrl = url;
      if (stopped()) return null;
      await report(r, { tag, githubUrl, commentedIssues: [], done: false, error: null });
    }

    // One comment on each distinct issue of the PRs that has none. A PR with no issue gets no comment.
    const issues = new Map<string, number[]>();
    for (const pr of r.prs) if (pr.issue) issues.set(pr.issue, [...(issues.get(pr.issue) ?? []), pr.number]);
    const commented = new Set(r.commentedIssues);
    const errors: string[] = [];
    for (const [key, prs] of issues) {
      if (commented.has(key)) continue;
      if (stopped()) return null;
      try {
        await commentOnce(key, tag, `Live in ${tag} (\`${sha.slice(0, 7)}\`): ${githubUrl}. PRs: ${prs.map((n) => `#${n}`).join(", ")}`);
      } catch (err) {
        errors.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      commented.add(key);
      await report(r, { tag, githubUrl, commentedIssues: [key], done: false, error: null });
    }
    if (stopped()) return null;
    if (errors.length) {
      const error = `the comment failed on ${errors.join("; ")}`;
      await report(r, { tag, githubUrl, commentedIssues: [], done: false, error });
      return `${name}: ${error}`;
    }
    await report(r, { tag, githubUrl, commentedIssues: [...commented], done: true, error: null });
    log(`${name}: published ${githubUrl}`);
    return null;
  }

  // The URL of the GitHub release of the tag on the sha. A tag on the sha keeps its release, or gets one. A tag on
  // another sha throws: a person removes the cause.
  async function githubRelease(tag: string, number: number, sha: string, r: Release): Promise<string> {
    const at = await github.tagCommit({ cwd: root, tag });
    if (at !== null && at !== sha) throw new Error(`the tag ${tag} is on ${at.slice(0, 7)}, not on ${sha.slice(0, 7)}`);
    const existing = at === null ? null : await github.findRelease({ cwd: root, tag });
    const url = existing ?? (await github.createRelease({ cwd: root, tag, sha, notes: releaseNotes(r), latest: await isLatest(number) }));
    if (!GithubReleaseUrl.safeParse(url).success || !url.endsWith(`/releases/tag/${tag}`)) {
      throw new Error(`gh gave the release URL ${JSON.stringify(url)} for ${tag}`);
    }
    return url;
  }

  // True when GitHub has no Latest release, or the Latest release is release-<M> with M at most the number: an older
  // release that publishes late does not become Latest. A Latest release with another tag, for example v3.2.0 of a
  // project, stays Latest. GitHub, not the API, has the Latest release: a GitHub release with no report in the API
  // counts too.
  async function isLatest(number: number): Promise<boolean> {
    const latest = await github.latestRelease({ cwd: root });
    if (latest === null) return true;
    const match = /^release-(\d+)$/.exec(latest);
    return match !== null && Number(match[1]) <= number;
  }

  // A comment that starts with "Live in <tag> (" is the comment of the release: the issue gets no second one. The
  // match takes the whole tag, so release-1 does not match release-12.
  async function commentOnce(key: string, tag: string, body: string): Promise<void> {
    const comments = await linear.comments(key);
    if (comments.some(({ body: b }) => b.startsWith(`Live in ${tag} (`))) return;
    await linear.comment(key, body);
  }

  async function report(r: Release, input: PutPublish): Promise<void> {
    await client.releases.publish(r.id, input);
  }

  return { check };
}

// The notes of the GitHub release: one line for each PR, "#N title (ISSUE-KEY)", with no key for a PR with no issue.
// Then one line for each commit with no PR, "<12-char SHA> subject": GitHub links the SHA to the commit.
export function releaseNotes({ prs, commits }: Pick<Release, "prs" | "commits">): string {
  if (!prs.length && !commits.length) return "No merged PRs.";
  return [
    ...prs.map((pr) => `- #${pr.number} ${pr.title}${pr.issue ? ` (${pr.issue})` : ""}`),
    ...commits.map((c) => `- ${c.sha.slice(0, 12)} ${c.subject}`),
  ].join("\n");
}
