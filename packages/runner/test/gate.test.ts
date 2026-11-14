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
    "gh api -i repos/o/r/pulls",
    "gh api -H 'Accept: x' -q .title repos/o/r/pulls/1",
    "gh api -iXGET repos/o/r/pulls",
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
    "gh api -iXPOST repos/o/r/issues/1/comments",
    "gh api -iX POST repos/o/r/issues/1/comments",
    "gh api -X=POST repos/o/r/issues/1/comments",
    "gh api repos/o/r/issues/1/comments -fbody=x",
    "gh api repos/o/r/issues/1/comments -if body=x",
    "gh api graphql -Fquery=@q.graphql",
    "gh api repos/o/r/pulls/1 --input=b.json",
    "gh api -X GET -X POST repos/o/r/issues/1/comments",
    "gh api --method GET --method=PATCH repos/o/r/pulls/1",
    "gh api -XGET -iXPOST repos/o/r/issues/1/comments",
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

describe("push gate: Linear in a dev run", () => {
  it.each(["save_document", "create_attachment_from_upload", "prepare_attachment_upload"])(
    "denies %s and names save_issue_document and upload_proof",
    (name) => {
      const decision = checkToolUse(`mcp__linear__${name}`, {}, { worktree, documents: true });
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("save_issue_document") });
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("upload_proof") });
    },
  );

  it("does not name save_issue_document in a run without it", () => {
    const decision = checkToolUse("mcp__linear__save_document", {}, { worktree });
    expect(decision).toEqual({ allow: false, reason: expect.not.stringContaining("save_issue_document") });
  });

  it("gives the hook of a dev run the same reason", async () => {
    const hook = pushGate(worktree, { documents: true }) as HookCallback;
    const out = await hook(
      { hook_event_name: "PreToolUse", tool_name: "mcp__linear__save_document", tool_input: {}, tool_use_id: "t1" } as never,
      "t1",
      { signal: new AbortController().signal },
    );
    expect(out).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: expect.stringContaining("save_issue_document") } });
  });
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

describe("push gate: handoff run", () => {
  const ctx = { worktree, handoff: { pr: 12 } };
  const bash = (command: string) => checkToolUse("Bash", { command }, ctx);

  it.each([
    ["git push", "push_branch"],
    ["git push --force origin HEAD", "push_branch"],
    ["bash -c 'git push'", "push_branch"],
    ["gh pr ready 12", "update_pr with ready: true"],
    ["gh pr edit 12 --body x", "update_pr with the body"],
    ["gh api -X PATCH repos/o/r/pulls/12 -F body=@b.md", "update_pr"],
  ])("denies %s and names %s", (command, tool) => {
    expect(bash(command)).toEqual({ allow: false, reason: expect.stringContaining(tool) });
  });

  it.each(["gh pr merge 12", "gh pr close 12", "gh pr create --draft"])("denies %s: nothing merges, closes or opens", (command) => {
    expect(bash(command)).toEqual({ allow: false, reason: expect.stringContaining("open PR #12") });
  });

  it.each(["git commit -m fix", "gh pr view 12", "gh api repos/o/r/pulls/12"])("allows %s", (command) => {
    expect(bash(command)).toEqual({ allow: true });
  });

  // A handoff run has GH_TOKEN (ADR 0012). gh is deny by default: only reads pass the gate.
  it.each([
    "gh pr update-branch 1",
    "gh pr comment 1 -b hi",
    "gh pr review 1 --comment -b hi",
    "gh issue create -t x -b y",
    "gh release create v1",
    "gh workflow run ci.yml",
    "gh repo edit --visibility public",
    "gh -R o/r pr comment 1 -b hi",
    "gh --repo o/r pr review 1 --approve",
    "gh pr --repo=o/r comment 1 -b hi",
    "env GH_TOKEN=x gh pr comment 1 -b hi",
  ])("denies the gh write %s in a handoff run", (command) => {
    const decision = checkToolUse("Bash", { command }, { worktree, handoff: { pr: 1 } });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("push_branch") });
  });

  it.each([
    "gh pr view 1 --json body",
    "gh pr diff 1",
    "gh pr checks 1",
    "gh api repos/o/r/pulls/1",
    "gh run list",
    "gh auth status",
    "gh repo view",
    "gh -R o/r pr view 1",
  ])("allows the gh read %s in a handoff run", (command) => {
    expect(checkToolUse("Bash", { command }, { worktree, handoff: { pr: 1 } })).toEqual({ allow: true });
  });

  it.each(["save_document", "create_attachment_from_upload", "prepare_attachment_upload", "save_comment"])(
    "denies the Linear write %s and names the runner tools",
    (name) => {
      const decision = checkToolUse(`mcp__linear__${name}`, {}, ctx);
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("upload_proof") });
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("save_issue_document") });
    },
  );

  it("denies the same calls for a subagent", () => {
    expect(checkToolUse("Bash", { command: "git push" }, { ...ctx, subagent: true })).toEqual({
      allow: false,
      reason: expect.stringContaining("push_branch"),
    });
  });
});

