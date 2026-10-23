import { describe, expect, it } from "vitest";
import { formatDuration, formatRelative } from "./time.ts";

const now = Date.parse("2026-10-23T12:00:00.000Z");
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();

describe("formatRelative", () => {
  it.each([
    [3, "just now"],
    [45, "45 seconds ago"],
    [120, "2 minutes ago"],
    [3 * 3600, "3 hours ago"],
    [86_400, "yesterday"],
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
