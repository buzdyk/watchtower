import { describe, expect, it, vi } from "vitest";
import { originRepo, prRepo, readOrigin, type RunnerRepos, runnerRepos, TARGET_REFRESH_MS, targetPrRepo } from "../src/repos.ts";

describe("originRepo", () => {
  // An exec whose git gives the origin URL, and whose gh gives the current name of the repo.
  function execOf(url: string, current?: string) {
    return vi.fn(async (cmd: string, args: string[]) => ({ stdout: cmd === "git" ? url : `${current ?? args[2]}\n`, stderr: "" }));
  }

  it.each([
    ["https://github.com/Buzdyk/WatchTower.git\n", "buzdyk/watchtower"],
    ["git@github.com:buzdyk/hapsland.git", "buzdyk/hapsland"],
    ["https://gitlab.com/buzdyk/watchtower.git", null],
  ])("reads %s as %s", async (url, repo) => {
    const exec = execOf(url);
    expect(await originRepo("/repo", exec)).toBe(repo);
    expect(exec).toHaveBeenCalledWith("git", ["remote", "get-url", "origin"], expect.objectContaining({ cwd: "/repo" }));
  });

  it("gives the current name of a repo that moved, from gh: the PR URLs have that name", async () => {
    const exec = execOf("https://github.com/buzdyk/watchtower.git", "VibeGarage/watchtower");
    expect(await originRepo("/repo", exec)).toBe("vibegarage/watchtower");
    expect(exec).toHaveBeenCalledWith(
      "gh",
      ["repo", "view", "buzdyk/watchtower", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      expect.objectContaining({ cwd: "/repo", timeout: 30_000 }),
    );
  });

  it("gives null when git fails, for example with no origin", async () => {
    expect(await originRepo("/repo", async () => Promise.reject(new Error("No such remote 'origin'")))).toBeNull();
  });

  it("gives null when gh cannot read the repo, so that the poll drops no check of another repo", async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "gh") throw new Error("HTTP 401: Bad credentials");
      return { stdout: "https://github.com/buzdyk/watchtower.git", stderr: "" };
    });
    expect(await originRepo("/repo", exec)).toBeNull();
  });
});

