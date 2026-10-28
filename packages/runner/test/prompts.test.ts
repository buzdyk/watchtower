import { describe, expect, it } from "vitest";
import { handoffPrompt, issuePrompt, mergePrompt, prNumber, systemAppend, watchScopingPrompt } from "../src/prompts.ts";
import { issue } from "./fakes.ts";

describe("record_extraction in the prompts", () => {
  it("tells each run to call record_extraction for work that has no ticket", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^When you find work that has no ticket, call record_extraction for each piece\./m);
    }
  });

  it("tells the implementation to record work outside the spec, not to build it", () => {
    expect(issuePrompt("implementation", issue())).toMatch(
      /^4\. Make the change\. Add tests for it\. Do not build work outside the spec: call record_extraction for each piece of it\.$/m,
    );
  });

  it("tells the implementation to install missing dependencies with make install, not pnpm install", () => {
    const prompt = issuePrompt("implementation", issue());
    expect(prompt).toMatch(/^3\. .*If they are missing, run `make install` in the worktree root\.$/m);
    expect(prompt).not.toContain("pnpm install");
  });

  it("tells each run to file the issue of a skill as an extraction, not in Linear", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^When a skill says "file an issue", call record_extraction\. Do not create a Linear issue\.$/m);
    }
  });

  it("tells each run to write the work in its reply when record_extraction fails", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^If record_extraction fails, write the work in your reply\.$/m);
    }
  });

  it("tells the implementation to record each finding that it leaves open, not only in the PR body", () => {
    const prompt = issuePrompt("implementation", issue());
    expect(prompt).toMatch(
      /^7\. Call open_pr .*\n {3}A finding of a grill or a review that you do not fix is an extraction: call record_extraction for it\. Do not put it only in the PR body\.$/m,
    );
  });

  it("tells a scoping run without an issue to record each piece of unfiled work", () => {
    expect(watchScopingPrompt("Look into the logs.")).toMatch(
      /^3\. Call record_extraction for each piece of unfiled work that you find/m,
    );
  });
});

// WT-444: a run in a watch without an issue has ask_question and record_decision too.
describe("decisions in the prompts", () => {
  const decide = (append: string) => append.split("\n").filter((line) => /ask_question|record_decision/.test(line));

  it("gives a run in a watch without an issue the same decide lines as a run on an issue", () => {
    expect(decide(systemAppend(true, true))).toHaveLength(3);
    expect(decide(systemAppend(true, false))).toEqual(decide(systemAppend(true, true)));
    expect(decide(systemAppend(false, false))).toEqual(decide(systemAppend(false, true)));
  });

  it("does not tell a run in a watch without an issue to write the decisions in its reply", () => {
    for (const append of [systemAppend(true, false), systemAppend(false, false)]) {
      expect(append).not.toContain("This watch has no Linear issue");
      expect(append).not.toContain("in your reply, with options");
    }
  });
});

describe("suggest_issues in the prompts", () => {
  it("tells only a run in a watch without an issue to send the issues with suggest_issues, and not in prose", () => {
    const line =
      /^When the user asks which issues to pick up, read Linear, then call suggest_issues with the issues that fit\. Do not also list the same issues in prose\.$/m;
    expect(systemAppend(true, false)).toMatch(line);
    expect(systemAppend(true, true)).not.toContain("suggest_issues");
  });

  // The agent reads Linear for the list. A run without the Linear tools has no suggest_issues.
  it("does not tell a run without the Linear tools about suggest_issues", () => {
    expect(systemAppend(false, false)).not.toContain("suggest_issues");
    expect(systemAppend(false, true)).not.toContain("suggest_issues");
  });

  it("tells the agent to list the issues in its reply when suggest_issues fails", () => {
    expect(systemAppend(true, false)).toMatch(/^If suggest_issues fails, list the issues in your reply\.$/m);
  });
});

describe("handoff prompts", () => {
  it("start the run with /handoff-pr and the PR number", () => {
    expect(handoffPrompt(prNumber("https://github.com/buzdyk/watchtower/pull/42"))).toBe("/handoff-pr 42");
    expect(() => prNumber("https://github.com/buzdyk/watchtower")).toThrow("is not the URL of a GitHub PR");
  });

  it("add the handoff lines only to a handoff run", () => {
    expect(systemAppend(true, true, { pr: 42 })).toContain("push_branch, update_pr, upload_proof and save_proof_document");
    expect(systemAppend(true, true, { pr: 42 })).toContain("QUESTIONS — PR #42 <step>");
    expect(systemAppend(true, true, { pr: 42 })).toContain(
      "After the answer, start a new subagent for that step. Give it the report of the earlier subagent and the answers.",
    );
    expect(systemAppend(true, true, { pr: 42 })).toContain("Call ask_question only when no subagent still runs.");
    expect(systemAppend(true, true, { pr: 42 })).not.toContain("send the answers back");
    expect(systemAppend(true, true)).not.toContain("push_branch");
  });
});

describe("merge prompts", () => {
  it("merge origin/<base> into the branch of the PR, and push it with push_branch", () => {
    const prompt = mergePrompt(42, "main");
    expect(prompt).toContain("Merge origin/main into the branch of PR #42.");
    expect(prompt).toContain("`git merge origin/main`");
    expect(prompt).toContain("When it is already up to date, say so and stop. Do not push.");
    expect(prompt).toContain("call push_branch");
  });

  it("add the merge lines, not the handoff lines, to a merge run", () => {
    const append = systemAppend(true, true, { pr: 42, merge: true });
    expect(append).toContain("This is a merge run on PR #42.");
    expect(append).toContain("do not rebase");
    expect(append).not.toContain("handoff run");
    expect(append).not.toContain("update_pr");
  });
});
