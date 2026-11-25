import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError, makeTeamToken, TokenSelf } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkoutRepo, checkToken, ensureTokenClone, tokenPayload, tokenRepoPath, watchtowerHome } from "../src/token.ts";
import type { ExecFn } from "../src/worktree.ts";

const token = makeTeamToken({ team: "NS" });

// The checkout of the project that the bin started in, and its origin.
const CHECKOUT = "/srv/nest-scout";
const ORIGIN = "https://github.com/buzdyk/nest-scout.git";

// An exec that answers git remote get-url origin in the checkout with the URL, and gives each other call to exec. The
// mock of exec does not see the read of the origin of the checkout.
const withCheckout =
  (exec: ExecFn, url = ORIGIN): ExecFn =>
  async (file, args, options) =>
    file === "git" && options.cwd === CHECKOUT && args.join(" ") === "remote get-url origin"
      ? { stdout: `${url}\n`, stderr: "" }
      : exec(file, args, options);

describe("tokenPayload", () => {
  it("gives the team of a team token, and undefined for the global token or no token", () => {
    expect(tokenPayload({ WATCHTOWER_TOKEN: token })).toEqual({ team: "NS" });
    expect(tokenPayload({ WATCHTOWER_TOKEN: "global-secret" })).toBeUndefined();
    expect(tokenPayload({ WATCHTOWER_TOKEN: "" })).toBeUndefined();
    expect(tokenPayload({})).toBeUndefined();
  });
});

