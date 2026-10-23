import { describe, expect, it } from "vitest";
import { formatRelative } from "./time.ts";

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
