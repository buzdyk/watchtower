import { describe, expect, it } from "vitest";
import { formatDuration, formatMs, formatRelative } from "./time.ts";

// Noon of the local day, so that the dates of the test are the same in each time zone.
const now = new Date(2026, 9, 23, 12).getTime();
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();

describe("formatRelative", () => {
  it.each([
    [3, "just now"],
    [45, "45 seconds ago"],
    [120, "2 minutes ago"],
    [3 * 3600, "3 hours ago"],
    [86_400, "yesterday"],
    [6 * 86_400, "6 days ago"],
    [7 * 86_400, "Oct 16, 2026"],
    [12 * 86_400, "Oct 11, 2026"],
    [-2 * 3600, "in 2 hours"],
    [-8 * 86_400, "Oct 31, 2026"],
  ])("formats %i seconds ago as %s", (seconds, text) => {
    expect(formatRelative(ago(seconds), now)).toBe(text);
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0s"],
    [45, "45s"],
    [200, "3m 20s"],
    [3600, "1h 0m"],
    [2 * 3600 + 5 * 60 + 9, "2h 5m"],
    [86_400 + 4 * 3600, "1d 4h"],
  ])("formats %i seconds as %s", (seconds, text) => {
    expect(formatDuration(ago(seconds), now)).toBe(text);
  });

  it("never goes below zero", () => {
    expect(formatDuration(ago(-30), now)).toBe("0s");
  });
});

describe("formatMs", () => {
  it.each([
    [340, "340ms"],
    [1200, "1.2s"],
    [59_940, "59.9s"],
    [59_960, "1m 0s"],
    [125_000, "2m 5s"],
  ])("formats %i ms as %s", (ms, text) => {
    expect(formatMs(ms)).toBe(text);
  });
});
