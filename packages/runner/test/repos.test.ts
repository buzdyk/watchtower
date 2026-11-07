import { describe, expect, it, vi } from "vitest";
import { originRepo, prRepo, readOrigin, recordsChecks, runnerRepos } from "../src/repos.ts";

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
  it("reads the cli checkout as watchtower and WATCHTOWER_REPO as target", async () => {
    const origins: Record<string, string> = { "/cli": "https://github.com/buzdyk/watchtower.git", "/repo": "git@github.com:buzdyk/hapsland.git" };
    const exec = vi.fn(async (cmd: string, args: string[], { cwd }: { cwd: string }) => ({
      stdout: cmd === "git" ? origins[cwd]! : args[2]!,
      stderr: "",
    }));
    expect(await runnerRepos({ cliCheckout: "/cli", repo: "/repo" }, exec)).toEqual({ watchtower: "buzdyk/watchtower", target: "buzdyk/hapsland" });
  });

  it("keeps the reason of each origin that the runner cannot read", async () => {
    const exec = vi.fn(async (cmd: string, _args: string[], { cwd }: { cwd: string }) => {
      if (cwd === "/repo") throw Object.assign(new Error("exit 2"), { stderr: "fatal: not a git repository\n" });
      return { stdout: cmd === "git" ? "https://github.com/buzdyk/watchtower.git" : "buzdyk/watchtower", stderr: "" };
    });
    expect(await runnerRepos({ cliCheckout: "/cli", repo: "/repo" }, exec)).toEqual({
      watchtower: "buzdyk/watchtower",
      target: null,
      why: { target: "git remote get-url origin: fatal: not a git repository" },
    });
  });
});

describe("prRepo", () => {
  it("gives the owner/repo of a PR URL in lower case, and null for another URL", () => {
    expect(prRepo("https://github.com/Buzdyk/Watchtower/pull/12")).toBe("buzdyk/watchtower");
    expect(prRepo("https://github.com/buzdyk/watchtower/issues/12")).toBeNull();
  });
});

describe("recordsChecks", () => {
  it("is true only when the target repo is the repo of Watch Tower", () => {
    expect(recordsChecks({ watchtower: "buzdyk/watchtower", target: "buzdyk/watchtower" })).toBe(true);
    expect(recordsChecks({ watchtower: "buzdyk/watchtower", target: "buzdyk/hapsland" })).toBe(false);
    expect(recordsChecks({ watchtower: null, target: null })).toBe(false);
    expect(recordsChecks({ watchtower: "buzdyk/watchtower", target: null })).toBe(false);
  });
});
