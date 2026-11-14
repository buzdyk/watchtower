import { describe, expect, it } from "vitest";
import { usage } from "./test/fixtures.ts";
import { cacheTokens, estimatedCost, shortTokens } from "./usage.ts";

describe("usage", () => {
  it("gives the tokens in short form", () => {
    expect(shortTokens(0)).toBe("0");
    expect(shortTokens(999)).toBe("999");
    expect(shortTokens(45_600)).toBe("45.6K");
    expect(shortTokens(340_000)).toBe("340K");
    expect(shortTokens(1_234_567)).toBe("1.2M");
    expect(shortTokens(2_500_000_000)).toBe("2.5B");
  });

  it("adds the read and the written cache tokens", () => {
    expect(cacheTokens(usage({ cacheReadTokens: 3_000_000, cacheCreationTokens: 400_000 }))).toBe(3_400_000);
  });

  it("gives the cost with cents as an estimate at the API prices", () => {
    expect(estimatedCost(4.1)).toBe("≈ $4.10 at API prices");
    expect(estimatedCost(0)).toBe("≈ $0.00 at API prices");
    expect(estimatedCost(12.346)).toBe("≈ $12.35 at API prices");
  });
});