describe("readOrigin", () => {
  it("gives the name in lower case as repo, and the name as GitHub gives it as gitHubName", async () => {
    const exec = async (cmd: string) => ({ stdout: cmd === "gh" ? "Acme/Renamed\n" : "https://github.com/acme/old.git", stderr: "" });
    expect(await readOrigin("/repo", exec as never)).toEqual({ repo: "acme/renamed", gitHubName: "Acme/Renamed" });
  });

  it.each([
    [
      "git fails",
      async () => Promise.reject(Object.assign(new Error("exit 2"), { stderr: "error: No such remote 'origin'\n" })),
      "git remote get-url origin: error: No such remote 'origin'",
    ],
    ["the origin is not on GitHub", async () => ({ stdout: "https://user:secret@gitlab.com/o/r.git", stderr: "" }), "the origin is not a GitHub URL"],
    [
      "gh fails",
      async (cmd: string) => {
        if (cmd === "gh") throw Object.assign(new Error("exit 1"), { stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)\nmore\n" });
        return { stdout: "https://github.com/buzdyk/watchtower.git", stderr: "" };
      },
      "gh repo view buzdyk/watchtower: HTTP 401: Bad credentials (https://api.github.com/graphql)",
    ],
    [
      "gh times out, with no stderr",
      async (cmd: string) => {
        if (cmd === "gh") throw new Error("Command failed: gh repo view buzdyk/watchtower");
        return { stdout: "https://github.com/buzdyk/watchtower.git", stderr: "" };
      },
      "gh repo view buzdyk/watchtower: Command failed: gh repo view buzdyk/watchtower",
    ],
    [
      "gh gives no name",
      async (cmd: string) => ({ stdout: cmd === "gh" ? "\n" : "https://github.com/buzdyk/watchtower.git", stderr: "" }),
      'gh repo view buzdyk/watchtower gave the name ""',
    ],
  ])("gives the reason when %s, with no origin URL in it", async (_case, exec, why) => {
    const read = await readOrigin("/repo", exec as never);
    expect(read).toEqual({ repo: null, why });
    expect(read.why).not.toContain("secret");
  });
});

describe("runnerRepos", () => {
  it("reads WATCHTOWER_REPO as target, and not the checkout of the cli", async () => {
    const exec = vi.fn(async (cmd: string, args: string[], _options: { cwd: string }) => ({
      stdout: cmd === "git" ? "git@github.com:buzdyk/hapsland.git" : args[2]!,
      stderr: "",
    }));
    const repos = await runnerRepos({ repo: "/repo" }, exec);
    expect(repos.target()).toBe("buzdyk/hapsland");
    expect(repos.why).toBeUndefined();
    expect(exec.mock.calls.map((c) => c[2].cwd)).toEqual(["/repo", "/repo"]);
  });

  it("keeps the reason when the runner cannot read the origin", async () => {
    const exec = vi.fn(async () => {
      throw Object.assign(new Error("exit 2"), { stderr: "fatal: not a git repository\n" });
    });
    const repos = await runnerRepos({ repo: "/repo" }, exec);
    expect(repos.target()).toBeNull();
    expect(repos.why).toBe("git remote get-url origin: fatal: not a git repository");
  });
});

describe("runnerRepos refresh (WT-900)", () => {
  // A runner repo whose origin gh names as names gives: each read of gh takes the next name. A name null fails.
  async function setup(...names: (string | null)[]) {
    let at = 0;
    const lines: string[] = [];
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "git") return { stdout: "https://github.com/buzdyk/watchtower.git", stderr: "" };
      const name = names.shift();
      if (name === null || name === undefined) throw Object.assign(new Error("exit 1"), { stderr: "HTTP 502: Bad Gateway\n" });
      return { stdout: `${name}\n`, stderr: "" };
    });
    const repos = await runnerRepos({ repo: "/repo", now: () => at, log: (l) => lines.push(l) }, exec);
    const ghReads = () => exec.mock.calls.filter(([cmd]) => cmd === "gh").length;
    return { repos, lines, ghReads, later: (ms = TARGET_REFRESH_MS) => (at += ms) };
  }

  it("reads the origin again and gives the new name, with one line with the old and the new name", async () => {
    const { repos, lines, later } = await setup("buzdyk/watchtower", "VibeGarage/WatchTower");
    later();
    expect(await repos.refresh()).toBe("vibegarage/watchtower");
    expect(repos.target()).toBe("vibegarage/watchtower");
    expect(lines).toEqual(["repo: the GitHub repo of the origin of WATCHTOWER_REPO is now vibegarage/watchtower, not buzdyk/watchtower"]);
  });

  it("reads at most once a minute: a refresh in the wait gives the last target with no read", async () => {
    const { repos, ghReads, later } = await setup("buzdyk/watchtower", "acme/one", "acme/two");
    expect(await repos.refresh()).toBe("buzdyk/watchtower");
    later(TARGET_REFRESH_MS - 1);
    expect(await repos.refresh()).toBe("buzdyk/watchtower");
    expect(ghReads()).toBe(1);
    later(1);
    expect(await repos.refresh()).toBe("acme/one");
    expect(await repos.refresh()).toBe("acme/one");
    expect(ghReads()).toBe(2);
  });

  it("shares one read between two refreshes at the same time", async () => {
    const { repos, ghReads, later } = await setup("buzdyk/watchtower", "acme/one");
    later();
    expect(await Promise.all([repos.refresh(), repos.refresh()])).toEqual(["acme/one", "acme/one"]);
    expect(ghReads()).toBe(2);
  });

  it("keeps the last target on a failed read, and logs the same reason once", async () => {
    const { repos, lines, later } = await setup("buzdyk/watchtower", null, null, "buzdyk/watchtower", null);
    for (let i = 0; i < 4; i++) {
      later();
      expect(await repos.refresh()).toBe("buzdyk/watchtower");
    }
    const failed =
      "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO again (gh repo view buzdyk/watchtower: HTTP 502: Bad Gateway), so it keeps buzdyk/watchtower";
    // The read that works between the failures clears the reason, so the next failure logs again.
    expect(lines).toEqual([failed, failed]);
  });
});

