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

  // Dates in local time, so that each time zone has the same days.
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
  it.each([
    // 25.5 hours ago, on the day before yesterday.
    [local(8, 23), local(10, 0, 30), "2 days ago"],
    // 24.5 hours ago, on the day before.
    [local(9, 0), local(10, 0, 30), "yesterday"],
    // 25 hours from now, on the next day.
    [local(11, 23), local(10, 22), "tomorrow"],
    // 26.5 hours from now, on the day after tomorrow.
    [local(12, 0, 30), local(10, 22), "in 2 days"],
    // Less than a week ago, but 7 days back in local time: the date, not "7 days ago".
    [local(3, 6), local(10, 0, 30), "Nov 3, 2026"],
  ])("counts the days of %s from %s in local time", (at, from, text) => {
    expect(formatRelative(at.toISOString(), from.getTime())).toBe(text);
  });

  // In America/New_York, the clock goes back one hour on 2026-11-01, so that day has 25 hours.
  it("gives hours, not today, for 24 hours ago on the same day in local time", () => {
    expect(formatRelative(local(1, 0, 30).toISOString(), local(1, 23, 30).getTime())).toMatch(/^2[34] hours ago$/);
  });

  // In America/New_York, 2026-11-01 has 25 hours, so the count of days rounds.
  it("counts days across a change of the clock", () => {
    expect(formatRelative(local(1, 12).toISOString(), local(3, 12).getTime())).toBe("2 days ago");
    expect(formatRelative(local(1, 12).toISOString(), local(2, 12).getTime())).toBe("yesterday");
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
