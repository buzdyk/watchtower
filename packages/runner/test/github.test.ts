import { describe, expect, it, vi } from "vitest";
import { createGitHub } from "../src/github.ts";
import type { ExecFn } from "../src/worktree.ts";

const env = { GH_TOKEN: "gh-secret", PATH: "/bin" };
const pr = { cwd: "/wt", branch: "greg/wt-12", base: "main", title: "Store the runs", body: "Body" };

function setup(view: { stdout: string } | Error) {
  const exec = vi.fn<ExecFn>(async (file, args) => {
    if (file === "gh" && (args[1] === "view" || args[1] === "list")) {
      if (view instanceof Error) throw view;
      return { stdout: view.stdout, stderr: "" };
    }
    if (file === "gh") return { stdout: "Creating...\nhttps://github.com/o/r/pull/9\n", stderr: "" };
    if (args[0] === "status") return { stdout: " M src/a.ts\n?? b.ts\n", stderr: "" };
    if (args[0] === "rev-list") return { stdout: "3\n", stderr: "" };
    return { stdout: "", stderr: "" };
  });
  return { exec, github: createGitHub({ env, exec }) };
}

describe("createGitHub", () => {
  it("pushes the branch with git and the runner env, with no password prompt and a timeout", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.push({ cwd: "/wt", branch: "greg/wt-12" });
    expect(exec).toHaveBeenCalledWith("git", ["push", "-u", "origin", "greg/wt-12"], {
      cwd: "/wt",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 120_000,
    });
  });

  it("says that a push timed out when it hits the timeout: a push waits in the queue of the fetches", async () => {
    const { exec, github } = setup(new Error("none"));
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed: git push"), { stderr: "", killed: true, signal: "SIGTERM" }));
    await expect(github.pushHead({ cwd: "/wt", branch: "greg/wt-12" })).rejects.toThrow("git push timed out after 120 s");
  });

  it("fetches origin with git and the runner env, with no password prompt and a timeout", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.fetch({ cwd: "/wt" });
    expect(exec).toHaveBeenCalledWith("git", ["fetch", "--quiet", "origin"], {
      cwd: "/wt",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 60_000,
    });
  });

  it("lists the branches of origin with git ls-remote, with no password prompt and a timeout", async () => {
    const { exec, github } = setup(new Error("none"));
    exec.mockResolvedValueOnce({ stdout: `${"a".repeat(40)}\trefs/heads/main\n${"b".repeat(40)}\trefs/heads/greg/wt-7\n`, stderr: "" });
    expect(await github.remoteBranches({ cwd: "/repo" })).toEqual(["main", "greg/wt-7"]);
    expect(exec).toHaveBeenCalledWith("git", ["ls-remote", "--heads", "origin"], {
      cwd: "/repo",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 60_000,
    });
  });

  it("says that a fetch timed out when it hits the timeout", async () => {
    const { exec, github } = setup(new Error("none"));
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed: git fetch --quiet origin"), {
      stderr: "",
      killed: true,
      signal: "SIGTERM",
    }));
    await expect(github.fetch({ cwd: "/wt" })).rejects.toThrow("git fetch timed out after 60 s");
  });

  it("opens a draft PR when the branch has none", async () => {
    const { exec, github } = setup(new Error("no pull requests found"));
    expect(await github.openDraftPr(pr)).toEqual({ url: "https://github.com/o/r/pull/9", createdAt: null });
    expect(exec).toHaveBeenLastCalledWith(
      "gh",
      ["pr", "create", "--draft", "--base", "main", "--head", "greg/wt-12", "--title", "Store the runs", "--body", "Body"],
      { cwd: "/wt", env },
    );
  });

  it("returns the open PR of the branch, with the time that it opened", async () => {
    const { exec, github } = setup({
      stdout: '{"url":"https://github.com/o/r/pull/4","state":"OPEN","createdAt":"2026-10-01T07:15:00Z"}',
    });
    expect(await github.openDraftPr(pr)).toEqual({ url: "https://github.com/o/r/pull/4", createdAt: "2026-10-01T07:15:00.000Z" });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("throws for the open PR of the branch when gh gives no time that it opened", async () => {
    const { github } = setup({ stdout: '{"url":"https://github.com/o/r/pull/4","state":"OPEN"}' });
    await expect(github.openDraftPr(pr)).rejects.toThrow("gh pr view gave the open time undefined for https://github.com/o/r/pull/4");
  });

  it("opens a new PR when the PR of the branch is closed", async () => {
    const { github } = setup({ stdout: '{"url":"https://github.com/o/r/pull/4","state":"CLOSED"}' });
    expect(await github.openDraftPr(pr)).toEqual({ url: "https://github.com/o/r/pull/9", createdAt: null });
  });

  it("reads the uncommitted files and the commits ahead of the base", async () => {
    const { exec, github } = setup(new Error("none"));
    expect(await github.uncommitted({ cwd: "/wt" })).toEqual([" M src/a.ts", "?? b.ts"]);
    expect(await github.ahead({ cwd: "/wt", base: "main" })).toBe(3);
    expect(exec).toHaveBeenCalledWith("git", ["rev-list", "--count", "origin/main..HEAD"], { cwd: "/wt", env });
  });

  it("reads the commit of a ref, and null when git has no such ref", async () => {
    const sha = "a".repeat(40);
    const { exec, github } = setup(new Error("none"));
    exec.mockResolvedValueOnce({ stdout: `${sha}\n`, stderr: "" });
    expect(await github.head({ cwd: "/repo", ref: "origin/main" })).toBe(sha);
    expect(exec).toHaveBeenCalledWith("git", ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"], { cwd: "/repo", env });
    // --quiet: exit code 1 and no stderr for a ref that does not exist.
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 1, stderr: "" }));
    expect(await github.head({ cwd: "/repo", ref: "origin/gone" })).toBeNull();
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 128, stderr: "fatal: not a git repository\n" }));
    await expect(github.head({ cwd: "/repo", ref: "origin/main" })).rejects.toThrow("git rev-parse failed: fatal: not a git repository");
  });

  it("counts the commits of origin/<base> that origin/<branch> does not have", async () => {
    const { exec, github } = setup(new Error("none"));
    expect(await github.behind({ cwd: "/repo", branch: "greg/wt-12", base: "main" })).toBe(3);
    expect(exec).toHaveBeenCalledWith("git", ["rev-list", "--count", "origin/greg/wt-12..origin/main"], { cwd: "/repo", env });
  });

  it("fast-forwards HEAD to origin/<branch> only when HEAD is behind it and has no commit of its own", async () => {
    const input = { cwd: "/wt", branch: "greg/wt-12" };
    const counts = ["HEAD...origin/greg/wt-12"];
    for (const [stdout, merges] of [["0\t2\n", true], ["3\t0\n", false], ["0\t0\n", false], ["1\t2\n", false]] as const) {
      const { exec, github } = setup(new Error("none"));
      exec.mockResolvedValueOnce({ stdout, stderr: "" });
      const [ahead, behind] = stdout.trim().split("\t").map(Number);
      expect(await github.fastForward(input)).toEqual({ ahead, behind });
      expect(exec).toHaveBeenCalledWith("git", ["rev-list", "--left-right", "--count", ...counts], { cwd: "/wt", env });
      const merge = exec.mock.calls.filter(([, args]) => args[0] === "merge");
      expect(merge).toEqual(merges ? [["git", ["merge", "--ff-only", "--quiet", "origin/greg/wt-12"], { cwd: "/wt", env }]] : []);
    }
  });

  it("reads a merge of origin/<base> into origin/<branch> with git merge-tree: conflicts, none, or an error", async () => {
    const input = { cwd: "/repo", branch: "greg/wt-12", base: "main" };
    const { exec, github } = setup(new Error("none"));
    expect(await github.conflicts(input)).toBe(false);
    expect(exec).toHaveBeenCalledWith("git", ["merge-tree", "--write-tree", "--quiet", "origin/main", "origin/greg/wt-12"], { cwd: "/repo", env });
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 1, stderr: "" }));
    expect(await github.conflicts(input)).toBe(true);
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 1, stderr: "merge-tree: origin/gone - not something we can merge\n" }));
    await expect(github.conflicts(input)).rejects.toThrow("git merge-tree failed: merge-tree: origin/gone - not something we can merge");
  });

  it("finds the open PR of the branch with its base, and null for a closed PR or none", async () => {
    const open = setup({
      stdout: '{"url":"https://github.com/o/r/pull/4","state":"OPEN","baseRefName":"greg/wt-11","createdAt":"2026-10-20T08:30:00Z"}',
    });
    expect(await open.github.findOpenPr(pr)).toEqual({
      url: "https://github.com/o/r/pull/4",
      base: "greg/wt-11",
      createdAt: "2026-10-20T08:30:00.000Z",
    });
    expect(open.exec).toHaveBeenCalledWith("gh", ["pr", "view", "greg/wt-12", "--json", "url,state,baseRefName,createdAt"], { cwd: "/wt", env });
    expect(await setup({ stdout: '{"url":"https://github.com/o/r/pull/4","state":"MERGED"}' }).github.findOpenPr(pr)).toBeNull();
    expect(await setup(new Error("no pull requests found")).github.findOpenPr(pr)).toBeNull();
  });

  it("throws for an open PR with no open time that Date.parse can read", async () => {
    const stdout = (createdAt: string) => `{"url":"https://github.com/o/r/pull/4","state":"OPEN","baseRefName":"main"${createdAt}}`;
    await expect(setup({ stdout: stdout("") }).github.findOpenPr(pr)).rejects.toThrow(
      "gh pr view gave the open time undefined for https://github.com/o/r/pull/4",
    );
    await expect(setup({ stdout: stdout(',"createdAt":"soon"') }).github.findOpenPr(pr)).rejects.toThrow('gave the open time "soon"');
  });

  it("reads only the not-found error of gh as no PR, and throws the other errors with the stderr of gh", async () => {
    const failed = (stderr: string) => Object.assign(new Error("Command failed: gh pr view"), { stderr });
    expect(await setup(failed('no pull requests found for branch "greg/wt-12"\n')).github.findOpenPr(pr)).toBeNull();
    await expect(setup(failed("HTTP 401: Bad credentials (https://api.github.com/graphql)\n")).github.findOpenPr(pr)).rejects.toThrow(
      "gh pr view failed: HTTP 401: Bad credentials",
    );
    await expect(setup(failed("HTTP 401: Bad credentials\n")).github.openDraftPr(pr)).rejects.toThrow("HTTP 401");
  });

  it("pushes HEAD to the branch with no force, with no password prompt and a timeout", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.pushHead({ cwd: "/wt", branch: "greg/wt-12" });
    expect(exec).toHaveBeenCalledWith("git", ["push", "origin", "HEAD:refs/heads/greg/wt-12"], {
      cwd: "/wt",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 120_000,
    });
  });

  it("pushes the given sha to the branch, not HEAD", async () => {
    const { exec, github } = setup(new Error("none"));
    const sha = "b".repeat(40);
    await github.pushHead({ cwd: "/wt", branch: "greg/wt-12", sha });
    expect(exec).toHaveBeenCalledWith("git", ["push", "origin", `${sha}:refs/heads/greg/wt-12`], {
      cwd: "/wt",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 120_000,
    });
  });

  it("sets the body of the PR and marks it ready with gh", async () => {
    const { exec, github } = setup(new Error("none"));
    const url = "https://github.com/o/r/pull/4";
    await github.setPrBody({ cwd: "/wt", url, body: "New body" });
    await github.markPrReady({ cwd: "/wt", url });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "edit", url, "--body", "New body"], { cwd: "/wt", env });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "ready", url], { cwd: "/wt", env });
  });

  it("reads the state of a PR, when it merged, and its base, with gh", async () => {
    const url = "https://github.com/o/r/pull/4";
    const merged = setup({ stdout: '{"state":"MERGED","mergedAt":"2026-10-28T09:00:00Z","baseRefName":"main"}' });
    expect(await merged.github.prState({ cwd: "/repo", url })).toEqual({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main" });
    expect(merged.exec).toHaveBeenCalledWith("gh", ["pr", "view", url, "--json", "state,mergedAt,baseRefName"], { cwd: "/repo", env });
    expect(await setup({ stdout: '{"state":"OPEN","mergedAt":null,"baseRefName":"greg/wt-11"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "OPEN",
      mergedAt: null,
      base: "greg/wt-11",
    });
    expect(await setup({ stdout: '{"state":"CLOSED","mergedAt":null,"baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "CLOSED",
      mergedAt: null,
      base: "main",
    });
    await expect(setup({ stdout: '{"state":"DRAFT","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow('the state "DRAFT"');
    await expect(setup({ stdout: '{"state":"OPEN","mergedAt":null}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      `gh pr view gave the base undefined for ${url}`,
    );
    await expect(setup({ stdout: '{"state":"MERGED","mergedAt":null,"baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      `gh pr view gave the merge time null for the merged PR ${url}`,
    );
    await expect(setup({ stdout: '{"state":"MERGED","mergedAt":"","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      'the merge time ""',
    );
    await expect(setup({ stdout: '{"state":"MERGED","mergedAt":"yesterday","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      'the merge time "yesterday"',
    );
    const failed = Object.assign(new Error("exit 1"), { stderr: "HTTP 401: Bad credentials\n" });
    await expect(setup(failed).github.prState({ cwd: "/repo", url })).rejects.toThrow("gh pr failed: HTTP 401");
  });

  it("reads the PRs of a branch in any state with gh pr list, the newest first, with no PR of a fork", async () => {
    const input = { cwd: "/repo", branch: "greg/wt-11" };
    const two = setup({
      stdout:
        '[{"url":"https://github.com/o/r/pull/9","state":"OPEN","mergedAt":null,"baseRefName":"main","isCrossRepository":false},' +
        '{"url":"https://github.com/f/r/pull/5","state":"MERGED","mergedAt":"2026-10-28T09:30:00Z","baseRefName":"main","isCrossRepository":true},' +
        '{"url":"https://github.com/o/r/pull/3","state":"MERGED","mergedAt":"2026-10-28T09:00:00Z","baseRefName":"main","isCrossRepository":false}]',
    });
    expect(await two.github.branchPrs(input)).toEqual([
      { url: "https://github.com/o/r/pull/9", state: "OPEN", mergedAt: null, base: "main" },
      { url: "https://github.com/o/r/pull/3", state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main" },
    ]);
    expect(two.exec).toHaveBeenCalledWith(
      "gh",
      [
        "pr",
        "list",
        "--head",
        "greg/wt-11",
        "--state",
        "all",
        "--limit",
        "30",
        "--json",
        "url,state,mergedAt,baseRefName,isCrossRepository",
      ],
      { cwd: "/repo", env },
    );
    expect(
      await setup({ stdout: '[{"url":"https://github.com/o/r/pull/3","state":"CLOSED","mergedAt":null,"baseRefName":"greg/wt-10"}]' }).github.branchPrs(input),
    ).toEqual([{ url: "https://github.com/o/r/pull/3", state: "CLOSED", mergedAt: null, base: "greg/wt-10" }]);
    expect(await setup({ stdout: "[]" }).github.branchPrs(input)).toEqual([]);
    await expect(setup({ stdout: '[{"state":"OPEN","mergedAt":null,"baseRefName":"main"}]' }).github.branchPrs(input)).rejects.toThrow(
      "gh pr list gave the URL undefined for a PR of greg/wt-11",
    );
    const failed = Object.assign(new Error("exit 1"), { stderr: "HTTP 401: Bad credentials\n" });
    await expect(setup(failed).github.branchPrs(input)).rejects.toThrow("gh pr failed: HTTP 401");
  });

  it("retargets a PR with gh pr edit --base", async () => {
    const { exec, github } = setup(new Error("none"));
    const url = "https://github.com/o/r/pull/4";
    await github.retargetPr({ cwd: "/repo", url, base: "main" });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "edit", url, "--base", "main"], { cwd: "/repo", env });
  });

  it("reads the head and the state of a PR with gh pr view --json headRefOid,state", async () => {
    const url = "https://github.com/o/r/pull/4";
    const head = "a".repeat(40);
    const { exec, github } = setup({ stdout: JSON.stringify({ headRefOid: head, state: "MERGED" }) });
    expect(await github.prHead({ cwd: "/wt", url })).toEqual({ head, state: "MERGED" });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "view", url, "--json", "headRefOid,state"], { cwd: "/wt", env, timeout: 60_000 });
    await expect(setup({ stdout: JSON.stringify({ state: "OPEN" }) }).github.prHead({ cwd: "/wt", url })).rejects.toThrow(
      `gh pr view gave the head undefined for ${url}`,
    );
    await expect(setup({ stdout: JSON.stringify({ headRefOid: head }) }).github.prHead({ cwd: "/wt", url })).rejects.toThrow(
      `gh pr view gave the state undefined for ${url}`,
    );
  });

  it("replies to a review thread with a GraphQL mutation, the body as a raw string", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.replyToThread({ cwd: "/wt", threadId: "PRRT_1", body: "@file Fixed in abc." });
    const [file, args, options] = exec.mock.calls.at(-1)!;
    expect(file).toBe("gh");
    expect(options).toEqual({ cwd: "/wt", env, timeout: 60_000 });
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args).toContain("threadId=PRRT_1");
    expect(args).toContain("body=@file Fixed in abc.");
    expect(args.filter((a) => a === "-F")).toEqual([]);
    expect(args.find((a) => a.startsWith("query="))).toContain("addPullRequestReviewThreadReply");
  });

  it("resolves a review thread with a GraphQL mutation", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.resolveThread({ cwd: "/wt", threadId: "PRRT_1" });
    const [file, args, options] = exec.mock.calls.at(-1)!;
    expect(file).toBe("gh");
    expect(options).toEqual({ cwd: "/wt", env, timeout: 60_000 });
    expect(args).toContain("threadId=PRRT_1");
    expect(args.find((a) => a.startsWith("query="))).toContain("resolveReviewThread");
  });

  it("puts the stderr of a failed command in the error", async () => {
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("exit 1"), { stderr: "rejected: non-fast-forward\n" });
    });
    await expect(createGitHub({ env, exec }).push({ cwd: "/wt", branch: "b" })).rejects.toThrow(
      "git push failed: rejected: non-fast-forward",
    );
  });
});
