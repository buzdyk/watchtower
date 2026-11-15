import { describe, expect, it, vi } from "vitest";
import { originRepo, prRepo, readOrigin, runnerRepos, TARGET_REFRESH_MS, type TargetPass, type TargetRead, targetPrRepo } from "../src/repos.ts";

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

describe("runnerRepos pass (WT-900)", () => {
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
    return { repos, lines, exec, ghReads, later: (ms = TARGET_REFRESH_MS) => (at += ms) };
  }

  it("reads the origin again at the read of a pass, gives ok and the new name, with one line with the old and the new name", async () => {
    const { repos, lines, exec } = await setup("buzdyk/watchtower", "VibeGarage/WatchTower");
    const pass = repos.pass("merged check");
    // The pass reads only at its first read, after its list: git and gh ran only for the read at startup, also after
    // the callbacks that wait.
    await new Promise((resolve) => setImmediate(resolve));
    expect(exec).toHaveBeenCalledTimes(2);
    expect(await pass.read()).toEqual({ target: "vibegarage/watchtower", read: "ok" });
    expect(repos.target()).toBe("vibegarage/watchtower");
    expect(lines).toEqual(["repo: the GitHub repo of the origin of WATCHTOWER_REPO is now vibegarage/watchtower, not buzdyk/watchtower"]);
  });

  it("reads once for each pass: each later read of the pass gives the same result", async () => {
    const { repos, ghReads } = await setup("buzdyk/watchtower", "acme/one", "acme/two");
    const pass = repos.pass("merged check");
    expect(await Promise.all([pass.read(), pass.read()])).toEqual([
      { target: "acme/one", read: "ok" },
      { target: "acme/one", read: "ok" },
    ]);
    expect(await pass.read()).toEqual({ target: "acme/one", read: "ok" });
    expect(ghReads()).toBe(2);
  });

  it("gives waited with no read to a pass of the same name that starts in the minute of the last one, and reads for another name", async () => {
    const { repos, ghReads, later } = await setup("buzdyk/watchtower", "acme/one", "acme/two", "acme/three");
    expect(await repos.pass("merged check").read()).toEqual({ target: "acme/one", read: "ok" });
    later(TARGET_REFRESH_MS - 1);
    expect(await repos.pass("merged check").read()).toEqual({ target: "acme/one", read: "waited" });
    expect(ghReads()).toBe(2);
    // Each name has its own minute.
    expect(await repos.pass("merge verdict").read()).toEqual({ target: "acme/two", read: "ok" });
    later(1);
    expect(await repos.pass("merged check").read()).toEqual({ target: "acme/three", read: "ok" });
    expect(ghReads()).toBe(4);
  });

  it("counts the minute from the start of the pass, not from its read: a pass each minute never waits", async () => {
    const { repos, later } = await setup("buzdyk/watchtower", "acme/one", "acme/two");
    const first = repos.pass("merged check");
    // The list of the first pass is slow: its read comes 10 s after its start.
    later(10_000);
    expect(await first.read()).toEqual({ target: "acme/one", read: "ok" });
    later(TARGET_REFRESH_MS - 10_000);
    expect(await repos.pass("merged check").read()).toEqual({ target: "acme/two", read: "ok" });
  });

  it("gives failed and keeps the last target on a failed read, and logs the same reason once", async () => {
    const { repos, lines, later } = await setup("buzdyk/watchtower", null, null, "buzdyk/watchtower", null);
    const reads = [];
    for (let i = 0; i < 4; i++) {
      reads.push(await repos.pass("merged check").read());
      later();
    }
    expect(reads.map((r) => r.read)).toEqual(["failed", "failed", "ok", "failed"]);
    expect(reads.every((r) => r.target === "buzdyk/watchtower")).toBe(true);
    const failed =
      "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO again (gh repo view buzdyk/watchtower: HTTP 502: Bad Gateway), so it keeps buzdyk/watchtower";
    // The read that works between the failures clears the reason, so the next failure logs again.
    expect(lines).toEqual([failed, failed]);
  });

  it("reads a target after a null target at the start, and logs the new name", async () => {
    const { repos, lines } = await setup(null, "buzdyk/watchtower");
    expect(repos.target()).toBeNull();
    expect(await repos.pass("merge verdict").read()).toEqual({ target: "buzdyk/watchtower", read: "ok" });
    expect(repos.target()).toBe("buzdyk/watchtower");
    expect(lines).toEqual(["repo: the GitHub repo of the origin of WATCHTOWER_REPO is now buzdyk/watchtower, not unknown"]);
  });

  it("keeps the name of the read that started last when two reads end in the other order", async () => {
    let at = 0;
    const answers: Array<(name: string) => void> = [];
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "git") return { stdout: "https://github.com/buzdyk/watchtower.git", stderr: "" };
      if (answers.length === 0 && exec.mock.calls.length === 2) return { stdout: "buzdyk/watchtower\n", stderr: "" };
      return new Promise<{ stdout: string; stderr: string }>((resolve) => answers.push((name) => resolve({ stdout: `${name}\n`, stderr: "" })));
    });
    const repos = await runnerRepos({ repo: "/repo", now: () => at, log: () => {} }, exec);
    at += TARGET_REFRESH_MS;
    const older = repos.pass("merged check").read();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const newer = repos.pass("merge verdict").read();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!("vibegarage/watchtower");
    expect(await newer).toEqual({ target: "vibegarage/watchtower", read: "ok" });
    answers[0]!("buzdyk/watchtower");
    expect(await older).toEqual({ target: "vibegarage/watchtower", read: "ok" });
    expect(repos.target()).toBe("vibegarage/watchtower");
  });
});

