import { createHash } from "node:crypto";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_NAME_MAX, ACTIVITY_SUMMARY_MAX, ApiRequestError, ApiTimeoutError, CreateActivity } from "@watchtower/contract";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import { activityLog, maskedHash, toActivity, toolSummary } from "../src/tool-activity.ts";
import { deferred, fakeClient, modelUsage, settled } from "./fakes.ts";
import { usageBody } from "../src/usage.ts";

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

  it("cuts a command at a heredoc marker outside quotes and arithmetic, not at a <<<", () => {
    const bash = (command: string) => toolSummary("Bash", { command }, mask);
    expect(bash('echo "a << b" && rm -rf x')).toBe('echo "a << b" && rm -rf x');
    expect(bash("echo 'a << b' && rm -rf x")).toBe("echo 'a << b' && rm -rf x");
    expect(bash("echo $((1 << 2)) && rm -rf x")).toBe("echo $((1 << 2)) && rm -rf x");
    expect(bash("(( x << 2 )) && rm -rf x")).toBe("(( x << 2 )) && rm -rf x");
    expect(bash("echo $[1 << 2] && rm -rf x")).toBe("echo $[1 << 2] && rm -rf x");
    expect(bash("echo $[a[1] << 2] && rm -rf x")).toBe("echo $[a[1] << 2] && rm -rf x");
    expect(bash("(( x )) && cat <<EOF\nKEY=v")).toBe("(( x )) && cat");
    expect(bash("cat <<< word && rm -rf x")).toBe("cat <<< word && rm -rf x");
    expect(bash("cat <<EOF > f\nKEY=v\nEOF")).toBe("cat");
    expect(bash("cat <<-'EOF' > f\nKEY=v\nEOF")).toBe("cat");
    expect(bash('cat << "EOF" > f\nKEY=v\nEOF')).toBe("cat");
  });

  it("does not cut at a << in $'…', where a backslash escapes a quote", () => {
    expect(toolSummary("Bash", { command: "echo $'it\\'s << b' && rm -rf x" }, mask)).toBe("echo $'it\\'s << b' && rm -rf x");
    expect(toolSummary("Bash", { command: "echo $'a\\'b' <<EOF\nKEY=v" }, mask)).toBe("echo $'a\\'b'");
  });

  it("reads a quote after $$ as a single quote, not as $'…'", () => {
    // $$ is the process ID. In the single quote, the backslash does not escape, so the << is in the next quote.
    expect(toolSummary("Bash", { command: "echo $$'\\'' <<x' && rm -rf y" }, mask)).toBe("echo $$'\\'' <<x' && rm -rf y");
  });

  it("does not cut at a << in ${…}", () => {
    expect(toolSummary("Bash", { command: "echo ${a/<<b/c} && rm -rf x" }, mask)).toBe("echo ${a/<<b/c} && rm -rf x");
    expect(toolSummary("Bash", { command: "echo ${a:-${b}} <<EOF\nKEY=v" }, mask)).toBe("echo ${a:-${b}}");
  });

  it("cuts a command after its leading whitespace", () => {
    expect(toolSummary("Bash", { command: "\ncat f" }, mask)).toBe("cat f");
    expect(toolSummary("Bash", { command: "  \n cat <<EOF\nKEY=v" }, mask)).toBe("cat");
  });

  it("skips the character after a backslash outside single quotes", () => {
    // The escaped quote does not open a quote, so the marker after it is outside quotes.
    expect(toolSummary("Bash", { command: "echo \\' <<EOF\nKEY=v" }, mask)).toBe("echo \\'");
    // The escaped quote does not close the quote, so the marker is still inside it.
    expect(toolSummary("Bash", { command: 'echo "a \\" << b" && rm -rf x' }, mask)).toBe('echo "a \\" << b" && rm -rf x');
  });

  describe("keeps a stack of contexts", () => {
    const bash = (command: string) => toolSummary("Bash", { command }, mask);

    it("does not close a double quote at a quote in a $(…) in it", () => {
      expect(bash('echo "$(echo "a << b")" && rm -rf x')).toBe('echo "$(echo "a << b")" && rm -rf x');
    });

    it("does not close a double quote at a quote in a backtick in it", () => {
      expect(bash('echo "`echo "a << b"`" && rm -rf x')).toBe('echo "`echo "a << b"`" && rm -rf x');
    });

    it("closes a backtick at the next backtick that is not escaped, also in a quote in it", () => {
      for (const command of [
        'echo `a "`b`" <<x "` && rm -rf y',
        'echo "`a "`b`" <<x "`" && rm -rf y',
        "echo `echo '`' <<x` && rm -rf y",
      ]) {
        expect(bash(command)).toBe(command);
      }
      expect(bash("echo `a \\` b` <<x\nKEY=v")).toBe("echo `a \\` b`");
    });

    it("escapes a backtick in a single quote in a backtick", () => {
      const command = "echo `echo '\\` <<x '` && rm -rf y";
      expect(bash(command)).toBe(command);
      expect(bash("echo `echo '\\'` <<x\nKEY=v")).toBe("echo `echo '\\'`");
    });

    it("goes back to the start of a $((…)) or ((…)) that a backtick closes before its ))", () => {
      for (const command of [
        "echo `$(( $'\\' $(cat <<x) ' ` && rm -rf y",
        "echo `(( $'\\' $(cat <<x) ' ` && rm -rf y",
      ]) {
        expect(bash(command)).toBe(command);
      }
      expect(bash("echo `$(( a ` <<x\nKEY=v")).toBe("echo `$(( a `");
    });

    it("does not cut at a heredoc marker in a $((…)) or ((…)) that is still open at a newline or at the end", () => {
      for (const command of ["echo $(( $'\\' $(cat <<x) ' ) ; rm -rf y", "(( $'\\' $(cat <<x) ' ) ; rm -rf y"]) {
        expect(bash(command)).toBe(command);
        expect(bash(`${command}\nKEY=v`)).toBe(command);
      }
    });

    it("cuts at a heredoc marker in a $(…) in a double quote", () => {
      expect(bash('echo "$(cat <<EOF\nKEY=v\nEOF\n)"')).toBe('echo "$(cat');
    });

    it("does not close a ${…} at a } in a quote in it", () => {
      expect(bash('echo ${a:-"}"} <<EOF\nKEY=v')).toBe('echo ${a:-"}"}');
    });

    it("does not cut at a << after a quote in arithmetic", () => {
      expect(bash('echo $(( "1" << 2 )) && rm -rf x')).toBe('echo $(( "1" << 2 )) && rm -rf x');
    });

    it("reads a (( that does not close as )) as two subshells", () => {
      expect(bash("((cd a) <<x\nKEY=v")).toBe("((cd a)");
    });

    it("reads many (( that are not arithmetic in linear time", () => {
      const command = `${"((a) ".repeat(16000)}&& rm`;
      const startedAt = performance.now();
      expect(bash(command)).toBe(command.slice(0, ACTIVITY_SUMMARY_MAX - 1) + "…");
      expect(performance.now() - startedAt).toBeLessThan(2000);
    });

    it("reads a long chain of nested $(( that are not arithmetic fast", () => {
      const command = `${"$(( ".repeat(12000)}a${" )".repeat(12000)}`;
      const startedAt = performance.now();
      expect(bash(command)).toBe(command.slice(0, ACTIVITY_SUMMARY_MAX - 1) + "…");
      expect(performance.now() - startedAt).toBeLessThan(100);
    });

    it("cuts at 8192 characters when no cut comes before them", () => {
      // The spaces become one space in the summary, so the text after the cut shows if the cut does not come.
      expect(bash(`echo${" ".repeat(8188)}a <<EOF\nKEY=v\nEOF`)).toBe("echo …");
      // A marker cuts only when the scan reads it: here << and its word end at the last character it reads.
      expect(bash(`echo${" ".repeat(8183)}a <<EOF\nKEY=v\nEOF`)).toBe("echo a");
      expect(bash(`echo${" ".repeat(8184)}a <<EOF\nKEY=v\nEOF`)).toBe("echo a <<…");
      expect(bash(`echo${" ".repeat(8187)}a`)).toBe("echo a");
      expect(bash(`echo${" ".repeat(8188)}a`)).toBe("echo …");
      expect(bash(`echo a <<EOF\n${"b".repeat(9000)}`)).toBe("echo a");
      // The cut drops half of a character at the cap.
      expect(bash(`echo${" ".repeat(8187)}\u{1F600}`)).toBe("echo …");
      // A cut that waits in a $((…)) that is still open at the cap does not apply: the cut comes at the cap.
      expect(bash(`echo $(( $(cat <<EOF${" ".repeat(8192)}x ) )) <<y\nKEY=v`)).toBe("echo $(( $(cat <<EOF …");
    });

    it("reads a ((…)) that is not arithmetic in a $((…)) that is", () => {
      expect(bash("echo $(( $( ((a) ) ) )) <<x\nKEY=v")).toBe("echo $(( $( ((a) ) ) ))");
      expect(bash("echo $(( $((a) ) )) && rm -rf x")).toBe("echo $(( $((a) ) )) && rm -rf x");
    });

    it("reads a subshell in a $(…) with plain parentheses counted", () => {
      expect(bash("echo $( (cd a) <<x\nKEY=v")).toBe("echo $( (cd a)");
    });

    it("reads a $(( that does not close as )) as a $( with a subshell", () => {
      expect(bash("echo $((cd a) <<x\nKEY=v")).toBe("echo $((cd a)");
    });
  });

  it("drops the credentials of a URL that does not parse before the cut at the query or the fragment", () => {
    for (const url of ["https://u:pa?ss@h/x", "https://u:pa#ss@h/x"]) {
      const summary = toolSummary("WebFetch", { url }, mask);
      expect(summary).toBe("https://h/x");
      expect(summary).not.toContain("pa");
    }
  });

  it("drops the credentials of a URL that does not parse after the whitespace, the controls and the slashes that the parser accepts", () => {
    for (const url of [" https://u:pa?ss@h/x", "\x01https://u:pa?ss@h/x", "ht\ttps://u:pa?ss@h/x", "https:/u:pa?ss@h/x", "https:\\/u:pa?ss@h/x"]) {
      const summary = toolSummary("WebFetch", { url }, mask);
      expect(summary).not.toContain("pa");
      expect(summary).toMatch(/h\/x$/);
    }
  });

  it("shows only the scheme of a data: URL", () => {
    expect(toolSummary("WebFetch", { url: "data:text/plain;base64,SGVsbG8=" }, mask)).toBe("data:");
    for (const url of [" data:text/plain,X", "\tdata:text/plain,X", "da\nta:text/plain,X"]) {
      expect(toolSummary("WebFetch", { url }, mask)).toBe("data:");
    }
  });

  it("drops the credentials, the query and the fragment of a URL", () => {
    expect(toolSummary("WebFetch", { url: "https://u:p@h/x?token=t#f", prompt: "p" }, mask)).toBe("https://h/x");
    expect(toolSummary("WebFetch", { url: "https://u:p@h/x?t=1#f" }, mask)).toBe("https://h/x");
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
    expect(toActivity({ ...base, hook_event_name: "StopFailure", error: "rate_limit" } as HookInput, mask, at)).toEqual({ kind: "stop", agent: null, at });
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

  it("records the StopFailure hook as a stop", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });
    await log.hooks.StopFailure[0]!.hooks[0]!({ ...base, hook_event_name: "StopFailure", error: "rate_limit" } as HookInput, undefined, { signal });
    await log.flush();
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a)).toEqual([{ kind: "stop", agent: null, at }]);
  });

  it("posts a stop, unless the last activity of the run is a stop of the agent", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });
    const stopHook = log.hooks.Stop[0]!.hooks[0]!;
    await log.hooks.PostToolUse[0]!.hooks[0]!(postToolUse(), "toolu_1", { signal });
    log.stop();
    await stopHook({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, undefined, { signal });
    log.stop();
    // The stop of a subagent is not the stop of the agent: a stop comes after it.
    await log.hooks.SubagentStop[0]!.hooks[0]!(
      { ...base, hook_event_name: "SubagentStop", stop_hook_active: false, agent_transcript_path: "/t2", agent_id: "agent-1", agent_type: "Explore" } as HookInput,
      undefined,
      { signal },
    );
    log.stop();
    await log.flush();
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => [a.kind, a.agent ?? null])).toEqual([
      ["tool", null],
      ["stop", null],
      ["stop", null],
      ["subagent-stop", { id: "agent-1", type: "Explore" }],
      ["stop", null],
    ]);
    expect(fake.runs.addActivity.mock.calls[1]![1]).toEqual({ kind: "stop", agent: null, at });
  });

  it("posts the stop of an aborted turn when a subagent acts after the stop of the agent", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });
    await log.hooks.Stop[0]!.hooks[0]!({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, undefined, { signal });
    await log.hooks.PostToolUse[0]!.hooks[0]!(postToolUse({ agent_id: "agent-1", agent_type: "Explore" }), "toolu_2", { signal });
    log.stop();
    await log.flush();
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => [a.kind, a.agent ?? null])).toEqual([
      ["stop", null],
      ["tool", { id: "agent-1", type: "Explore" }],
      ["stop", null],
    ]);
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

  it("tries a post again when the api does not answer, and keeps the row", async () => {
    const { fake, client } = fakeClient();
    fake.runs.addActivity.mockRejectedValueOnce(new TypeError("fetch failed"));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    vi.useFakeTimers();
    try {
      await log.hooks.PostToolUse[0]!.hooks[0]!(postToolUse(), "toolu_1", { signal });
      await vi.advanceTimersByTimeAsync(1_000);
      await log.flush();
    } finally {
      vi.useRealTimers();
    }
    expect(fake.runs.addActivity).toHaveBeenCalledTimes(2);
    expect(fake.runs.addActivity.mock.calls[1]![2]).toEqual({ timeoutMs: POST_TIMEOUT_MS });
    expect(lines).toEqual([]);
    expect(log.pending()).toBe(0);
  });

  it("keeps the posts in the order of the events across a retry", async () => {
    const { fake, client } = fakeClient();
    fake.runs.addActivity.mockRejectedValueOnce(new TypeError("fetch failed")).mockRejectedValueOnce(new ApiRequestError(503, null));
    const log = activityLog({ client, runId: "run1", mask, log: () => {} });
    const hook = log.hooks.PostToolUse[0]!.hooks[0]!;
    vi.useFakeTimers();
    try {
      await hook(postToolUse({ tool_use_id: "toolu_1" }), "toolu_1", { signal });
      await hook(postToolUse({ tool_use_id: "toolu_2" }), "toolu_2", { signal });
      await log.hooks.Stop[0]!.hooks[0]!({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, undefined, { signal });
      // The next posts wait while the first post waits for its next try.
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.toolUseId)).toEqual(["toolu_1", "toolu_1"]);
      await vi.advanceTimersByTimeAsync(1);
      await log.flush();
    } finally {
      vi.useRealTimers();
    }
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => [a.kind, a.toolUseId ?? null])).toEqual([
      ["tool", "toolu_1"],
      ["tool", "toolu_1"],
      ["tool", "toolu_1"],
      ["tool", "toolu_2"],
      ["stop", null],
    ]);
  });

  it("drops a post after the 3rd try with no answer, logs it, and posts the next activity", async () => {
    const { fake, client } = fakeClient();
    const down = new TypeError("fetch failed");
    fake.runs.addActivity.mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(new ApiTimeoutError(POST_TIMEOUT_MS));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    const hook = log.hooks.PostToolUse[0]!.hooks[0]!;
    vi.useFakeTimers();
    try {
      await hook(postToolUse({ tool_use_id: "toolu_1" }), "toolu_1", { signal });
      await hook(postToolUse({ tool_use_id: "toolu_2" }), "toolu_2", { signal });
      await vi.advanceTimersByTimeAsync(3_000);
      await log.flush();
    } finally {
      vi.useRealTimers();
    }
    expect(lines).toEqual(["activity run1: ApiTimeoutError: the API did not answer in 5 s"]);
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.toolUseId)).toEqual(["toolu_1", "toolu_1", "toolu_1", "toolu_2"]);
  });

  it("drops a post at once, with no retry, when the api answers with an error", async () => {
    const { fake, client } = fakeClient();
    fake.runs.addActivity.mockRejectedValueOnce(new ApiRequestError(400, null)).mockRejectedValueOnce(new ApiRequestError(500, null));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    const hook = log.hooks.PostToolUse[0]!.hooks[0]!;
    await hook(postToolUse({ tool_use_id: "toolu_1" }), "toolu_1", { signal });
    await hook(postToolUse({ tool_use_id: "toolu_2" }), "toolu_2", { signal });
    await hook(postToolUse({ tool_use_id: "toolu_3" }), "toolu_3", { signal });
    await log.flush();
    expect(lines).toHaveLength(2);
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.toolUseId)).toEqual(["toolu_1", "toolu_2", "toolu_3"]);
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

  it("keeps the subagent of a tool call that the gate denies", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });
    const deny = log.gate(async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }));
    const pre = {
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push origin main" },
      tool_use_id: "toolu_3",
      agent_id: "agent-1",
      agent_type: "Explore",
    } as HookInput;
    await deny(pre, "toolu_3", { signal });
    await log.flush();
    expect(fake.runs.addActivity.mock.calls).toEqual([
      ["run1", expect.objectContaining({ status: "denied", summary: "git push origin main", agent: { id: "agent-1", type: "Explore" } }), { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  it("posts nothing for an event that it does not keep", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: vi.fn() });
    await log.hooks.PostToolUse[0]!.hooks[0]!({ ...base, hook_event_name: "Notification", message: "m" } as HookInput, undefined, { signal });
    await log.flush();
    expect(fake.runs.addActivity).not.toHaveBeenCalled();
  });
});

