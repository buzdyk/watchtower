import { describe, expect, it, vi } from "vitest";
import type { Exec } from "../src/ops-exec.ts";
import { OP_CHECK, OP_EXECUTE, OP_FINISH } from "../src/ops-names.ts";
import { createProjectReleaseTools, PROJECT_RELEASE_NOTE, RECORD_LINE } from "../src/ops-project-release.ts";
import { createReleaseGit, REF_LOCK_RETRY_LINE } from "../src/ops-release-git.ts";
import { FETCH_STEP, FETCH_TIMEOUT_MS, ORIGIN_READ } from "../src/ops-steps.ts";
import { ASK_QUESTION } from "../src/tools.ts";
import { releaseItem } from "./fakes.ts";
import { callTool, fakeExec, ORIGIN, opsSetup } from "./ops-fakes.ts";

// The release of a project (WT-1171): a fetch in the repo of the runner, then the report, with no other step.
const ORIGIN_MAIN = "b".repeat(40);
const PREV = "c".repeat(40);
const [M1, C2] = ["1".repeat(40), "2".repeat(40)];
// The main line from PREV: a PR merge, then a direct commit.
const LOG = `${M1}\x1f${PREV} ${"4".repeat(40)}\x1fMerge pull request #12 from acme/x\x1fShop: the cart\n\x1e\n${C2}\x1f${M1}\x1fdocs: a typo\x1f\x1e`;
const FETCH_FAILED = { exitCode: 128, output: "fatal: could not read from remote repository\n" };
// The fetch of the runner in another process holds the ref of origin/main.
const REF_LOCKED = { exitCode: 1, output: "error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.\n" };

async function setup(prevSha: string | null = PREV, over: Parameters<typeof opsSetup>[1] = {}) {
  const s = await opsSetup("release", { log: LOG, ...over }, { team: "NS" });
  s.fake.releases.list.mockResolvedValue([releaseItem({ team: "NS", prevSha })]);
  return s;
}

