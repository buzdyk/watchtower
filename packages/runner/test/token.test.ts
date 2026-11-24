import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError, makeTeamToken } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkToken, ensureTokenClone, tokenPayload, tokenRepoPath } from "../src/token.ts";
import type { ExecFn } from "../src/worktree.ts";

const token = makeTeamToken({ team: "NS", repo: "buzdyk/nest-scout" });

describe("tokenPayload", () => {
  it("gives the team and the repo of a team token, and undefined for the global token or no token", () => {
    expect(tokenPayload({ WATCHTOWER_TOKEN: token })).toEqual({ team: "NS", repo: "buzdyk/nest-scout" });
    expect(tokenPayload({ WATCHTOWER_TOKEN: "global-secret" })).toBeUndefined();
    expect(tokenPayload({ WATCHTOWER_TOKEN: "" })).toBeUndefined();
    expect(tokenPayload({})).toBeUndefined();
  });
});

describe("tokenRepoPath", () => {
  it("is $WATCHTOWER_HOME/repos/<name of the repo>, with the default home $HOME/.watchtower", () => {
    expect(tokenRepoPath({ WATCHTOWER_HOME: "/srv/wt" }, "buzdyk/nest-scout")).toBe("/srv/wt/repos/nest-scout");
    expect(tokenRepoPath({ HOME: "/home/dev" }, "buzdyk/nest-scout")).toBe("/home/dev/.watchtower/repos/nest-scout");
  });

  it("throws on a repo name that is no directory", () => {
    expect(() => tokenRepoPath({ WATCHTOWER_HOME: "/srv/wt" }, "buzdyk/..")).toThrow("has no name for a directory");
  });
});

describe("ensureTokenClone", () => {
  const homes: string[] = [];
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-home-"));
    homes.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("clones the repo of the token with gh when the path has no clone, with the env of the runner", async () => {
    const dir = home();
    const env = { WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir, GH_TOKEN: "gh" };
    const exec = vi.fn<ExecFn>(async () => ({ stdout: "", stderr: "" }));
    expect(await ensureTokenClone(env, exec)).toBe(`clone: buzdyk/nest-scout in ${dir}/repos/nest-scout`);
    expect(exec).toHaveBeenCalledOnce();
    const [file, args, options] = exec.mock.calls[0]!;
    expect([file, args]).toEqual(["gh", ["repo", "clone", "buzdyk/nest-scout", `${dir}/repos/nest-scout`]]);
    expect(options.env.GH_TOKEN).toBe("gh");
  });

  it("does not clone when the path has a clone", async () => {
    const dir = home();
    mkdirSync(join(dir, "repos/nest-scout/.git"), { recursive: true });
    const exec = vi.fn<ExecFn>();
    expect(await ensureTokenClone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec)).toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
  });

  it("does not clone with WATCHTOWER_REPO set, with the global token, or with no token", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>();
    for (const env of [
      { WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir, WATCHTOWER_REPO: "/srv/app" },
      { WATCHTOWER_TOKEN: "global-secret", WATCHTOWER_HOME: dir },
      { WATCHTOWER_HOME: dir },
    ]) {
      expect(await ensureTokenClone(env, exec)).toBeUndefined();
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it("throws one line with the last line of the error of gh when the clone fails", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed: gh repo clone"), { stderr: "Cloning...\nGraphQL: Could not resolve to a Repository\n" });
    });
    const failed = ensureTokenClone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec);
    await expect(failed).rejects.toThrow(
      `clone: gh repo clone buzdyk/nest-scout ${dir}/repos/nest-scout failed: GraphQL: Could not resolve to a Repository`,
    );
    await expect(failed).rejects.toThrow(/^[^\n]+$/);
  });
});

describe("checkToken", () => {
  const client = (self: () => Promise<{ team: string | null; repo: string | null }>) =>
    ({ token: { self: vi.fn(self) } }) as unknown as Parameters<typeof checkToken>[1];

  it("passes when the api gives the team and the repo of the payload", async () => {
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, client(async () => ({ team: "NS", repo: "buzdyk/nest-scout" })))).resolves.toBeUndefined();
  });

  it("stops the start on a 401 of GET /token", async () => {
    const api = client(async () => {
      throw new ApiRequestError(401, { error: "unauthorized" });
    });
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, api)).rejects.toThrow("the api refuses WATCHTOWER_TOKEN.");
  });

  it("stops the start when the team or the repo of the answer is not the one of the payload", async () => {
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, client(async () => ({ team: "WT", repo: "buzdyk/nest-scout" })))).rejects.toThrow(
      "the api gives team WT and repo buzdyk/nest-scout for WATCHTOWER_TOKEN, not team NS and repo buzdyk/nest-scout of its payload.",
    );
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, client(async () => ({ team: "NS", repo: "buzdyk/other" })))).rejects.toThrow(
      "not team NS and repo buzdyk/nest-scout of its payload.",
    );
  });

  it("makes no call with the global token or no token", async () => {
    const api = client(async () => ({ team: null, repo: null }));
    await checkToken({ WATCHTOWER_TOKEN: "global-secret" }, api);
    await checkToken({}, api);
    expect(api.token.self).not.toHaveBeenCalled();
  });
});
