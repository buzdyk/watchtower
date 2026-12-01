import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Release } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createGitHub } from "../src/github.ts";
import { publishCwdFromCheckout } from "../src/publish-check.ts";
import type { ExecFn } from "../src/worktree.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner } from "../src/runner.ts";
import { deferred, linearComment, fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, fixedRepos, MAIN_SHA, release, type Script, memoryBundleFs, fakeProcesses } from "./fakes.ts";

const idle: Script = async function* () {};
const url = "https://github.com/buzdyk/watchtower/releases/tag/release-3";
const pr = (number: number, issue: string | null) => ({ number, title: `PR ${number}`, url: `https://github.com/buzdyk/watchtower/pull/${number}`, issue });

// A done release number 3 at MAIN_SHA with no publish yet.
const done = (over: Partial<Release> = {}): Release =>
  release({ id: "rel3", status: "done", sha: MAIN_SHA, number: 3, finishedAt: "2026-10-28T10:05:00.000Z", ...over });

// A runner with a clock that the test moves. Only the publish check runs: no tick runs.
function setup(rows: Release[], { publish = true, team = "WT", cwd = "/cli", repos = undefined as ReturnType<typeof fixedRepos> | undefined } = {}) {
  let now = 0;
  const lines: string[] = [];
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  const linear = fakeLinear();
  const q = fakeQuery(idle);
  const runner = createRunner({
    processes: fakeProcesses(),
    team,
    bundleFs: memoryBundleFs(),
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees: fakeWorktrees(),
    settings: fixedSettings(team, { mergeMain: "never" }),
    ...(publish && { publishCwd: cwd }),
    ...(repos && { repos }),
    now: () => now,
    log: (line) => lines.push(line),
  });
  fake.releases.unpublished.mockResolvedValue(rows);
  const later = () => (now += 60_000);
  const bodies = () => fake.releases.publish.mock.calls.map(([id, body]) => ({ id, ...body }));
  return { fake, github, linear, runner, lines, later, bodies };
}

