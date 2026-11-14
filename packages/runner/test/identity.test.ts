import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkoutCommit, readRunnerIdentity, runnerHost } from "../src/identity.ts";
import type { ExecFn } from "../src/worktree.ts";

const commit = "c".repeat(40);
const digest = "d".repeat(64);

// A directory with a DIGEST file of the given text, or none.
function root(digestText?: string) {
  const dir = mkdtempSync(join(tmpdir(), "wt-identity-"));
  if (digestText !== undefined) writeFileSync(join(dir, "DIGEST"), digestText);
  return dir;
}

// git rev-parse --show-toplevel HEAD at top, or a failure as out of a git checkout.
const git = (top: string | null): ExecFn & ReturnType<typeof vi.fn> =>
  vi.fn(async () => {
    if (top === null) throw Object.assign(new Error("fatal: not a git repository"), { stderr: "fatal: not a git repository" });
    return { stdout: `${top}\n${commit}\n`, stderr: "" };
  }) as never;

describe("the host of the runner", () => {
  it("is WATCHTOWER_HOST when it is set and not empty", () => {
    expect(runnerHost({ WATCHTOWER_HOST: "greg-laptop" }, () => "container-1")).toBe("greg-laptop");
  });

  it.each([
    ["not set", {}],
    ["empty", { WATCHTOWER_HOST: "" }],
    ["only spaces", { WATCHTOWER_HOST: "  " }],
  ])("is the hostname when WATCHTOWER_HOST is %s", (_, env) => {
    expect(runnerHost(env, () => "container-1")).toBe("container-1");
  });

  it("is null when the hostname is empty and WATCHTOWER_HOST is not set", () => {
    expect(runnerHost({}, () => "")).toBeNull();
    expect(runnerHost({ WATCHTOWER_HOST: " " }, () => "")).toBeNull();
  });

  it("keeps the 200 characters that the contract takes", () => {
    expect(runnerHost({ WATCHTOWER_HOST: "h".repeat(250) })).toHaveLength(200);
  });
});

describe("the code version of the runner", () => {
  it("has the DIGEST of the runner package", async () => {
    const dir = root(`${digest}\n`);
    const identity = await readRunnerIdentity({ env: {}, host: () => "box", root: dir, digestFile: join(dir, "DIGEST"), exec: git(null) });
    expect(identity).toEqual({ host: "box", code: { commit: null, digest } });
  });

  it("has no digest for a DIGEST that is not 64 lowercase hex", async () => {
    const dir = root(digest.toUpperCase());
    const identity = await readRunnerIdentity({ env: {}, host: () => "box", root: dir, digestFile: join(dir, "DIGEST"), exec: git(null) });
    expect(identity.code).toEqual({ commit: null, digest: null });
  });

  it("has the commit of HEAD when the runner code is a git checkout", async () => {
    const dir = root();
    const exec = git(dir);
    const identity = await readRunnerIdentity({ env: {}, host: () => "box", root: dir, digestFile: join(dir, "DIGEST"), exec });
    expect(identity.code).toEqual({ commit, digest: null });
    expect(exec).toHaveBeenCalledWith("git", ["rev-parse", "--show-toplevel", "HEAD"], expect.objectContaining({ cwd: dir }));
  });

  it("has both in a git checkout with a DIGEST", async () => {
    const dir = root(digest);
    const identity = await readRunnerIdentity({ env: {}, host: () => "box", root: dir, digestFile: join(dir, "DIGEST"), exec: git(dir) });
    expect(identity.code).toEqual({ commit, digest });
  });

  it("has neither out of a git checkout and with no DIGEST", async () => {
    const dir = root();
    const identity = await readRunnerIdentity({ env: {}, host: () => "box", root: dir, digestFile: join(dir, "DIGEST"), exec: git(null) });
    expect(identity.code).toEqual({ commit: null, digest: null });
  });

  // A runner package in the checkout of a project: the commit of the project is not the code of the runner.
  it("has no commit when the git checkout has its top above the runner code", async () => {
    const top = root();
    const dir = join(top, ".watchtower", "runner");
    mkdirSync(dir, { recursive: true });
    expect(await checkoutCommit(dir, git(top))).toBeNull();
    expect(await checkoutCommit(top, git(top))).toBe(commit);
  });

  it("reads the commit of this checkout", async () => {
    // The tests run in a git checkout of watchtower: its root is the top of it, or a worktree of it.
    expect((await readRunnerIdentity()).code.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});
