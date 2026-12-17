import { describe, expect, it } from "vitest";
import { clearLive, LIVE_CACHE_LIMIT, liveKey, savedLive, saveLive } from "./liveCache.ts";

describe("liveCache", () => {
  it("at its limit, drops the entry that was used the longest time ago", () => {
    expect(LIVE_CACHE_LIMIT).toBe(200);
    for (let n = 0; n < LIVE_CACHE_LIMIT; n++) saveLive(`k${n}`, n);
    // A read and a write are a use: k0 and k1 are now the newest entries.
    expect(savedLive("k0")).toBe(0);
    saveLive("k1", "new");
    saveLive("more", true);
    expect(savedLive("k2")).toBeUndefined();
    expect(savedLive("k0")).toBe(0);
    expect(savedLive("k1")).toBe("new");
    expect(savedLive("k3")).toBe(3);
    expect(savedLive("more")).toBe(true);
  });

  it("is empty after a clear, as after a reload of the browser tab", () => {
    saveLive("k", 1);
    clearLive();
    expect(savedLive("k")).toBeUndefined();
  });

  it("saves null as data", () => {
    saveLive("k", null);
    expect(savedLive("k")).toBeNull();
  });

  it.each([
    [["done", "WT", 50], "done:WT:=50"],
    [["runners"], "runners"],
    [["feed", "WT", null, undefined], "feed:WT:=null:=undefined"],
    [["feed", "WT", null, "undefined"], "feed:WT:=null:undefined"],
    [["x", 50], "x:=50"],
    [["x", "50"], "x:50"],
    [["x", true], "x:=true"],
    [["x", "=50"], "x:%3D50"],
    [["a:b"], "a%3Ab"],
    [["a", "b"], "a:b"],
    [["reviews", "a:b", "c"], "reviews:a%3Ab:c"],
    [["reviews", "a", "b:c"], "reviews:a:b%3Ac"],
  ] as const)("liveKey(%j) is %s", ([name, ...params], key) => {
    expect(liveKey(name, ...params)).toBe(key);
  });
});