describe("push gate: merge run", () => {
  const ctx = { worktree, handoff: { pr: 12, merge: true } };
  const bash = (command: string) => checkToolUse("Bash", { command }, ctx);

  it.each(["git push", "gh pr ready 12", "gh pr edit 12 --body x"])("denies %s and names push_branch", (command) => {
    expect(bash(command)).toEqual({ allow: false, reason: expect.stringContaining("push_branch") });
  });

  it.each(["gh pr ready 12", "gh pr edit 12 --body x", "gh api -X PATCH repos/o/r/pulls/12 -F body=@b.md"])(
    "denies %s with no name of the tools that a merge run does not have",
    (command) => {
      expect(bash(command)).toEqual({ allow: false, reason: expect.not.stringContaining("update_pr") });
    },
  );

  it.each(["gh pr merge 12", "gh pr close 12", "gh pr create --draft"])("denies %s: nothing merges, closes or opens", (command) => {
    expect(bash(command)).toEqual({ allow: false, reason: expect.stringContaining("open PR #12") });
  });

  it.each(["git fetch origin", "git merge origin/main", "git commit -m merge", "gh pr view 12"])("allows %s", (command) => {
    expect(bash(command)).toEqual({ allow: true });
  });

  it("denies a Linear write with no name of the proof tools", () => {
    const decision = checkToolUse("mcp__linear__save_comment", {}, ctx);
    expect(decision).toEqual({ allow: false, reason: expect.not.stringContaining("upload_proof") });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("read-only") });
  });
});

describe("push gate: answer run", () => {
  const ctx = { worktree, handoff: { pr: 12, answer: true } };
  const bash = (command: string) => checkToolUse("Bash", { command }, ctx);
  const sendsFromWatch = expect.stringContaining("The user sends the replies from the watch.");

  // An answer run pushes and posts nothing: the user sends its replies from the watch (ADR 0025).
  it.each([
    "git push",
    "git push --force origin HEAD",
    "bash -c 'git push'",
    "gh pr comment 12 -b done",
    "gh pr review 12 --comment -b done",
    "gh -R o/r pr review 12 --approve",
    "gh api -X POST repos/o/r/pulls/12/comments/1/replies -f body=done",
    "gh api repos/o/r/pulls/12/comments/1/replies -f body=done",
    "gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"PRRT_1\"}) { thread { id } } }'",
    "gh pr ready 12",
    "gh pr edit 12 --body x",
    "gh pr merge 12",
  ])("denies %s, and says that the user sends the replies from the watch", (command) => {
    const decision = bash(command);
    expect(decision).toEqual({ allow: false, reason: sendsFromWatch });
    expect(decision).toEqual({ allow: false, reason: expect.not.stringMatching(/push_branch|update_pr|open_pr/) });
  });

  it("denies the same calls for a subagent, and tells it to put its draft replies in its report", () => {
    for (const command of ["git push", "gh pr comment 12 -b done"]) {
      const decision = checkToolUse("Bash", { command }, { ...ctx, subagent: true });
      expect(decision).toEqual({ allow: false, reason: sendsFromWatch });
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("in your report") });
      expect(decision).toEqual({ allow: false, reason: expect.not.stringContaining("call save_replies") });
    }
  });

  it("denies a GraphQL query, which gh api sends as a POST, and names scripts/open-threads", () => {
    const decision = bash("gh api graphql -f query='query { repository(owner: \"o\", name: \"r\") { id } }'");
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("scripts/open-threads") });
    expect(decision).toEqual({ allow: false, reason: sendsFromWatch });
    const mutation = bash("gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"PRRT_1\"}) { thread { id } } }'");
    expect(mutation).toEqual({ allow: false, reason: expect.not.stringContaining("scripts/open-threads") });
  });

  it("names open-threads with its full path in the plugin directory of the turn", () => {
    const command = "gh api graphql -f query='query { repository(owner: \"o\", name: \"r\") { id } }'";
    const decision = checkToolUse("Bash", { command }, { ...ctx, bundle: "/b/run1-t1" });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("Read the threads with /b/run1-t1/scripts/open-threads,") });
  });

  it("gives the plugin directory of pushGate to the deny reason", async () => {
    const hook = pushGate(worktree, { handoff: { pr: 12, answer: true }, bundle: "/b/run1-t1" }) as HookCallback;
    const command = "gh api graphql -f query='query { viewer { login } }'";
    const out = await hook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t1" } as never,
      "t1",
      { signal: new AbortController().signal },
    );
    expect(out).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: expect.stringContaining("/b/run1-t1/scripts/open-threads") } });
  });

  it.each(["git fetch origin", "git commit -m fix", "gh pr view 12", "gh pr diff 12", "gh api repos/o/r/pulls/12/comments", "scripts/open-threads 12"])(
    "allows %s",
    (command) => {
      expect(bash(command)).toEqual({ allow: true });
    },
  );

  it("denies a Linear write with no name of the proof tools", () => {
    const decision = checkToolUse("mcp__linear__save_comment", {}, ctx);
    expect(decision).toEqual({ allow: false, reason: expect.not.stringContaining("upload_proof") });
  });

  it.each(["save_replies", "ask_question"])("denies %s to a subagent", (name) => {
    const decision = checkToolUse(`mcp__watchtower__${name}`, {}, { ...ctx, subagent: true });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("only the main agent") });
  });

  it("tells a subagent to put its draft replies in its report", () => {
    const decision = checkToolUse("mcp__watchtower__save_replies", {}, { ...ctx, subagent: true });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("draft replies in your report") });
  });

  it.each(["save_replies", "ask_question", "record_extraction"])("allows %s to the main agent", (name) => {
    expect(checkToolUse(`mcp__watchtower__${name}`, {}, ctx)).toEqual({ allow: true });
  });
});

