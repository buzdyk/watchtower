import { describe, expect, it } from "vitest";
import { waited } from "../src/waited.ts";

describe("waited", () => {
  it("passes the wait when the clock steps back past the last time", () => {
    expect(waited(1_000, 5_000, 60_000)).toBe(true);
  });

  it("does not pass the wait before the wait ends", () => {
    expect(waited(59_999, 0, 60_000)).toBe(false);
  });

  it("does not pass the wait when the clock does not move", () => {
    expect(waited(5_000, 5_000, 60_000)).toBe(false);
  });

  it("passes the wait when the wait ends", () => {
    expect(waited(60_000, 0, 60_000)).toBe(true);
  });

  it("passes the wait when no last time exists", () => {
    expect(waited(0, -Infinity, 60_000)).toBe(true);
  });
});
