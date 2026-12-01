import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { Run } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it, vi } from "vitest";
import { LinearDeletedIdError } from "../../src/linear.ts";
import { stableIssueId } from "../../src/publish.ts";
import {
  calling,
  storeSettings,
  check as checkOf,
  fakeCheckout,
  init,
  issue,
  MAIN_SHA,
  result,
  run,
  RUNNER_ID,
  TEST_LEASE,
  watchWithRuns,
  type Script,
  fixedRepos,
} from "../fakes.ts";
import { setup, fakeLinearMcp } from "../runs-harness.ts";

// A check run: the api makes it when a release with the PR of a waiting check is live. It does the checks of the
// release in the primary checkout, and only reads (ADR 0024).
describe("check runs", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const checkRun = (over: Partial<Run> = {}) => run({ id: "cr1", watchId: "wc1", issue: null, kind: "check", prompt: "", ...over });
  const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", WATCHTOWER_TOKEN: "wt-secret", PATH: "/bin" };
  const PR = "https://github.com/buzdyk/watchtower/pull/7";
  const passAll = calling(["record_check_result", { checkId: "c1", result: "passed", body: "GET /asks gave 200." }]);
  // The check run has one check of watch w1 with PR 7, and release rel1 with MAIN_SHA.
  const withChecks = (fake: ReturnType<typeof setup>["fake"]) => {
    fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "cr1" })]);
    fake.watches.get.mockImplementation(async (id: string) => watchWithRuns({ id, prUrl: id === "w1" ? PR : null }));
  };

  it("updates the checkout, then works in the repo root on a prompt with the release sha and each check, and ends done", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup({ queue: [checkRun()], checkout, env, script: passAll });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(fake.watches.checks).toHaveBeenCalledWith("wc1");
    expect(fake.releases.get).toHaveBeenCalledWith("rel1");
    const { prompt, options } = calls[0]!;
    expect(options.cwd).toBe("/repo");
    expect(prompt).toContain(`Do the release checks of release ${MAIN_SHA}.`);
    expect(prompt).toContain("The primary checkout of the runner can be behind this sha: get the live facts with live_get.");
    expect(prompt).not.toContain("at this sha or a later one");
    expect(prompt).toContain("## The Asks page lists the asks");
    expect(prompt).toContain("Check ID: c1");
    expect(prompt).toContain(`PR: ${PR}`);
    expect(prompt).toContain("GET /asks gives 200.");
    expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "cr1", result: "passed", body: "GET /asks gave 200." });
    expect(runUpdates()).toEqual([
      ["cr1", { worktree: null, branch: null, cwd: "/repo" }],
      ["cr1", { sdkSessionId: "sdk-1" }],
      ["cr1", { status: "done", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("gives the session only Read, Glob and Grep, the check tools, no token, and the check lines", async () => {
    const { fake, runner, calls } = setup({ queue: [checkRun()], env, script: passAll });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
    expect(options.permissionMode).toBeUndefined();
    expect(options.strictMcpConfig).toBe(true);
    expect(options.allowedTools).toEqual([
      "Read",
      "Glob",
      "Grep",
      ...["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get", "drain_stop"].map((t) => `mcp__watchtower__${t}`),
    ]);
    expect(options.env).not.toHaveProperty("GH_TOKEN");
    expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    expect(append(options)).toContain("This is a check run.");
    expect(append(options)).toContain("Call record_check_result once for each check");
    expect(append(options)).not.toContain("call record_check with");
    expect(append(options)).not.toContain("record_decision");
  });

  it("gives the session the Linear read tools of the proxy, without the token", async () => {
    const { linearMcp, tokens } = fakeLinearMcp();
    const { fake, runner, calls } = setup({ queue: [checkRun()], env, script: passAll, linearToken: "lin", linearMcp });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    expect(tokens).toEqual(["lin"]);
    const { options } = calls[0]!;
    expect(options.allowedTools).toContain("mcp__linear");
    expect(options.mcpServers!.linear).toMatchObject({ type: "sdk", name: "linear", instance: expect.anything() });
    expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
    expect(append(options)).toContain("Use the mcp__linear__ tools to read Linear");
    expect(append(options)).toContain("Linear is read-only for you.");
  });

  it("fails a check run with no checks, and starts no agent", async () => {
    const { runner, calls, runUpdates } = setup({ queue: [checkRun()], env, script: passAll });
    await runner.claim();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(runUpdates().at(-1)).toEqual(["cr1", { status: "failed", error: "The check run has no checks.", runner: RUNNER_ID }]);
  });

  it("tells the other runs to call record_check, not record_ask, for a check that needs main", async () => {
    const { runner, calls } = setup({ env });
    await runner.claim();
    await runner.idle();
    expect(append(calls[0]!.options)).toContain("When a check can be done only after the change is on main and live, call record_check");
    expect(append(calls[0]!.options)).toContain("Do not call record_ask for it");
  });

  // ADR 0027: with release_check_writes, a check run also writes to the test PR, the open PR of the branch
  // watchtower/release-checks, and its watch, through the runner. The runner opens the PR, its issue and its watch when
  // the branch has no open PR.
  describe("with release_check_writes", () => {
    const repos = fixedRepos("buzdyk/watchtower");
    const BRANCH = "watchtower/release-checks";
    const TEST_URL = "https://github.com/buzdyk/watchtower/pull/123";
    const NEW_URL = "https://github.com/buzdyk/watchtower/pull/130";
    const TEST_TOOL_NAMES = ["test_start_run", "test_post", "test_send_replies", "test_wait"];
    const BASE = ["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get"];
    const mcp = (names: string[]) => names.map((t) => `mcp__watchtower__${t}`);
    const opened = (url: string) => ({ url, base: "main", createdAt: "2026-11-01T00:00:00.000Z" });
    // The GitHub of a target repo whose test branch has the open PR at url, or none.
    const withTestPr = (github: ReturnType<typeof setup>["github"], url: string | null) =>
      github.findOpenPr.mockImplementation(async ({ branch }) => (branch === BRANCH ? (url ? opened(url) : null) : opened("https://github.com/buzdyk/watchtower/pull/9")));
    // The store: the open watch wt of the issue WT-300, with the PR at url and the flag testPr.
    const watched = (fake: ReturnType<typeof setup>["fake"], url: string, testPr = true) =>
      fake.watches.list.mockResolvedValue([watchWithRuns({ id: "wt", issue: "WT-300", prUrl: url, testPr })]);

    it("gives the check run only the tools of WT-631, no test lines and no GitHub read of the branch, when release_check_writes is off", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: false });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(options)).toContain("and it only reads.");
      expect(append(options)).toContain("for example because it needs a write or a browser.");
      expect(append(options)).not.toContain("test_post");
      expect(github.findOpenPr).not.toHaveBeenCalledWith(expect.objectContaining({ branch: BRANCH }));
    });

    it("gives the check run the four test tools of the open PR of the branch, the lines of the test PR, and still no token and no Bash", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])]);
      expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
      expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
      expect(options.env).not.toHaveProperty("GH_TOKEN");
      expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
      expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
      expect(append(options)).toContain("It reads, and it writes only through the test tools.");
      expect(append(options)).toContain("A write goes only to the test PR #123 and its watch.");
      expect(append(options)).toContain("A check that needs a write that the test tools do not cover is still needs-user.");
      expect(append(options)).toContain("for example because it needs a write that the test tools do not cover, or a browser.");
      expect(append(options)).not.toContain("because it needs a write or a browser");
      expect(append(options)).toContain("test_start_run gives 409 when another run is active on the test watch or its issue");
      expect(append(options)).toContain("The check did not fail: record needs-user with the reason, not failed.");
      expect(append(options)).toContain("When test_wait gives status waiting, the run waits for the user: record needs-user.");
      expect(append(options)).not.toContain("and it only reads.");
      // The PR and its watch are there: the runner opens nothing.
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).not.toHaveBeenCalled();
    });

    // A watch that held the test PR before the flag testPr, for example on a run of a person's branch: the migration
    // did not mark it, so the check run marks it.
    it("gives the flag testPr to the open watch of the test PR that has no flag, and starts no watch", async () => {
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL, false);
      await runner.claim();
      await runner.idle();
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).toHaveBeenCalledWith("wt", { prUrl: TEST_URL, testPr: true, expectedPrUrl: TEST_URL });
    });

    // Done when (WT-926): with release_check_writes on and no test PR, the check run opens the PR, the issue and the
    // watch, then writes to that PR.
    it("opens the PR of the branch, the Linear issue and the watch when the branch has no open PR, then writes to that PR", async () => {
      const script = calling(["test_post", { pr: 130, body: "A comment." }], ["test_start_run", { pr: 130, kind: "handoff" }]);
      const lines: string[] = [];
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, null);
      github.openDraftPr.mockImplementation(async () => {
        withTestPr(github, NEW_URL);
        return { url: NEW_URL, createdAt: null };
      });
      // The new watch of the issue has the new PR after the setPr of the runner.
      const create = fake.watches.create.getMockImplementation()!;
      fake.watches.create.mockImplementation(async (input) => {
        fake.watches.list.mockImplementation(async (params) => (params?.issue ? [] : [watchWithRuns({ id: `w-${input.issue}`, issue: input.issue ?? null, prUrl: NEW_URL })]));
        return create(input);
      });
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "w-WT-200" }));
      await runner.claim();
      await runner.idle();
      expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo" });
      expect(github.commitFile).toHaveBeenCalledWith({
        cwd: "/repo",
        base: "origin/main",
        path: ".watchtower/release-checks.md",
        content: expect.stringContaining("Watch Tower owns the branch `watchtower/release-checks`"),
        message: "The test PR of the release checks (ADR 0027)",
      });
      expect(github.pushHead).toHaveBeenCalledWith({ cwd: "/repo", branch: BRANCH, sha: "e".repeat(40), force: true });
      expect(github.openDraftPr).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo", branch: BRANCH, base: "main" }));
      expect(linear.createIssue).toHaveBeenCalledWith(expect.objectContaining({ team: "WT", title: "Release checks: the test PR", status: "In Review" }));
      expect(fake.watches.create).toHaveBeenCalledWith({ issue: "WT-200", kind: "handoff", branch: BRANCH, stopFirstRun: true, startedBy: "watchtower" }, { team: "WT" });
      expect(fake.watches.setPr).toHaveBeenCalledWith("w-WT-200", { prUrl: NEW_URL, testPr: true, openedAt: expect.any(String) });
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain("A write goes only to the test PR #130 and its watch.");
      expect(github.commentPr).toHaveBeenCalledWith({ cwd: "/repo", url: NEW_URL, body: "A comment." });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w-WT-200", kind: "handoff" });
      expect(lines).toEqual(expect.arrayContaining([
        `test PR: the runner opened ${NEW_URL} on ${BRANCH}`,
        "test PR: the runner made the Linear issue WT-200",
        "test PR: the runner started the watch w-WT-200 on WT-200",
      ]));
    });

    // Done when (WT-926): with the test PR closed, the next check run opens a new one. The open issue of the test PR in
    // the store and its open watch take the new PR: no new issue, no new watch.
    it("opens a new test PR at the next check run after the test PR closed, on the open issue and watch of the old one", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      // A person closes the test PR: the branch has no open PR.
      withTestPr(github, null);
      github.openDraftPr.mockImplementation(async () => ({ url: NEW_URL, createdAt: null }));
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([
        { ...issue, key: "WT-299", title: "Release checks: the test PR", status: "Done", closedAt: issue.updatedAt },
        { ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" },
        { ...issue, key: "NS-1", team: "NS", title: "Release checks: the test PR", status: "In Review" },
      ]);
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(github.pushHead).toHaveBeenCalledTimes(1);
      expect(github.openDraftPr).toHaveBeenCalledTimes(1);
      expect(linear.createIssue).not.toHaveBeenCalled();
      expect(fake.watches.list).toHaveBeenCalledWith({ issue: "WT-300" });
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).toHaveBeenCalledWith("wt", { prUrl: NEW_URL, testPr: true, openedAt: expect.any(String) });
      expect(append(calls[1]!.options)).toContain("A write goes only to the test PR #130 and its watch.");
    });

    // The force push replaces the branch that a run of the test watch works on: the runner waits for the end of the run.
    it("opens no new test PR while the open test watch has an active run, and gives the run in the prompt", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, null);
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([{ ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" }]);
      watched(fake, TEST_URL);
      fake.watches.get.mockImplementation(async (id) =>
        watchWithRuns({ id, issue: "WT-300", prUrl: TEST_URL, runs: id === "wt" ? [run({ id: "r7", kind: "handoff", status: "waiting", watchId: "wt" })] : [] }),
      );
      await runner.claim();
      await runner.idle();
      expect(github.commitFile).not.toHaveBeenCalled();
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(fake.watches.setPr).not.toHaveBeenCalled();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain(
        "so you have no test tools: the open of a new test PR waits: the run r7 of the test watch wt is waiting, and the push of watchtower/release-checks would replace its branch.",
      );
    });

    it("starts a new watch on the open issue of the test PR when the issue has no open watch", async () => {
      const { fake, runner, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([{ ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" }]);
      fake.watches.list.mockImplementation(async (params) =>
        params?.issue ? [watchWithRuns({ id: "old", issue: "WT-300", prUrl: TEST_URL, doneAt: "2026-11-02T00:00:00.000Z" })] : [],
      );
      await runner.claim();
      await runner.idle();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(linear.createIssue).not.toHaveBeenCalled();
      expect(fake.watches.create).toHaveBeenCalledWith({ issue: "WT-300", kind: "handoff", branch: BRANCH, stopFirstRun: true, startedBy: "watchtower" }, { team: "WT" });
      expect(fake.watches.setPr).toHaveBeenCalledWith("w-WT-300", { prUrl: TEST_URL, testPr: true, openedAt: "2026-11-01T00:00:00.000Z" });
    });

    // A failure of a step: the check run has no test tools, and its prompt gives the step and the error, so a check that
    // needs a write ends needs-user with them.
    it.each([
      ["the push", (github: ReturnType<typeof setup>["github"]) => github.pushHead.mockRejectedValue(new Error("git push failed: rejected")), `the push of watchtower/release-checks failed: git push failed: rejected`],
      ["the open of the PR", (github: ReturnType<typeof setup>["github"]) => github.openDraftPr.mockRejectedValue(new Error("gh pr create failed: HTTP 403")), "the open of the test PR failed: gh pr create failed: HTTP 403"],
    ])("gives no test tools, and the step and the error in the prompt, when %s fails", async (_step, fail, error) => {
      const lines: string[] = [];
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, null);
      fail(github);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain(`The runner could not find or open the test PR of the release checks, so you have no test tools: ${error}`);
      expect(append(calls[0]!.options)).toContain("Record needs-user for each check that needs a write, with this step and this error in the result.");
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(lines).toContain(`test PR: ${error}`);
    });

    it("gives the step of the Linear issue and its error when Linear refuses the issue, and starts no watch", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      linear.createIssue.mockRejectedValue(new Error("Linear: no workflow state In Review"));
      await runner.claim();
      await runner.idle();
      expect(append(calls[0]!.options)).toContain("so you have no test tools: the Linear issue of the test PR failed: Linear: no workflow state In Review");
      expect(fake.watches.create).not.toHaveBeenCalled();
    });

    // The store syncs Linear about each 60 s: a retry before the sync does not see the issue that the runner made. The id
    // of the issue comes from the team, the branch and the PR, so Linear gives the same issue, not a second one.
    it("gives the Linear issue of the test PR the same id at a retry, after the start of the watch failed", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      fake.issues.list.mockResolvedValue([]);
      fake.watches.list.mockResolvedValue([]);
      fake.watches.create.mockRejectedValueOnce(new Error("HTTP 503"));
      await runner.claim();
      await runner.idle();
      expect(append(calls[0]!.options)).toContain("the start of the test watch failed: HTTP 503");
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(linear.createIssue).toHaveBeenCalledTimes(2);
      const [first, second] = linear.createIssue.mock.calls.map(([input]) => input.id);
      expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(second).toBe(first);
      expect(first).toBe(stableIssueId("test-pr:WT:watchtower/release-checks:123"));
      expect(stableIssueId("test-pr:WT:watchtower/release-checks:124")).not.toBe(first);
    });

    // A person closed, archived or deleted the test issue while the PR stays open. Linear gives back the issue with the
    // id also when it is closed or archived, and refuses the id of a deleted one. The runner tries the id of the next
    // try number, and the watch starts on the new issue. The archived issue has an open status: only its archived flag
    // makes the runner skip it.
    it.each([
      [
        "closed",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.getIssue.mockImplementation(async (key: string) => ({ ...issue({ key }), status: key === "WT-200" ? "Done" : "In Review", closedAt: key === "WT-200" ? "2026-11-01T00:00:00.000Z" : null })),
        "test PR: the Linear issue WT-200 is Done, so the runner makes another issue",
      ],
      [
        "archived",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.getIssue.mockImplementation(async (key: string) => ({ ...issue({ key }), status: "In Review", closedAt: null, archived: key === "WT-200" })),
        "test PR: the Linear issue WT-200 is archived, so the runner makes another issue",
      ],
      [
        "deleted",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.createIssue.mockRejectedValueOnce(new LinearDeletedIdError('Linear could not create the issue "Release checks: the test PR": WT-199 has this id and is deleted.')),
        `test PR: the Linear issue with the id ${stableIssueId("test-pr:WT:watchtower/release-checks:123")} is deleted, so the runner makes another issue`,
      ],
    ])("makes the Linear issue of the test PR again with another id when the issue with the id is %s, and starts the watch on the new issue", async (_state, gone, line) => {
      const lines: string[] = [];
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      fake.issues.list.mockResolvedValue([]);
      fake.watches.list.mockResolvedValue([]);
      gone(linear);
      await runner.claim();
      await runner.idle();
      const ids = linear.createIssue.mock.calls.map(([input]) => input.id);
      expect(ids).toEqual([stableIssueId("test-pr:WT:watchtower/release-checks:123"), stableIssueId("test-pr:WT:watchtower/release-checks:123:1")]);
      const made = linear.created.get(ids[1]!)!;
      expect(fake.watches.create).toHaveBeenCalledTimes(1);
      expect(fake.watches.create).toHaveBeenCalledWith(expect.objectContaining({ issue: made, branch: BRANCH }), { team: "WT" });
      expect(lines).toContain(line);
      expect(lines).toContain(`test PR: the runner made the Linear issue ${made}`);
      expect(append(calls[0]!.options)).toContain("A write goes only to the test PR #123 and its watch.");
    });

    // ADR 0036: each check run reads release_check_writes of the store at its turn. The same check run is claimed three
    // times, so that each has the checks of withChecks.
    it("gives the next check run the test tools after release_check_writes of the store turns on, and none after it turns off", async () => {
      const store = await storeSettings({ releaseCheckWrites: false });
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, settings: store.settings });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      await store.write({ releaseCheckWrites: true });
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      await store.write({ releaseCheckWrites: false });
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(calls.map((c) => c.options.allowedTools)).toEqual([
        ["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])],
        ["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])],
        ["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])],
      ]);
      expect(append(calls[1]!.options)).toContain("A write goes only to the test PR #123 and its watch.");
    });

    it("gives no other run the test tools, and opens no test PR for it", async () => {
      const { runner, calls, github } = setup({ env, repos, releaseCheckWrites: true });
      await runner.claim();
      await runner.idle();
      for (const name of mcp(TEST_TOOL_NAMES)) expect(calls[0]!.options.allowedTools).not.toContain(name);
      expect(append(calls[0]!.options)).not.toContain("test PR");
      expect(github.findOpenPr).not.toHaveBeenCalledWith(expect.objectContaining({ branch: BRANCH }));
      expect(github.commitFile).not.toHaveBeenCalled();
    });

    it("gives no test tools, with one log line and the reason in the prompt, when the runner cannot read the target repo", async () => {
      const lines: string[] = [];
      const { fake, runner, calls, github } = setup({
        queue: [checkRun()],
        env,
        script: passAll,
        repos: fixedRepos(null),
        releaseCheckWrites: true,
        log: (l) => lines.push(l),
      });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain("so you have no test tools: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO");
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([
        "release_check_writes: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools until a later read works",
      ]);
    });

    // ADR 0036: a new release_check_writes of the store logs again, with no restart.
    it("logs the line of the test tools when release_check_writes of the store turns on and the runner cannot read the target repo", async () => {
      const lines: string[] = [];
      const store = await storeSettings({ releaseCheckWrites: false });
      setup({ env, repos: fixedRepos(null), settings: store.settings, log: (l) => lines.push(l) });
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([]);
      await store.write({ releaseCheckWrites: true });
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([
        "release_check_writes: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools until a later read works",
      ]);
    });

    it("gives the test tools of a check run the target of a read of a pass, not the target at the start of the runner", async () => {
      const script = calling(["test_start_run", { pr: 123, kind: "handoff" }]);
      const renamed = fixedRepos("acme/old");
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos: renamed, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      renamed.set("buzdyk/watchtower");
      await renamed.pass("test").read();
      await runner.claim();
      await runner.idle();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "handoff" });
    });

    it("posts a review thread with the github of the runner, starts an answer run, and ends done while that run goes on", async () => {
      const script = calling(["test_post", { pr: 123, body: "Rename this.", path: "src/a.ts", line: 3 }], ["test_start_run", { pr: 123, kind: "answer" }], ["record_check_result", { checkId: "c1", result: "passed", body: "The answer run started." }]);
      const { fake, runner, github, runUpdates } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.prHead).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL });
      expect(github.reviewComment).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, commitId: MAIN_SHA, path: "src/a.ts", line: 3, body: "Rename this." });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "answer" });
      expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "cr1", result: "passed", body: "The answer run started." });
      expect(runUpdates().at(-1)).toEqual(["cr1", { status: "done", runner: RUNNER_ID, commits: [] }]);
      expect(runUpdates().filter(([id]) => id !== "cr1")).toEqual([]);
    });

    it("refuses a write to another PR than the open PR of the branch", async () => {
      let refused: unknown;
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        refused = await call("test_post", { pr: 9, body: "A comment." });
        yield result();
      };
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.commentPr).not.toHaveBeenCalled();
      expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("PR #9 is not the test PR. The test tools write only to the test PR #123 and its watch.") }] });
    });

    it("masks a secret in the body of a test_post", async () => {
      const script = calling(["test_post", { pr: 123, body: "token gh-secret-123" }]);
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.commentPr).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, body: "token [redacted]" });
    });
  });

  describe("by the team of the runner (ADR 0033)", () => {
    const CHECK = "mcp__watchtower__record_check";
    const ASK_LINE = "When a check can be done only after the change is on main and live, call record_ask";

    it("sends the team on the lease, the claim and the runner report, with the repo, the contract version, the host and the code", async () => {
      const identity = { host: "ns-devbox", code: { commit: null, digest: "d".repeat(64) } };
      const { fake, runner } = setup({ env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), identity });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled());
      stop.abort();
      await serving;
      await runner.stop();
      await runner.release();
      expect(fake.runner.lease).toHaveBeenCalledWith(TEST_LEASE, expect.objectContaining({ team: "NS" }));
      expect(fake.runs.claim).toHaveBeenCalledWith(expect.objectContaining({ team: "NS" }));
      expect(fake.wakeups.pending).toHaveBeenCalledWith({ team: "NS" });
      expect(fake.runner.report).toHaveBeenCalledWith(
        { claimStop: null, usageLimit: null, repo: "buzdyk/hapsland", contract: CONTRACT_VERSION, slots: { maxRuns: 5, active: 0, forced: 0, chats: 0 }, openPrs: { count: 0, limit: 4 }, targetRepo: { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null }, linear: { key: "NS", problem: null, checkedAt: expect.any(String) }, ...identity, runner: TEST_LEASE.runner },
        { team: "NS" },
      );
      expect(fake.runner.release).toHaveBeenCalledWith({ runner: TEST_LEASE.runner }, expect.objectContaining({ team: "NS" }));
    });

    it("sends the new name of the repo in the runner report after a refresh gave it (WT-900)", async () => {
      const r = fixedRepos("buzdyk/watchtower");
      const { fake, runner } = setup({ env, repos: r });
      // Claims until a claim sends no report: the slots and the state of the claim do not change after that, so only
      // the new name can make the next report.
      let stable = -1;
      for (let i = 0; i < 5 && fake.runner.report.mock.calls.length !== stable; i++) {
        stable = fake.runner.report.mock.calls.length;
        await runner.claim();
        await runner.idle();
      }
      expect(fake.runner.report.mock.calls.length).toBe(stable);
      r.set("vibegarage/watchtower");
      await r.pass("test").read();
      await runner.claim();
      await runner.idle();
      const reports = fake.runner.report.mock.calls.slice(stable).map(([report]) => report);
      expect(reports).toEqual([expect.objectContaining({ repo: "vibegarage/watchtower" })]);
      expect(fake.runner.report.mock.calls[0]![0].repo).toBe("buzdyk/watchtower");
    });

    it("gives record_extraction the teams of GET /runners and its own team, and only its own team when the list fails", async () => {
      const descriptions: string[] = [];
      const script: Script = async function* ({ tools }) {
        descriptions.push(tools.tools.find((t) => t.name === "record_extraction")!.description);
        yield init("sdk-1");
        yield result();
      };
      const listed = setup({ env, team: "NS", script });
      // A team token gets only the team key of the other teams.
      listed.fake.runner.list.mockResolvedValue([
        { team: "AB" },
        { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null },
        { team: "WT" },
      ]);
      await listed.runner.claim();
      await listed.runner.idle();
      expect(descriptions.at(-1)).toContain("the Linear team (AB, NS, WT).");
      const lines: string[] = [];
      const failed = setup({ env, team: "NS", script, log: (l) => lines.push(l) });
      failed.fake.runner.list.mockRejectedValue(new Error("HTTP 503"));
      await failed.runner.claim();
      await failed.runner.idle();
      expect(descriptions.at(-1)).toContain("the Linear team (NS).");
      expect(lines).toContain("run run1: the runner cannot list the runners, so record_extraction takes only NS: Error: HTTP 503");
    });

    it("gives record_check and its line in the runner of WT", async () => {
      const lines: string[] = [];
      const { runner, calls } = setup({ env, repos: fixedRepos("buzdyk/watchtower"), log: (l) => lines.push(l) });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toContain(CHECK);
      expect(append(calls[0]!.options)).toContain("call record_check with a short title");
      expect(append(calls[0]!.options)).not.toContain(ASK_LINE);
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([]);
    });

    it("gives record_check and its line, and no line of record_ask for a check that needs main, in the runner of a project", async () => {
      const { runner, calls } = setup({ env, team: "NS", repos: fixedRepos("buzdyk/hapsland") });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toContain(CHECK);
      expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__record_ask");
      expect(append(calls[0]!.options)).toContain("call record_check with a short title");
      expect(append(calls[0]!.options)).toContain("Do not call record_ask for it");
      expect(append(calls[0]!.options)).not.toContain(ASK_LINE);
    });

    it("gives record_check in the runner of WT also when it cannot read its repo, with one line and the reason", async () => {
      const lines: string[] = [];
      const repos = fixedRepos(null, "the origin is not a GitHub URL");
      const { runner, calls } = setup({ env, repos, log: (l) => lines.push(l) });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toContain(CHECK);
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([
        "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO (the origin is not a GitHub URL), " +
          "so until a later read works the runner report has no repo, and the poll drops no check of another repo",
      ]);
    });

    it("says the report and the poll in the line of the runner of a project, which polls its checks too", () => {
      const lines: string[] = [];
      setup({ env, team: "NS", repos: fixedRepos(null), log: (l) => lines.push(l) });
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([
        "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so until a later read works the runner report has no repo, and the poll drops no check of another repo",
      ]);
      expect(lines.filter((l) => l.startsWith("release_check_writes:"))).toEqual([]);
    });

    // The test PR exists only in the WT repo (ADR 0027, ADR 0033).
    it("gives a check run of a project the tools of ADR 0024 and no test tools with release_check_writes on, and opens no test PR", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), releaseCheckWrites: true, script: passAll });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toEqual([
        "Read",
        "Glob",
        "Grep",
        ...["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get", "drain_stop"].map((t) => `mcp__watchtower__${t}`),
      ]);
      expect(calls[0]!.options.tools).toEqual(["Read", "Glob", "Grep"]);
      expect(github.findOpenPr).not.toHaveBeenCalledWith(expect.objectContaining({ branch: "watchtower/release-checks" }));
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(github.push).not.toHaveBeenCalled();
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(append(calls[0]!.options)).not.toContain("test tools");
    });

    it("gives a check run of a project the SHA of main as its release, with no live stack, and needs-user for a check that needs the host", async () => {
      const { fake, runner, calls } = setup({ queue: [checkRun()], env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), script: passAll });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      const { prompt, options } = calls[0]!;
      expect(prompt).toContain(`Do the release checks of release ${MAIN_SHA}. This sha is the SHA of main in the repo, not a deploy: no live stack runs it.`);
      expect(prompt).toContain("A check that needs the host, for example a rebuild, a browser or a login, ends needs-user, with the steps of the user in the body.");
      expect(prompt).not.toContain("The live stack runs this sha.");
      expect(prompt).toContain("Check ID: c1");
      expect(append(options)).toContain("This is a check run. It does the release checks of a release of main in the repo, and it only reads.");
      expect(append(options)).toContain("needs-user when only the user can do the check, for example because it needs a write, or the host: a rebuild, a browser or a login.");
      expect(append(options)).not.toContain("live Watch Tower api");
    });

    it("gives a check run of a project the HEAD commit of the checkout and the rule of needs-user when the update leaves HEAD behind the release", async () => {
      const behind = "b".repeat(40);
      const checkout = fakeCheckout(async () => ({ status: "skipped", reason: "the checkout has changes to tracked files", commit: behind.slice(0, 11), behind: 2 }));
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], checkout, env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), script: passAll });
      github.head.mockImplementation(async ({ ref }) => (ref === "HEAD" ? behind : MAIN_SHA));
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(checkout.update).toHaveBeenCalledTimes(1);
      expect(github.head).toHaveBeenCalledWith({ cwd: "/repo", ref: "HEAD" });
      const { prompt } = calls[0]!;
      expect(prompt).toContain(`Do the release checks of release ${MAIN_SHA}.`);
      expect(prompt).toContain(`The HEAD commit of the primary checkout of the runner is ${behind}, not this sha.`);
      expect(prompt).toContain(`A check that depends on code newer than ${behind} ends needs-user, with the steps of the user in the body.`);
    });

    it("gives a check run of WT the live stack in its prompt", async () => {
      const { fake, runner, calls } = setup({ queue: [checkRun()], env, script: passAll });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.prompt).toContain("The live stack runs this sha.");
      expect(calls[0]!.prompt).not.toContain("not a deploy");
      expect(append(calls[0]!.options)).toContain("This is a check run. It does the release checks of a release that is live, and it only reads.");
    });
  });
});
