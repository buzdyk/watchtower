import { describe, expect, it } from "vitest";
import { floorPercent } from "./percent.ts";

describe("floorPercent", () => {
  it.each([
    [0.799, 79],
    [0.29, 29],
    [0.57, 57],
    [0.919, 91],
    [0.8, 80],
    [1, 100],
    [0, 0],
  ])("gives %f as %i", (p, percent) => {
    expect(floorPercent(p)).toBe(percent);
  });
});
