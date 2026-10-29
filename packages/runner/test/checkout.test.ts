import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCheckout, toReport } from "../src/checkout.ts";
import type { ExecFn } from "../src/worktree.ts";

const env = { PATH: "/bin" };
const OLD = "1111111aaaaaaaa";
const NEW = "2222222bbbbbbbb";

type Answers = {
  branch?: string;
  status?: string;
  stacks?: unknown[] | Error;
  head?: string;
  origin?: string;
  ancestor?: boolean;
  // An error of git merge-base other than exit 1, which says that HEAD is not an ancestor.
  mergeBase?: Error;
  fetch?: Error;
  merge?: Error;
  // The output of git rev-list --count, or the error of git.
  behind?: string | Error;
};

function setup(answers: Answers = {}) {
  const { branch = "main", status = "", stacks = [], head = OLD, origin = NEW, ancestor = true } = answers;
  const exec = vi.fn<ExecFn>(async (file, args) => {
    const out = (stdout: string) => ({ stdout, stderr: "" });
    if (file === "docker") {
      if (stacks instanceof Error) throw stacks;
      return out(JSON.stringify(stacks));
    }
    switch (args[0]) {
      case "rev-parse":
        if (args[1] === "--abbrev-ref") return out(`${branch}\n`);
        return out(`${args[1] === "HEAD" ? head : origin}\n`);
      case "status":
        return out(status);
      case "fetch":
        if (answers.fetch) throw answers.fetch;
        return out("");
      case "merge-base":
        if (answers.mergeBase) throw answers.mergeBase;
        if (!ancestor) throw Object.assign(new Error("exit 1"), { code: 1, stderr: "" });
        return out("");
      case "merge":
        if (answers.merge) throw answers.merge;
        return out("");
      case "rev-list": {
        const { behind = "5" } = answers;
        if (behind instanceof Error) throw behind;
        return out(`${behind}\n`);
      }
      default:
        throw new Error(`unexpected git ${args.join(" ")}`);
    }
  });
  const checkout = createCheckout({ repo: "/repo", base: "main", env, exec });
  const gitCalls = () => exec.mock.calls.filter(([file]) => file === "git").map(([, args]) => args);
  return { exec, checkout, gitCalls };
}

