import { describe, expect, it } from "vitest";
import { ACTIVITY_NAME_MAX, ACTIVITY_SUMMARY_MAX, CreateActivity } from "./activity.ts";

describe("CreateActivity", () => {
  const at = "2026-10-26T09:00:00.000Z";
  const tool = { kind: "tool", tool: "Bash", status: "ok", at } as const;

  it("accepts a tool call and fills the defaults", () => {
    const parsed = CreateActivity.parse(tool);
    expect(parsed).toMatchObject({ summary: "", durationMs: null, inputHash: null, outputHash: null, agent: null });
  });

  it("accepts a tool call that the gate denied", () => {
    expect(CreateActivity.parse({ ...tool, status: "denied" })).toMatchObject({ status: "denied", durationMs: null });
  });

  it("rejects a tool call without a status, and a stop with a tool", () => {
    expect(CreateActivity.safeParse({ ...tool, status: null }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "stop", tool: "Bash", at }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "stop", at }).success).toBe(true);
  });

  it("rejects a subagent activity without its agent", () => {
    expect(CreateActivity.safeParse({ kind: "subagent-start", at }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "subagent-start", agent: { id: "a1", type: "Explore" }, at }).success).toBe(true);
  });

  it("rejects a summary that is too long and a hash that is not SHA-256", () => {
    expect(CreateActivity.safeParse({ ...tool, summary: "x".repeat(ACTIVITY_SUMMARY_MAX + 1) }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, inputHash: "abc" }).success).toBe(false);
  });

  it("rejects a tool, a tool use ID, an agent ID or an agent type that is too long", () => {
    const long = "x".repeat(ACTIVITY_NAME_MAX + 1);
    const max = "x".repeat(ACTIVITY_NAME_MAX);
    const agent = { id: "a1", type: "Explore" };
    expect(CreateActivity.safeParse({ ...tool, tool: max, toolUseId: max, agent: { id: max, type: max } }).success).toBe(true);
    expect(CreateActivity.safeParse({ ...tool, tool: long }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, toolUseId: long }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, agent: { ...agent, id: long } }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, agent: { ...agent, type: long } }).success).toBe(false);
  });
});
