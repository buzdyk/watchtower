import { describe, expect, it, vi } from "vitest";
import type { RepoInfo } from "../src/github.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";

describe("samePrOfRepo", () => {
  const info = (name: string | null): RepoInfo | null => (name === null ? null : { fullName: name, gitHubName: name, defaultBranch: "main" });
  const setup = (names: Array<string | null>) => {
    const repoInfo = vi.fn(async (_input: { cwd: string; repo: string; fresh?: boolean }) => info(names.shift() ?? null));
    return { repoInfo, same: createSamePrOfRepo({ github: { repoInfo }, cwd: "/repo" }) };
  };
  const cached = { cwd: "/repo", repo: "old/x" };
  const fresh = { cwd: "/repo", repo: "old/x", fresh: true };

  it("matches the same number in the same repo with no read of the repo name", async () => {
    const { repoInfo, same } = setup([]);
    expect(await same("https://github.com/Buzdyk/Watchtower/pull/9", "https://github.com/buzdyk/watchtower/pull/9")).toBe(true);
    expect(repoInfo).not.toHaveBeenCalled();
  });

  it("reads the name once more, past the hourly cache of repoInfo, when the repo moves a second time", async () => {
    const { repoInfo, same } = setup(["new/x", "newer/x"]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoInfo.mock.calls).toEqual([[cached]]);
    expect(await same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh]]);
    // The cache keeps the fresh name.
    expect(await same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoInfo).toHaveBeenCalledTimes(2);
  });

  it("shares one more read among checks at the same time when the cached name does not match", async () => {
    const { repoInfo, same } = setup(["new/x", "newer/x"]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    const checks = [1, 2, 3].map(() => same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9"));
    expect(await Promise.all(checks)).toEqual([true, true, true]);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh]]);
  });

  // A name of the hourly cache can be stale: a mismatch always ends with a fresh read.
  it("does not match when GitHub gives 404 for the repo of the watch, after a fresh read", async () => {
    const { repoInfo, same } = setup([null, null, null]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh]]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh], [fresh]]);
  });

  it("matches when the name of the hourly cache is stale and the fresh read gives the repo of the open PR", async () => {
    const { repoInfo, same } = setup(["new/x", "newer/x"]);
    expect(await same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh]]);
  });

  it("does not match another repo, after a fresh read", async () => {
    const { repoInfo, same } = setup(["new/x", "new/x", "new/x"]);
    expect(await same("https://github.com/other/y/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoInfo.mock.calls).toEqual([[cached], [fresh]]);
    expect(await same("https://github.com/other/y/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoInfo).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed read", async () => {
    const repoInfo = vi
      .fn<(input: { cwd: string; repo: string; fresh?: boolean }) => Promise<RepoInfo | null>>()
      .mockRejectedValueOnce(new Error("HTTP 502"))
      .mockResolvedValue(info("new/x"));
    const same = createSamePrOfRepo({ github: { repoInfo }, cwd: "/repo" });
    await expect(same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).rejects.toThrow("HTTP 502");
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoInfo).toHaveBeenCalledTimes(2);
  });
});