describe("push gate: subagents", () => {
  // Only the main agent records the outcome of a handoff run (ADR 0031): a subagent puts its counts in its report.
  it("denies record_handoff_outcome to a subagent, and allows it to the main agent", () => {
    const handoff = { worktree, handoff: { pr: 12 } };
    const decision = checkToolUse("mcp__watchtower__record_handoff_outcome", {}, { ...handoff, subagent: true });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("only the main agent records the outcome") });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("Put your counts in your report") });
    expect(checkToolUse("mcp__watchtower__record_handoff_outcome", {}, handoff)).toEqual({ allow: true });
  });

  it.each(["ask_question", "hand_back"])("denies %s to a subagent and tells it to stop with QUESTIONS", (name) => {
    const decision = checkToolUse(`mcp__watchtower__${name}`, {}, { worktree, handoff: { pr: 12 }, subagent: true });
    expect(decision).toEqual({ allow: false, reason: expect.stringContaining("QUESTIONS — PR #12 <step>") });
  });

  it.each(["ask_question", "hand_back", "record_decision", "push_branch"])("allows %s to the main agent", (name) => {
    expect(checkToolUse(`mcp__watchtower__${name}`, {}, { worktree, handoff: { pr: 12 } })).toEqual({ allow: true });
  });

  it("allows record_decision and push_branch to a subagent", () => {
    for (const name of ["record_decision", "push_branch", "record_extraction"]) {
      expect(checkToolUse(`mcp__watchtower__${name}`, {}, { worktree, subagent: true })).toEqual({ allow: true });
    }
  });

  it("reads agent_id from the hook input", async () => {
    const hook = pushGate(worktree, { handoff: { pr: 12 } }) as HookCallback;
    const call = (agent_id?: string) =>
      hook(
        { hook_event_name: "PreToolUse", tool_name: "mcp__watchtower__ask_question", tool_input: {}, agent_id } as never,
        "t1",
        { signal: new AbortController().signal },
      );
    expect(await call("agent-1")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call()).toEqual({});
  });
});

describe("push gate: the web tools", () => {
  it.each([
    [{}],
    [{ handoff: { pr: 9 } }],
    [{ handoff: { pr: 9, merge: true } }],
    [{ handoff: { pr: 9, answer: true } }],
    [{ subagent: true }],
  ])("denies WebSearch and WebFetch in each run of the gate, and names search_web (%o)", (ctx) => {
    for (const name of ["WebSearch", "WebFetch"]) {
      const decision = checkToolUse(name, { query: "x", url: "https://example.com" }, { worktree, ...ctx });
      expect(decision).toEqual({ allow: false, reason: expect.stringContaining("only through search_web") });
    }
  });
});
