import { createHash } from "node:crypto";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_NAME_MAX, ACTIVITY_SUMMARY_MAX, CreateActivity } from "@watchtower/contract";
import { activityLog, maskedHash, toActivity, toolSummary } from "../src/tool-activity.ts";
import { deferred, fakeClient, settled } from "./fakes.ts";

const mask = (text: string) => text.replaceAll("s3cret", "[redacted]");
const at = "2026-10-26T09:00:00.000Z";
const base = { session_id: "sdk-1", transcript_path: "/t", cwd: "/repo" };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const postToolUse = (over: Record<string, unknown> = {}) =>
  ({
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "curl -H 'token: s3cret' http://x", description: "Fetch" },
    tool_response: { stdout: "s3cret body" },
    tool_use_id: "toolu_1",
    duration_ms: 1234.4,
    ...over,
  }) as HookInput;

describe("toolSummary", () => {
  it("shows the command, the file path or the pattern, with the secrets masked", () => {
    expect(toolSummary("Bash", { command: "echo s3cret" }, mask)).toBe("echo [redacted]");
    expect(toolSummary("Read", { file_path: "/repo/a.ts", offset: 3 }, mask)).toBe("/repo/a.ts");
    expect(toolSummary("Grep", { pattern: "TODO", path: "src" }, mask)).toBe("TODO · src");
  });

  it("never shows the contents that a tool writes", () => {
    expect(toolSummary("Write", { file_path: "/repo/a.ts", content: "the file" }, mask)).toBe("/repo/a.ts");
    expect(toolSummary("Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }, mask)).toBe("/repo/a.ts");
  });

  it("gives no summary for a tool that it does not know", () => {
    expect(toolSummary("mcp__watchtower__ask_question", { question: "Q?" }, mask)).toBe("");
    expect(toolSummary("Bash", null, mask)).toBe("");
  });

  it("keeps only the first line of a command", () => {
    expect(toolSummary("Bash", { command: "a  b\n  c" }, mask)).toBe("a b");
    expect(toolSummary("Bash", { command: "echo s3cret\nrm -rf x" }, mask)).toBe("echo [redacted]");
  });

  it("does not show the body of a heredoc", () => {
    const summary = toolSummary("Bash", { command: "cat > f <<'EOF'\nKEY=v\nEOF" }, mask);
    expect(summary).toBe("cat > f");
    expect(summary).not.toContain("KEY=v");
    expect(toolSummary("Bash", { command: "cat <<EOF > f KEY=v" }, mask)).toBe("cat");
  });

  it("drops the credentials, the query and the fragment of a URL", () => {
    expect(toolSummary("WebFetch", { url: "https://u:p@h/x?token=t#f", prompt: "p" }, mask)).toBe("https://h/x");
    expect(toolSummary("WebFetch", { url: "https://u:s3cret@h/x?k=s3cret" }, mask)).toBe("https://h/x");
    expect(toolSummary("WebFetch", { url: "https://u:p@h:99999/x?token=t#f" }, mask)).toBe("https://h:99999/x");
    expect(toolSummary("WebFetch", { url: "//u:p@h:99999/x?token=t#f" }, mask)).toBe("//h:99999/x");
  });

  it("cuts a long summary after the mask", () => {
    const long = toolSummary("Bash", { command: `${"x".repeat(ACTIVITY_SUMMARY_MAX - 4)}s3cret` }, mask);
    expect(long).toHaveLength(ACTIVITY_SUMMARY_MAX);
    expect(long).not.toContain("s3c");
    expect(long.endsWith("…")).toBe(true);
  });
  it("does not cut a character in two", () => {
    const long = toolSummary("Bash", { command: `${"x".repeat(ACTIVITY_SUMMARY_MAX - 2)}😀 tail` }, mask);
    expect(long).toBe(`${"x".repeat(ACTIVITY_SUMMARY_MAX - 2)}…`);
    expect(long).not.toMatch(/[\uD800-\uDFFF]/);
  });
});

describe("toActivity", () => {
  it("records a tool call with its summary, status, duration and the hashes of the masked input and output", () => {
    const activity = toActivity(postToolUse(), mask, at)!;
    expect(CreateActivity.parse(activity)).toEqual({
      kind: "tool",
      tool: "Bash",
      summary: "curl -H 'token: [redacted]' http://x",
      status: "ok",
      durationMs: 1234,
      inputHash: sha(JSON.stringify({ command: "curl -H 'token: [redacted]' http://x", description: "Fetch" })),
      outputHash: sha(JSON.stringify({ stdout: "[redacted] body" })),
      toolUseId: "toolu_1",
      agent: null,
      at,
    });
    expect(JSON.stringify(activity)).not.toContain("s3cret");
  });

  it("cuts a tool name, a tool use ID and the agent fields to the length that the API takes", () => {
    const long = "x".repeat(ACTIVITY_NAME_MAX + 5);
    const activity = toActivity(postToolUse({ tool_name: long, tool_use_id: long, agent_id: long, agent_type: long }), mask, at)!;
    expect(CreateActivity.safeParse(activity).success).toBe(true);
    expect(activity).toMatchObject({ tool: "x".repeat(ACTIVITY_NAME_MAX), toolUseId: "x".repeat(ACTIVITY_NAME_MAX) });
    const start = toActivity({ ...base, hook_event_name: "SubagentStart", agent_id: long, agent_type: long } as HookInput, mask, at);
    expect(CreateActivity.safeParse(start).success).toBe(true);
  });

  it("records a failed tool call as an error, with the hash of its error", () => {
    const failed = { ...base, hook_event_name: "PostToolUseFailure", tool_name: "Read", tool_input: { file_path: "/a" }, tool_use_id: "toolu_2", error: "ENOENT" } as HookInput;
    expect(toActivity(failed, mask, at)).toMatchObject({ kind: "tool", status: "error", outputHash: sha("ENOENT"), durationMs: null });
  });

  it("records the subagent of a tool call, the end of a turn and the subagent lifecycle", () => {
    const agent = { agent_id: "agent-1", agent_type: "Explore" };
    expect(toActivity(postToolUse(agent), mask, at)).toMatchObject({ agent: { id: "agent-1", type: "Explore" } });
    expect(toActivity({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, mask, at)).toEqual({ kind: "stop", agent: null, at });
    expect(toActivity({ ...base, hook_event_name: "SubagentStart", ...agent } as HookInput, mask, at)).toEqual({
      kind: "subagent-start",
      agent: { id: "agent-1", type: "Explore" },
      at,
    });
    const stop = { ...base, hook_event_name: "SubagentStop", stop_hook_active: false, agent_transcript_path: "/t2", ...agent } as HookInput;
    expect(toActivity(stop, mask, at)).toMatchObject({ kind: "subagent-stop" });
    for (const input of [toActivity(stop, mask, at)!, toActivity(postToolUse(agent), mask, at)!]) {
      expect(CreateActivity.safeParse(input).success).toBe(true);
    }
  });

  it("keeps no other event", () => {
    expect(toActivity({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {}, tool_use_id: "t" } as HookInput, mask, at)).toBeNull();
  });
});

describe("maskedHash", () => {
  it("hashes a string as it is, and other values as JSON", () => {
    expect(maskedHash("s3cret", mask)).toBe(sha("[redacted]"));
    expect(maskedHash(undefined, mask)).toBe(sha("null"));
  });
});

describe("activityLog", () => {
  const signal = new AbortController().signal;

  it("posts the activity in the order of the events, without holding the hook", async () => {
    const { fake, client } = fakeClient();
    const first = deferred();
    fake.runs.addActivity.mockImplementationOnce(async (runId, input) => {
      await first.promise;
      return { ...CreateActivity.parse(input), id: "a1", runId, createdAt: at };
    });
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });

    // The hook returns before the post ends.
    expect(await log.hooks.PostToolUse[0]!.hooks[0]!(postToolUse(), "toolu_1", { signal })).toEqual({});
    await log.hooks.Stop[0]!.hooks[0]!({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, undefined, { signal });
    await settled();
    expect(fake.runs.addActivity).toHaveBeenCalledTimes(1);

    first.resolve();
    await log.flush();
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.kind)).toEqual(["tool", "stop"]);
  });

  it("logs a failed post and posts the next activity", async () => {
    const { fake, client } = fakeClient();
    fake.runs.addActivity.mockRejectedValueOnce(new Error("down"));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    const hook = log.hooks.PostToolUse[0]!.hooks[0]!;

    await hook(postToolUse(), "toolu_1", { signal });
    await hook(postToolUse(), "toolu_2", { signal });
    await log.flush();
    expect(lines).toEqual(["activity run1: Error: down"]);
    expect(fake.runs.addActivity).toHaveBeenCalledTimes(2);
  });

  it("logs an input that it cannot read, and gives the agent no output", async () => {
    const { fake, client } = fakeClient();
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(await log.hooks.PostToolUse[0]!.hooks[0]!(postToolUse({ tool_response: cyclic }), "toolu_1", { signal })).toEqual({});
    await log.flush();
    expect(lines).toHaveLength(1);
    expect(fake.runs.addActivity).not.toHaveBeenCalled();
  });

  it("posts nothing for an event that it does not keep", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: vi.fn() });
    await log.hooks.PostToolUse[0]!.hooks[0]!({ ...base, hook_event_name: "Notification", message: "m" } as HookInput, undefined, { signal });
    await log.flush();
    expect(fake.runs.addActivity).not.toHaveBeenCalled();
  });
});