describe("the tools of a release of a project", () => {
  it("are op_check, op_execute, ask_question and op_finish: no op_health and no op_resolve", async () => {
    const { tools } = await setup();
    expect(tools.tools.map((t) => t.name)).toEqual([OP_CHECK, OP_EXECUTE, ASK_QUESTION, OP_FINISH]);
  });

  it("op_check fetches, reads the sha of origin/main and the release of the run, and no services, runner pid or index lock", async () => {
    const { call, exec } = await setup();
    const check = await call(OP_CHECK);
    expect(check.json).toEqual({ action: "release", command: FETCH_STEP, fetch: "ok", originMain: ORIGIN_MAIN, prevSha: PREV, blockers: [] });
    expect(exec.lines()).toEqual([FETCH_STEP, ORIGIN]);
  });

  it("op_check gives the blocker when the api has no release of the run", async () => {
    const { call, fake } = await setup();
    fake.releases.list.mockResolvedValue([]);
    expect((await call(OP_CHECK)).json.blockers).toEqual(["The api has no release of this run."]);
  });

  it("op_execute runs only the fetch, with the timeout of the fetch, after its note", async () => {
    const { call, exec, fake } = await setup();
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, sha: ORIGIN_MAIN, prevSha: PREV });
    expect(exec.lines()).toEqual([FETCH_STEP, ORIGIN]);
    expect(exec.exec.mock.calls[0]![2]).toMatchObject({ timeout: FETCH_TIMEOUT_MS });
    expect(fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: PROJECT_RELEASE_NOTE, note: true });
    expect(fake.runs.addMessage.mock.invocationCallOrder[0]).toBeLessThan(exec.exec.mock.invocationCallOrder[0]!);
    expect((await call(OP_EXECUTE)).error).toBe(true);
    expect(exec.lines()).toEqual([FETCH_STEP, ORIGIN]);
  });

  it("op_execute refuses, and runs nothing, when the api has no release of the run", async () => {
    const { call, exec, fake, tools } = await setup();
    fake.releases.list.mockResolvedValue([]);
    const res = await call(OP_EXECUTE);
    expect(res).toMatchObject({ error: true, text: "The release does not run. The api has no release of this run. Nothing ran." });
    expect(exec.lines()).toEqual([]);
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
    await call(OP_FINISH, { status: "failed", summary: "No release." });
    expect(tools.finished()).toMatchObject({ status: "failed", release: null });
    expect(tools.finished()!.summary.split("\n")[0]).toBe("Failed: The api has no release of this run. Open the watch for the cause.");
  });

  it("op_finish done reports origin/main with the PRs and the commits of the main line since prevSha", async () => {
    const { call, exec, tools } = await setup();
    await call(OP_EXECUTE);
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    expect(exec.lines().at(-1)).toMatch(new RegExp(`^git log --date-order --reverse .* ${PREV}\\.\\.${ORIGIN_MAIN}$`));
    const finished = tools.finished()!;
    expect(finished.release).toEqual({
      status: "done",
      sha: ORIGIN_MAIN,
      failedStep: null,
      prs: [{ number: 12, title: "Shop: the cart", url: "https://github.com/buzdyk/watchtower/pull/12" }],
      commits: [{ sha: C2, subject: "docs: a typo", url: `https://github.com/buzdyk/watchtower/commit/${C2}` }],
      prsError: null,
    });
    expect(finished.summary).toBe(["Released.", `The release is at ${ORIGIN_MAIN} with 1 PR: #12, and 1 commit with no PR: ${C2.slice(0, 12)}.`, RECORD_LINE].join("\n\n"));
    expect(finished.followUp).toBeNull();
  });

  it("the first release (prevSha null) has no PRs and no commits, and reads no git log", async () => {
    const { call, exec, tools } = await setup(null);
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.release).toEqual({ status: "done", sha: ORIGIN_MAIN, failedStep: null, prs: [], commits: [], prsError: null });
    expect(exec.lines().some((l) => l.startsWith("git log "))).toBe(false);
  });

  it("a PR list that does not read gives prsError, and the release stays done", async () => {
    const { call, tools } = await setup(PREV, { fail: { [`git log --date-order --reverse --format=%H%x1f%P%x1f%s%x1f%b%x1e ${PREV}..${ORIGIN_MAIN}`]: { exitCode: 128, output: "fatal: bad object\n" } } });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.release).toMatchObject({ status: "done", prs: [], commits: [], prsError: expect.stringContaining("The release has no PR list") });
    // The PRs are not known, so the summary does not say that there are none.
    expect(tools.finished()!.summary).toContain(`The release is at ${ORIGIN_MAIN}.`);
    expect(tools.finished()!.summary).not.toContain("no PRs");
  });

  for (const [exitCode, cause] of [
    [128, "exited with 128"],
    [124, "timed out"],
  ] as const) {
    it(`a failed fetch (exit ${exitCode}): done refuses, and failed ends with failedStep git fetch origin main and no sha`, async () => {
      const { call, tools } = await setup(PREV, { fail: { [FETCH_STEP]: { ...FETCH_FAILED, exitCode } } });
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode, failedStep: FETCH_STEP, sha: null });
      expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(true);
      await call(OP_FINISH, { status: "failed", summary: "The fetch failed." });
      const finished = tools.finished()!;
      expect(finished).toMatchObject({ status: "failed", release: null });
      expect(finished.summary.split("\n")[0]).toBe(`Failed at ${FETCH_STEP}: \`${FETCH_STEP}\` ${cause}. Next: fix the cause in the output on the watch, then start a new release.`);
      expect(finished.summary).toContain("fatal: could not read from remote repository");
    });
  }

  it("a later op_execute that reads the release and fails on its note names the note, not the earlier blocker", async () => {
    const { call, fake, tools } = await setup();
    fake.releases.list.mockRejectedValueOnce(new Error("HTTP 503"));
    expect((await call(OP_EXECUTE)).text).toContain("cannot read the release");
    fake.runs.addMessage.mockRejectedValueOnce(new Error("the note did not post"));
    await expect(call(OP_EXECUTE)).rejects.toThrow("the note did not post");
    const end = await tools.failedRelease();
    expect(end.first).toBe("Failed at op_execute: op_execute failed in this turn: the note did not post. Next: fix the cause, then start a new release.");
  });

  it("a fetch that fails on a ref lock runs once more, and the release ends done", async () => {
    const { client, exec, run } = await setup();
    const fetchOnce = vi.fn<Exec>(async () => REF_LOCKED);
    const locked: Exec = (file, args, options) => ([file, ...args].join(" ") === FETCH_STEP && fetchOnce.mock.calls.length === 0 ? fetchOnce(file, args, options) : exec.exec(file, args, options));
    const git = createReleaseGit({ exec: locked, repo: async () => "/r", env: {}, origin: vi.fn(), exists: async () => true, retryMs: 0, sleep: async () => {} });
    const tools = createProjectReleaseTools({ client, run: { ...run, opsAction: "release" }, git });
    expect((await callTool(tools, OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null, sha: ORIGIN_MAIN });
    expect(fetchOnce).toHaveBeenCalledTimes(1);
    expect(exec.lines()).toEqual([FETCH_STEP, ORIGIN]);
    expect((await callTool(tools, OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    expect(tools.finished()).toMatchObject({ status: "done", release: { status: "done", sha: ORIGIN_MAIN } });
  });

  it("a later op_execute that does not read the release names the refusal, not the earlier note failure", async () => {
    const { call, fake, tools } = await setup();
    fake.runs.addMessage.mockRejectedValueOnce(new Error("the note did not post"));
    await expect(call(OP_EXECUTE)).rejects.toThrow("the note did not post");
    fake.releases.list.mockRejectedValueOnce(new Error("HTTP 503"));
    expect((await call(OP_EXECUTE)).text).toContain("cannot read the release");
    const end = await tools.failedRelease();
    expect(end.first).not.toContain("the note did not post");
    expect(end.first).toBe("Failed: The supervisor cannot read the release of the run: HTTP 503. Open the watch for the cause.");
  });

  // git does not run with no repo of the runner, so the line names the cause and no exit code.
  for (const [name, repo, cause] of [
    ["a repo path that does not read", async () => Promise.reject(new Error("WATCHTOWER_HOME is not absolute")), "the supervisor cannot find the repo of the runner: WATCHTOWER_HOME is not absolute"],
    ["a repo that is not there", async () => "/home/x/repos/shop", "the repo of the runner is not at /home/x/repos/shop: the runner clones it at its start, or WATCHTOWER_REPO names it"],
  ] as const) {
    it(`${name}: the fetch does not run, and the first line names the cause with no exit code`, async () => {
      const { client, exec, run } = await setup();
      const git = createReleaseGit({ exec: exec.exec, repo, env: {}, origin: vi.fn(), exists: async () => false });
      const tools = createProjectReleaseTools({ client, run: { ...run, opsAction: "release" }, git });
      const res = await callTool(tools, OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: null, failedStep: FETCH_STEP, sha: null, notRun: cause });
      expect(exec.lines()).toEqual([]);
      expect((await callTool(tools, OP_FINISH, { status: "done", summary: "Released." })).error).toBe(true);
      await callTool(tools, OP_FINISH, { status: "failed", summary: "No repo." });
      const summary = tools.finished()!.summary;
      expect(summary.split("\n")[0]).toBe(`Failed at ${FETCH_STEP}: \`${FETCH_STEP}\` did not run: ${cause}. Next: fix the cause, then start a new release.`);
      for (const absent of ["exited with", "ENOENT", `$ ${FETCH_STEP}`]) expect(summary, absent).not.toContain(absent);
    });
  }

  // A fresh toolset, as after a restart: op_execute can have run in the last turn, so the line does not say that it
  // did not run.
  it("op_finish failed with no op_execute in this turn says that op_execute gave no result in this turn", async () => {
    const { call, tools } = await setup();
    await call(OP_FINISH, { status: "failed", summary: "The supervisor restarted." });
    expect(tools.finished()!.summary.split("\n")[0]).toBe("Failed: op_execute gave no result in this turn. Open the watch for the cause.");
  });

  it("op_finish failed after a fetch that exited 0 refuses: the release succeeded", async () => {
    const { call } = await setup();
    await call(OP_EXECUTE);
    expect((await call(OP_FINISH, { status: "failed", summary: "No." })).text).toContain("Call op_finish with status done.");
  });

  it("a turn with no op_finish after the fetch reports the release failed at op_finish, with the sha of origin/main", async () => {
    const { call, tools } = await setup(null);
    await call(OP_EXECUTE);
    const end = await tools.failedRelease();
    expect(end.release).toEqual({ status: "failed", sha: ORIGIN_MAIN, failedStep: OP_FINISH, prs: [], commits: [], prsError: null });
    expect(end.first).toBe("Failed at op_finish: the ops agent ended the turn with no op_finish. Next: start a new release.");
  });

  it("changes no code of the supervisor and installs nothing, so the supervisor does not start again", async () => {
    const { call, tools } = await setup();
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.supervisorChange()).toBeNull();
    expect(tools.installed()).toBe(false);
    expect(tools.supervisorLines()).toEqual([]);
  });
});