describe("targetPrRepo (WT-900)", () => {
  const url = "https://github.com/VibeGarage/watchtower/pull/7";
  // A pass whose read gives target and read.
  function pass(target: string | null, read: TargetRead["read"] = "ok") {
    return { read: vi.fn(async () => ({ target, read })) } satisfies TargetPass;
  }
  const info = (fullName: string) => vi.fn(async () => ({ fullName, gitHubName: fullName, defaultBranch: "main" }));

  it("takes a URL with the name of the target of the read as the target, with no read of the repo", async () => {
    const p = pass("vibegarage/watchtower");
    const repoInfo = info("x/y");
    expect(await targetPrRepo(url, p, repoInfo)).toEqual({ current: { repo: "vibegarage/watchtower" }, target: "vibegarage/watchtower", stale: null });
    expect(repoInfo).not.toHaveBeenCalled();
    expect(p.read).toHaveBeenCalledTimes(1);
  });

  it("takes a URL with an old name of the target, by its current name, as the target", async () => {
    const got = await targetPrRepo("https://github.com/buzdyk/watchtower/pull/7", pass("vibegarage/watchtower"), info("vibegarage/watchtower"));
    expect(got).toEqual({ current: { repo: "vibegarage/watchtower", defaultBranch: "main", gitHubName: "vibegarage/watchtower" }, target: "vibegarage/watchtower", stale: null });
  });

  it("gives another repo, not stale, when the read of the pass worked", async () => {
    const got = await targetPrRepo("https://github.com/acme/product/pull/7", pass("buzdyk/watchtower"), info("acme/product"));
    expect(got).toEqual({ current: { repo: "acme/product", defaultBranch: "main", gitHubName: "acme/product" }, target: "buzdyk/watchtower", stale: null });
  });

  it.each(["failed", "waited"] as const)("gives stale %s for another name when the read of the pass did not work", async (read) => {
    const got = await targetPrRepo(url, pass("buzdyk/watchtower", read), info("vibegarage/watchtower"));
    expect(got).toEqual({ current: { repo: "vibegarage/watchtower", defaultBranch: "main", gitHubName: "vibegarage/watchtower" }, target: "buzdyk/watchtower", stale: read });
  });

  it("gives no stale for the name of the target when the read of the pass did not work", async () => {
    expect((await targetPrRepo(url, pass("vibegarage/watchtower", "failed"), info("x/y"))).stale).toBeNull();
  });

  it("gives no repo with no target, and no repo and no read without a pass", async () => {
    expect(await targetPrRepo(url, pass(null, "failed"), info("x/y"))).toEqual({ current: null, target: null, stale: null });
    expect(await targetPrRepo(url, undefined, info("x/y"))).toEqual({ current: null, target: null, stale: null });
  });
});

describe("prRepo", () => {
  it("gives the owner/repo of a PR URL in lower case, and null for another URL", () => {
    expect(prRepo("https://github.com/Buzdyk/Watchtower/pull/12")).toBe("buzdyk/watchtower");
    expect(prRepo("https://github.com/buzdyk/watchtower/issues/12")).toBeNull();
  });
});