describe("usageBody", () => {
  it("gives each model of modelUsage, with costUSD as costUsd and list for a model with no costBasis", () => {
    const { costBasis: _, ...noBasis } = modelUsage({ costUSD: 0.2 });
    expect(usageBody("turn", { "claude-opus-5-5": modelUsage(), "claude-haiku-5-5": noBasis }, "s1", at, "k1")).toEqual({
      key: "k1",
      sessionId: "s1",
      source: "turn",
      models: {
        "claude-opus-5-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400, costUsd: 0.05, costBasis: "list" },
        "claude-haiku-5-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400, costUsd: 0.2, costBasis: "list" },
      },
      at,
    });
    expect(usageBody("ops", { m: modelUsage({ costBasis: "managed" }) }, "s1", at, "k1")?.models.m?.costBasis).toBe("managed");
  });

  it("gives null for an empty or absent modelUsage", () => {
    expect(usageBody("turn", {}, "s1", at)).toBeNull();
    expect(usageBody("turn", undefined, "s1", at)).toBeNull();
  });
});

describe("activityLog usage", () => {
  const signal = new AbortController().signal;
  const usage = { "claude-opus-5-5": modelUsage() };

  it("posts the usage of each query with a new key, its session and the source, in the queue", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {}, now: () => new Date(at) });
    log.usage("turn", usage, "s1");
    log.usage("search", usage, "s2");
    await log.flush();
    const bodies = fake.runs.addUsage.mock.calls.map(([runId, body]) => ({ runId, ...body }));
    expect(bodies).toEqual([
      { runId: "run1", key: expect.any(String), sessionId: "s1", source: "turn", models: { "claude-opus-5-5": expect.objectContaining({ costUsd: 0.05 }) }, at },
      { runId: "run1", key: expect.any(String), sessionId: "s2", source: "search", models: { "claude-opus-5-5": expect.objectContaining({ costUsd: 0.05 }) }, at },
    ]);
    expect(bodies[0]!.key).not.toBe(bodies[1]!.key);
  });

  it("posts nothing for an empty modelUsage", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {} });
    log.usage("turn", {}, "s1");
    log.usage("ops", undefined, "s1");
    await log.flush();
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
    expect(log.pending()).toBe(0);
  });

  it("leaves out a model with zeroed usage, and posts nothing when no model is left", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {} });
    const zero = modelUsage({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
    log.usage("turn", { m: zero }, "s1");
    log.usage("turn", { m: zero, "claude-opus-5-5": modelUsage() }, "s1");
    await log.flush();
    expect(fake.runs.addUsage.mock.calls.map(([, body]) => Object.keys(body.models))).toEqual([["claude-opus-5-5"]]);
  });

  it("tries again with the same key when the api does not answer, then logs a line", async () => {
    const { fake, client } = fakeClient();
    const down = new TypeError("fetch failed");
    fake.runs.addUsage.mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(new ApiTimeoutError(POST_TIMEOUT_MS));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    vi.useFakeTimers();
    try {
      log.usage("turn", usage, "s1");
      await vi.advanceTimersByTimeAsync(3_000);
      await log.flush();
    } finally {
      vi.useRealTimers();
    }
    const keys = fake.runs.addUsage.mock.calls.map(([, body]) => body.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(fake.runs.addUsage.mock.calls[0]![2]).toEqual({ timeoutMs: POST_TIMEOUT_MS });
    expect(lines).toEqual(["usage run1: ApiTimeoutError: the API did not answer in 5 s"]);
  });

  it("logs a failed post, and the next post goes on", async () => {
    const { fake, client } = fakeClient();
    fake.runs.addUsage.mockRejectedValueOnce(new ApiRequestError(400, null));
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    log.usage("turn", usage, "s1");
    log.stop();
    await log.flush();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^usage run1: /);
    expect(fake.runs.addActivity).toHaveBeenCalledTimes(1);
  });

  it("logs a modelUsage that it cannot read, and posts nothing", async () => {
    const { fake, client } = fakeClient();
    const lines: string[] = [];
    const log = activityLog({ client, runId: "run1", mask, log: (l) => lines.push(l) });
    log.usage("turn", { m: null } as never, "s1");
    await log.flush();
    expect(lines).toHaveLength(1);
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("flush waits for the usage post", async () => {
    const { fake, client } = fakeClient();
    const gate = deferred();
    fake.runs.addUsage.mockImplementationOnce(async () => {
      await gate.promise;
      return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, queries: 1 };
    });
    const log = activityLog({ client, runId: "run1", mask, log: () => {} });
    log.usage("turn", usage, "s1");
    let flushed = false;
    void log.flush().then(() => (flushed = true));
    await settled();
    expect(flushed).toBe(false);
    expect(log.pending()).toBe(1);
    gate.resolve();
    await settled();
    expect(flushed).toBe(true);
    expect(log.pending()).toBe(0);
  });

  it("is not an activity: after a Stop hook and a usage, stop() posts no second stop", async () => {
    const { fake, client } = fakeClient();
    const log = activityLog({ client, runId: "run1", mask, log: () => {} });
    await log.hooks.Stop[0]!.hooks[0]!({ ...base, hook_event_name: "Stop", stop_hook_active: false } as HookInput, undefined, { signal });
    log.usage("turn", usage, "s1");
    log.stop();
    await log.flush();
    expect(fake.runs.addActivity.mock.calls.map(([, a]) => a.kind)).toEqual(["stop"]);
    expect(fake.runs.addUsage).toHaveBeenCalledTimes(1);
  });
});
