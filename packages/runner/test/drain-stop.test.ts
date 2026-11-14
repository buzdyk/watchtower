import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { drainHook } from "../src/agent-turn.ts";
import { drainRequest } from "../src/prompts.ts";
import { createToolset, DRAIN_STOP, NO_DRAIN } from "../src/tools.ts";
import { fakeClient } from "./fakes.ts";

const NOTE = "Step 3 of the handoff: the fixes are committed. Next: re-grill the fix commits.";
const signal = new AbortController().signal;

const postToolUse = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    hook_event_name: "PostToolUse",
    session_id: "sdk-1",
    transcript_path: "/t",
    cwd: "/wt",
    tool_name: "Bash",
    tool_input: { command: "git status" },
    tool_response: "clean",
    tool_use_id: "toolu_1",
    ...over,
  }) as HookInput;

const text = (res: { content: unknown[] }) => (res.content[0] as { text: string }).text;

// The safe point of each kind of the safe-point table of WT-847, as the request gives it.
const SAFE_POINTS: [RunKind, string][] = [
  ["scoping", "Save each draft that changed."],
  ["dev", "Do not start a merge, or finish the merge in progress. Commit the changes on the branch. Do not push. In the note, name the step."],
  ["handoff", "In the note, name the step of the handoff"],
  ["merge", "Do not start a merge, or finish the merge in progress. Commit the changes on the branch. Do not push. In the note, name the step."],
  ["answer", "Do not start a merge, or finish the merge in progress. Commit the changes on the branch. Do not push. In the note, name the step."],
  ["check", "You have nothing to save. In the note, name the checks that are left."],
  ["chat", "Finish your reply first."],
];

describe("the drain request (WT-847)", () => {
  it.each(SAFE_POINTS)("gives a %s run its safe point and the call of drain_stop", (kind, safePoint) => {
    const request = drainRequest(kind);
    expect(request).toContain(`The safe point: `);
    expect(request).toContain(safePoint);
    expect(request).toContain("call drain_stop with a note: where the work stopped and the next step");
    expect(request).toContain("When your work ends first (done, a question or a hand back), end the turn as usual");
  });

  it("gives a run with no kind the safe point of a dev run", () => {
    expect(drainRequest(null)).toBe(drainRequest("dev"));
  });

  it.each(SAFE_POINTS)("adds the request of a %s run to the next tool result of the main agent, once per turn", async (kind) => {
    const hook = drainHook(() => true, kind);
    expect(await hook(postToolUse(), "toolu_1", { signal })).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: drainRequest(kind) },
    });
    expect(await hook(postToolUse({ tool_use_id: "toolu_2" }), "toolu_2", { signal })).toEqual({});
  });

  it("adds no request to a tool call of a subagent, and adds it to the next call of the main agent", async () => {
    const hook = drainHook(() => true, "handoff");
    expect(await hook(postToolUse({ agent_id: "agent-1", agent_type: "general-purpose" }), "toolu_1", { signal })).toEqual({});
    expect(await hook(postToolUse(), "toolu_2", { signal })).toMatchObject({ hookSpecificOutput: { additionalContext: drainRequest("handoff") } });
  });

  it("adds no request while no drain names the runner, and adds it when a drain starts during the turn", async () => {
    let draining = false;
    const hook = drainHook(() => draining, "dev");
    expect(await hook(postToolUse(), "toolu_1", { signal })).toEqual({});
    draining = true;
    expect(await hook(postToolUse(), "toolu_2", { signal })).toMatchObject({ hookSpecificOutput: { additionalContext: drainRequest("dev") } });
  });

  it("adds the request to a tool call that failed", async () => {
    const hook = drainHook(() => true, "dev");
    const failed = { ...postToolUse(), hook_event_name: "PostToolUseFailure", error: "ENOENT" } as HookInput;
    expect(await hook(failed, "toolu_1", { signal })).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: drainRequest("dev") },
    });
  });
});

describe("drain_stop (WT-847)", () => {
  const toolsetOf = (kind: RunKind, draining: () => boolean) => {
    const { fake, client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", issue: kind === "chat" || kind === "check" ? null : "WT-12", kind, draining, mask: (t) => t.replace("s3cret", "***") });
    const call = (args: Record<string, unknown>) => toolset.tools.find((t) => t.name === DRAIN_STOP)!.handler(args, {});
    return { fake, toolset, call };
  };

  it.each(["scoping", "dev", "handoff", "merge", "answer", "check", "chat"] as const)("is a tool of a %s run", (kind) => {
    expect(toolsetOf(kind, () => false).toolset.tools.map((t) => t.name)).toContain(DRAIN_STOP);
  });

  it("takes only a note", () => {
    const { toolset } = toolsetOf("dev", () => true);
    expect(Object.keys(toolset.tools.find((t) => t.name === DRAIN_STOP)!.inputSchema)).toEqual(["note"]);
  });

  it("refuses when no drain names the runner, and the turn goes on", async () => {
    const { toolset, call } = toolsetOf("dev", () => false);
    const res = await call({ note: NOTE });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(NO_DRAIN);
    expect(toolset.drained()).toBeNull();
  });

  it("keeps the masked note during a drain, and the turn must end", async () => {
    const { fake, toolset, call } = toolsetOf("handoff", () => true);
    const res = await call({ note: `${NOTE} Token s3cret.` });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(text(res))).toEqual({ status: "stopped for the drain" });
    expect(toolset.drained()).toBe(`${NOTE} Token ***.`);
    // The end of the turn sends the interrupt, not the tool.
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
  });

  it("refuses a blank note", async () => {
    const { toolset, call } = toolsetOf("dev", () => true);
    expect((await call({ note: "  " })).isError).toBe(true);
    expect(toolset.drained()).toBeNull();
  });
});