describe("watchtowerHome", () => {
  it("is WATCHTOWER_HOME, else $HOME/.watchtower", () => {
    expect(watchtowerHome({ WATCHTOWER_HOME: "/srv/wt", HOME: "/h" })).toBe("/srv/wt");
    expect(watchtowerHome({ HOME: "/h" })).toBe("/h/.watchtower");
  });

  it("throws when the path is not absolute: no HOME, an empty HOME, a relative HOME or WATCHTOWER_HOME", () => {
    const noHome = "WATCHTOWER_HOME is not set and HOME is not an absolute path.";
    expect(() => watchtowerHome({ HOME: "" })).toThrow(noHome);
    expect(() => watchtowerHome({})).toThrow(noHome);
    expect(() => watchtowerHome({ HOME: "home/dev" })).toThrow(noHome);
    expect(() => watchtowerHome({ WATCHTOWER_HOME: "wt", HOME: "/h" })).toThrow("WATCHTOWER_HOME is not an absolute path.");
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

describe("checkoutRepo", () => {
  it("gives owner/name of the origin of WATCHTOWER_CHECKOUT, in the https, ssh and scp forms", async () => {
    for (const url of [ORIGIN, "ssh://git@github.com/buzdyk/nest-scout.git", "git@github.com:buzdyk/nest-scout"]) {
      const exec = vi.fn<ExecFn>();
      expect(await checkoutRepo({ WATCHTOWER_CHECKOUT: CHECKOUT }, withCheckout(exec, url))).toBe("buzdyk/nest-scout");
      expect(exec).not.toHaveBeenCalled();
    }
  });

  it("throws one line when WATCHTOWER_CHECKOUT is not set", async () => {
    await expect(checkoutRepo({}, vi.fn<ExecFn>())).rejects.toThrow(
      "WATCHTOWER_CHECKOUT is not set: start the runner with watchtower start in a checkout of the project, or set WATCHTOWER_REPO.",
    );
  });

  it("throws one line, with no URL, when the origin is not on GitHub or does not read", async () => {
    const other = checkoutRepo({ WATCHTOWER_CHECKOUT: CHECKOUT }, withCheckout(vi.fn<ExecFn>(), "https://user:secret@gitlab.com/a/b.git"));
    await expect(other).rejects.toThrow(`the origin of the checkout ${CHECKOUT} of WATCHTOWER_CHECKOUT is not a GitHub repo.`);
    await expect(other).rejects.not.toThrow("secret");
    const none = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed: git remote"), { stderr: "error: No such remote 'origin'\n" });
    });
    await expect(checkoutRepo({ WATCHTOWER_CHECKOUT: CHECKOUT }, none)).rejects.toThrow(
      `the checkout ${CHECKOUT} of WATCHTOWER_CHECKOUT has no origin that git can read (error: No such remote 'origin').`,
    );
  });
});

describe("ensureTokenClone", () => {
  // ensureTokenClone with the checkout of the project in the env, and its origin.
  const clone = (env: NodeJS.ProcessEnv, exec: ExecFn) => ensureTokenClone({ WATCHTOWER_CHECKOUT: CHECKOUT, ...env }, withCheckout(exec));

  const homes: string[] = [];
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-home-"));
    homes.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A fake gh repo clone: makes the .git of the clone at its last argument. A git call (the config of the clone) exits 0.
  const ghClone = (fail?: { stderr: string }) =>
    vi.fn<ExecFn>(async (file, args) => {
      if (file !== "gh") return { stdout: "", stderr: "" };
      mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      if (fail) throw Object.assign(new Error("Command failed: gh repo clone"), fail);
      return { stdout: "", stderr: "" };
    });

  it("clones the repo of the origin of the checkout with gh when the path has no clone, with the env of the runner", async () => {
    const dir = home();
    const env = { WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir, GH_TOKEN: "gh" };
    const exec = ghClone();
    expect(await clone(env, exec)).toBe(`clone: buzdyk/nest-scout in ${dir}/repos/nest-scout`);
    expect(exec.mock.calls.map(([file]) => file)).toEqual(["gh", "git", "git"]);
    const [file, args, options] = exec.mock.calls[0]!;
    expect([file, args.slice(0, 3)]).toEqual(["gh", ["repo", "clone", "buzdyk/nest-scout"]]);
    expect(options.env.GH_TOKEN).toBe("gh");
  });

  it("clones into a temporary directory next to the path, and the path has the clone only after gh exits 0", async () => {
    const dir = home();
    const final = `${dir}/repos/nest-scout`;
    let atCall: boolean | undefined;
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file !== "gh") return { stdout: "", stderr: "" };
      atCall = existsSync(final);
      mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      return { stdout: "", stderr: "" };
    });
    await clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec);
    const target = exec.mock.calls[0]![1].at(-1)!;
    expect(target).not.toBe(final);
    expect(target.startsWith(`${dir}/repos/`)).toBe(true);
    expect(atCall).toBe(false);
    expect(existsSync(join(final, ".git"))).toBe(true);
    expect(readdirSync(`${dir}/repos`)).toEqual(["nest-scout"]);
  });

  it("leaves no clone at the path and no temporary directory when the clone fails partway", async () => {
    const dir = home();
    const exec = ghClone({ stderr: "Cloning into 'x'...\nerror: RPC failed\n" });
    await expect(clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec)).rejects.toThrow("failed: error: RPC failed");
    expect(existsSync(`${dir}/repos/nest-scout/.git`)).toBe(false);
    expect(readdirSync(`${dir}/repos`)).toEqual([]);
  });

  it("sets the credential helper of gh in the local config of the clone in the temporary directory, before the rename", async () => {
    const dir = home();
    const final = `${dir}/repos/nest-scout`;
    const atConfig: boolean[] = [];
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "git") atConfig.push(existsSync(final));
      else mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      return { stdout: "", stderr: "" };
    });
    const env = { WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir, GH_TOKEN: "gh" };
    await clone(env, exec);
    const temp = exec.mock.calls[0]![1].at(-1)!;
    expect(exec.mock.calls.slice(1).map(([file, args, options]) => [file, args, options.cwd])).toEqual([
      ["git", ["config", "--local", "credential.https://github.com.helper", ""], temp],
      ["git", ["config", "--local", "--add", "credential.https://github.com.helper", "!gh auth git-credential"], temp],
    ]);
    expect(exec.mock.calls[2]![2].env.GH_TOKEN).toBe("gh");
    expect(atConfig).toEqual([false, false]);
    expect(existsSync(join(final, ".git"))).toBe(true);
  });

  it("leaves no clone at the path and no temporary directory when the config of the credential helper fails", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "git") throw Object.assign(new Error("Command failed: git config"), { stderr: "error: could not lock config file\n" });
      mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      return { stdout: "", stderr: "" };
    });
    const failed = clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec);
    await expect(failed).rejects.toThrow(
      "clone: git config credential.https://github.com.helper in the clone of buzdyk/nest-scout failed: error: could not lock config file",
    );
    await expect(failed).rejects.toThrow(/^[^\n]+$/);
    expect(existsSync(`${dir}/repos/nest-scout/.git`)).toBe(false);
    expect(readdirSync(`${dir}/repos`)).toEqual([]);
  });

  it("removes the temporary directory of an earlier clone that stopped partway before a new clone", async () => {
    const dir = home();
    mkdirSync(`${dir}/repos/.nest-scout.clone-1/.git`, { recursive: true });
    mkdirSync(`${dir}/repos/other`, { recursive: true });
    await clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, ghClone());
    expect(readdirSync(`${dir}/repos`).sort()).toEqual(["nest-scout", "other"]);
  });

  // A fake git remote get-url origin with the URL.
  const origin = (url: string) =>
    vi.fn<ExecFn>(async (file, args) => {
      if (file !== "git" || args.join(" ") !== "remote get-url origin") throw new Error(`unexpected ${file} ${args.join(" ")}`);
      return { stdout: `${url}\n`, stderr: "" };
    });

  it("does not clone when the path has a clone of the repo of the checkout, with the origin in any case", async () => {
    const dir = home();
    mkdirSync(join(dir, "repos/nest-scout/.git"), { recursive: true });
    for (const url of ["https://github.com/buzdyk/nest-scout.git", "git@github.com:Buzdyk/Nest-Scout.git"]) {
      const exec = origin(url);
      expect(await clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec)).toBeUndefined();
      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![2].cwd).toBe(`${dir}/repos/nest-scout`);
    }
  });

  it("stops the start when the clone at the path has the origin of another repo", async () => {
    const dir = home();
    mkdirSync(join(dir, "repos/nest-scout/.git"), { recursive: true });
    const exec = origin("https://x-access-token:secret@github.com/other/nest-scout.git");
    const failed = clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec);
    await expect(failed).rejects.toThrow(
      `clone: the clone at ${dir}/repos/nest-scout has the origin other/nest-scout, not the repo buzdyk/nest-scout of WATCHTOWER_CHECKOUT.`,
    );
    await expect(failed).rejects.not.toThrow("secret");
    expect(exec.mock.calls.map(([file]) => file)).toEqual(["git"]);
  });

  it("stops the start with one line when a team token has no checkout to read the repo from", async () => {
    const dir = home();
    await expect(ensureTokenClone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, vi.fn<ExecFn>())).rejects.toThrow(
      "WATCHTOWER_CHECKOUT is not set",
    );
  });

  it("does not clone with WATCHTOWER_REPO set, with the global token, or with no token", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>();
    for (const env of [
      { WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir, WATCHTOWER_REPO: "/srv/app" },
      { WATCHTOWER_TOKEN: "global-secret", WATCHTOWER_HOME: dir },
      { WATCHTOWER_HOME: dir },
    ]) {
      expect(await clone(env, exec)).toBeUndefined();
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it("throws one line with the last line of the error of gh when the clone fails", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed: gh repo clone"), { stderr: "Cloning...\nGraphQL: Could not resolve to a Repository\n" });
    });
    const failed = clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec);
    await expect(failed).rejects.toThrow(
      `clone: gh repo clone buzdyk/nest-scout ${dir}/repos/nest-scout failed: GraphQL: Could not resolve to a Repository`,
    );
    await expect(failed).rejects.toThrow(/^[^\n]+$/);
  });

  it("keeps the fatal: line of git, not the last line of gh, when the clone fails", async () => {
    const dir = home();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed: gh repo clone"), {
        stderr: "Cloning into 'x'...\nfatal: destination path 'x' already exists and is not an empty directory.\nfailed to run git: exit status 128\n",
      });
    });
    await expect(clone({ WATCHTOWER_TOKEN: token, WATCHTOWER_HOME: dir }, exec)).rejects.toThrow(
      "failed: fatal: destination path 'x' already exists and is not an empty directory.",
    );
  });
});