describe("the publish check", () => {
  // WT-1172: the runner of each team publishes the releases of its team in its checkout (ADR 0026, ADR 0033).
  it("publishes the releases of its team in its checkout in the runner of a project", async () => {
    const projectUrl = "https://github.com/buzdyk/hapsland/releases/tag/release-3";
    const projectPr = { number: 4, title: "Add the map", url: "https://github.com/buzdyk/hapsland/pull/4", issue: "NS-7" };
    const repos = fixedRepos("buzdyk/hapsland");
    const { fake, github, linear, runner, bodies } = setup([done({ team: "NS", prs: [projectPr] })], { team: "NS", cwd: "/workspace", repos });
    github.createRelease.mockResolvedValue(projectUrl);
    await runner.checkPublishes();
    expect(fake.releases.unpublished).toHaveBeenCalledWith({ team: "NS" });
    expect(repos.origin).toHaveBeenCalledWith("/workspace");
    expect(github.tagCommit).toHaveBeenCalledWith({ cwd: "/workspace", tag: "release-3" });
    expect(github.createRelease).toHaveBeenCalledWith({ cwd: "/workspace", tag: "release-3", sha: MAIN_SHA, notes: "- #4 Add the map (NS-7)", latest: true });
    expect(linear.comment).toHaveBeenCalledWith("NS-7", `Live in release-3 (\`${MAIN_SHA.slice(0, 7)}\`): ${projectUrl}. PRs: #4`);
    expect(bodies().at(-1)).toMatchObject({ tag: "release-3", githubUrl: projectUrl, commentedIssues: ["NS-7"], done: true });
  });

  // A project runner can run from a checkout of another repo, for example the devcontainer of Watch Tower with
  // WATCHTOWER_TEAM=NS. Its release must not take the tags and the Latest release of that repo.
  it.each([
    {
      name: "the origin of the checkout is another repo than the target",
      target: "buzdyk/hapsland",
      error: "the origin of the checkout /workspace (buzdyk/watchtower) is not the repo of the runner (buzdyk/hapsland): it publishes no release",
    },
    {
      name: "the runner cannot read its target",
      target: null,
      error: "the runner cannot read the repo of the origin of WATCHTOWER_REPO, so it cannot compare it with the origin of the checkout /workspace (buzdyk/watchtower): it publishes no release",
    },
  ])("publishes nothing in the runner of a project when $name, and sets publishError and logs once", async ({ target, error }) => {
    const repos = fixedRepos(target);
    repos.origin.mockResolvedValue("buzdyk/watchtower");
    const { fake, github, linear, runner, bodies, lines, later } = setup([done({ team: "NS", prs: [pr(4, "NS-7")] })], { team: "NS", cwd: "/workspace", repos });
    await runner.checkPublishes();
    expect(github.tagCommit).not.toHaveBeenCalled();
    expect(github.latestRelease).not.toHaveBeenCalled();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies()).toEqual([{ id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error }]);
    const publishLines = () => lines.filter((l) => l.startsWith("publish"));
    expect(publishLines()).toEqual([`publish: ${error}`]);
    // The next pass gets the release with its publishError: no second report and no second line.
    fake.releases.unpublished.mockResolvedValue([done({ team: "NS", prs: [pr(4, "NS-7")], publishError: error })]);
    later();
    await runner.checkPublishes();
    expect(bodies()).toHaveLength(1);
    expect(publishLines()).toHaveLength(1);
    expect(github.createRelease).not.toHaveBeenCalled();
  });

  it("does not compare the origin of its checkout in the runner of WT", async () => {
    const repos = fixedRepos("buzdyk/watchtower");
    repos.origin.mockResolvedValue("buzdyk/other");
    const { github, runner } = setup([done()], { repos });
    await runner.checkPublishes();
    expect(repos.origin).not.toHaveBeenCalled();
    expect(github.createRelease).toHaveBeenCalledOnce();
  });

  // ADR 0026: in a project repo, the GitHub release (tag, title, notes) does not name Watch Tower.
  it("names no Watch Tower in the tag, the title or the notes of the GitHub release of a project", async () => {
    const projectUrl = "https://github.com/buzdyk/hapsland/releases/tag/release-3";
    const sha = (c: string) => c.repeat(40);
    const commit = { sha: sha("d"), subject: "Fix the legend", url: `https://github.com/buzdyk/hapsland/commit/${sha("d")}` };
    const prs = [
      { number: 4, title: "Add the map", url: "https://github.com/buzdyk/hapsland/pull/4", issue: "NS-7" },
      { number: 5, title: "Bump the deps", url: "https://github.com/buzdyk/hapsland/pull/5", issue: null },
    ];
    const { github, runner } = setup([done({ team: "NS", prs, commits: [commit] })], { team: "NS", cwd: "/workspace", repos: fixedRepos("buzdyk/hapsland") });
    github.createRelease.mockResolvedValue(projectUrl);
    await runner.checkPublishes();
    // The gh command of the port with the input that the publish check gave it.
    const exec = vi.fn<ExecFn>(async (file) => ({ stdout: file === "git" ? "git@github.com:buzdyk/hapsland.git\n" : `${projectUrl}\n`, stderr: "" }));
    await createGitHub({ env: {}, exec }).createRelease(github.createRelease.mock.calls[0]![0]);
    const args = exec.mock.calls.find(([file]) => file === "gh")![1];
    const value = (flag: string) => args[args.indexOf(flag) + 1]!;
    const [, , tag] = args;
    expect(tag).toBe("release-3");
    expect(value("--title")).toBe("release-3");
    expect(value("--notes")).toBe(`- #4 Add the map (NS-7)\n- #5 Bump the deps\n- ${"d".repeat(12)} Fix the legend`);
    for (const text of [tag, value("--title"), value("--notes")]) expect(text).not.toMatch(/watch ?tower/i);
  });

  // With no team, the api gives the releases of each team: a done release of a project is not a GitHub release.
  it("reads only the unpublished releases of WT", async () => {
    const { fake, runner } = setup([done()]);
    await runner.checkPublishes();
    expect(fake.releases.unpublished.mock.calls).toEqual([[{ team: "WT" }]]);
  });

  it("makes the GitHub release in the checkout of the runner, with a line for each PR in the notes, and reports the tag and the URL", async () => {
    const { github, runner, bodies, lines } = setup([done({ prs: [pr(9, "WT-12"), pr(10, null)] })]);
    await runner.checkPublishes();
    expect(github.tagCommit).toHaveBeenCalledWith({ cwd: "/cli", tag: "release-3" });
    expect(github.createRelease).toHaveBeenCalledWith({ cwd: "/cli", tag: "release-3", sha: MAIN_SHA, notes: "- #9 PR 9 (WT-12)\n- #10 PR 10", latest: true });
    expect(bodies()[0]).toEqual({ id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: [], done: false, error: null });
    expect(lines).toEqual([`publish release-3: published ${url}`]);
  });

  it("lists the commits with no PR after the PRs in the notes, and comments only on the issues of the PRs", async () => {
    const sha = (c: string) => c.repeat(40);
    const commit = (c: string) => ({ sha: sha(c), subject: `Commit ${c}`, url: `https://github.com/buzdyk/watchtower/commit/${sha(c)}` });
    const { github, linear, runner, bodies } = setup([done({ prs: [pr(9, "WT-12")], commits: [commit("d"), commit("e")] })]);
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenCalledWith(
      expect.objectContaining({ notes: `- #9 PR 9 (WT-12)\n- ${"d".repeat(12)} Commit d\n- ${"e".repeat(12)} Commit e` }),
    );
    expect(linear.comment.mock.calls.map(([key]) => key)).toEqual(["WT-12"]);
    expect(bodies().at(-1)).toMatchObject({ commentedIssues: ["WT-12"], done: true });
  });

  it("lists only the commits in the notes of a release with commits and no PRs", async () => {
    const commit = { sha: "d".repeat(40), subject: "docs: a typo", url: `https://github.com/buzdyk/watchtower/commit/${"d".repeat(40)}` };
    const { github, linear, runner } = setup([done({ commits: [commit] })]);
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenCalledWith(expect.objectContaining({ notes: `- ${"d".repeat(12)} docs: a typo` }));
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("makes the GitHub release of an older release not Latest when the Latest release on GitHub has a higher number", async () => {
    const { github, runner } = setup([done()]);
    github.latestRelease.mockResolvedValue("release-5");
    await runner.checkPublishes();
    expect(github.latestRelease).toHaveBeenCalledWith({ cwd: "/cli" });
    expect(github.createRelease).toHaveBeenCalledWith(expect.objectContaining({ tag: "release-3", latest: false }));
  });

  it("makes the GitHub release Latest only when GitHub has no Latest release or a release-<M> with a lower number, for each release of one pass, oldest first", async () => {
    const { github, runner } = setup([done({ id: "rel3", number: 3 }), done({ id: "rel4", number: 4 }), done({ id: "rel5", number: 5 }), done({ id: "rel6", number: 6 })]);
    // A Latest release with another tag, for example v1.0 of a project, stays Latest.
    github.latestRelease.mockResolvedValueOnce("release-2").mockResolvedValueOnce("release-3").mockResolvedValueOnce("v1.0").mockResolvedValueOnce(null);
    await runner.checkPublishes();
    expect(github.createRelease.mock.calls.map(([input]) => [input.tag, input.latest])).toEqual([
      ["release-3", true],
      ["release-4", true],
      ["release-5", false],
      ["release-6", true],
    ]);
  });

  it("reads the Latest release on GitHub only to make a GitHub release", async () => {
    const { fake, github, runner } = setup([done({ tag: "release-3", githubUrl: url })]);
    await runner.checkPublishes();
    expect(github.latestRelease).not.toHaveBeenCalled();
    expect(fake.releases.list).not.toHaveBeenCalled();
  });

  it("takes Latest from GitHub: a newer GitHub release with no report in the API keeps an older release from Latest", async () => {
    const { fake, github, runner, later } = setup([done({ id: "rel3", number: 3 }), done({ id: "rel4", number: 4 })]);
    const url4 = "https://github.com/buzdyk/watchtower/releases/tag/release-4";
    // GitHub: the tags, the releases and the Latest release that createRelease makes.
    const made = new Map<string, string>();
    let latest: string | null = null;
    github.tagCommit.mockImplementation(async ({ tag }) => (made.has(tag) ? MAIN_SHA : null));
    github.findRelease.mockImplementation(async ({ tag }) => made.get(tag) ?? null);
    github.latestRelease.mockImplementation(async () => latest);
    github.createRelease.mockImplementation(async (input) => {
      if (input.tag === "release-3") throw new Error("gh release create failed: HTTP 502");
      made.set(input.tag, url4);
      if (input.latest) latest = input.tag;
      return url4;
    });
    // Pass 1: gh fails on release-3, and the report of the GitHub release of release-4 fails.
    fake.releases.publish.mockImplementation(async (id) => {
      if (id === "rel4") throw new Error("HTTP 500");
      return done({ id });
    });
    await runner.checkPublishes();
    expect(latest).toBe("release-4");
    // Pass 2: the API has no tag and no URL for release-4. gh makes the GitHub release of release-3.
    github.createRelease.mockImplementation(async (input) => `https://github.com/buzdyk/watchtower/releases/tag/${input.tag}`);
    later();
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenLastCalledWith(expect.objectContaining({ tag: "release-3", latest: false }));
    expect(github.findRelease).toHaveBeenLastCalledWith({ cwd: "/cli", tag: "release-4" });
  });

  it("writes No merged PRs. in the notes of a release with no PRs, and is done with no comment", async () => {
    const { github, linear, runner, bodies } = setup([done()]);
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenCalledWith(expect.objectContaining({ notes: "No merged PRs." }));
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies().at(-1)).toEqual({ id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: [], done: true, error: null });
  });

  it("publishes each release in the order of the list, oldest first", async () => {
    const { github, runner } = setup([done({ id: "rel3", number: 3 }), done({ id: "rel4", number: 4 })]);
    await runner.checkPublishes();
    expect(github.createRelease.mock.calls.map(([input]) => input.tag)).toEqual(["release-3", "release-4"]);
  });

  it("reads the release of a tag that is on the sha, and makes no new release", async () => {
    const { github, linear, runner, bodies } = setup([done({ prs: [pr(9, "WT-12")] })]);
    github.tagCommit.mockResolvedValue(MAIN_SHA);
    github.findRelease.mockResolvedValue(url);
    await runner.checkPublishes();
    expect(github.findRelease).toHaveBeenCalledWith({ cwd: "/cli", tag: "release-3" });
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comment).toHaveBeenCalledOnce();
    expect(bodies().at(-1)).toMatchObject({ tag: "release-3", githubUrl: url, done: true });
  });

  it("makes the release of a tag on the sha that has no release", async () => {
    const { github, runner, bodies } = setup([done()]);
    github.tagCommit.mockResolvedValue(MAIN_SHA);
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenCalledOnce();
    expect(bodies().at(-1)).toMatchObject({ done: true });
  });

  it("reports an error and writes no comment when the tag is on another sha", async () => {
    const { github, linear, runner, bodies, lines } = setup([done({ prs: [pr(9, "WT-12")] })]);
    github.tagCommit.mockResolvedValue("d".repeat(40));
    await runner.checkPublishes();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comments).not.toHaveBeenCalled();
    expect(linear.comment).not.toHaveBeenCalled();
    const error = "the tag release-3 is on ddddddd, not on aaaaaaa";
    expect(bodies()).toEqual([{ id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error }]);
    expect(lines).toEqual([`publish release-3: ${error}`]);
  });

  it("reports the error of gh with no comment, logs it once, and tries again on the next pass", async () => {
    const { github, linear, runner, bodies, lines, later } = setup([done({ prs: [pr(9, "WT-12")] })]);
    github.createRelease.mockRejectedValue(new Error("gh release create failed: HTTP 403"));
    await runner.checkPublishes();
    // At most once each mergeMs.
    await runner.checkPublishes();
    expect(github.createRelease).toHaveBeenCalledOnce();
    later();
    await runner.checkPublishes();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies()).toEqual([
      { id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error: "gh release create failed: HTTP 403" },
      { id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error: "gh release create failed: HTTP 403" },
    ]);
    expect(lines).toEqual(["publish release-3: gh release create failed: HTTP 403"]);
    github.createRelease.mockResolvedValue(url);
    later();
    await runner.checkPublishes();
    expect(linear.comment).toHaveBeenCalledOnce();
    expect(bodies().at(-1)).toMatchObject({ done: true });
  });

  it("reports an error for a release URL that is not the release of the tag", async () => {
    const { github, linear, runner, bodies } = setup([done({ prs: [pr(9, "WT-12")] })]);
    github.createRelease.mockResolvedValue("https://github.com/buzdyk/watchtower/releases/tag/release-30");
    await runner.checkPublishes();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies()).toEqual([
      expect.objectContaining({ tag: null, done: false, error: expect.stringContaining("gh gave the release URL") }),
    ]);
  });

  it("writes one comment on each distinct issue of the PRs that is not in commentedIssues, and reports each key", async () => {
    const prs = [pr(9, "WT-12"), pr(10, "WT-13"), pr(11, "WT-12"), pr(12, null), pr(13, "WT-14")];
    const { linear, runner, bodies } = setup([done({ prs, commentedIssues: ["WT-14"] })]);
    await runner.checkPublishes();
    expect(linear.comment.mock.calls).toEqual([
      ["WT-12", `Live in release-3 (\`aaaaaaa\`): ${url}. PRs: #9, #11`],
      ["WT-13", `Live in release-3 (\`aaaaaaa\`): ${url}. PRs: #10`],
    ]);
    expect(bodies().map((b) => b.commentedIssues)).toEqual([[], ["WT-12"], ["WT-13"], ["WT-14", "WT-12", "WT-13"]]);
    expect(bodies().at(-1)).toEqual({ id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: ["WT-14", "WT-12", "WT-13"], done: true, error: null });
  });

  it("makes no second GitHub release when the release has its tag and URL", async () => {
    const { github, linear, runner, bodies } = setup([done({ prs: [pr(9, "WT-12")], tag: "release-3", githubUrl: url })]);
    await runner.checkPublishes();
    expect(github.tagCommit).not.toHaveBeenCalled();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comment).toHaveBeenCalledOnce();
    expect(bodies().at(-1)).toMatchObject({ done: true, commentedIssues: ["WT-12"] });
  });

  it("writes no comment on an issue that has the comment of the release, and reports the key: release-12 is not release-1", async () => {
    const prs = [pr(9, "WT-12"), pr(10, "WT-13")];
    const { linear, runner, bodies } = setup([done({ number: 1, prs })]);
    const url1 = "https://github.com/buzdyk/watchtower/releases/tag/release-1";
    linear.comments.mockImplementation(async (key) =>
      (key === "WT-12" ? ["LGTM", `Live in release-1 (\`aaaaaaa\`): ${url1}. PRs: #9`] : [`Live in release-12 (\`bbbbbbb\`): x. PRs: #10`]).map((b) =>
        linearComment(b),
      ),
    );
    await runner.checkPublishes();
    expect(linear.comment.mock.calls).toEqual([["WT-13", `Live in release-1 (\`aaaaaaa\`): ${url1}. PRs: #10`]]);
    expect(bodies().at(-1)).toMatchObject({ commentedIssues: ["WT-12", "WT-13"], done: true });
  });

  it("goes on to the other issues when a comment fails, reports the error, and tries the failed issue again on the next pass", async () => {
    const prs = [pr(9, "WT-12"), pr(10, "WT-13")];
    const { fake, linear, runner, bodies, lines, later } = setup([done({ prs })]);
    linear.comment.mockImplementation(async (key) => {
      if (key === "WT-12") throw new Error("Linear is down");
    });
    await runner.checkPublishes();
    expect(linear.comment.mock.calls.map(([key]) => key)).toEqual(["WT-12", "WT-13"]);
    const error = "the comment failed on WT-12: Linear is down";
    expect(bodies().slice(1)).toEqual([
      { id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: ["WT-13"], done: false, error: null },
      { id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: [], done: false, error },
    ]);
    expect(lines).toEqual([`publish release-3: ${error}`]);
    // The API stored the tag, the URL and WT-13.
    fake.releases.unpublished.mockResolvedValue([done({ prs, tag: "release-3", githubUrl: url, commentedIssues: ["WT-13"], publishError: error })]);
    linear.comment.mockReset();
    later();
    await runner.checkPublishes();
    expect(linear.comment.mock.calls.map(([key]) => key)).toEqual(["WT-12"]);
    expect(bodies().at(-1)).toEqual({ id: "rel3", tag: "release-3", githubUrl: url, commentedIssues: ["WT-13", "WT-12"], done: true, error: null });
  });

  it("goes on to the next release when a report fails", async () => {
    const { fake, github, runner, lines } = setup([done({ id: "rel3", number: 3 }), done({ id: "rel4", number: 4 })]);
    fake.releases.publish.mockRejectedValueOnce(new Error("HTTP 500"));
    await runner.checkPublishes();
    expect(github.createRelease.mock.calls.map(([input]) => input.tag)).toEqual(["release-3", "release-4"]);
    expect(lines).toEqual(["publish release rel3: Error: HTTP 500", "publish release-4: published https://github.com/buzdyk/watchtower/releases/tag/release-4"]);
  });

  it("stops between the steps when the runner stops", async () => {
    const { fake, github, linear, runner } = setup([done({ prs: [pr(9, "WT-12")] }), done({ id: "rel4", number: 4 })]);
    const created = deferred();
    github.createRelease.mockImplementation(async () => {
      await created.promise;
      return url;
    });
    const checking = runner.checkPublishes();
    await new Promise((resolve) => setImmediate(resolve));
    const stopping = runner.stop();
    created.resolve();
    await Promise.all([checking, stopping]);
    expect(github.createRelease).toHaveBeenCalledOnce();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(fake.releases.publish).not.toHaveBeenCalled();
  });

  // A stop while the check reads the comments of an issue. The check ends that issue, and then stops.
  async function stopDuringComments(waitOn: string) {
    const s = setup([done({ prs: [pr(9, "WT-12"), pr(10, "WT-13")] })]);
    const read = deferred();
    s.linear.comments.mockImplementation(async (key) => {
      if (key === waitOn) await read.promise;
      return [];
    });
    const checking = s.runner.checkPublishes();
    await vi.waitFor(() => expect(s.linear.comments).toHaveBeenCalledWith(waitOn));
    const stopping = s.runner.stop();
    read.resolve();
    await Promise.all([checking, stopping]);
    return s;
  }

  it("stops before the comment of the next issue when the runner stops during a comment", async () => {
    const { linear, bodies } = await stopDuringComments("WT-12");
    expect(linear.comments.mock.calls.map(([key]) => key)).toEqual(["WT-12"]);
    expect(linear.comment.mock.calls.map(([key]) => key)).toEqual(["WT-12"]);
    expect(bodies().map((b) => b.commentedIssues)).toEqual([[], ["WT-12"]]);
    expect(bodies().some((b) => b.done)).toBe(false);
  });

  it("sends no done report when the runner stops during the last comment", async () => {
    const { linear, bodies } = await stopDuringComments("WT-13");
    expect(linear.comment.mock.calls.map(([key]) => key)).toEqual(["WT-12", "WT-13"]);
    expect(bodies().map((b) => b.commentedIssues)).toEqual([[], ["WT-12"], ["WT-13"]]);
    expect(bodies().some((b) => b.done)).toBe(false);
  });

  it("makes no tag for a release with a null sha, and sets publishError once", async () => {
    const { fake, github, linear, runner, bodies, lines, later } = setup([done({ sha: null })]);
    await runner.checkPublishes();
    expect(github.tagCommit).not.toHaveBeenCalled();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies()).toEqual([{ id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error: "the release has no SHA" }]);
    expect(lines).toEqual(["publish release rel3: the release has no SHA"]);
    fake.releases.unpublished.mockResolvedValue([done({ sha: null, publishError: "the release has no SHA" })]);
    later();
    await runner.checkPublishes();
    expect(fake.releases.publish).toHaveBeenCalledOnce();
    expect(lines).toHaveLength(1);
  });

  it("makes no tag release-null for a release with a null number, and sets publishError once", async () => {
    const { fake, github, linear, runner, bodies, lines, later } = setup([done({ number: null })]);
    await runner.checkPublishes();
    expect(github.tagCommit).not.toHaveBeenCalled();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(bodies()).toEqual([{ id: "rel3", tag: null, githubUrl: null, commentedIssues: [], done: false, error: "the release has no number" }]);
    expect(lines).toEqual(["publish release rel3: the release has no number"]);
    fake.releases.unpublished.mockResolvedValue([done({ number: null, publishError: "the release has no number" })]);
    later();
    await runner.checkPublishes();
    expect(fake.releases.publish).toHaveBeenCalledOnce();
  });

  it("publishes nothing without the checkout of the publish", async () => {
    const { fake, runner } = setup([done()], { publish: false });
    await runner.checkPublishes();
    expect(fake.releases.unpublished).not.toHaveBeenCalled();
  });

  it("logs a failed read of the releases", async () => {
    const { fake, runner, lines } = setup([]);
    fake.releases.unpublished.mockRejectedValue(new Error("HTTP 502"));
    await runner.checkPublishes();
    expect(lines).toEqual(["publish: Error: HTTP 502"]);
  });
});

describe("publishCwdFromCheckout", () => {
  it("gives no checkout and logs one line for a runner in a git worktree, and gives the checkout of a primary runner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "publish-"));
    try {
      const worktree = join(dir, "wt");
      const primary = join(dir, "primary");
      await mkdir(worktree);
      await mkdir(primary);
      await writeFile(join(worktree, ".git"), `gitdir: ${join(primary, ".git", "worktrees", "x")}\n`);
      const lines: string[] = [];
      expect(publishCwdFromCheckout(worktree, (line) => lines.push(line))).toBeUndefined();
      expect(lines).toEqual([`publish: the runner runs from the worktree ${worktree}: it publishes no release. Only the primary runner publishes.`]);
      expect(publishCwdFromCheckout(primary, (line) => lines.push(line))).toBe(primary);
      expect(lines).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
