import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { masked, SECRETS, sessionEnv } from "../src/run-env.ts";

const env = Object.fromEntries([...SECRETS.map((k) => [k, `${k}-value`]), ["PATH", "/bin"], ["WATCHTOWER_API_URL", "http://api"]]);

describe("sessionEnv", () => {
  it("gives a chat LINEAR_TOKEN, and no other secret (ADR 0011, ADR 0019)", () => {
    const out = sessionEnv(env, "chat");
    expect(out.LINEAR_TOKEN).toBe("LINEAR_TOKEN-value");
    for (const key of SECRETS.filter((k) => k !== "LINEAR_TOKEN")) expect(out).not.toHaveProperty(key);
    expect(out).toMatchObject({ PATH: "/bin", WATCHTOWER_RUN: "1" });
    expect(out).not.toHaveProperty("WATCHTOWER_API_URL");
  });

  it("gives a handoff run GH_TOKEN, and no other secret (ADR 0012)", () => {
    const out = sessionEnv(env, "handoff");
    expect(out.GH_TOKEN).toBe("GH_TOKEN-value");
    for (const key of SECRETS.filter((k) => k !== "GH_TOKEN")) expect(out).not.toHaveProperty(key);
    expect(out).toMatchObject({ PATH: "/bin", WATCHTOWER_RUN: "1" });
  });

  it("gives an answer run GH_TOKEN, as a handoff run, and no other secret (ADR 0025)", () => {
    const out = sessionEnv(env, "answer");
    expect(out.GH_TOKEN).toBe("GH_TOKEN-value");
    for (const key of SECRETS.filter((k) => k !== "GH_TOKEN")) expect(out).not.toHaveProperty(key);
    expect(out).toEqual(sessionEnv(env, "handoff"));
  });

  it.each<RunKind | null>(["scoping", "dev", "merge", "review", null])("gives a %s run no secret", (kind) => {
    const out = sessionEnv(env, kind);
    for (const key of SECRETS) expect(out).not.toHaveProperty(key);
    expect(out).toMatchObject({ PATH: "/bin", WATCHTOWER_RUN: "1" });
  });

  it("gives a chat no GH_TOKEN or LINEAR_TOKEN when the runner env has none", () => {
    expect(sessionEnv({ PATH: "/bin" }, "chat")).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", VITEST_MAX_WORKERS: "2" });
  });

  it("gives the session the marker of its run, and never the marker of the runner env", () => {
    const runnerEnv = { PATH: "/bin", WATCHTOWER_RUN_ID: "outer" };
    expect(sessionEnv(runnerEnv, "dev", "run1")).toMatchObject({ PATH: "/bin", WATCHTOWER_RUN_ID: "run1" });
    expect(sessionEnv(runnerEnv, null)).not.toHaveProperty("WATCHTOWER_RUN_ID");
  });

  it("still masks GH_TOKEN and LINEAR_TOKEN", () => {
    expect(masked("token GH_TOKEN-value LINEAR_TOKEN-value", env)).toBe("token [redacted] [redacted]");
  });

  it("disables the background tasks when the runner env does not set it", () => {
    expect(sessionEnv({ PATH: "/bin" }, "dev")).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", VITEST_MAX_WORKERS: "2" });
  });

  it.each(["0", ""])("disables the background tasks when the runner env sets it to %j", (value) => {
    expect(sessionEnv({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: value }, "dev").CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
  });

  it.each(["8", ""])("gives the run VITEST_MAX_WORKERS=2 when the runner env sets it to %j", (value) => {
    expect(sessionEnv({ VITEST_MAX_WORKERS: value }, "dev").VITEST_MAX_WORKERS).toBe("2");
  });

  // The names of the state of make, written out: the cases do not come from the list under test.
  const makeState = [
    "MAKEFLAGS",
    "MFLAGS",
    "MAKELEVEL",
    "MAKEOVERRIDES",
    "MAKE_TERMOUT",
    "MAKE_TERMERR",
    "WORKTREE",
    "WORKTREE_RUNNER",
    "DATA",
    "ENV_FILE",
    "PRIMARY_ENV_FILE",
  ];
  it.each(makeState)("gives the agent no %s of the make command that started the runner", (key) => {
    const out = sessionEnv({ PATH: "/bin", [key]: "1" }, "dev");
    expect(out).not.toHaveProperty(key);
    expect(out.PATH).toBe("/bin");
  });

  it("keeps a runner env var that has the name of an Object method", () => {
    expect(sessionEnv({ constructor: "x", toString: "y" }, "dev")).toMatchObject({ constructor: "x", toString: "y" });
  });
});
