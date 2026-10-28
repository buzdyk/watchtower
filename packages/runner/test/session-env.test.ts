import { describe, expect, it } from "vitest";
import { sessionEnv } from "../src/session-env.ts";

describe("sessionEnv", () => {
  it("disables the background tasks when the runner env does not set it", () => {
    expect(sessionEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  });

  it.each(["0", ""])("disables the background tasks when the runner env sets it to %j", (value) => {
    expect(sessionEnv({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: value }).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
  });

  it("keeps a runner env var that has the name of an Object method", () => {
    expect(sessionEnv({ constructor: "x", toString: "y" })).toMatchObject({ constructor: "x", toString: "y" });
  });
});