describe("createCheckout", () => {
  it("fetches the base and fast-forwards the checkout, with no password prompt and a time limit on the fetch", async () => {
    const { exec, checkout, gitCalls } = setup();
    expect(await checkout.update()).toEqual({ status: "updated", from: OLD, to: NEW });
    expect(gitCalls()).toContainEqual(["merge", "--ff-only", "--quiet", "origin/main"]);
    const fetch = exec.mock.calls.find(([, args]) => args[0] === "fetch")!;
    expect(fetch[1]).toEqual(["fetch", "--quiet", "origin", "main"]);
    expect(fetch[2]).toEqual({ cwd: "/repo", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 });
  });

  it("changes nothing when the checkout is at origin/main", async () => {
    const { checkout, gitCalls } = setup({ origin: OLD });
    expect(await checkout.update()).toEqual({ status: "current", commit: OLD });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("skips a checkout on another branch", async () => {
    const { checkout } = setup({ branch: "greg/wt-12" });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "the checkout is on greg/wt-12, not main",
      commit: OLD,
      behind: 5,
    });
  });

  it("skips a checkout with uncommitted changes, and reads the tracked files only", async () => {
    const { checkout, gitCalls } = setup({ status: " M README.md\n" });
    expect(await checkout.update()).toEqual({ status: "skipped", reason: "the checkout has uncommitted changes", commit: OLD, behind: 5 });
    expect(gitCalls()).toContainEqual(["status", "--porcelain", "--untracked-files=no"]);
  });

  it("skips while a compose stack of the checkout runs, so that no stack restarts", async () => {
    const { checkout, gitCalls } = setup({
      stacks: [
        { Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" },
        { Name: "watchtower-runner-wt-12", Status: "running(3)", ConfigFiles: "/repo/.worktrees/wt-12/compose.yaml" },
      ],
    });
    expect(await checkout.update()).toMatchObject({ status: "skipped", reason: expect.stringContaining("compose stack") });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("gives current, not a skip, when a compose stack of the checkout runs and the checkout is at origin/main", async () => {
    const { checkout } = setup({
      origin: OLD,
      stacks: [{ Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" }],
    });
    expect(await checkout.update()).toEqual({ status: "current", commit: OLD });
  });

  it("updates when only the stacks of worktrees run, or the stack of the checkout has exited", async () => {
    const { checkout } = setup({
      stacks: [
        { Name: "watchtower", Status: "exited(3)", ConfigFiles: "/repo/compose.yaml" },
        { Name: "watchtower-runner-wt-12", Status: "running(3)", ConfigFiles: "/repo/.worktrees/wt-12/compose.yaml" },
      ],
    });
    expect(await checkout.update()).toMatchObject({ status: "updated" });
  });

  it("updates when the environment has no docker", async () => {
    const { checkout } = setup({ stacks: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }) });
    expect(await checkout.update()).toMatchObject({ status: "updated" });
  });

  it("skips when docker cannot list the stacks", async () => {
    const { checkout } = setup({ stacks: Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" }) });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "docker compose ls failed: Cannot connect to the Docker daemon",
      commit: OLD,
      behind: 5,
    });
  });

  it("lists the stacks with a time limit", async () => {
    const { exec, checkout } = setup();
    await checkout.update();
    const ls = exec.mock.calls.find(([file]) => file === "docker")!;
    expect(ls[1]).toEqual(["compose", "ls", "--format", "json"]);
    expect(ls[2]).toEqual({ cwd: "/repo", env, timeout: 15_000 });
  });

  // At the timeout, execFile kills the child with SIGTERM and rejects with killed. Docker catches the
  // signal and exits 255, so the signal is null and the code is 255.
  it.each([
    ["a child that dies of the signal", { signal: "SIGTERM", code: null }],
    ["docker, which catches the signal and exits 255", { signal: null, code: 255 }],
  ])("skips with the time limit in the reason when docker compose ls times out, for %s", async (_, exit) => {
    const killed = Object.assign(new Error("Command failed: docker compose ls --format json"), {
      killed: true,
      ...exit,
      stderr: "",
    });
    const { checkout, gitCalls } = setup({ stacks: killed });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "docker compose ls timed out after 15s",
      commit: OLD,
      behind: 5,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("skips when main has commits that origin/main does not have, and merges nothing", async () => {
    const { checkout, gitCalls } = setup({ ancestor: false });
    expect(await checkout.update()).toMatchObject({ status: "skipped", reason: "main has commits that origin/main does not have" });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("skips with the error of git, not commits that origin/main does not have, when merge-base fails with another exit", async () => {
    const { checkout, gitCalls } = setup({ mergeBase: Object.assign(new Error("exit 128"), { code: 128, stderr: "fatal: bad object" }) });
    expect(await checkout.update()).toEqual({ status: "skipped", reason: "fatal: bad object", commit: OLD, behind: 5 });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("skips with the error of git when the fetch or the fast-forward fails, and says that the fetch failed", async () => {
    const fetch = setup({ fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }) });
    expect(await fetch.checkout.update()).toEqual({
      status: "skipped",
      reason: "git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
    const merge = setup({ merge: Object.assign(new Error("exit 1"), { stderr: "error: untracked file would be overwritten" }) });
    expect(await merge.checkout.update()).toMatchObject({ status: "skipped", reason: "error: untracked file would be overwritten" });
  });

  it("fetches before it checks, and counts the commits of origin/main that HEAD does not have on a skip", async () => {
    const { checkout, gitCalls } = setup({ status: " M README.md\n", behind: "12" });
    expect(await checkout.update()).toMatchObject({ status: "skipped", commit: OLD, behind: 12 });
    expect(gitCalls()).toContainEqual(["rev-list", "--count", "HEAD..origin/main"]);
    const calls = gitCalls().map((a) => a[0]);
    expect(calls[0]).toBe("fetch");
    expect(calls.indexOf("rev-list")).toBeGreaterThan(calls.indexOf("fetch"));
  });

  it("keeps the reason of a skip when the fetch fails, adds the error of the fetch, and gives no count against the old origin/main", async () => {
    const { checkout, gitCalls } = setup({
      status: " M README.md\n",
      fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }),
    });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "the checkout has uncommitted changes; git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("rev-list");
  });

  it("adds the error of the fetch to the reason of a skip when docker also fails", async () => {
    const { checkout } = setup({
      stacks: Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" }),
      fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }),
    });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "docker compose ls failed: Cannot connect to the Docker daemon; git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
  });

  it("gives no count when git counts something that is not a number", async () => {
    const { checkout } = setup({ status: " M README.md\n", behind: "warning: refname is ambiguous" });
    expect(await checkout.update()).toMatchObject({ status: "skipped", reason: "the checkout has uncommitted changes", behind: null });
  });

  it("counts after the fetch when main has diverged", async () => {
    const { checkout, gitCalls } = setup({ ancestor: false, behind: "2" });
    expect(await checkout.update()).toMatchObject({ status: "skipped", commit: OLD, behind: 2 });
    const calls = gitCalls().map((a) => a[0]);
    expect(calls.indexOf("rev-list")).toBeGreaterThan(calls.indexOf("fetch"));
  });

  it("gives no count when git cannot count, and keeps the reason", async () => {
    const { checkout } = setup({
      status: " M README.md\n",
      behind: Object.assign(new Error("exit 128"), { stderr: "fatal: bad revision 'HEAD..origin/main'" }),
    });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "the checkout has uncommitted changes",
      commit: OLD,
      behind: null,
    });
  });

  it("checks with a fetch and changes no file, and gives a skip with the reason", async () => {
    const { checkout, gitCalls } = setup({ behind: "3" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "a turn runs in the checkout",
      commit: OLD,
      behind: 3,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("gives current when a check finds the checkout on main at origin/main with no local changes", async () => {
    const { checkout, gitCalls } = setup({ origin: OLD, behind: "0" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({ status: "current", commit: OLD });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("gives a skip when a check finds the checkout at origin/main but on another branch, or with local changes", async () => {
    const branch = setup({ origin: OLD, branch: "greg/wt-12", behind: "0" });
    expect(await branch.checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "the checkout is on greg/wt-12, not main (a turn runs in the checkout)",
      commit: OLD,
      behind: 0,
    });
    const changes = setup({ origin: OLD, status: " M README.md\n", behind: "0" });
    expect(await changes.checkout.check("a turn runs in the checkout")).toMatchObject({ status: "skipped", behind: 0 });
  });

  it("gives a skip when a check finds the checkout on another branch with no missing commits", async () => {
    const { checkout } = setup({ branch: "greg/wt-12", behind: "0" });
    expect(await checkout.check("a turn runs in the checkout")).toMatchObject({ status: "skipped", behind: 0 });
  });

  it("gives the branch of the checkout and the reason of the check when a check finds the checkout on another branch", async () => {
    const { checkout } = setup({ branch: "greg/wt-12", behind: "3" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "the checkout is on greg/wt-12, not main (a turn runs in the checkout)",
      commit: OLD,
      behind: 3,
    });
  });

  it("gives the local changes and the reason of the check when a check finds a checkout with uncommitted changes", async () => {
    const { checkout } = setup({ status: " M README.md\n", behind: "3" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "the checkout has uncommitted changes (a turn runs in the checkout)",
      commit: OLD,
      behind: 3,
    });
  });

  it("gives the local changes, the reason of the check and the error of the fetch when the fetch of a check fails", async () => {
    const { checkout } = setup({
      status: " M README.md\n",
      fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }),
    });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "the checkout has uncommitted changes (a turn runs in the checkout); git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
  });

  it("gives the base with commits that origin/main does not have and the reason of the check when a check finds it", async () => {
    const { checkout, gitCalls } = setup({ ancestor: false, behind: "2" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "main has commits that origin/main does not have (a turn runs in the checkout)",
      commit: OLD,
      behind: 2,
    });
    expect(gitCalls()).toContainEqual(["merge-base", "--is-ancestor", OLD, NEW]);
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("gives the blocker, not the base with commits that origin/main does not have, when a check finds the checkout on another branch", async () => {
    const { checkout, gitCalls } = setup({ branch: "greg/wt-12", ancestor: false, behind: "2" });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "the checkout is on greg/wt-12, not main (a turn runs in the checkout)",
      commit: OLD,
      behind: 2,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge-base");
  });

  it("gives only the reason of the check when a check finds main behind origin/main only", async () => {
    const { checkout, gitCalls } = setup({ behind: "3" });
    expect(await checkout.check("a turn runs in the checkout")).toMatchObject({ reason: "a turn runs in the checkout", behind: 3 });
    expect(gitCalls().map((a) => a[0])).toContain("merge-base");
  });

  it("keeps only the reason of the check, not commits that origin/main does not have, when merge-base fails with another exit", async () => {
    const { checkout } = setup({ mergeBase: Object.assign(new Error("exit 128"), { code: 128, stderr: "fatal: bad object" }) });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "a turn runs in the checkout",
      commit: OLD,
      behind: 5,
    });
  });

  it("runs no merge-base in a check after a failed fetch", async () => {
    const { checkout, gitCalls } = setup({
      ancestor: false,
      fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }),
    });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "a turn runs in the checkout; git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge-base");
  });

  it("keeps the reason of a check when the fetch fails, adds the error of the fetch, and gives no count", async () => {
    const { checkout } = setup({ fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }) });
    expect(await checkout.check("a turn runs in the checkout")).toEqual({
      status: "skipped",
      reason: "a turn runs in the checkout; git fetch failed: fatal: unable to access",
      commit: OLD,
      behind: null,
    });
  });

  describe("a check with a compose stack", () => {
    const TURN = "a turn runs in the checkout";
    const STACK = "a compose stack of the checkout is up, and new files would restart it";
    const up = [{ Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" }];
    const fetch = Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" });

    it("gives current when the checkout is at origin/main and its stack is up", async () => {
      const { checkout } = setup({ origin: OLD, stacks: up, behind: "0" });
      expect(await checkout.check(TURN)).toEqual({ status: "current", commit: OLD });
    });

    it("gives the stack and the reason of the check when the checkout is behind and its stack is up", async () => {
      const { checkout, gitCalls } = setup({ stacks: up, behind: "3" });
      expect(await checkout.check(TURN)).toEqual({ status: "skipped", reason: `${STACK} (${TURN})`, commit: OLD, behind: 3 });
      expect(gitCalls().map((a) => a[0])).not.toContain("merge");
    });

    it("gives the stack, not the commits that origin/main does not have, as the update does", async () => {
      const { checkout } = setup({ stacks: up, ancestor: false, behind: "2" });
      expect(await checkout.check(TURN)).toEqual({ status: "skipped", reason: `${STACK} (${TURN})`, commit: OLD, behind: 2 });
    });

    it.each([
      ["only the stacks of worktrees are up", [{ Name: "watchtower-runner-wt-12", Status: "running(3)", ConfigFiles: "/repo/.worktrees/wt-12/compose.yaml" }]],
      ["the environment has no docker", Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })],
    ])("gives only the reason of the check when %s", async (_, stacks) => {
      const { checkout, exec } = setup({ stacks, behind: "3" });
      expect(await checkout.check(TURN)).toEqual({ status: "skipped", reason: TURN, commit: OLD, behind: 3 });
      expect(exec.mock.calls.some(([file]) => file === "docker")).toBe(true);
    });

    it.each([
      ["fails", Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" })],
      ["times out", Object.assign(new Error("Command failed: docker compose ls --format json"), { killed: true, signal: "SIGTERM", code: null, stderr: "" })],
    ])("gives only the reason of the check when docker compose ls %s", async (_, stacks) => {
      const { checkout, exec } = setup({ stacks, behind: "3" });
      expect(await checkout.check(TURN)).toEqual({ status: "skipped", reason: TURN, commit: OLD, behind: 3 });
      expect(exec.mock.calls.some(([file]) => file === "docker")).toBe(true);
    });

    it("gives only the reason of the check, not the commits that origin/main does not have, when docker compose ls fails, as the update does", async () => {
      const stacks = Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" });
      const { checkout, gitCalls } = setup({ stacks, ancestor: false, behind: "2" });
      expect(await checkout.check(TURN)).toEqual({ status: "skipped", reason: TURN, commit: OLD, behind: 2 });
      expect(gitCalls().map((a) => a[0])).not.toContain("merge-base");
    });

    it("gives the stack, the reason of the check and the error of the fetch when the fetch fails and the stack is up", async () => {
      const { checkout } = setup({ stacks: up, fetch });
      expect(await checkout.check(TURN)).toEqual({
        status: "skipped",
        reason: `${STACK} (${TURN}); git fetch failed: fatal: unable to access`,
        commit: OLD,
        behind: null,
      });
    });

    it("gives the reason of the check and the error of the fetch when the fetch fails and no stack is up", async () => {
      const { checkout, exec } = setup({ fetch });
      expect(await checkout.check(TURN)).toEqual({
        status: "skipped",
        reason: `${TURN}; git fetch failed: fatal: unable to access`,
        commit: OLD,
        behind: null,
      });
      expect(exec.mock.calls.some(([file]) => file === "docker")).toBe(true);
    });

    it("gives the reason of the check and the error of the fetch, not the error of docker compose ls, when the fetch fails and docker compose ls fails", async () => {
      const stacks = Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" });
      const { checkout, exec } = setup({ fetch, stacks });
      expect(await checkout.check(TURN)).toEqual({
        status: "skipped",
        reason: `${TURN}; git fetch failed: fatal: unable to access`,
        commit: OLD,
        behind: null,
      });
      expect(exec.mock.calls.some(([file]) => file === "docker")).toBe(true);
    });
  });

  describe("the local blockers, before the fetch", () => {
    const stack = [{ Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" }];
    const changes = " M README.md\n";

    it("reads the branch, the changes to tracked files and the stacks, with no fetch", async () => {
      expect(await setup({ branch: "greg/wt-12", stacks: stack }).checkout.blocked()).toBe("the checkout is on greg/wt-12, not main");
      expect(await setup({ status: changes, stacks: stack }).checkout.blocked()).toBe("the checkout has uncommitted changes");
      expect(await setup({ stacks: stack }).checkout.blocked()).toMatch(/compose stack/);
      const { exec, checkout } = setup();
      expect(await checkout.blocked()).toBeNull();
      expect(exec.mock.calls.map(([, args]) => args[0])).not.toContain("fetch");
    });

    it("reads the stacks only when the branch and the files do not block", async () => {
      const { exec, checkout } = setup({ status: changes });
      await checkout.blocked();
      expect(exec.mock.calls.map(([file]) => file)).not.toContain("docker");
    });

    it("throws when docker compose ls times out", async () => {
      const killed = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM", code: null });
      await expect(setup({ stacks: killed }).checkout.blocked()).rejects.toThrow("docker compose ls timed out after 15s");
    });

    it("skips after the fetch with the count, and merges nothing", async () => {
      const { checkout, gitCalls } = setup({ status: changes, behind: "4" });
      expect(await checkout.skip("the checkout has uncommitted changes")).toEqual({
        status: "skipped",
        reason: "the checkout has uncommitted changes",
        commit: OLD,
        behind: 4,
      });
      const calls = gitCalls().map((a) => a[0]);
      expect(calls[0]).toBe("fetch");
      expect(calls).not.toContain("merge");
    });

    it("never fast-forwards, also when the checkout no longer has the blocker", async () => {
      const { checkout, gitCalls } = setup();
      expect(await checkout.skip("the checkout is on greg/wt-12, not main")).toMatchObject({ status: "skipped", behind: 5 });
      expect(gitCalls().map((a) => a[0])).not.toContain("merge");
    });

    it("gives current for a checkout with only a stack that is up, at origin/main after the fetch", async () => {
      const blocked = await setup({ stacks: stack }).checkout.blocked();
      const { checkout, gitCalls } = setup({ stacks: stack, origin: OLD });
      expect(await checkout.skip(blocked!)).toEqual({ status: "current", commit: OLD });
      expect(gitCalls().map((a) => a[0])).not.toContain("merge");
    });

    it("gives no current for a checkout at origin/main when blocked() threw, and keeps its error as the reason", async () => {
      const { checkout, gitCalls } = setup({ origin: OLD, behind: "0" });
      expect(await checkout.skip("docker compose ls timed out after 15s", true)).toEqual({
        status: "skipped",
        reason: "docker compose ls timed out after 15s",
        commit: OLD,
        behind: 0,
      });
      expect(gitCalls().map((a) => a[0])).not.toContain("merge");
    });

    it("skips with the stack and the count when origin/main has new commits", async () => {
      const blocked = await setup({ stacks: stack }).checkout.blocked();
      const { checkout } = setup({ stacks: stack });
      expect(await checkout.skip(blocked!)).toEqual({ status: "skipped", reason: blocked, commit: OLD, behind: 5 });
    });

    it("reads the changes again after the fetch, and gives no current for a checkout that has changes now", async () => {
      const blocked = await setup({ stacks: stack }).checkout.blocked();
      const { checkout } = setup({ stacks: stack, status: changes, origin: OLD, behind: "0" });
      expect(await checkout.skip(blocked!)).toEqual({
        status: "skipped",
        reason: "the checkout has uncommitted changes",
        commit: OLD,
        behind: 0,
      });
    });

    it("reads the branch again after the fetch, and its blocker replaces the blocker of blocked()", async () => {
      const { checkout } = setup({ branch: "greg/wt-12" });
      expect(await checkout.skip("the checkout has uncommitted changes")).toEqual({
        status: "skipped",
        reason: "the checkout is on greg/wt-12, not main",
        commit: OLD,
        behind: 5,
      });
    });

    it("gives no count when the fetch fails, and adds the error of the fetch to the reason", async () => {
      const { checkout, gitCalls } = setup({ stacks: stack, origin: OLD, fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }) });
      expect(await checkout.skip("the checkout has uncommitted changes")).toEqual({
        status: "skipped",
        reason: "the checkout has uncommitted changes; git fetch failed: fatal: unable to access",
        commit: OLD,
        behind: null,
      });
      expect(gitCalls().map((a) => a[0])).not.toContain("rev-list");
    });
  });

  it("counts against the origin of now in a real repo, also when it skips a checkout with changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-checkout-"));
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString().trim();
    const origin = join(dir, "origin.git");
    const repo = join(dir, "repo");
    const other = join(dir, "other");
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    git(dir, "clone", "--quiet", origin, other);
    writeFileSync(join(other, "README.md"), "first\n");
    git(other, "add", "README.md");
    git(other, "commit", "--quiet", "-m", "first");
    git(other, "push", "--quiet", "origin", "HEAD:main");
    git(dir, "clone", "--quiet", origin, repo);
    writeFileSync(join(repo, "README.md"), "local\n");
    for (const n of [1, 2, 3]) git(other, "commit", "--quiet", "--allow-empty", "-m", `change ${n}`);
    git(other, "push", "--quiet", "origin", "HEAD:main");

    const checkout = createCheckout({ repo, base: "main", env: gitEnv });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "the checkout has uncommitted changes",
      commit: git(repo, "rev-parse", "HEAD"),
      behind: 3,
    });
  }, 60_000);

  it("says which base it follows", () => {
    expect(setup().checkout.base).toBe("main");
  });
});

describe("toReport", () => {
  it("puts an update and a current checkout at origin/<base>, with no reason", () => {
    expect(toReport("main", { status: "updated", from: OLD, to: NEW })).toEqual({
      status: "updated",
      base: "main",
      commit: NEW,
      behind: 0,
      reason: null,
    });
    expect(toReport("main", { status: "current", commit: OLD })).toEqual({
      status: "current",
      base: "main",
      commit: OLD,
      behind: 0,
      reason: null,
    });
  });

  it("keeps the commit, the count and the reason of a skip", () => {
    expect(toReport("main", { status: "skipped", reason: "diverged", commit: OLD, behind: null })).toEqual({
      status: "skipped",
      base: "main",
      commit: OLD,
      behind: null,
      reason: "diverged",
    });
  });

  it("gives a skip with an empty reason a reason, since the API needs one", () => {
    expect(toReport("main", { status: "skipped", reason: "", commit: null, behind: null })).toMatchObject({
      status: "skipped",
      reason: "unknown error",
    });
  });
});
