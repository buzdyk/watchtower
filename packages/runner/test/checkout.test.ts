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
        if (!ancestor) throw Object.assign(new Error("exit 1"), { stderr: "" });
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

  it("skips a checkout on another branch, and fetches nothing", async () => {
    const { checkout, gitCalls } = setup({ branch: "greg/wt-12" });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "the checkout is on greg/wt-12, not main",
      commit: OLD,
      behind: 5,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("fetch");
  });

  it("skips a checkout with uncommitted changes, and reads the tracked files only", async () => {
    const { checkout, gitCalls } = setup({ status: " M README.md\n" });
    expect(await checkout.update()).toEqual({ status: "skipped", reason: "the checkout has uncommitted changes", commit: OLD, behind: 5 });
    expect(gitCalls()).toContainEqual(["status", "--porcelain", "--untracked-files=no"]);
    expect(gitCalls().map((a) => a[0])).not.toContain("fetch");
  });

  it("skips while a compose stack of the checkout runs, so that no stack restarts", async () => {
    const { checkout, gitCalls } = setup({
      stacks: [
        { Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" },
        { Name: "watchtower-runner-wt-12", Status: "running(3)", ConfigFiles: "/repo/.worktrees/wt-12/compose.yaml" },
      ],
    });
    expect(await checkout.update()).toMatchObject({ status: "skipped", reason: expect.stringContaining("compose stack") });
    expect(gitCalls().map((a) => a[0])).not.toContain("fetch");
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
    const { checkout, gitCalls } = setup({ stacks: Object.assign(new Error("exit 1"), { stderr: "Cannot connect to the Docker daemon" }) });
    expect(await checkout.update()).toEqual({
      status: "skipped",
      reason: "docker compose ls failed: Cannot connect to the Docker daemon",
      commit: OLD,
      behind: 5,
    });
    expect(gitCalls().map((a) => a[0])).not.toContain("fetch");
  });

  it("skips when main has commits that origin/main does not have, and merges nothing", async () => {
    const { checkout, gitCalls } = setup({ ancestor: false });
    expect(await checkout.update()).toMatchObject({ status: "skipped", reason: "main has commits that origin/main does not have" });
    expect(gitCalls().map((a) => a[0])).not.toContain("merge");
  });

  it("skips with the error of git when the fetch or the fast-forward fails", async () => {
    const fetch = setup({ fetch: Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }) });
    expect(await fetch.checkout.update()).toMatchObject({ status: "skipped", reason: "fatal: unable to access" });
    const merge = setup({ merge: Object.assign(new Error("exit 1"), { stderr: "error: untracked file would be overwritten" }) });
    expect(await merge.checkout.update()).toMatchObject({ status: "skipped", reason: "error: untracked file would be overwritten" });
  });

  it("counts the commits of origin/main that HEAD does not have on a skip, with no fetch", async () => {
    const { checkout, gitCalls } = setup({ status: " M README.md\n", behind: "12" });
    expect(await checkout.update()).toMatchObject({ status: "skipped", commit: OLD, behind: 12 });
    expect(gitCalls()).toContainEqual(["rev-list", "--count", "HEAD..origin/main"]);
    expect(gitCalls().map((a) => a[0])).not.toContain("fetch");
  });

  it("counts after the fetch when main has diverged", async () => {
    const { checkout, gitCalls } = setup({ ancestor: false, behind: "2" });
    expect(await checkout.update()).toMatchObject({ status: "skipped", commit: OLD, behind: 2 });
    const calls = gitCalls().map((a) => a[0]);
    expect(calls.indexOf("rev-list")).toBeGreaterThan(calls.indexOf("fetch"));
  });

  it("gives no count when git cannot count, as before the first fetch, and keeps the reason", async () => {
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
});
