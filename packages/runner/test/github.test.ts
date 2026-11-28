import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TEAM_SETTINGS, mergeVerdict } from "@watchtower/contract";
import { createGitHub, HeadMovedError } from "../src/github.ts";
import { afterRound, checkRange, reviewRange } from "../src/review-range.ts";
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

  // WT-709: the default exec of the port. A git on PATH that takes 300 ms to exit after its SIGTERM, as git does when it
  // removes its lock files.
  it("a stop while git fetch runs: git gets SIGTERM, and the call rejects with the reason after git exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-git-"));
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\ntrap 'sleep 0.3; echo exited > "${dir}/exited"; exit 143' TERM\necho started > "${dir}/started"\nwhile :; do sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    const github = createGitHub({ env: { PATH: `${dir}:/usr/bin:/bin` } });
    const stop = new AbortController();
    const call = github.fetch({ cwd: dir, signal: stop.signal });
    await vi.waitFor(() => expect(existsSync(join(dir, "started"))).toBe(true), { timeout: 5_000 });
    stop.abort("stopped by the user");
    await expect(call).rejects.toBe("stopped by the user");
    expect(existsSync(join(dir, "exited"))).toBe(true);
  });

  it("passes the signal of a fetch to the exec", async () => {
    const { exec, github } = setup(new Error("none"));
    const stop = new AbortController();
    await github.fetch({ cwd: "/wt", signal: stop.signal });
    expect(exec.mock.calls[0]![2].signal).toBe(stop.signal);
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

  it("reads the files of origin/<branch> since its merge base with origin/<base>, each path as it is", async () => {
    const { exec, github } = setup(new Error("none"));
    exec.mockResolvedValueOnce({ stdout: "docs/team-tokens.md\0 a b.ts\0", stderr: "" });
    expect(await github.branchFiles({ cwd: "/repo", branch: "greg/wt-993", base: "main" })).toEqual(["docs/team-tokens.md", " a b.ts"]);
    expect(exec).toHaveBeenCalledWith(
      "git",
      ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", "origin/main...origin/greg/wt-993"],
      { cwd: "/repo", env },
    );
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

  it("moves a diverged branch to origin/<branch> in a real repo: its local commits and the changes of the worktree go", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-reset-"));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    git("init", "--quiet", "--initial-branch=main");
    writeFileSync(join(repo, "a.ts"), "a\n");
    git("add", "a.ts");
    git("commit", "--quiet", "-m", "first");
    git("checkout", "--quiet", "-b", "watchtower/release-checks");
    writeFileSync(join(repo, "marker.md"), "old\n");
    git("add", "marker.md");
    git("commit", "--quiet", "-m", "the old marker");
    git("checkout", "--quiet", "main");
    writeFileSync(join(repo, "marker.md"), "new\n");
    git("add", "marker.md");
    git("commit", "--quiet", "-m", "the new marker");
    git("update-ref", "refs/remotes/origin/watchtower/release-checks", "main");
    git("checkout", "--quiet", "watchtower/release-checks");
    writeFileSync(join(repo, "a.ts"), "a changed\n");
    const github = createGitHub({ env: gitEnv });
    const input = { cwd: repo, branch: "watchtower/release-checks" };
    expect(await github.fastForward(input)).toEqual({ ahead: 1, behind: 1 });
    await github.resetToOrigin(input);
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "origin/watchtower/release-checks"));
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("watchtower/release-checks");
    expect(git("status", "--porcelain")).toBe("");
    expect(await github.fastForward(input)).toEqual({ ahead: 0, behind: 0 });
  });

  it("reads a merge of origin/<base> into origin/<branch> or a given head with git merge-tree: conflicts, none, or an error", async () => {
    const input = { cwd: "/repo", branch: "greg/wt-12", base: "main" };
    const { exec, github } = setup(new Error("none"));
    expect(await github.conflicts(input)).toBe(false);
    expect(exec).toHaveBeenCalledWith("git", ["merge-tree", "--write-tree", "origin/main", "origin/greg/wt-12"], { cwd: "/repo", env });
    exec.mockClear();
    expect(await github.conflicts({ ...input, head: "HEAD" })).toBe(false);
    expect(exec).toHaveBeenCalledWith("git", ["merge-tree", "--write-tree", "origin/main", "HEAD"], { cwd: "/repo", env });
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 1, stderr: "" }));
    expect(await github.conflicts(input)).toBe(true);
    exec.mockRejectedValueOnce(Object.assign(new Error("Command failed"), { code: 1, stderr: "merge-tree: origin/gone - not something we can merge\n" }));
    await expect(github.conflicts(input)).rejects.toThrow("git merge-tree failed: merge-tree: origin/gone - not something we can merge");
  });

  it("reads the HEAD of a worktree and its first-parent commits since a HEAD in a real repo: a merge of the base is one commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-exchange-"));
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    const commit = (file: string, text: string, message: string) => {
      writeFileSync(join(repo, file), text);
      git("add", file);
      git("commit", "--quiet", "-m", message);
      return git("rev-parse", "HEAD");
    };
    const github = createGitHub({ env: gitEnv });
    git("init", "--quiet", "--initial-branch=main");
    expect(await github.exchangeHead({ cwd: repo })).toBeNull();
    commit("a.ts", "a\n", "first");
    git("checkout", "--quiet", "-b", "wt-12");
    const start = await github.exchangeHead({ cwd: repo });
    expect(start).toBe(git("rev-parse", "HEAD"));
    expect(await github.exchangeCommits({ cwd: repo, from: start! })).toEqual([]);
    const change = commit("b.ts", "b\nb2\n", "the change");
    git("checkout", "--quiet", "main");
    commit("c.ts", "c\n", "a change on main");
    commit("d.ts", "d\n", "another change on main");
    git("checkout", "--quiet", "wt-12");
    git("merge", "--quiet", "--no-edit", "main");
    const merge = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "a.ts"), "a fixed\n");
    git("add", "a.ts");
    git("commit", "--quiet", "-m", "a fix");
    const fix = git("rev-parse", "HEAD");
    expect(await github.exchangeCommits({ cwd: repo, from: start! })).toEqual([
      { sha: change, subject: "the change", files: ["b.ts"], added: 2, removed: 0 },
      { sha: merge, subject: "Merge branch 'main' into wt-12", files: ["c.ts", "d.ts"], added: 2, removed: 0 },
      { sha: fix, subject: "a fix", files: ["a.ts"], added: 1, removed: 1 },
    ]);
  });

  it("gives each path of the commits of an exchange as it is, and names git log in a failure", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-exchange-paths-"));
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    const github = createGitHub({ env: gitEnv });
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "first");
    const start = git("rev-parse", "HEAD");
    // core.quotePath=false still quotes a path with a quote, a backslash, a tab or a newline.
    writeFileSync(join(repo, 'q"x.ts'), "q\n");
    writeFileSync(join(repo, "a b.ts"), "a\nb\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "odd paths");
    expect(await github.exchangeCommits({ cwd: repo, from: start })).toEqual([
      { sha: git("rev-parse", "HEAD"), subject: "odd paths", files: ["a b.ts", 'q"x.ts'], added: 3, removed: 0 },
    ]);
    await expect(github.exchangeCommits({ cwd: repo, from: "f".repeat(40) })).rejects.toThrow(/^git log failed: /);
  });

  it("finds the commits after the round with changes of their own in a real repo: a clean merge of the base has none", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-own-commits-"));
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    const commit = (file: string, text: string, message: string) => {
      writeFileSync(join(repo, file), text);
      git("add", file);
      git("commit", "--quiet", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "--quiet", "--initial-branch=main");
    commit("a.ts", "a\n", "first");
    git("checkout", "--quiet", "-b", "wt-12");
    const round = commit("b.ts", "b\n", "the change");
    git("checkout", "--quiet", "main");
    commit("c.ts", "c\n", "a change on main");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "--quiet", "wt-12");
    git("merge", "--quiet", "--no-edit", "origin/main");
    const merged = git("rev-parse", "HEAD");
    const github = createGitHub({ env: gitEnv });
    const own = (to: string, from = round) => github.ownCommits({ cwd: repo, from, to, base: "main" });

    expect(await own(merged)).toEqual([]);
    // A fix after the merge of the base has changes of its own.
    const fix = commit("b.ts", "b fixed\n", "a fix");
    expect(await own(fix)).toEqual([fix]);
    // A merge of the base with a change of its own in the merge commit.
    git("reset", "--quiet", "--hard", round);
    git("merge", "--quiet", "--no-commit", "origin/main");
    writeFileSync(join(repo, "b.ts"), "b in the merge\n");
    git("add", "b.ts");
    git("commit", "--quiet", "--no-edit");
    const evil = git("rev-parse", "HEAD");
    expect(await own(evil)).toEqual([evil]);
    // A merge of a branch that is not on the base.
    git("reset", "--quiet", "--hard", round);
    git("checkout", "--quiet", "-b", "side", "main");
    commit("d.ts", "d\n", "a side change");
    git("checkout", "--quiet", "wt-12");
    git("merge", "--quiet", "--no-edit", "side");
    const side = git("rev-parse", "HEAD");
    expect(await own(side)).toEqual([side]);
    // A head that does not descend from the round, as after a force push, and a commit that the repo does not have.
    expect(await own(round, side)).toBeNull();
    expect(await own(merged, "f".repeat(40))).toBeNull();
    // A merge of the base that a person resolved by hand: a merge of the two parents has conflicts.
    git("checkout", "--quiet", "main");
    commit("b.ts", "b on main\n", "a change on main to the file of the PR");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "--quiet", "wt-12");
    git("reset", "--quiet", "--hard", round);
    expect(() => git("merge", "--quiet", "--no-edit", "origin/main")).toThrow();
    writeFileSync(join(repo, "b.ts"), "b resolved\n");
    git("add", "b.ts");
    git("commit", "--quiet", "--no-edit");
    const conflicted = git("rev-parse", "HEAD");
    expect(await own(conflicted)).toEqual([conflicted]);
    // The round head is on origin/main, but not on the first-parent chain of the head: main merged the PR branch, and
    // the head is a merge of origin/main into the first commit.
    git("checkout", "--quiet", "main");
    git("merge", "--quiet", "--no-ff", "--no-edit", "-X", "theirs", round);
    git("update-ref", "refs/remotes/origin/main", "main");
    const first = git("rev-list", "--max-parents=0", "HEAD");
    git("checkout", "--quiet", "-B", "x", first);
    git("merge", "--quiet", "--no-ff", "--no-edit", "origin/main");
    expect(await own(git("rev-parse", "HEAD"))).toBeNull();
    // A repo with no origin/<base>: git cannot read the merges of the base.
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(await own(merged)).toBeNull();
  }, 60_000);

  it("gives no range for an own merge of another branch or an octopus merge, and keeps it for a resolved merge of the base, in a real repo (WT-895)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-range-check-"));
    // A git before 2.40 has no --quiet for merge-tree (the CI VM, a project devcontainer). A fake git first on the PATH
    // refuses it as that git does, and runs the real git for each other call.
    const bin = mkdtempSync(join(tmpdir(), "runner-range-check-bin-"));
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = merge-tree ]; then for a in "$@"; do [ "$a" = --quiet ] && { echo "error: unknown option \\\`quiet'" >&2; exit 129; }; done; fi\nexec ${realGit} "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const gitEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    const commit = (file: string, text: string, message: string) => {
      writeFileSync(join(repo, file), text);
      git("add", file);
      git("commit", "--quiet", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "--quiet", "--initial-branch=main");
    commit("a.ts", "a\n", "first");
    git("checkout", "--quiet", "-b", "wt-12");
    const round = commit("b.ts", "b\n", "the change");
    git("checkout", "--quiet", "main");
    commit("b.ts", "b on main\n", "a change on main to the file of the PR");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "--quiet", "-b", "side", round);
    commit("d.ts", "d\n", "a side change");
    git("checkout", "--quiet", "-b", "other", round);
    commit("e.ts", "e\n", "an other change");
    expect(() => git("merge-tree", "--write-tree", "--quiet", "main", "wt-12")).toThrow("unknown option `quiet'");
    const github = createGitHub({ env: gitEnv });
    // The range of the head after the round, as the claim reads it: afterRound, reviewRange, then checkRange. pushed:
    // origin/wt-12 is at HEAD. Else origin/wt-12 stays where it is, as for a local commit that is not on the remote.
    const rangeOf = async (pushed = true) => {
      if (pushed) git("update-ref", "refs/remotes/origin/wt-12", "HEAD");
      const after = await afterRound({ rounds: async () => [{ coversSha: round, reviewerRunId: "run2" }], github, cwd: repo, prUrl: "https://github.com/o/r/pull/9", head: "HEAD", base: "main" });
      const range = reviewRange(after);
      return range && (await checkRange({ range, github, cwd: repo, branch: "wt-12", base: "main" }));
    };
    git("checkout", "--quiet", "wt-12");

    // A merge of the base that a person resolved by hand keeps the range: its remerge diff shows the resolution.
    expect(() => git("merge", "--quiet", "--no-edit", "origin/main")).toThrow();
    writeFileSync(join(repo, "b.ts"), "b resolved\n");
    git("add", "b.ts");
    git("commit", "--quiet", "--no-edit");
    const resolved = git("rev-parse", "HEAD");
    expect(await rangeOf()).toEqual({ range: { from: round, to: resolved, commits: [resolved] } });
    // An own merge of a branch that is not the base: its remerge diff does not show d.ts.
    git("merge", "--quiet", "--no-edit", "side");
    const side = git("rev-parse", "HEAD");
    expect(await github.foreignMerges({ cwd: repo, commits: [side, resolved], base: "main" })).toEqual([side]);
    expect(await rangeOf()).toEqual({ dropped: `${side.slice(0, 7)} merges more than origin/main` });
    // An octopus merge of the base and two branches.
    git("reset", "--quiet", "--hard", resolved);
    git("merge", "--quiet", "--no-edit", "origin/main", "side", "other");
    const octopus = git("rev-parse", "HEAD");
    expect(git("rev-list", "--no-walk", "--parents", octopus).split(" ")).toHaveLength(4);
    expect(await rangeOf()).toEqual({ dropped: `${octopus.slice(0, 7)} merges more than origin/main` });
    // The base conflicts with the branch again: step 0 makes a resolution that the range does not show.
    git("reset", "--quiet", "--hard", resolved);
    const fix = commit("b.ts", "b fixed\n", "a fix");
    git("checkout", "--quiet", "main");
    commit("b.ts", "b on main again\n", "a second change on main to the file of the PR");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "--quiet", "wt-12");
    expect(await rangeOf()).toEqual({ dropped: `a merge of origin/main into wt-12 at ${fix.slice(0, 7)} has conflicts` });
    // HEAD is one local commit ahead of origin/wt-12, and only that commit conflicts with the base. fastForward keeps
    // such a branch, and step 0 merges into HEAD.
    git("checkout", "--quiet", "main");
    git("reset", "--quiet", "--hard", "HEAD~1");
    commit("f.ts", "f on main\n", "a change on main to a new file");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "--quiet", "wt-12");
    git("reset", "--quiet", "--hard", resolved);
    git("update-ref", "refs/remotes/origin/wt-12", "HEAD");
    const local = commit("f.ts", "f on the branch\n", "a local change to the new file");
    expect(await github.conflicts({ cwd: repo, branch: "wt-12", base: "main" })).toBe(false);
    expect(await rangeOf(false)).toEqual({ dropped: `a merge of origin/main into wt-12 at ${local.slice(0, 7)} has conflicts` });
    // A commit that the repo does not have: the read fails.
    await expect(github.foreignMerges({ cwd: repo, commits: [fix, "f".repeat(40)], base: "main" })).rejects.toThrow("git rev-list failed");
  }, 60_000);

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

  // The branch of the test PR of the release checks (ADR 0027): the runner owns it, and replaces it.
  it("pushes the sha with --force when force is set", async () => {
    const { exec, github } = setup(new Error("none"));
    const sha = "b".repeat(40);
    await github.pushHead({ cwd: "/wt", branch: "watchtower/release-checks", sha, force: true });
    expect(exec).toHaveBeenCalledWith("git", ["push", "--force", "origin", `${sha}:refs/heads/watchtower/release-checks`], {
      cwd: "/wt",
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 120_000,
    });
  });

  it("makes a commit of one file on the base in a real repo, with no change to the worktree, the index or a branch", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-commit-file-"));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString().trim();
    git("init", "--quiet", "--initial-branch=main");
    writeFileSync(join(repo, "a.ts"), "a\n");
    git("add", "a.ts");
    git("commit", "--quiet", "-m", "first");
    git("update-ref", "refs/remotes/origin/main", "main");
    // Work of a person in the checkout: a staged file and a changed file.
    writeFileSync(join(repo, "staged.ts"), "s\n");
    git("add", "staged.ts");
    writeFileSync(join(repo, "a.ts"), "a changed\n");
    const before = { status: git("status", "--porcelain"), refs: git("for-each-ref"), head: git("rev-parse", "HEAD") };
    const github = createGitHub({ env: gitEnv });
    const sha = await github.commitFile({ cwd: repo, base: "origin/main", path: ".watchtower/release-checks.md", content: "# Marker\n", message: "The marker" });
    expect(git("rev-parse", `${sha}^`)).toBe(git("rev-parse", "origin/main"));
    expect(git("show", `${sha}:.watchtower/release-checks.md`)).toBe("# Marker");
    expect(git("show", `${sha}:a.ts`)).toBe("a");
    expect(git("ls-tree", "-r", "--name-only", sha).split("\n")).toEqual([".watchtower/release-checks.md", "a.ts"]);
    expect(git("log", "-1", "--format=%an <%ae>|%s", sha)).toBe("Watch Tower <watchtower@users.noreply.github.com>|The marker");
    expect({ status: git("status", "--porcelain"), refs: git("for-each-ref"), head: git("rev-parse", "HEAD") }).toEqual(before);
  });

  it("sets the body of the PR and marks it ready with gh", async () => {
    const { exec, github } = setup(new Error("none"));
    const url = "https://github.com/o/r/pull/4";
    await github.setPrBody({ cwd: "/wt", url, body: "New body" });
    await github.markPrReady({ cwd: "/wt", url });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "edit", url, "--body", "New body"], { cwd: "/wt", env });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "ready", url], { cwd: "/wt", env });
  });

  it("puts a ready PR back to draft with gh pr ready --undo", async () => {
    const url = "https://github.com/o/r/pull/4";
    const { exec, github } = setup({ stdout: '{"isDraft":false}' });
    await github.markPrDraft({ cwd: "/wt", url });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "view", url, "--json", "isDraft"], { cwd: "/wt", env });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "ready", url, "--undo"], { cwd: "/wt", env });
  });

  it("makes no GitHub write when the PR is a draft already", async () => {
    const url = "https://github.com/o/r/pull/4";
    const { exec, github } = setup({ stdout: '{"isDraft":true}' });
    await github.markPrDraft({ cwd: "/wt", url });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalledWith("gh", ["pr", "ready", url, "--undo"], expect.anything());
  });

  it("makes no GitHub write when gh gives no draft flag", async () => {
    const url = "https://github.com/o/r/pull/4";
    const { exec, github } = setup({ stdout: "{}" });
    await expect(github.markPrDraft({ cwd: "/wt", url })).rejects.toThrow(`gh pr view gave the draft flag undefined for ${url}`);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("reads the state of a PR, when it merged, when it closed, and its base, with gh", async () => {
    const url = "https://github.com/o/r/pull/4";
    const merged = setup({ stdout: '{"state":"MERGED","mergedAt":"2026-10-28T09:00:00Z","closedAt":"2026-10-28T09:00:00Z","baseRefName":"main"}' });
    expect(await merged.github.prState({ cwd: "/repo", url })).toEqual({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main", closedAt: "2026-10-28T09:00:00Z" });
    expect(merged.exec).toHaveBeenCalledWith("gh", ["pr", "view", url, "--json", "state,mergedAt,closedAt,baseRefName"], { cwd: "/repo", env });
    expect(await setup({ stdout: '{"state":"OPEN","mergedAt":null,"closedAt":null,"baseRefName":"greg/wt-11"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "OPEN",
      mergedAt: null,
      base: "greg/wt-11",
      closedAt: null,
    });
    // A PR that closed and opened again keeps the time of its last close on GitHub: an open PR has no close.
    expect(await setup({ stdout: '{"state":"OPEN","mergedAt":null,"closedAt":"2026-10-28T08:00:00Z","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "OPEN",
      mergedAt: null,
      base: "main",
      closedAt: null,
    });
    expect(await setup({ stdout: '{"state":"CLOSED","mergedAt":null,"closedAt":"2026-10-28T08:00:00Z","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "CLOSED",
      mergedAt: null,
      base: "main",
      closedAt: "2026-10-28T08:00:00Z",
    });
    await expect(setup({ stdout: '{"state":"CLOSED","mergedAt":null,"closedAt":null,"baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      `gh pr view gave the close time null for the closed PR ${url}`,
    );
    await expect(setup({ stdout: '{"state":"CLOSED","mergedAt":null,"closedAt":"soon","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).rejects.toThrow(
      'the close time "soon"',
    );
    // The merged check reads only mergedAt: a merged PR with no close time gets its merge time.
    expect(await setup({ stdout: '{"state":"MERGED","mergedAt":"2026-10-28T09:00:00Z","baseRefName":"main"}' }).github.prState({ cwd: "/repo", url })).toEqual({
      state: "MERGED",
      mergedAt: "2026-10-28T09:00:00Z",
      base: "main",
      closedAt: "2026-10-28T09:00:00Z",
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

  it("reads the PRs of a branch in another repo with --repo", async () => {
    const { exec, github } = setup({ stdout: "[]" });
    await github.branchPrs({ cwd: "/repo", branch: "greg/wt-11", repo: "buzdyk/watchtower" });
    expect(exec.mock.calls[0]![1]).toEqual([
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
      "--repo",
      "buzdyk/watchtower",
    ]);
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

  // ADR 0027: the test tools of a check run post with the token of the runner.
  it("posts a PR comment with gh api, the body as a raw string, and gives its URL", async () => {
    const { exec, github } = setup(new Error("none"));
    exec.mockResolvedValueOnce({ stdout: "https://github.com/o/r/pull/4#issuecomment-7\n", stderr: "" });
    const url = await github.commentPr({ cwd: "/repo", url: "https://github.com/o/r/pull/4", body: "@file A comment." });
    expect(url).toBe("https://github.com/o/r/pull/4#issuecomment-7");
    expect(exec).toHaveBeenCalledWith(
      "gh",
      ["api", "repos/o/r/issues/4/comments", "-f", "body=@file A comment.", "--jq", ".html_url"],
      { cwd: "/repo", env, timeout: 60_000 },
    );
  });

  it("posts a review thread on a line at the commit with gh api, and gives its URL", async () => {
    const { exec, github } = setup(new Error("none"));
    const sha = "a".repeat(40);
    exec.mockResolvedValueOnce({ stdout: "https://github.com/o/r/pull/4#discussion_r9\n", stderr: "" });
    const url = await github.reviewComment({ cwd: "/repo", url: "https://github.com/o/r/pull/4", commitId: sha, path: "src/a.ts", line: 12, body: "A thread." });
    expect(url).toBe("https://github.com/o/r/pull/4#discussion_r9");
    expect(exec).toHaveBeenCalledWith(
      "gh",
      ["api", "repos/o/r/pulls/4/comments", "-f", "body=A thread.", "-f", `commit_id=${sha}`, "-f", "path=src/a.ts", "-F", "line=12", "-f", "side=RIGHT", "--jq", ".html_url"],
      { cwd: "/repo", env, timeout: 60_000 },
    );
    exec.mockResolvedValueOnce({ stdout: "\n", stderr: "" });
    await expect(github.commentPr({ cwd: "/repo", url: "https://github.com/o/r/pull/4", body: "x" })).rejects.toThrow("gave the URL");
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

describe("prMergeInput", () => {
  const url = "https://github.com/o/r/pull/9";
  const head = "c".repeat(40);
  const view = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: head,
      headRefName: "feature/x",
      baseRefName: "main",
      changedFiles: 1,
      ...over,
    });
  const closedRound = { id: "r", repo: "o/r", pr: 9, headSha: head, reviewerRunId: "x", coversSha: head, findings: [], createdAt: "2026-10-31T00:00:00.000Z" };
  const fileLines = (files: Array<[string, string | null]>) => files.map((f) => JSON.stringify(f)).join("\n") + "\n";
  // The REST lines of the runs of GitHub Actions and of the commit statuses, as gh api --jq gives them.
  type Rest = { runs: unknown[][]; statuses: unknown[][] };
  const lines = (rows: unknown[][]) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  // A rollup in the GitHub shape, as the REST rows of a run and of a status: a run is named by its workflow.
  const rest = (rollup: Array<Record<string, string | undefined>>): Rest => ({
    runs: rollup
      .filter((c) => c.__typename === "CheckRun")
      .map((c) => [c.workflowName ?? c.name, c.status!.toLowerCase(), c.conclusion ? c.conclusion.toLowerCase() : null, c.startedAt ?? null]),
    statuses: rollup.filter((c) => c.__typename === "StatusContext").map((c) => [c.context, c.state!.toLowerCase(), c.startedAt ?? null]),
  });
  const passed: Rest = { runs: [["test", "completed", "success", "2026-10-31T09:00:00Z"]], statuses: [] };

  function setupInput({
    pr = view(),
    files = fileLines([["src/a.ts", null]]),
    checks = passed,
    runs = lines(checks.runs),
    repo = '["O/R","main"]\n',
    now = () => 0,
  }: { pr?: string | Error; files?: string | Error; checks?: Rest; runs?: string | Error; repo?: string | Error; now?: () => number } = {}) {
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (args[1] === "merge") throw Object.assign(new Error("exit 1"), { stderr: "Pull request is not mergeable: the base branch policy prohibits the merge." });
      const path = args[2] ?? "";
      const out =
        args[1] === "view" ? pr
        : path.includes("/actions/runs") ? runs
        : path.includes("/statuses") ? lines(checks.statuses)
        : args[1] === "--paginate" ? files
        : repo;
      if (out instanceof Error) throw out;
      return { stdout: out, stderr: "" };
    });
    return { exec, github: createGitHub({ env, exec, now }) };
  }

  it("gives the current name of a repo in lower case and as GitHub gives it, and its default branch from the same hourly read as the merge facts", async () => {
    let time = 0;
    const { exec, github } = setupInput({ repo: '["Buzdyk/Hapsland","develop"]\n', now: () => time });
    const repoReads = () => exec.mock.calls.filter(([, args]) => args[0] === "api" && String(args[1]).toLowerCase() === "repos/o/r").length;
    expect(await github.repoInfo({ cwd: "/repo", repo: "O/R" })).toEqual({ fullName: "buzdyk/hapsland", gitHubName: "Buzdyk/Hapsland", defaultBranch: "develop" });
    time += 59 * 60_000;
    expect(await github.repoInfo({ cwd: "/repo", repo: "o/r" })).toEqual({ fullName: "buzdyk/hapsland", gitHubName: "Buzdyk/Hapsland", defaultBranch: "develop" });
    expect((await github.prMergeInput({ cwd: "/repo", url })).defaultBranch).toBe("develop");
    expect(repoReads()).toBe(1);
  });

  // samePrOfRepo reads again when a name of the cache is not the repo of the open PR: the repo can have moved again.
  it("repoInfo with fresh reads gh again and replaces the entry", async () => {
    const { exec, github } = setupInput({ repo: '["New/R","main"]\n' });
    const repoReads = () => exec.mock.calls.filter(([, args]) => args[1] === "repos/o/r").length;
    expect(await github.repoInfo({ cwd: "/repo", repo: "o/r" })).toEqual({ fullName: "new/r", gitHubName: "New/R", defaultBranch: "main" });
    exec.mockResolvedValue({ stdout: '["Newer/R","develop"]\n', stderr: "" });
    expect(await github.repoInfo({ cwd: "/repo", repo: "o/r", fresh: true })).toEqual({ fullName: "newer/r", gitHubName: "Newer/R", defaultBranch: "develop" });
    expect(repoReads()).toBe(2);
    expect(await github.repoInfo({ cwd: "/repo", repo: "o/r" })).toEqual({ fullName: "newer/r", gitHubName: "Newer/R", defaultBranch: "develop" });
    expect(repoReads()).toBe(2);
  });

  it("throws when gh api gives no name or no default branch, and keeps no entry", async () => {
    const { exec, github } = setupInput({ repo: '[null,"main"]\n' });
    await expect(github.repoInfo({ cwd: "/repo", repo: "o/r" })).rejects.toThrow("gh api gave the name null for o/r");
    exec.mockResolvedValue({ stdout: "\n", stderr: "" });
    await expect(github.repoInfo({ cwd: "/repo", repo: "o/r" })).rejects.toThrow("gh api gave the name undefined for o/r");
    exec.mockResolvedValue({ stdout: '["o/r",""]\n', stderr: "" });
    await expect(github.repoInfo({ cwd: "/repo", repo: "o/r" })).rejects.toThrow("gh api gave no default branch for o/r");
  });

  // A deleted repo, a repo that the token cannot read, or a wrong owner (WT-691).
  it("repoInfo gives null on HTTP 404, keeps no entry, and has the time limit of a fetch", async () => {
    let time = 0;
    const { exec, github } = setupInput({ repo: new Error("gh: Not Found (HTTP 404)"), now: () => time });
    expect(await github.repoInfo({ cwd: "/repo", repo: "buzdyk/gone" })).toBeNull();
    time += 60_000;
    expect(await github.repoInfo({ cwd: "/repo", repo: "buzdyk/gone" })).toBeNull();
    const read = ["gh", ["api", "repos/buzdyk/gone", "--jq", "[.full_name, .default_branch]"], { cwd: "/repo", env, timeout: 60_000 }];
    expect(exec.mock.calls.filter(([, args]) => args[1] === "repos/buzdyk/gone")).toEqual([read, read]);
  });

  // A brief 404 must not stop the merge facts of the repo for the hour.
  it("reads the repo again in the same hour after a 404, and the merge facts get its default branch", async () => {
    let time = 0;
    const { exec, github } = setupInput({ now: () => time });
    const repoReads = () => exec.mock.calls.filter(([, args]) => args[0] === "api" && args[1] === "repos/o/r").length;
    exec.mockRejectedValueOnce(Object.assign(new Error("exit 1"), { stderr: "gh: Not Found (HTTP 404)" }));
    expect(await github.repoInfo({ cwd: "/repo", repo: "o/r" })).toBeNull();
    time += 60_000;
    expect((await github.prMergeInput({ cwd: "/repo", url })).defaultBranch).toBe("main");
    expect(repoReads()).toBe(2);
  });

  it("repoInfo throws on another failure of gh, and keeps no entry", async () => {
    const { exec, github } = setupInput({ repo: new Error("gh: Bad Gateway (HTTP 502)") });
    await expect(github.repoInfo({ cwd: "/repo", repo: "o/r" })).rejects.toThrow("gh api failed: gh: Bad Gateway (HTTP 502)");
    await expect(github.repoInfo({ cwd: "/repo", repo: "o/r" })).rejects.toThrow("gh api failed");
    expect(exec.mock.calls.filter(([, args]) => args[1] === "repos/o/r")).toHaveLength(2);
  });

  it("fails the merge facts when GitHub gives 404 for the repo of the PR", async () => {
    const { github } = setupInput({ repo: new Error("gh: Not Found (HTTP 404)") });
    await expect(github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("gh api gave HTTP 404 for the repo o/r");
  });

  it("reads the default branch of a repo once each hour, and again after a failed merge", async () => {
    let time = 0;
    const { exec, github } = setupInput({ now: () => time });
    const repoReads = () => exec.mock.calls.filter(([, args]) => args[0] === "api" && args[1] === "repos/o/r").length;
    await github.prMergeInput({ cwd: "/repo", url });
    time += 59 * 60_000;
    expect((await github.prMergeInput({ cwd: "/repo", url })).defaultBranch).toBe("main");
    expect(repoReads()).toBe(1);
    time += 60_000;
    await github.prMergeInput({ cwd: "/repo", url });
    expect(repoReads()).toBe(2);
    await expect(github.mergePr({ cwd: "/repo", url, headSha: head })).rejects.toThrow("gh pr merge failed");
    await github.prMergeInput({ cwd: "/repo", url });
    expect(repoReads()).toBe(3);
  });

  it("reads the repo again after the clock steps back past the last read, and keeps the new read for an hour", async () => {
    let time = 10 * 60 * 60_000;
    const { exec, github } = setupInput({ now: () => time });
    const repoReads = () => exec.mock.calls.filter(([, args]) => args[0] === "api" && args[1] === "repos/o/r").length;
    await github.repoInfo({ cwd: "/repo", repo: "o/r" });
    time = 60_000;
    await github.repoInfo({ cwd: "/repo", repo: "o/r" });
    expect(repoReads()).toBe(2);
    time += 59 * 60_000;
    await github.repoInfo({ cwd: "/repo", repo: "o/r" });
    expect(repoReads()).toBe(2);
  });

  it("reads the PR with gh pr view, the runs of GitHub Actions, the commit statuses and the files with REST on all the pages, and the default branch of the repo", async () => {
    const { exec, github } = setupInput();
    expect(await github.prMergeInput({ cwd: "/repo", url })).toEqual({
      base: "main",
      defaultBranch: "main",
      draft: false,
      state: "OPEN",
      headSha: head,
      headBranch: "feature/x",
      mergeable: true,
      checks: [{ name: "test", conclusion: "success" }],
      files: ["src/a.ts"],
    });
    expect(exec.mock.calls.map(([file, args, options]) => [file, args, options])).toEqual([
      ["gh", ["pr", "view", url, "--json", "state,isDraft,mergeable,headRefOid,headRefName,baseRefName,changedFiles"], { cwd: "/repo", env }],
      [
        "gh",
        ["api", "--paginate", `repos/o/r/actions/runs?head_sha=${head}&per_page=100`, "--jq", ".workflow_runs[] | [.name, .status, .conclusion, .run_started_at]"],
        { cwd: "/repo", env },
      ],
      ["gh", ["api", "--paginate", `repos/o/r/commits/${head}/statuses?per_page=100`, "--jq", ".[] | [.context, .state, .created_at]"], { cwd: "/repo", env }],
      ["gh", ["api", "--paginate", "repos/o/r/pulls/9/files?per_page=100", "--jq", ".[] | [.filename, .previous_filename]"], { cwd: "/repo", env }],
      ["gh", ["api", "repos/o/r", "--jq", "[.full_name, .default_branch]"], { cwd: "/repo", env, timeout: 60_000 }],
    ]);
  });

  it("gives the old path of a rename, so a rename out of a hold path holds", async () => {
    const { github } = setupInput({ files: fileLines([["docs/old-adrs/0001.md", "docs/adrs/0001.md"]]) });
    const input = await github.prMergeInput({ cwd: "/repo", url });
    expect(input.files).toEqual(["docs/old-adrs/0001.md", "docs/adrs/0001.md"]);
    const { checks, files, headBranch: _branch, ...pr } = input;
    const round = { id: "r", repo: "o/r", pr: 9, headSha: head, reviewerRunId: "x", coversSha: head, findings: [], createdAt: "2026-10-31T00:00:00.000Z" };
    expect(
      mergeVerdict({ pr, checks, files, round, reviewer: { status: "done", handedBack: false }, ownCommits: [], openQuestions: 0, config: { autoMerge: "rules", holdPaths: [...DEFAULT_TEAM_SETTINGS.mergeHoldPaths] } }),
    ).toEqual({ decision: "hold", reasons: ["the PR touches hold paths: docs/adrs/0001.md"] });
  });

  it("gives a hold path after the 100th file, from a later page", async () => {
    const many: Array<[string, string | null]> = Array.from({ length: 150 }, (_, i) => [`src/f${i}.ts`, null]);
    many[120] = [".github/workflows/ci.yml", null];
    // GitHub gives the files after the 100th only to gh api --paginate.
    const exec = vi.fn<ExecFn>(async (_file, args) => {
      if (args[1] === "view") return { stdout: view({ changedFiles: 150 }), stderr: "" };
      if (args[2]?.includes("/actions/runs")) return { stdout: lines(passed.runs), stderr: "" };
      if (args[2]?.includes("/statuses")) return { stdout: "", stderr: "" };
      if (args.some((arg) => arg.includes("/files"))) return { stdout: fileLines(args.includes("--paginate") ? many : many.slice(0, 100)), stderr: "" };
      return { stdout: '["o/r","main"]\n', stderr: "" };
    });
    const github = createGitHub({ env, exec });
    const { checks, files, ...pr } = await github.prMergeInput({ cwd: "/repo", url });
    expect(files).toHaveLength(150);
    expect(files[120]).toBe(".github/workflows/ci.yml");
    expect(mergeVerdict({ pr, checks, files, round: closedRound, reviewer: { status: "done", handedBack: false }, ownCommits: [], openQuestions: 0, config: { autoMerge: "rules", holdPaths: [...DEFAULT_TEAM_SETTINGS.mergeHoldPaths] } })).toEqual({
      decision: "hold",
      reasons: ["the PR touches hold paths: .github/workflows/ci.yml"],
    });
  });

  it("fails when GitHub lists fewer files than the PR changes, as after 3000 files", async () => {
    const { github } = setupInput({ pr: view({ changedFiles: 3001 }) });
    await expect(github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow(`gh api listed 1 files of ${url}, and the PR changes 3001`);
  });

  it("keeps the newest run of each check name, and maps the conclusions and the commit statuses", async () => {
    const rollup = [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:10:00Z" },
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:10:00Z" },
      { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-10-31T09:20:00Z" },
      { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "TIMED_OUT", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "CheckRun", name: "old", status: "COMPLETED", conclusion: "STALE", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "CheckRun", name: "boot", status: "COMPLETED", conclusion: "STARTUP_FAILURE", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "StatusContext", context: "ci/legacy", state: "PENDING", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "StatusContext", context: "ci/deploy", state: "ERROR", startedAt: "2026-10-31T09:00:00Z" },
    ];
    const { github } = setupInput({ checks: rest(rollup) });
    expect((await github.prMergeInput({ cwd: "/repo", url })).checks).toEqual([
      { name: "test", conclusion: "success" },
      { name: "lint", conclusion: null },
      { name: "e2e", conclusion: "timed_out" },
      { name: "old", conclusion: "stale" },
      { name: "boot", conclusion: "failure" },
      { name: "ci/legacy", conclusion: null },
      { name: "ci/deploy", conclusion: "failure" },
    ]);
  });

  it("makes a check pending while a run of it is not complete, also when the queued run gives the zero time", async () => {
    const rollup = [
      { __typename: "CheckRun", name: "test", workflowName: "CI", status: "QUEUED", conclusion: "", startedAt: "0001-01-01T00:00:00Z" },
      { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:00:00Z" },
    ];
    const { github } = setupInput({ checks: rest(rollup) });
    const { checks, files, ...pr } = await github.prMergeInput({ cwd: "/repo", url });
    expect(checks).toEqual([{ name: "CI", conclusion: null }]);
    expect(mergeVerdict({ pr, checks, files, round: closedRound, reviewer: { status: "done", handedBack: false }, ownCommits: [], openQuestions: 0, config: { autoMerge: "rules", holdPaths: [] } })).toEqual({
      decision: "wait",
      reasons: ["checks pending: CI"],
    });
  });

  it("keeps a run of GitHub Actions and a commit status with the same name as two checks, so a failed run holds", async () => {
    const rollup = [
      { __typename: "CheckRun", name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "CheckRun", name: "build", workflowName: "Docs", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:10:00Z" },
      { __typename: "StatusContext", context: "CI", state: "SUCCESS", startedAt: "2026-10-31T09:20:00Z" },
    ];
    const { github } = setupInput({ checks: rest(rollup) });
    const { checks, files, ...pr } = await github.prMergeInput({ cwd: "/repo", url });
    expect(checks).toEqual([
      { name: "CI", conclusion: "failure" },
      { name: "Docs", conclusion: "success" },
      { name: "CI", conclusion: "success" },
    ]);
    expect(mergeVerdict({ pr, checks, files, round: closedRound, reviewer: { status: "done", handedBack: false }, ownCommits: [], openQuestions: 0, config: { autoMerge: "rules", holdPaths: [] } }).decision).not.toBe("merge");
  });

  it("keeps a run that is not a pass when the times do not give one newest run", async () => {
    const rollup = [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:10:00Z" },
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-31T09:00:00Z" },
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-10-31T09:00:00Z" },
    ];
    const { github } = setupInput({ checks: rest(rollup) });
    expect((await github.prMergeInput({ cwd: "/repo", url })).checks).toEqual([
      { name: "test", conclusion: "failure" },
      { name: "lint", conclusion: "cancelled" },
    ]);
  });

  it("maps mergeable to true, false or null, and isDraft to draft", async () => {
    for (const [mergeable, value] of [["MERGEABLE", true], ["CONFLICTING", false], ["UNKNOWN", null]] as const) {
      const { github } = setupInput({ pr: view({ mergeable, isDraft: true }) });
      expect(await github.prMergeInput({ cwd: "/repo", url })).toMatchObject({ mergeable: value, draft: true });
    }
  });

  it("fails on a 403 of the runs of GitHub Actions, of the PR or of the files, and never gives no checks", async () => {
    const forbidden = Object.assign(new Error("exit 1"), { stderr: "gh: Resource not accessible by personal access token (HTTP 403)" });
    await expect(setupInput({ runs: forbidden }).github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("HTTP 403");
    await expect(setupInput({ pr: forbidden }).github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("HTTP 403");
    await expect(setupInput({ files: forbidden }).github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("HTTP 403");
  });

  it("reads no statusCheckRollup, which needs the Checks permission that a fine-grained token cannot have", async () => {
    const { exec, github } = setupInput();
    await github.prMergeInput({ cwd: "/repo", url });
    expect(exec.mock.calls.flatMap(([, args]) => args).some((arg) => arg.includes("statusCheckRollup"))).toBe(false);
  });

  it("fails on a value of the PR that it does not know", async () => {
    for (const over of [{ state: "DRAFT" }, { isDraft: null }, { mergeable: "MAYBE" }, { headRefOid: "abc" }, { headRefName: "" }, { baseRefName: "" }]) {
      await expect(setupInput({ pr: view(over) }).github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("gh pr view gave the");
    }
    await expect(setupInput({ repo: '["o/r",""]\n' }).github.prMergeInput({ cwd: "/repo", url })).rejects.toThrow("gh api gave no default branch for o/r");
  });
});

describe("mergePr", () => {
  const url = "https://github.com/o/r/pull/9";
  const head = "c".repeat(40);

  it("merges with a merge commit, only at the head that the rule read", async () => {
    const exec = vi.fn<ExecFn>(async () => ({ stdout: "", stderr: "" }));
    await createGitHub({ env, exec }).mergePr({ cwd: "/repo", url, headSha: head });
    expect(exec).toHaveBeenCalledWith("gh", ["pr", "merge", url, "--merge", "--match-head-commit", head], { cwd: "/repo", env });
  });

  it("throws HeadMovedError when GitHub refuses a moved head, and a plain error for another failure", async () => {
    const moved = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("exit 1"), { stderr: "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)" });
    });
    const err = await createGitHub({ env, exec: moved }).mergePr({ cwd: "/repo", url, headSha: head }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HeadMovedError);
    expect((err as Error).message).toBe(`the head of ${url} is not ${head}: GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)`);
    const refused = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("exit 1"), { stderr: "Pull request is not mergeable: the base branch policy prohibits the merge." });
    });
    const other = await createGitHub({ env, exec: refused }).mergePr({ cwd: "/repo", url, headSha: head }).catch((e: unknown) => e);
    expect(other).not.toBeInstanceOf(HeadMovedError);
    expect((other as Error).message).toBe("gh pr merge failed: Pull request is not mergeable: the base branch policy prohibits the merge.");
  });
});

describe("the GitHub release", () => {
  const sha = "a".repeat(40);
  const url = "https://github.com/buzdyk/watchtower/releases/tag/release-3";
  const opts = { cwd: "/cli", env, timeout: 60_000 };
  // origin is buzdyk/watchtower. gh gives the output of answer, or throws with stderr.
  const withOrigin = (answer: (args: string[]) => string | { stderr: string }, origin = "git@github.com:buzdyk/watchtower.git") =>
    vi.fn<ExecFn>(async (file, args) => {
      if (file === "git") return { stdout: `${origin}\n`, stderr: "" };
      const out = answer(args);
      if (typeof out !== "string") throw Object.assign(new Error("exit 1"), out);
      return { stdout: out, stderr: "" };
    });
  const fails = (stderr: string) => withOrigin(() => ({ stderr }));

  it("gives the commit of a lightweight tag, in the GitHub repo of origin of cwd, with only the exact ref", async () => {
    const exec = withOrigin(() => `["commit","${sha}"]\n`);
    expect(await createGitHub({ env, exec }).tagCommit({ cwd: "/cli", tag: "release-3" })).toBe(sha);
    expect(exec).toHaveBeenCalledWith("git", ["remote", "get-url", "origin"], { cwd: "/cli", env });
    expect(exec).toHaveBeenCalledWith(
      "gh",
      ["api", "repos/buzdyk/watchtower/git/matching-refs/tags/release-3", "--jq", '.[] | select(.ref == "refs/tags/release-3") | [.object.type, .object.sha]'],
      opts,
    );
  });

  it("gives the commit of an annotated tag from its tag object", async () => {
    const tagObject = "e".repeat(40);
    const exec = withOrigin((args) => (args[1]!.includes("matching-refs") ? `["tag","${tagObject}"]\n` : `${sha}\n`));
    expect(await createGitHub({ env, exec }).tagCommit({ cwd: "/cli", tag: "release-3" })).toBe(sha);
    expect(exec).toHaveBeenLastCalledWith("gh", ["api", `repos/buzdyk/watchtower/git/tags/${tagObject}`, "--jq", ".object.sha"], opts);
  });

  it("gives null for no tag, and throws when gh fails", async () => {
    expect(await createGitHub({ env, exec: withOrigin(() => "") }).tagCommit({ cwd: "/cli", tag: "release-3" })).toBeNull();
    await expect(createGitHub({ env, exec: fails("HTTP 401: Bad credentials") }).tagCommit({ cwd: "/cli", tag: "release-3" })).rejects.toThrow(
      "gh api failed: HTTP 401: Bad credentials",
    );
  });

  it("finds the URL of the release of the tag, gives null on 404, and throws on another failure", async () => {
    const found = withOrigin(() => `${url}\n`);
    expect(await createGitHub({ env, exec: found }).findRelease({ cwd: "/cli", tag: "release-3" })).toBe(url);
    expect(found).toHaveBeenCalledWith("gh", ["api", "repos/buzdyk/watchtower/releases/tags/release-3", "--jq", ".html_url"], opts);
    expect(await createGitHub({ env, exec: fails("gh: Not Found (HTTP 404)") }).findRelease({ cwd: "/cli", tag: "release-3" })).toBeNull();
    await expect(createGitHub({ env, exec: fails("HTTP 403: Forbidden") }).findRelease({ cwd: "/cli", tag: "release-3" })).rejects.toThrow(
      "gh api failed: HTTP 403: Forbidden",
    );
  });

  it("gives the tag of the Latest release in the GitHub repo of origin, gives null on 404, and throws on another failure", async () => {
    const found = withOrigin(() => "release-4\n");
    expect(await createGitHub({ env, exec: found }).latestRelease({ cwd: "/cli" })).toBe("release-4");
    expect(found).toHaveBeenCalledWith("gh", ["api", "repos/buzdyk/watchtower/releases/latest", "--jq", ".tag_name"], opts);
    expect(await createGitHub({ env, exec: fails("gh: Not Found (HTTP 404)") }).latestRelease({ cwd: "/cli" })).toBeNull();
    await expect(createGitHub({ env, exec: fails("HTTP 403: Forbidden") }).latestRelease({ cwd: "/cli" })).rejects.toThrow("gh api failed: HTTP 403: Forbidden");
  });

  it("creates the release in the GitHub repo of origin with the tag as its title on the sha, not Latest with latest false, and gives the URL that gh prints", async () => {
    const exec = withOrigin(() => `${url}\n`);
    const notes = "- #9 Store the runs (WT-12)";
    expect(await createGitHub({ env, exec }).createRelease({ cwd: "/cli", tag: "release-3", sha, notes, latest: true })).toBe(url);
    expect(exec).toHaveBeenCalledWith(
      "gh",
      ["release", "create", "release-3", "--repo", "buzdyk/watchtower", "--target", sha, "--title", "release-3", "--notes", notes],
      opts,
    );
    await createGitHub({ env, exec }).createRelease({ cwd: "/cli", tag: "release-3", sha, notes, latest: false });
    expect(exec).toHaveBeenLastCalledWith(
      "gh",
      ["release", "create", "release-3", "--repo", "buzdyk/watchtower", "--target", sha, "--title", "release-3", "--notes", notes, "--latest=false"],
      opts,
    );
    await expect(createGitHub({ env, exec: fails("HTTP 422: Validation Failed") }).createRelease({ cwd: "/cli", tag: "release-3", sha, notes, latest: true })).rejects.toThrow(
      "gh release failed: HTTP 422: Validation Failed",
    );
  });

  it("names the repo of origin, not the repo that gh picks, and calls no gh when origin is not on GitHub", async () => {
    const exec = withOrigin(() => `${url}\n`, "https://x-access-token:secret@github.com/buzdyk/watchtower.git");
    await createGitHub({ env, exec }).findRelease({ cwd: "/cli", tag: "release-3" });
    expect(exec).toHaveBeenLastCalledWith("gh", ["api", "repos/buzdyk/watchtower/releases/tags/release-3", "--jq", ".html_url"], opts);
    const other = withOrigin(() => `${url}\n`, "https://gitlab.com/buzdyk/watchtower.git");
    for (const call of [
      () => createGitHub({ env, exec: other }).tagCommit({ cwd: "/cli", tag: "release-3" }),
      () => createGitHub({ env, exec: other }).findRelease({ cwd: "/cli", tag: "release-3" }),
      () => createGitHub({ env, exec: other }).latestRelease({ cwd: "/cli" }),
      () => createGitHub({ env, exec: other }).createRelease({ cwd: "/cli", tag: "release-3", sha, notes: "n", latest: true }),
    ]) {
      await expect(call()).rejects.toThrow("the origin of /cli is not a GitHub repo");
    }
    expect(other.mock.calls.every(([file]) => file === "git")).toBe(true);
  });
});
