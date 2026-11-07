import { describe, expect, it, vi } from "vitest";
import { originRepo, prRepo, recordsChecks, runnerRepos } from "../src/repos.ts";

describe("originRepo", () => {
  it.each([
    ["https://github.com/Buzdyk/WatchTower.git\n", "buzdyk/watchtower"],
    ["git@github.com:buzdyk/hapsland.git", "buzdyk/hapsland"],
    ["https://gitlab.com/buzdyk/watchtower.git", null],
  ])("reads %s as %s", async (url, repo) => {
    const exec = vi.fn(async () => ({ stdout: url, stderr: "" }));
    expect(await originRepo("/repo", exec)).toBe(repo);
    expect(exec).toHaveBeenCalledWith("git", ["remote", "get-url", "origin"], expect.objectContaining({ cwd: "/repo" }));
  });

  it("gives null when git fails, for example with no origin", async () => {
    expect(await originRepo("/repo", async () => Promise.reject(new Error("No such remote 'origin'")))).toBeNull();
  });
});

describe("runnerRepos", () => {
  it("reads the cli checkout as watchtower and WATCHTOWER_REPO as target", async () => {
    const origins: Record<string, string> = { "/cli": "https://github.com/buzdyk/watchtower.git", "/repo": "git@github.com:buzdyk/hapsland.git" };
    const exec = vi.fn(async (_cmd: string, _args: string[], { cwd }: { cwd: string }) => ({ stdout: origins[cwd]!, stderr: "" }));
    expect(await runnerRepos("/cli", "/repo", exec)).toEqual({ watchtower: "buzdyk/watchtower", target: "buzdyk/hapsland" });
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
