import { describe, expect, it, vi } from "vitest";
import { createSamePrOfRepo } from "../src/same-pr.ts";

describe("samePrOfRepo", () => {
  const setup = (names: Array<string | null>) => {
    const repoName = vi.fn(async () => names.shift() ?? null);
    return { repoName, same: createSamePrOfRepo({ github: { repoName }, cwd: "/repo" }) };
  };

  it("matches the same number in the same repo with no read of the repo name", async () => {
    const { repoName, same } = setup([]);
    expect(await same("https://github.com/Buzdyk/Watchtower/pull/9", "https://github.com/buzdyk/watchtower/pull/9")).toBe(true);
    expect(repoName).not.toHaveBeenCalled();
  });

  it("reads the name once more when the repo moves a second time", async () => {
    const { repoName, same } = setup(["new/x", "newer/x"]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoName).toHaveBeenCalledTimes(1);
    expect(await same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoName).toHaveBeenCalledTimes(2);
    expect(repoName).toHaveBeenLastCalledWith({ cwd: "/repo", repo: "old/x" });
    // The cache keeps the fresh name.
    expect(await same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoName).toHaveBeenCalledTimes(2);
  });

  it("shares one more read among checks at the same time when the cached name does not match", async () => {
    const { repoName, same } = setup(["new/x", "newer/x"]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    const checks = [1, 2, 3].map(() => same("https://github.com/newer/x/pull/9", "https://github.com/old/x/pull/9"));
    expect(await Promise.all(checks)).toEqual([true, true, true]);
    expect(repoName).toHaveBeenCalledTimes(2);
  });

  it("does not match when GitHub gives 404 for the repo of the watch", async () => {
    const { repoName, same } = setup([null, null]);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoName).toHaveBeenCalledTimes(2);
  });

  it("does not match another repo, after one more read", async () => {
    const { repoName, same } = setup(["new/x", "new/x"]);
    expect(await same("https://github.com/other/y/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoName).toHaveBeenCalledTimes(1);
    expect(await same("https://github.com/other/y/pull/9", "https://github.com/old/x/pull/9")).toBe(false);
    expect(repoName).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed read", async () => {
    const repoName = vi.fn<() => Promise<string | null>>().mockRejectedValueOnce(new Error("HTTP 502")).mockResolvedValue("new/x");
    const same = createSamePrOfRepo({ github: { repoName }, cwd: "/repo" });
    await expect(same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).rejects.toThrow("HTTP 502");
    expect(await same("https://github.com/new/x/pull/9", "https://github.com/old/x/pull/9")).toBe(true);
    expect(repoName).toHaveBeenCalledTimes(2);
  });
});