describe("checkToken", () => {
  const client = (self: () => Promise<{ team: string | null }>) =>
    ({ token: { self: vi.fn(self) } }) as unknown as Parameters<typeof checkToken>[1];

  it("passes when the api gives the team of the payload", async () => {
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, client(async () => ({ team: "NS" })))).resolves.toBeUndefined();
  });

  it("stops the start on a 401 of GET /token", async () => {
    const api = client(async () => {
      throw new ApiRequestError(401, { error: "unauthorized" });
    });
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, api)).rejects.toThrow("the api refuses WATCHTOWER_TOKEN.");
  });

  it("stops the start when the team of the answer is not the team of the payload", async () => {
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, client(async () => ({ team: "WT" })))).rejects.toThrow(
      "the api gives team WT for WATCHTOWER_TOKEN, not team NS of its payload.",
    );
  });

  it("names a parse failure of the answer of GET /token in one line", async () => {
    const api = client(async () => TokenSelf.parse({}));
    await expect(checkToken({ WATCHTOWER_TOKEN: token }, api)).rejects.toThrow("GET /token failed: the answer does not parse.");
  });

  it("makes no call with the global token or no token", async () => {
    const api = client(async () => ({ team: null }));
    await checkToken({ WATCHTOWER_TOKEN: "global-secret" }, api);
    await checkToken({}, api);
    expect(api.token.self).not.toHaveBeenCalled();
  });
});
