import { describe, expect, it, vi } from "vitest";
import { createGitHub } from "../src/github.ts";
import type { ExecFn } from "../src/worktree.ts";

const env = { GH_TOKEN: "gh-secret", PATH: "/bin" };
const pr = { cwd: "/wt", branch: "greg/wt-12", base: "main", title: "Store the runs", body: "Body" };

function setup(view: { stdout: string } | Error) {
  const exec = vi.fn<ExecFn>(async (file, args) => {
    if (file === "gh" && args[1] === "view") {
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
  it("pushes the branch with git and the runner env", async () => {
    const { exec, github } = setup(new Error("none"));
    await github.push({ cwd: "/wt", branch: "greg/wt-12" });
    expect(exec).toHaveBeenCalledWith("git", ["push", "-u", "origin", "greg/wt-12"], { cwd: "/wt", env });
  });

  it("opens a draft PR when the branch has none", async () => {
    const { exec, github } = setup(new Error("no pull requests found"));
    expect(await github.openDraftPr(pr)).toBe("https://github.com/o/r/pull/9");
    expect(exec).toHaveBeenLastCalledWith(
      "gh",
      ["pr", "create", "--draft", "--base", "main", "--head", "greg/wt-12", "--title", "Store the runs", "--body", "Body"],
      { cwd: "/wt", env },
    );
  });

  it("returns the open PR of the branch", async () => {
    const { exec, github } = setup({ stdout: '{"url":"https://github.com/o/r/pull/4","state":"OPEN"}' });
    expect(await github.openDraftPr(pr)).toBe("https://github.com/o/r/pull/4");
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("opens a new PR when the PR of the branch is closed", async () => {
    const { github } = setup({ stdout: '{"url":"https://github.com/o/r/pull/4","state":"CLOSED"}' });
    expect(await github.openDraftPr(pr)).toBe("https://github.com/o/r/pull/9");
  });

  it("reads the uncommitted files and the commits ahead of the base", async () => {
    const { exec, github } = setup(new Error("none"));
    expect(await github.uncommitted({ cwd: "/wt" })).toEqual([" M src/a.ts", "?? b.ts"]);
    expect(await github.ahead({ cwd: "/wt", base: "main" })).toBe(3);
    expect(exec).toHaveBeenCalledWith("git", ["rev-list", "--count", "origin/main..HEAD"], { cwd: "/wt", env });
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