describe("targetPrRepo (WT-900)", () => {
  const url = "https://github.com/VibeGarage/watchtower/pull/7";
  // A holder whose refresh gives next.
  function holder(target: string | null, next: string | null = target) {
    let current = target;
    const refresh = vi.fn(async () => (current = next));
    return { target: () => current, refresh } satisfies RunnerRepos;
  }
  const info = (fullName: string) => vi.fn(async () => ({ fullName, gitHubName: fullName, defaultBranch: "main" }));

  it("takes a URL with the name of the target as the target, with no read and no refresh", async () => {
    const repos = holder("vibegarage/watchtower");
    const repoInfo = info("x/y");
    expect(await targetPrRepo(url, repos, repoInfo)).toEqual({ current: { repo: "vibegarage/watchtower" }, target: "vibegarage/watchtower" });
    expect(repoInfo).not.toHaveBeenCalled();
    expect(repos.refresh).not.toHaveBeenCalled();
  });

  it("takes a URL with an old name of the target, by its current name, as the target with no refresh", async () => {
    const repos = holder("vibegarage/watchtower");
    const old = "https://github.com/buzdyk/watchtower/pull/7";
    const got = await targetPrRepo(old, repos, info("vibegarage/watchtower"));
    expect(got.current?.repo).toBe("vibegarage/watchtower");
    expect(got.target).toBe("vibegarage/watchtower");
    expect(repos.refresh).not.toHaveBeenCalled();
  });

  it("refreshes the target once on a mismatch and compares again: after a rename of the target, the PR is of the target", async () => {
    const repos = holder("buzdyk/watchtower", "vibegarage/watchtower");
    const repoInfo = info("vibegarage/watchtower");
    expect(await targetPrRepo(url, repos, repoInfo)).toEqual({ current: { repo: "vibegarage/watchtower" }, target: "vibegarage/watchtower" });
    expect(repos.refresh).toHaveBeenCalledTimes(1);
  });

  it("gives another repo only when the name differs also after the refresh", async () => {
    const repos = holder("buzdyk/watchtower");
    const got = await targetPrRepo("https://github.com/acme/product/pull/7", repos, info("acme/product"));
    expect(got).toEqual({ current: { repo: "acme/product", defaultBranch: "main", gitHubName: "acme/product" }, target: "buzdyk/watchtower" });
    expect(repos.refresh).toHaveBeenCalledTimes(1);
  });

  it("compares with the last target when the refresh fails or waits: the refresh gives the same target", async () => {
    const repos = holder("buzdyk/watchtower");
    const got = await targetPrRepo(url, repos, info("vibegarage/watchtower"));
    expect(got.target).toBe("buzdyk/watchtower");
    expect(got.current?.repo).toBe("vibegarage/watchtower");
  });

  it("gives no repo and no refresh with no target, as before", async () => {
    const repos = holder(null, "buzdyk/watchtower");
    expect(await targetPrRepo(url, repos, info("x/y"))).toEqual({ current: null, target: null });
    expect(repos.refresh).not.toHaveBeenCalled();
  });
});

describe("prRepo", () => {
  it("gives the owner/repo of a PR URL in lower case, and null for another URL", () => {
    expect(prRepo("https://github.com/Buzdyk/Watchtower/pull/12")).toBe("buzdyk/watchtower");
    expect(prRepo("https://github.com/buzdyk/watchtower/issues/12")).toBeNull();
  });
});