describe("createReleaseGit", () => {
  it("fetches and reads in the repo of the runner, and the PR URLs use the current name of the repo of origin", async () => {
    const f = fakeExec({ log: LOG });
    const origin = vi.fn(async () => ({ repo: "acme/shop-next", gitHubName: "Acme/Shop-Next" }));
    const exists = vi.fn(async () => true);
    const git = createReleaseGit({ exec: f.exec, repo: async () => "/home/x/repos/shop", env: { PATH: "/usr/bin" }, origin, exists });
    expect(await git.fetch()).toMatchObject({ exitCode: 0 });
    expect(exists).toHaveBeenCalledWith("/home/x/repos/shop");
    expect(await git.originMain()).toBe(ORIGIN_MAIN);
    const line = await git.mergedPrs(PREV, ORIGIN_MAIN);
    expect(line.prs).toEqual([{ number: 12, title: "Shop: the cart", url: "https://github.com/Acme/Shop-Next/pull/12" }]);
    expect(origin).toHaveBeenCalledWith("/home/x/repos/shop");
    expect(new Set(f.calls.map((c) => c.cwd))).toEqual(new Set(["/home/x/repos/shop"]));
    expect(f.lines().slice(0, 2)).toEqual([FETCH_STEP, `git ${ORIGIN_READ.join(" ")}`]);
  });

  // The fetch of the runner in another process can hold a ref lock: only a ref lock failure runs once more.
  for (const [name, results, calls, exitCode] of [
    ["a ref lock, then a fetch that exits 0, gives exit 0", [REF_LOCKED, { exitCode: 0, output: "" }], 2, 0],
    ["a .lock file that exists, then a fetch that exits 0, gives exit 0", [{ exitCode: 128, output: "fatal: Unable to create '/r/.git/shallow.lock': File exists.\n" }, { exitCode: 0, output: "" }], 2, 0],
    ["a failure that is not a ref lock runs once", [FETCH_FAILED], 1, 128],
    ["a ref lock twice gives the second failure", [REF_LOCKED, REF_LOCKED], 2, 1],
  ] as const) {
    it(`fetch: ${name}`, async () => {
      const exec = vi.fn<Exec>();
      for (const r of results) exec.mockResolvedValueOnce(r);
      const sleep = vi.fn(async () => {});
      const git = createReleaseGit({ exec, repo: async () => "/r", env: {}, origin: vi.fn(), exists: async () => true, retryMs: 1500, sleep });
      expect(await git.fetch()).toMatchObject({ exitCode });
      expect(exec).toHaveBeenCalledTimes(calls);
      expect(sleep.mock.calls).toEqual(calls === 2 ? [[1500]] : []);
    });
  }

  it("a ref lock twice keeps the output of the two tries", async () => {
    const exec = vi.fn<Exec>().mockResolvedValueOnce(REF_LOCKED).mockResolvedValueOnce({ exitCode: 1, output: "second\n" });
    const git = createReleaseGit({ exec, repo: async () => "/r", env: {}, origin: vi.fn(), exists: async () => true, retryMs: 0, sleep: async () => {} });
    expect(await git.fetch()).toEqual({ exitCode: 1, output: `${REF_LOCKED.output}${REF_LOCK_RETRY_LINE}\nsecond\n` });
  });

  it("a repo that does not read is a fetch that did not run, with the reason, and runs no git", async () => {
    const f = fakeExec();
    const git = createReleaseGit({ exec: f.exec, repo: async () => Promise.reject(new Error("WATCHTOWER_HOME is not absolute")), env: {}, origin: vi.fn() });
    expect(await git.fetch()).toEqual({ notRun: "the supervisor cannot find the repo of the runner: WATCHTOWER_HOME is not absolute" });
    expect(f.lines()).toEqual([]);
  });

  it("checks the repo with the file system by default: a path that is not there runs no git", async () => {
    const f = fakeExec();
    const git = createReleaseGit({ exec: f.exec, repo: async () => "/nonexistent/watchtower-release-repo", env: {}, origin: vi.fn() });
    expect(await git.fetch()).toEqual({ notRun: expect.stringContaining("the repo of the runner is not at /nonexistent/watchtower-release-repo") });
    expect(f.lines()).toEqual([]);
  });
});
