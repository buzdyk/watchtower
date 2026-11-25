import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createToolset } from "../src/tools.ts";
import { TEST_POLL_MS, TEST_TOOLS } from "../src/test-tools.ts";
import { fakeClient, fakeGitHub, HEAD_SHA, replyRound, run, watchWithRuns } from "./fakes.ts";

// ADR 0027: with release_check_writes, a check run also has four test tools. They write only to the test PR, the open PR
// of the branch watchtower/release-checks, and its watch.
const TEST_PR = 123;
const TEST_URL = `https://github.com/buzdyk/watchtower/pull/${TEST_PR}`;
const NOTHING = "Nothing is written.";

function setup({ test = true, watches = [watchWithRuns({ id: "wt", prUrl: TEST_URL })] }: { test?: boolean; watches?: ReturnType<typeof watchWithRuns>[] } = {}) {
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  github.prHead.mockResolvedValue({ head: HEAD_SHA, state: "OPEN" });
  github.findOpenPr.mockResolvedValue({ url: TEST_URL, base: "main", createdAt: "2026-11-01T00:00:00.000Z" });
  fake.watches.list.mockResolvedValue(watches);
  // A fake clock: each sleep moves it on.
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const toolset = createToolset({
    client,
    runId: "cr1",
    issue: null,
    kind: "check",
    ...(test ? { test: { pr: TEST_PR, repo: "buzdyk/watchtower", github, cwd: "/repo", now: () => clock, sleep } } : {}),
  });
  const find = (name: string) => toolset.tools.find((t) => t.name === name);
  const call = (name: string, args: Record<string, unknown>, extra: unknown = {}) => find(name)!.handler(args, extra);
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  const json = (res: Awaited<ReturnType<typeof call>>) => JSON.parse(text(res));
  // Each write of the tools: to the api and to GitHub.
  const writes = () => [
    ...fake.runs.create.mock.calls,
    ...fake.replyRounds.send.mock.calls,
    ...github.commentPr.mock.calls,
    ...github.reviewComment.mock.calls,
  ];
  return { fake, github, toolset, find, call, text, json, writes, sleep };
}

