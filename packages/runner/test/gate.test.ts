import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkToolUse, pushGate } from "../src/gate.ts";

const root = mkdtempSync(join(tmpdir(), "gate-"));
const worktree = join(root, "wt");
mkdirSync(join(worktree, "src"), { recursive: true });
mkdirSync(join(root, "outside"));
symlinkSync(join(root, "outside"), join(worktree, "escape"));

const bash = (command: string) => checkToolUse("Bash", { command }, { worktree });

describe("push gate: Bash", () => {
  it.each([
    "git status",
    "git commit -m 'fix the push gate'",
    'git commit -m "a; git push"',
    "git log --oneline origin/main..HEAD",
    "git -C sub status",
    "pnpm test && git add -A && git commit -m done",
    "echo push",
    "gh pr view 12",
    "gh pr list",
    "gh pr diff 12",
    "gh api repos/o/r/pulls",
    "gh api -X GET repos/o/r/pulls",
    "gh api --method=get repos/o/r",
    "bash -c 'pnpm test'",
  ])("allows %s", (command) => {
    expect(bash(command)).toEqual({ allow: true });
  });

  it.each([
    "git push",
    "git push origin HEAD",
    "git push --force",
    "git push -f origin main",
    "  git push",
    "git -C /other push",
    "git -c core.x=1 push",
    "git --git-dir=/x/.git push",
    "env FOO=1 git push",
    "FOO=1 git push",
    "/usr/bin/git push",
    "pnpm test && git push",
    "pnpm test || git push",
    "pnpm test; git push",
    "pnpm test | git push",
    "pnpm test\ngit push",
    "(cd x && git push)",
    "echo $(git push)",
    "echo `git push`",
    "bash -c 'git push'",
    "sh -lc \"git push\"",
    "eval git push",
    "timeout 30 git push",
    "nohup git push &",
    "gh pr create --draft",
    "gh pr merge 12 --squash",
    "gh pr close 12",
    "gh pr edit 12 --title x",
    "gh pr ready 12",
    "gh api -X POST repos/o/r/pulls",
    "gh api -XPATCH repos/o/r/pulls/1",
    "gh api --method DELETE repos/o/r/git/refs/heads/x",
    "gh api --method=PUT repos/o/r/pulls/1/merge",
    "gh api repos/o/r/issues -f title=x",
    "gh api graphql -F query=@q.graphql",
  ])("blocks %s", (command) => {
    const decision = bash(command);
    expect(decision.allow).toBe(false);
    expect(decision).toHaveProperty("reason", expect.stringMatching(/blocked/));
  });

  it("tells the agent to call open_pr in place of a push", () => {
    expect(bash("git push")).toMatchObject({ reason: expect.stringContaining("open_pr") });
  });
});

describe("push gate: Linear", () => {
  const linear = (name: string) => checkToolUse(`mcp__linear__${name}`, {}, { worktree });

  it.each(["get_issue", "list_issues", "list_comments", "get_project", "search_documentation", "extract_images"])(
    "allows %s",
    (name) => {
      expect(linear(name)).toEqual({ allow: true });
    },
  );

  it.each(["save_issue", "save_comment", "delete_comment", "create_attachment", "mark_notification", "update_issue"])(
    "blocks %s",
    (name) => {
      expect(linear(name)).toEqual({ allow: false, reason: expect.stringContaining("read-only") });
    },
  );
});

describe("push gate: files", () => {
  it.each([
    ["Edit", { file_path: join(worktree, "src/a.ts") }],
    ["Write", { file_path: "src/new/b.ts" }],
    ["Write", { file_path: join(worktree, "README.md") }],
    ["NotebookEdit", { notebook_path: join(worktree, "n.ipynb") }],
    ["Read", { file_path: "/etc/passwd" }],
  ])("allows %s %j", (tool, input) => {
    expect(checkToolUse(tool, input, { worktree })).toEqual({ allow: true });
  });

  it.each([
    ["Edit", { file_path: "/etc/hosts" }],
    ["Write", { file_path: join(root, "outside/x.ts") }],
    ["Write", { file_path: "../outside/x.ts" }],
    ["Write", { file_path: join(worktree, "src/../../x.ts") }],
    ["Write", { file_path: join(worktree, "escape/x.ts") }],
    ["Edit", { file_path: join(worktree, ".git") }],
    ["NotebookEdit", { notebook_path: "/tmp/n.ipynb" }],
    ["Write", {}],
  ])("blocks %s %j", (tool, input) => {
    expect(checkToolUse(tool, input, { worktree }).allow).toBe(false);
  });
});

describe("pushGate hook", () => {
  const hook = pushGate(worktree);
  const call = (tool_name: string, tool_input: unknown) =>
    (hook as HookCallback)(
      { hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t1" } as never,
      "t1",
      { signal: new AbortController().signal },
    );

  it("denies a blocked call with the reason", async () => {
    expect(await call("Bash", { command: "git push" })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("git push is blocked"),
      },
    });
  });

  it("makes no decision for an allowed call", async () => {
    expect(await call("Bash", { command: "git status" })).toEqual({});
  });
});