describe("the test tools of a check run", () => {
  it("are not tools of a check run when release_check_writes is off: it has the tools of WT-631 only", () => {
    const { toolset } = setup({ test: false });
    expect(toolset.tools.map((t) => t.name)).toEqual(["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get", "drain_stop"]);
  });

  it("are the four test tools after the tools of WT-631 when release_check_writes is on", () => {
    const { toolset, find } = setup();
    expect(toolset.tools.map((t) => t.name)).toEqual([
      "ask_question",
      "record_extraction",
      "record_ask",
      "record_check_result",
      "live_get",
      ...TEST_TOOLS,
      "drain_stop",
    ]);
    expect(Object.keys(find("test_start_run")!.inputSchema)).toEqual(["pr", "kind"]);
    expect(Object.keys(find("test_post")!.inputSchema)).toEqual(["pr", "body", "path", "line"]);
    expect(Object.keys(find("test_send_replies")!.inputSchema)).toEqual(["roundId"]);
    expect(Object.keys(find("test_wait")!.inputSchema)).toEqual(["runId", "roundId", "timeoutMin"]);
  });

  it("are not tools of a run of another kind", () => {
    const { client } = fakeClient();
    const test = { pr: TEST_PR, repo: "buzdyk/watchtower", github: fakeGitHub(), cwd: "/repo" };
    for (const kind of ["dev", "handoff", "answer", "chat", null] as const) {
      const names = createToolset({ client, runId: "r1", issue: "WT-12", kind, test }).tools.map((t) => t.name);
      for (const name of TEST_TOOLS) expect(names, `${kind}`).not.toContain(name);
    }
  });

  describe("the gate", () => {
    it("refuses a test_start_run or a test_post with another pr, names the test PR, and writes nothing", async () => {
      const { call, text, writes, github } = setup();
      for (const [name, args] of [
        ["test_start_run", { pr: 124, kind: "answer" }],
        ["test_post", { pr: 124, body: "A comment." }],
        ["test_post", { pr: 124, body: "A thread.", path: "src/a.ts", line: 3 }],
      ] as const) {
        const res = await call(name, args);
        expect(res.isError, name).toBe(true);
        expect(text(res)).toContain("PR #124 is not the test PR");
        expect(text(res)).toContain(`test PR #${TEST_PR}`);
        expect(text(res)).toContain(NOTHING);
      }
      expect(writes()).toEqual([]);
      expect(github.prHead).not.toHaveBeenCalled();
    });

    it("refuses test_send_replies and test_wait on a round that is not of the test watch, and writes nothing", async () => {
      const { fake, call, text, writes } = setup();
      fake.watches.replyRounds.mockResolvedValue([replyRound({ id: "rr-test", watchId: "wt" })]);
      const send = await call("test_send_replies", { roundId: "rr-other" });
      expect(send.isError).toBe(true);
      expect(text(send)).toContain("The reply round rr-other is not a round of the test watch");
      const wait = await call("test_wait", { roundId: "rr-other" });
      expect(wait.isError).toBe(true);
      expect(fake.watches.replyRounds).toHaveBeenCalledWith("wt");
      expect(writes()).toEqual([]);
    });

    it("refuses test_wait on a run of another watch", async () => {
      const { fake, call, text, writes } = setup();
      fake.runs.get.mockResolvedValue(run({ id: "r7", watchId: "w-other", status: "running" }));
      const res = await call("test_wait", { runId: "r7" });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("The run r7 is not a run of the test watch");
      expect(writes()).toEqual([]);
    });

    it.each([
      ["no watch has the test PR", []],
      ["the watch of the test PR is done", [watchWithRuns({ id: "wt", prUrl: TEST_URL, doneAt: "2026-11-01T00:00:00.000Z" })]],
      ["only a watch of PR 123 in another repo is open", [watchWithRuns({ id: "wx", prUrl: "https://github.com/buzdyk/hapsland/pull/123" })]],
      ["the open watch of the test PR has no issue", [watchWithRuns({ id: "wn", issue: null, prUrl: TEST_URL })]],
    ])("refuses each tool that writes when %s, with that reason", async (_case, watches) => {
      const { fake, call, text, writes } = setup({ watches });
      fake.watches.replyRounds.mockResolvedValue([replyRound({ id: "rr1", watchId: "wt" })]);
      for (const [name, args] of [
        ["test_start_run", { pr: TEST_PR, kind: "handoff" }],
        ["test_post", { pr: TEST_PR, body: "A comment." }],
        ["test_send_replies", { roundId: "rr1" }],
      ] as const) {
        const res = await call(name, args);
        expect(res.isError, name).toBe(true);
        expect(text(res)).toContain(`No open watch with an issue has the test PR #${TEST_PR}.`);
        expect(text(res)).toContain("A check that needs it is needs-user.");
      }
      expect(writes()).toEqual([]);
    });

    // The gate matches the test PR by its branch: the test PR must still be the open PR of watchtower/release-checks.
    it.each([
      ["the branch has no open PR", null],
      ["another PR is the open PR of the branch", { url: "https://github.com/buzdyk/watchtower/pull/130", base: "main", createdAt: "2026-11-02T00:00:00.000Z" }],
    ])("refuses each tool that writes when %s, and writes nothing", async (_case, open) => {
      const { fake, github, call, text, writes } = setup();
      github.findOpenPr.mockResolvedValue(open);
      fake.watches.replyRounds.mockResolvedValue([replyRound({ id: "rr1", watchId: "wt" })]);
      for (const [name, args] of [
        ["test_start_run", { pr: TEST_PR, kind: "handoff" }],
        ["test_post", { pr: TEST_PR, body: "A comment." }],
        ["test_send_replies", { roundId: "rr1" }],
      ] as const) {
        const res = await call(name, args);
        expect(res.isError, name).toBe(true);
        expect(text(res)).toContain(`The test PR #${TEST_PR} is not the open PR of the branch watchtower/release-checks.`);
        expect(text(res)).toContain(NOTHING);
      }
      expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/repo", branch: "watchtower/release-checks" });
      expect(writes()).toEqual([]);
    });

    // WT-900: an open watch keeps the URL with the name of its repo at the open (ADR 0024).
    it("takes an open watch whose URL has an old name of the target as the test watch, with one read of the current name", async () => {
      const old = `https://github.com/Buzdyk/OldName/pull/${TEST_PR}`;
      const { fake, github, call, json } = setup({ watches: [watchWithRuns({ id: "wo", prUrl: old })] });
      github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "wo" }));
      expect(json(await call("test_start_run", { pr: TEST_PR, kind: "handoff" }))).toEqual({ runId: "r9" });
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "Buzdyk/OldName" });
      expect(github.prHead).toHaveBeenCalledWith({ cwd: "/repo", url: old });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wo", kind: "handoff" });
    });

    it("reads no current name for a URL with the name of the target, nor for a URL with another PR number", async () => {
      const { fake, github, call } = setup({
        watches: [watchWithRuns({ id: "w7", prUrl: "https://github.com/acme/product/pull/7" }), watchWithRuns({ id: "wt", prUrl: TEST_URL })],
      });
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "wt" }));
      await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "handoff" });
    });

    it("skips a watch with the test PR number in another repo by its current name, and takes the next one of the target", async () => {
      const other = `https://github.com/acme/product/pull/${TEST_PR}`;
      const old = `https://github.com/Buzdyk/OldName/pull/${TEST_PR}`;
      const { fake, github, call } = setup({ watches: [watchWithRuns({ id: "wx", prUrl: other }), watchWithRuns({ id: "wo", prUrl: old })] });
      github.repoInfo.mockImplementation(async ({ repo }: { repo: string }) =>
        repo === "acme/product"
          ? { fullName: "acme/product", gitHubName: "acme/product", defaultBranch: "main" }
          : { fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" },
      );
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "wo" }));
      await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(github.repoInfo.mock.calls).toEqual([[{ cwd: "/repo", repo: "acme/product" }], [{ cwd: "/repo", repo: "Buzdyk/OldName" }]]);
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wo", kind: "handoff" });
    });

    it("takes the watch with the name of the target before a watch of another repo whose read fails", async () => {
      const other = `https://github.com/acme/product/pull/${TEST_PR}`;
      const { fake, github, call } = setup({ watches: [watchWithRuns({ id: "wx", prUrl: other }), watchWithRuns({ id: "wt", prUrl: TEST_URL })] });
      github.repoInfo.mockRejectedValue(new Error("gh api gave HTTP 502"));
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "wt" }));
      const res = await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(res.isError).toBeFalsy();
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "handoff" });
    });

    it("refuses each tool that writes with the reason of a failed read when no watch has the name of the target", async () => {
      const other = `https://github.com/acme/product/pull/${TEST_PR}`;
      const { github, call, text, writes } = setup({ watches: [watchWithRuns({ id: "wx", prUrl: other })] });
      github.repoInfo.mockRejectedValue(new Error("gh api gave HTTP 502"));
      const res = await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("gh api gave HTTP 502");
      expect(writes()).toEqual([]);
    });

    it("refuses each tool that writes when the only watch of the test PR number is in a repo that gives 404", async () => {
      const { github, call, text, writes } = setup({ watches: [watchWithRuns({ id: "wg", prUrl: `https://github.com/buzdyk/gone/pull/${TEST_PR}` })] });
      github.repoInfo.mockResolvedValue(null);
      const res = await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain(`No open watch with an issue has the test PR #${TEST_PR}.`);
      expect(writes()).toEqual([]);
    });

    it.each(["CLOSED", "MERGED"] as const)("refuses each tool that writes when the test PR is %s, with that reason", async (state) => {
      const { fake, github, call, text, writes } = setup();
      github.prHead.mockResolvedValue({ head: HEAD_SHA, state });
      fake.watches.replyRounds.mockResolvedValue([replyRound({ id: "rr1", watchId: "wt" })]);
      for (const [name, args] of [
        ["test_start_run", { pr: TEST_PR, kind: "answer" }],
        ["test_post", { pr: TEST_PR, body: "A thread.", path: "src/a.ts", line: 3 }],
        ["test_send_replies", { roundId: "rr1" }],
      ] as const) {
        const res = await call(name, args);
        expect(res.isError, name).toBe(true);
        expect(text(res)).toContain(`The test PR #${TEST_PR} is ${state.toLowerCase()}, not open.`);
      }
      expect(github.prHead).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL });
      expect(writes()).toEqual([]);
    });
  });

  describe("test_start_run", () => {
    it.each(["handoff", "answer"] as const)("starts a %s run on the test watch as the button does, and gives the runId", async (kind) => {
      const { fake, call, json } = setup({ watches: [watchWithRuns({ id: "old", prUrl: TEST_URL, doneAt: "2026-11-01T00:00:00.000Z" }), watchWithRuns({ id: "wt", prUrl: TEST_URL })] });
      const res = await call("test_start_run", { pr: TEST_PR, kind });
      expect(res.isError).toBeUndefined();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind });
      expect(json(res)).toEqual({ runId: "run9" });
    });

    it("starts the run on the newest open watch of the test PR", async () => {
      const { fake, call } = setup({ watches: [watchWithRuns({ id: "new", prUrl: TEST_URL }), watchWithRuns({ id: "old", prUrl: TEST_URL })] });
      await call("test_start_run", { pr: TEST_PR, kind: "handoff" });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "new", kind: "handoff" });
    });

    it("skips an open watch of the test PR without an issue: a handoff or an answer run needs an issue", async () => {
      const { fake, call } = setup({ watches: [watchWithRuns({ id: "no-issue", issue: null, prUrl: TEST_URL }), watchWithRuns({ id: "wt", prUrl: TEST_URL })] });
      const res = await call("test_start_run", { pr: TEST_PR, kind: "answer" });
      expect(res.isError).toBeUndefined();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "answer" });
    });

    it("gives the 409 of the api back when the test watch has an active run", async () => {
      const { fake, call, text } = setup();
      fake.runs.create.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch has an active run" }));
      const res = await call("test_start_run", { pr: TEST_PR, kind: "answer" });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("409");
      expect(text(res)).toContain("the watch has an active run");
    });

    it("refuses another kind without a request", async () => {
      const { call, writes } = setup();
      for (const kind of ["merge", "dev", "chat"]) expect((await call("test_start_run", { pr: TEST_PR, kind })).isError).toBe(true);
      expect(writes()).toEqual([]);
    });
  });

  describe("test_post", () => {
    it("posts a review thread on the current PR head with the github of the runner, and gives its URL", async () => {
      const { github, call, json } = setup();
      const res = await call("test_post", { pr: TEST_PR, body: "Rename this.", path: "src/a.ts", line: 12 });
      expect(res.isError).toBeUndefined();
      expect(github.reviewComment).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, commitId: HEAD_SHA, path: "src/a.ts", line: 12, body: "Rename this." });
      expect(github.commentPr).not.toHaveBeenCalled();
      expect(json(res)).toEqual({ url: `${TEST_URL}#discussion_r1` });
    });

    it("posts a PR comment without path and line", async () => {
      const { github, call, json } = setup();
      const res = await call("test_post", { pr: TEST_PR, body: "A comment." });
      expect(github.commentPr).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, body: "A comment." });
      expect(github.reviewComment).not.toHaveBeenCalled();
      expect(json(res)).toEqual({ url: `${TEST_URL}#issuecomment-1` });
    });

    it.each([
      ["reviewComment", "gh api timed out after 60 s"],
      ["commentPr", "gh api timed out after 60 s"],
      ["commentPr", "gh api failed: error connecting to api.github.com"],
      ["commentPr", "gh api failed: gh: Server Error (HTTP 502)"],
      ["commentPr", "gh api failed: Error: Command failed: gh api repos/o/r/issues/7/comments -f body=See (HTTP 404)"],
      ["reviewComment", "gh api failed: Error: Command failed: gh api -f body=a\ngh: Not Found (HTTP 404)"],
    ] as const)("says that the post may already be on the PR when the %s write fails with %s", async (write, error) => {
      const { github, call, text } = setup();
      github[write].mockRejectedValueOnce(new Error(error));
      const args = write === "reviewComment" ? { path: "src/a.ts", line: 3 } : {};
      const res = await call("test_post", { pr: TEST_PR, body: "A post.", ...args });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain(error);
      expect(text(res)).toContain("may already be on the PR");
      expect(text(res)).toContain("read the PR before a retry");
      expect(text(res)).not.toContain(NOTHING);
    });

    it.each(["reviewComment", "commentPr"] as const)("says that nothing is written when GitHub refuses the %s write", async (write) => {
      const { github, call, text } = setup();
      const error = "gh api failed: gh: Validation Failed (HTTP 422)";
      github[write].mockRejectedValueOnce(new Error(error));
      const args = write === "reviewComment" ? { path: "src/a.ts", line: 3 } : {};
      const res = await call("test_post", { pr: TEST_PR, body: "A post.", ...args });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain(error);
      expect(text(res)).toContain(`GitHub refused the post. ${NOTHING}`);
      expect(text(res)).not.toContain("may already be on the PR");
    });

    it("says that the line must be in the PR diff", () => {
      const { find } = setup();
      expect(find("test_post")!.description).toContain("in the PR diff");
    });

    it("refuses a path without a line, a line without a path, and an empty body, without a request", async () => {
      const { call, writes } = setup();
      for (const args of [{ path: "src/a.ts", body: "x" }, { line: 3, body: "x" }, { body: " " }]) {
        expect((await call("test_post", { pr: TEST_PR, ...args })).isError).toBe(true);
      }
      expect(writes()).toEqual([]);
    });
  });

  describe("test_send_replies", () => {
    it("sends a round of the test watch as Send on the watch page does", async () => {
      const { fake, call, json } = setup();
      fake.watches.replyRounds.mockResolvedValue([replyRound({ id: "rr1", watchId: "wt", status: "draft" })]);
      const res = await call("test_send_replies", { roundId: "rr1" });
      expect(res.isError).toBeUndefined();
      expect(fake.replyRounds.send).toHaveBeenCalledWith("rr1");
      expect(json(res)).toEqual({ roundId: "rr1", status: "sending" });
    });
  });

  describe("test_wait", () => {
    it("returns when the run ends", async () => {
      const { fake, call, json, sleep } = setup();
      fake.runs.get
        .mockResolvedValueOnce(run({ id: "r7", watchId: "wt", status: "queued" }))
        .mockResolvedValueOnce(run({ id: "r7", watchId: "wt", status: "running" }))
        .mockResolvedValueOnce(run({ id: "r7", watchId: "wt", status: "done" }));
      const res = await call("test_wait", { runId: "r7" });
      expect(json(res)).toEqual({ status: "done", timedOut: false });
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(TEST_POLL_MS, undefined);
    });

    it("returns when the round leaves sending", async () => {
      const { fake, call, json } = setup();
      fake.watches.replyRounds
        .mockResolvedValueOnce([replyRound({ id: "rr1", watchId: "wt", status: "sending" })])
        .mockResolvedValueOnce([replyRound({ id: "rr1", watchId: "wt", status: "sent" })]);
      expect(json(await call("test_wait", { roundId: "rr1" }))).toEqual({ status: "sent", timedOut: false });
    });

    it("returns at once when the run is waiting for the user", async () => {
      const { fake, call, json, sleep, find } = setup();
      fake.runs.get.mockResolvedValue(run({ id: "r7", watchId: "wt", status: "waiting" }));
      expect(json(await call("test_wait", { runId: "r7" }))).toEqual({ status: "waiting", timedOut: false });
      expect(sleep).not.toHaveBeenCalled();
      expect(find("test_wait")!.description).toContain("waits for the user");
    });

    it("waits for an interrupted run: its wakeup resumes it", async () => {
      const { fake, call, json, sleep } = setup();
      fake.runs.get
        .mockResolvedValueOnce(run({ id: "r7", watchId: "wt", status: "interrupted" }))
        .mockResolvedValueOnce(run({ id: "r7", watchId: "wt", status: "done" }));
      expect(json(await call("test_wait", { runId: "r7" }))).toEqual({ status: "done", timedOut: false });
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it("returns timedOut after timeoutMin, and after 60 minutes by default", async () => {
      const { fake, call, json, sleep } = setup();
      fake.runs.get.mockResolvedValue(run({ id: "r7", watchId: "wt", status: "running" }));
      expect(json(await call("test_wait", { runId: "r7", timeoutMin: 2 }))).toEqual({ status: "running", timedOut: true });
      expect(sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(2 * 60_000);
      sleep.mockClear();
      expect(json(await call("test_wait", { runId: "r7" }))).toEqual({ status: "running", timedOut: true });
      expect(sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(60 * 60_000);
    });

    it("refuses a timeoutMin over 120, and both or neither of runId and roundId, without a request", async () => {
      const { fake, call } = setup();
      for (const args of [{ runId: "r7", timeoutMin: 121 }, { runId: "r7", roundId: "rr1" }, {}]) {
        expect((await call("test_wait", args)).isError, JSON.stringify(args)).toBe(true);
      }
      expect(fake.runs.get).not.toHaveBeenCalled();
    });

    it("stops at once when the turn is aborted", async () => {
      const { fake, client } = fakeClient();
      fake.watches.list.mockResolvedValue([watchWithRuns({ id: "wt", prUrl: TEST_URL })]);
      fake.runs.get.mockResolvedValue(run({ id: "r7", watchId: "wt", status: "running" }));
      const test = { pr: TEST_PR, repo: "buzdyk/watchtower", github: fakeGitHub(), cwd: "/repo" };
      const toolset = createToolset({ client, runId: "cr1", issue: null, kind: "check", test });
      const abort = new AbortController();
      const pending = toolset.tools.find((t) => t.name === "test_wait")!.handler({ runId: "r7" }, { signal: abort.signal });
      abort.abort();
      expect((await pending).isError).toBe(true);
    });
  });

  it("leaves a run that it started alone: the check run writes nothing more to it", async () => {
    const { fake, call } = setup();
    await call("test_start_run", { pr: TEST_PR, kind: "answer" });
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
  });
});
