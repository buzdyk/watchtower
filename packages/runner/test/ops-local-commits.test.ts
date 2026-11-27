import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { executeNote, OP_CHECK, OP_EXECUTE, OP_FINISH, OP_HEALTH, SUPERVISOR_RESTART } from "../src/ops-tools.ts";
import { actionSteps, commandsText, commandText, createOps, pullFollowUp, type Exec, FETCH_STEP, FF_MERGE_STEP, MERGE_STEP, MERGE_TIMEOUT_MS, PUSH_STEP, PUSH_TIMEOUT_MS, spawnExec, STEP_TIMEOUTS } from "../src/ops.ts";
import { message, releaseItem } from "./fakes.ts";
import { callTool, CONFLICTS, type ExecState, fakeExec, fakeOrigin, isPause, isRead, MERGE_TREE, opsSetup, REFRESH, RESET_MERGE, RESTORE, stubDocker } from "./ops-fakes.ts";

// A pull and a release on main with commits that origin/main does not have (ADR 0035): the merge of origin/main into
// these commits, then the push of main. Each row of the contract, for pull and for release.

const FETCH = FETCH_STEP;
const ABORT = "git merge --abort";
const MERGE_HEAD = "git rev-parse -q --verify MERGE_HEAD";
const HEAD = "a".repeat(40);
const MERGED = "d".repeat(40);
const PREV = "c".repeat(40);
const ACTIONS = ["pull", "release"] as const;
type Action = (typeof ACTIONS)[number];

// The command lines of the run that are not reads: the fetch of op_execute, then the steps.
const actions = (exec: { lines: () => string[] }) => exec.lines().filter((l) => !isRead(l));
// The fake release is the first release, so it runs make up after the steps of the pull.
const followUpLines = (action: Action) => (action === "release" ? ["make up"] : []);

const setup = (action: Action, over: Partial<ExecState> = {}) => opsSetup(action, over);

// Ends the run: a release reads op_health first.
async function finish(call: (name: string, args?: Record<string, unknown>) => Promise<unknown>, action: Action, status: "done" | "failed", summary: string) {
  if (action === "release") await call(OP_HEALTH);
  await call(OP_FINISH, { status, summary });
}

describe("the steps of a checkout with local commits", () => {
  it("are the fetch, the merge with --no-edit, the push of main and make install, for pull and release only", () => {
    for (const action of ACTIONS) {
      expect(actionSteps(action, 1).map((s) => s.join(" "))).toEqual([FETCH, MERGE_STEP, PUSH_STEP, "make install"]);
      expect(actionSteps(action, 0).map((s) => s.join(" "))).toEqual([FETCH, FF_MERGE_STEP, "make install"]);
    }
    expect(actionSteps("up", 3).map((s) => s.join(" "))).toEqual(["make up"]);
    expect(actionSteps("runner", 3).map((s) => s.join(" "))).toEqual(["make runner"]);
  });

  it("have a timeout of 60 s for the merge and 120 s for the push", () => {
    expect(STEP_TIMEOUTS[MERGE_STEP]).toBe(MERGE_TIMEOUT_MS);
    expect(MERGE_TIMEOUT_MS).toBe(60_000);
    expect(STEP_TIMEOUTS[PUSH_STEP]).toBe(PUSH_TIMEOUT_MS);
    expect(PUSH_TIMEOUT_MS).toBe(120_000);
  });

  it("go in the note of op_execute, and a later turn finds that note", async () => {
    expect(executeNote("pull", 2)).toBe("The supervisor runs `git fetch origin main && git merge --no-edit origin/main && git push origin main && make install`.");
    const { call, fake, exec, make } = await setup("pull", { ahead: 2, behind: 1 });
    await call(OP_EXECUTE);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: executeNote("pull", 2), note: true });
    fake.watches.messages.mockResolvedValue([message({ author: "agent", runId: "ops1", text: executeNote("pull", 2) })]);
    expect((await callTool(make(), OP_EXECUTE)).error).toBe(true);
    expect(exec.lines().filter((l) => l === PUSH_STEP)).toHaveLength(1);
  });
});

for (const action of ACTIONS) {
  describe(`${action}: main with commits that origin/main does not have`, () => {
    it("gives no blocker for the commits ahead, and op_check gives the command with the merge and the push", async () => {
      const { call } = await setup(action, { ahead: 2, behind: 1 });
      const { json } = await call(OP_CHECK);
      expect(json.pullBlockers).toEqual([]);
      expect(json.command).toBe(commandText(action, 2));
      expect(json.command).toContain(`${MERGE_STEP} && ${PUSH_STEP} && make install`);
    });

    it("op_check gives both commands when the fetch fails, as the ahead count is not known", async () => {
      const { call, tools } = await setup(action, { ahead: 1, fail: { [FETCH]: { exitCode: 128, output: "fatal: Could not resolve host: github.com\n" } } });
      const { json } = await call(OP_CHECK);
      expect(json.command).toBe(commandsText(action));
      expect(json.command).toContain(commandText(action, 0));
      expect(json.command).toContain(commandText(action, 1));
      const description = tools.tools.find((t) => t.name === OP_EXECUTE)!.description;
      expect(description).toContain(commandText(action, 0));
      expect(description).toContain(commandText(action, 1));
    });

    it("with local commits, still refuses another branch, changes to tracked files and a failed fetch, and runs nothing", async () => {
      const failedFetch = { [FETCH]: { exitCode: 128, output: "fatal: Could not resolve host: github.com\n" } };
      const name = action === "pull" ? "The pull" : "The release";
      const cases: [Partial<ExecState>, string][] = [
        [{ branch: "feature" }, `${name} does not run. The checkout is on feature, not on main. Nothing ran.`],
        [{ changed: ["Makefile"] }, `${name} does not run. The checkout has changes to tracked files: Makefile. Nothing ran.`],
        [{ fail: failedFetch }, `${name} does not run: git cannot fetch origin main: fatal: Could not resolve host: github.com. Nothing ran.`],
      ];
      for (const [over, text] of cases) {
        const { call, exec, fake } = await setup(action, { ahead: 1, behind: 2, ...over });
        expect(await call(OP_EXECUTE)).toMatchObject({ error: true, text });
        expect(actions(exec)).toEqual([FETCH]);
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
      }
    });

    it("ahead 0: fast-forwards as before, with no push", async () => {
      const { call, exec } = await setup(action, { ahead: 0, behind: 2 });
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, localCommits: 0 });
      expect(actions(exec)).toEqual([FETCH, FETCH, FF_MERGE_STEP, "make install", ...followUpLines(action)]);
    });

    it("ahead > 0, behind 0: the merge is a no-op with no merge commit, then the push, then the steps go on", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 0 });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: false, localCommits: 1 });
      expect(exec.state.head).toBe(HEAD);
      expect(exec.state.ahead).toBe(0);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, PUSH_STEP, "make install", ...followUpLines(action)]);
      if (action === "pull") expect(res.json).toMatchObject({ changedFiles: [], followUp: null });
      await finish(call, action, "done", "Done.");
      const finished = tools.finished()!;
      expect(finished.status).toBe("done");
      expect(finished.summary).toContain("main had 1 commit that origin/main did not have. The commit is on origin/main now: the run pushed main.");
      if (action === "pull") expect(finished.summary).toContain("origin/main had no commits that main did not have, so the merge was a no-op.");
    });

    it("ahead > 0, behind > 0: a merge commit, then the push, then the steps go on", async () => {
      const files = ["packages/runner/src/ops.ts"];
      const { call, exec, tools } = await setup(action, { ahead: 2, behind: 3, files });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, localCommits: 2 });
      expect(exec.state.head).toBe(MERGED);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, PUSH_STEP, "make install", ...followUpLines(action)]);
      if (action === "pull") expect(res.json).toMatchObject({ changedFiles: files, followUp: "runner" });
      await finish(call, action, "done", "Done.");
      const finished = tools.finished()!;
      expect(finished.status).toBe("done");
      expect(finished.summary).toContain("main had 2 commits that origin/main did not have. The commits are on origin/main now: the run merged origin/main into main and pushed main.");
      if (action === "pull") {
        expect(finished.followUp).toBe("runner");
        expect(finished.summary).toContain("The merge changed 1 file.");
        expect(finished.summary).toContain("The pull changed the supervisor.");
      }
    });

    it("the check of git merge-tree exits 0: runs before the pause, then the merge, the push and make install run as before", async () => {
      const { call, exec } = await setup(action, { ahead: 2, behind: 3 });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, conflictCheck: { conflicts: [] } });
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, PUSH_STEP, "make install", ...followUpLines(action)]);
      const lines = exec.lines();
      const firstPause = lines.findIndex((l) => isPause(l));
      expect(firstPause).toBeGreaterThan(-1);
      expect(lines.indexOf(MERGE_TREE)).toBeGreaterThan(-1);
      expect(lines.indexOf(MERGE_TREE)).toBeLessThan(firstPause);
      const check = exec.exec.mock.calls.find(([file, args]) => [file, ...args].join(" ") === MERGE_TREE)!;
      expect(check[2].timeout).toBe(MERGE_TIMEOUT_MS);
    });

    it("the check of git merge-tree finds a conflict: no pause and no merge step, the merge step fails with the files, and HEAD and the work tree do not move", async () => {
      const conflicts = ["packages/api/src/app.ts", "ü d.md"];
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, conflicts, failChanges: ["a.ts"] });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflictCheck: { conflicts }, headMoved: false, localCommits: 1 });
      expect(res.json).not.toHaveProperty("conflicts");
      expect(res.json).not.toHaveProperty("aborted");
      expect(res.json).not.toHaveProperty("mergeNotRun");
      expect(res.json.outputTail).toContain(`$ ${MERGE_TREE}\n${MERGE_TREE} exited with 1: a conflict in packages/api/src/app.ts, ü d.md, so ${MERGE_STEP} did not run.`);
      expect(actions(exec)).toEqual([FETCH, FETCH]);
      expect(exec.lines()).not.toContain(MERGE_STEP);
      expect(exec.lines().some(isPause)).toBe(false);
      expect(exec.state).toMatchObject({ head: HEAD, mergeInProgress: false, changed: [], ahead: 1 });
      await finish(call, action, "failed", "The merge has a conflict.");
      const finished = tools.finished()!;
      expect(finished.summary).toContain(
        "`git merge-tree --write-tree origin/main HEAD` found a conflict of origin/main and the local commits in: packages/api/src/app.ts, ü d.md. So the merge did not run, and HEAD and the work tree did not move. Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main.",
      );
      expect(finished.summary).not.toContain(`\`${MERGE_STEP}\` exited with`);
      expect(finished.summary).not.toContain("git merge --abort");
      if (action === "release") expect(finished.release).toMatchObject({ status: "failed", sha: HEAD, failedStep: MERGE_STEP });
    });

    for (const [why, failed, exitCode] of [
      ["exits 128", { exitCode: 128, output: "fatal: unable to read tree\n" }, 128],
      ["times out", { exitCode: 124, output: `git ${"merge-tree"} timed out after 60 s\n` }, 124],
      ["exits 1 with no tree", { exitCode: 1, output: "merge-tree: origin/main - not something we can merge\n" }, 1],
      ["exits 0 with no tree", { exitCode: 0, output: "garbage" }, 1],
      ["exits 1 with a tree and no file", { exitCode: 1, output: `${"f".repeat(40)}\0` }, 1],
    ] as const) {
      it(`the check of git merge-tree ${why}: no merge step, conflictCheck has the output, and nothing in the checkout changes`, async () => {
        const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, fail: { [MERGE_TREE]: failed } });
        const res = await call(OP_EXECUTE);
        expect(res.json).toMatchObject({ exitCode, failedStep: MERGE_STEP, conflictCheck: { error: failed.output.trim() }, headMoved: false });
        const shown = failed.output.endsWith("\n") ? failed.output : `${failed.output}\n`;
        expect(res.json.outputTail).toContain(`$ ${MERGE_TREE}\n${shown}${MERGE_TREE} exited with ${failed.exitCode}, so ${MERGE_STEP} did not run.`);
        expect(actions(exec)).toEqual([FETCH, FETCH]);
        expect(exec.lines().some(isPause)).toBe(false);
        expect(exec.state).toMatchObject({ head: HEAD, mergeInProgress: false, changed: [] });
        await finish(call, action, "failed", "The check failed.");
        const { summary } = tools.finished()!;
        expect(summary).toContain(
          "`git merge-tree --write-tree origin/main HEAD` failed before the merge of origin/main into the local commits, so the supervisor cannot tell whether the merge has a conflict. The merge did not run, and nothing in the checkout changed. Nothing was pushed. A new pull or release runs the check again.",
        );
        expect(summary).not.toContain(`\`${MERGE_STEP}\` exited with`);
      });
    }

    it("ahead 0: runs no check, as a fast-forward has no conflict", async () => {
      const { call, exec } = await setup(action, { ahead: 0, behind: 2, conflicts: ["docs/x.md"] });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null });
      expect(res.json).not.toHaveProperty("conflictCheck");
      expect(exec.lines()).not.toContain(MERGE_TREE);
    });

    it("pushes with GIT_TERMINAL_PROMPT=0 and the timeout of the push, and no other step gets the variable", async () => {
      const { call, exec } = await setup(action, { ahead: 1, behind: 2 });
      await call(OP_EXECUTE);
      expect(exec.state.pushEnv).toHaveLength(1);
      expect(exec.state.pushEnv[0]).toMatchObject({ GIT_TERMINAL_PROMPT: "0", HOME: "/home/x" });
      expect(exec.state.pushEnv[0]).not.toHaveProperty("WATCHTOWER_RUN");
      const push = exec.exec.mock.calls.find(([file, args]) => [file, ...args].join(" ") === PUSH_STEP)!;
      expect(push[2].timeout).toBe(PUSH_TIMEOUT_MS);
      const merge = exec.exec.mock.calls.find(([file, args]) => [file, ...args].join(" ") === MERGE_STEP)!;
      expect(merge[2].timeout).toBe(MERGE_TIMEOUT_MS);
      const others = exec.exec.mock.calls.filter(([file, args]) => [file, ...args].join(" ") !== PUSH_STEP);
      expect(others.map(([file, args]) => [file, ...args].join(" "))).toEqual(expect.arrayContaining([FETCH, MERGE_STEP, "make install"]));
      for (const [, , options] of others) expect(options.env).not.toHaveProperty("GIT_TERMINAL_PROMPT");
    });

    it("a conflict all the same after a check with no conflict: reads the conflicting files, refreshes the index, aborts the merge, pushes nothing, and fails at the merge step", async () => {
      const conflicts = ["packages/api/src/app.ts", "docs/x.md"];
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, conflicts, checkConflicts: [] });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflicts, aborted: true, headMoved: false, localCommits: 1 });
      expect(res.json.outputTail).toContain("CONFLICT (content): Merge conflict in docs/x.md");
      expect(res.json).toMatchObject({ conflictCheck: { conflicts: [] } });
      expect(res.json).not.toHaveProperty("resetMerge");
      expect(res.json.outputTail).toContain(`$ ${ABORT}`);
      // The refresh exits 1 on a file with a conflict, and the abort runs all the same.
      expect(res.json.outputTail).toContain(`$ ${REFRESH}\npackages/api/src/app.ts: needs merge\ndocs/x.md: needs merge\n${REFRESH} exited with 1.`);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, REFRESH, ABORT]);
      // The files come before the abort: after it, git has no conflicts to give.
      expect(exec.lines().indexOf(CONFLICTS)).toBeLessThan(exec.lines().indexOf(ABORT));
      expect(exec.state).toMatchObject({ head: HEAD, mergeInProgress: false, ahead: 1 });
      expect(exec.lines().some((l) => /reset|stash|--force|checkout|rebase/.test(l))).toBe(false);
      expect(exec.lines().indexOf(MERGE_TREE)).toBeLessThan(exec.lines().indexOf(MERGE_STEP));
      expect((await call(OP_FINISH, { status: "done", summary: "Done." })).error).toBe(true);
      await finish(call, action, "failed", "The merge has a conflict.");
      const finished = tools.finished()!;
      expect(finished.followUp).toBeNull();
      expect(finished.summary).toContain(`\`${MERGE_STEP}\` exited with 1.`);
      expect(finished.summary).toContain(
        "The merge of origin/main into the local commits stopped with a merge in progress. The merge has a conflict in: packages/api/src/app.ts, docs/x.md. The supervisor ran `git merge --abort`, so HEAD and the work tree did not move. Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main.",
      );
      expect(finished.summary).not.toContain("make supervisor");
      if (action === "release") expect(finished.release).toMatchObject({ status: "failed", sha: HEAD, failedStep: MERGE_STEP });
    });

    it("a merge that times out with a merge in progress: aborts the merge, and fails at the merge step with the output", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2 });
      stopsInMerge(exec, { exitCode: 124, output: `${MERGE_STEP} timed out after 60 s\n` });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE_STEP, conflicts: [], aborted: true, headMoved: false });
      expect(res.json.outputTail).toContain(`${MERGE_STEP} timed out after 60 s`);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, REFRESH, ABORT]);
      expect(exec.state.mergeInProgress).toBe(false);
      await finish(call, action, "failed", "The merge timed out.");
      const { summary } = tools.finished()!;
      expect(summary).toContain("stopped with a merge in progress. The supervisor ran `git merge --abort`, so HEAD and the work tree did not move. Nothing was pushed.");
      expect(summary).not.toContain("conflict");
      expect(summary).toContain(`${MERGE_STEP} timed out after 60 s`);
      if (action === "release") expect(tools.finished()!.release).toMatchObject({ failedStep: MERGE_STEP });
    });

    // git merge --abort runs git reset --merge itself. So a later git reset --merge can pass only when the cause of the
    // failed abort went, as an index lock of another git that exits between the two.
    it("a merge in progress that git merge --abort cannot end: runs git reset --merge, and says that the checkout went back to HEAD", async () => {
      const { call, exec, tools, cwd } = await setup(action, { ahead: 1, behind: 2, conflicts: ["docs/x.md"], checkConflicts: [] });
      const locked = `fatal: Unable to create '${cwd}/.git/index.lock': File exists.\n`;
      exec.state.fail[ABORT] = { exitCode: 128, output: locked };
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, conflicts: ["docs/x.md"], aborted: true, resetMerge: true, headMoved: false });
      expect(res.json.outputTail).toContain(`$ ${ABORT}\n${locked}${ABORT} exited with 128.\n$ ${RESET_MERGE}\n`);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, REFRESH, ABORT, RESET_MERGE]);
      expect(exec.state.mergeInProgress).toBe(false);
      await finish(call, action, "failed", "The merge has a conflict.");
      expect(tools.finished()!.summary).toContain(
        "The merge of origin/main into the local commits stopped with a merge in progress. The merge has a conflict in: docs/x.md. `git merge --abort` failed, so the supervisor ran `git reset --merge`. HEAD and the work tree went back to HEAD. Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main.",
      );
    });

    it("a merge in progress that git merge --abort cannot end on an entry that is not up to date: git reset --merge fails on it too, and the merge stays in progress", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, conflicts: ["docs/x.md"], checkConflicts: [] });
      const stale = "error: Entry 'a.ts' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision 'HEAD'.\n";
      exec.state.fail[ABORT] = { exitCode: 128, output: stale };
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, conflicts: ["docs/x.md"], aborted: false, resetMerge: false, headMoved: false });
      expect(res.json.outputTail).toContain(`$ ${ABORT}\n${stale}${ABORT} exited with 128.\n$ ${RESET_MERGE}\n${stale}${RESET_MERGE} exited with 128.`);
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, REFRESH, ABORT, RESET_MERGE]);
      expect(exec.state.mergeInProgress).toBe(true);
      await finish(call, action, "failed", "The merge has a conflict.");
      expect(tools.finished()!.summary).toContain(
        "The merge of origin/main into the local commits stopped with a merge in progress. The merge has a conflict in: docs/x.md. `git merge --abort` and `git reset --merge` failed, so the merge stays in progress. Nothing was pushed. A person ends the merge before the next pull or release: `git update-index --refresh`, then `git merge --abort` or `git reset --merge` in the checkout.",
      );
    });

    it("a merge in progress that git merge --abort and git reset --merge cannot end: says that the merge stays in progress, with the commands for a person", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, conflicts: ["docs/x.md"], checkConflicts: [] });
      exec.state.fail[ABORT] = { exitCode: 128, output: "error: cannot abort\n" };
      exec.state.fail[RESET_MERGE] = { exitCode: 128, output: "error: cannot reset\n" };
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, conflicts: ["docs/x.md"], aborted: false, resetMerge: false });
      expect(res.json.outputTail).toContain(`${ABORT} exited with 128.\n$ ${RESET_MERGE}\nerror: cannot reset\n${RESET_MERGE} exited with 128.`);
      expect(exec.state.mergeInProgress).toBe(true);
      await finish(call, action, "failed", "The merge has a conflict.");
      expect(tools.finished()!.summary).toContain(
        "`git merge --abort` and `git reset --merge` failed, so the merge stays in progress. Nothing was pushed. A person ends the merge before the next pull or release: `git update-index --refresh`, then `git merge --abort` or `git reset --merge` in the checkout.",
      );
    });

    it("a merge in progress that git merge --abort and git reset --merge cannot end: restores no tracked file, and its changes stay", async () => {
      const { call, exec } = await setup(action, { ahead: 1, behind: 2, conflicts: ["docs/x.md"], checkConflicts: [], failChanges: ["a.ts"] });
      exec.state.fail[ABORT] = { exitCode: 128, output: "error: cannot abort\n" };
      exec.state.fail[RESET_MERGE] = { exitCode: 128, output: "error: cannot reset\n" };
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, aborted: false, headMoved: false });
      expect(res.json.restoredFiles).toBeUndefined();
      expect(res.json.changesLeft).toBeUndefined();
      expect(exec.lines().some((l) => l.startsWith(`${RESTORE} `))).toBe(false);
      expect(exec.state.changed).toEqual(["a.ts"]);
    });

    it("a merge in progress whose files with a conflict git cannot read: gives no conflicts, aborts, and says that the files are not known", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, conflicts: ["docs/x.md"], checkConflicts: [] });
      exec.state.fail[CONFLICTS] = { exitCode: 128, output: "fatal: index file corrupt\n" };
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, aborted: true });
      expect(res.json).not.toHaveProperty("conflicts");
      expect(res.json.outputTail).toContain(`$ ${CONFLICTS}\nfatal: index file corrupt`);
      expect(exec.state.mergeInProgress).toBe(false);
      await finish(call, action, "failed", "The merge stopped.");
      expect(tools.finished()!.summary).toContain(
        "stopped with a merge in progress. git cannot read the files with a conflict. The supervisor ran `git merge --abort`, so HEAD and the work tree did not move. Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main.",
      );
    });

    it("a merge that fails with no merge in progress: aborts nothing, and fails at the merge step", async () => {
      const refused = { [MERGE_STEP]: { exitCode: 128, output: "error: Your local changes to the following files would be overwritten by merge\n" } };
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2, fail: refused });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 128, failedStep: MERGE_STEP, headMoved: false });
      expect(res.json.aborted).toBeUndefined();
      expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP]);
      await finish(call, action, "failed", "The merge failed.");
      expect(tools.finished()!.summary).toContain("Nothing was reset, stashed or forced.");
    });

    it("a read of MERGE_HEAD before the merge that git cannot do: fails the merge step with the output of the read, and runs no merge and no abort", async () => {
      const { call, exec, tools } = await setup(action, { ahead: 1, behind: 2 });
      const fake = exec.exec.getMockImplementation()!;
      let reads = 0;
      // The first read is the one of the checkout in op_execute. The second is the read just before the merge step.
      exec.exec.mockImplementation(async (file, args, options) => {
        if ([file, ...args].join(" ") === MERGE_HEAD && ++reads === 2) return { exitCode: 128, output: "fatal: index file corrupt\n" };
        return fake(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 128, failedStep: MERGE_STEP, mergeNotRun: true, headMoved: false, localCommits: 1 });
      expect(res.json.aborted).toBeUndefined();
      expect(res.json.outputTail).toContain(`$ ${MERGE_HEAD}\nfatal: index file corrupt\n${MERGE_HEAD} exited with 128, so ${MERGE_STEP} did not run.`);
      expect(exec.lines()).not.toContain(MERGE_STEP);
      expect(exec.lines()).not.toContain(ABORT);
      expect(actions(exec)).toEqual([FETCH, FETCH]);
      await finish(call, action, "failed", "The merge step failed.");
      const { summary, release: put } = tools.finished()!;
      expect(summary).toContain(
        `git cannot read MERGE_HEAD before \`${MERGE_STEP}\`: \`${MERGE_HEAD}\` exited with 128. So the merge did not run, and nothing was pushed. Nothing was reset, stashed or forced.`,
      );
      expect(summary).not.toContain(`\`${MERGE_STEP}\` exited with`);
      expect(summary).not.toMatch(/merge (commit|of origin\/main) .*(stays|happened)|git merge --abort/);
      if (action === "release") expect(put).toMatchObject({ status: "failed", failedStep: MERGE_STEP });
    });

    it("refuses a checkout with a merge in progress, and runs nothing", async () => {
      const { call, exec, fake } = await setup(action, { ahead: 1, behind: 2, mergeInProgress: true });
      const name = action === "pull" ? "The pull" : "The release";
      expect(await call(OP_EXECUTE)).toMatchObject({ error: true, text: `${name} does not run. The checkout has a merge in progress. Nothing ran.` });
      expect(actions(exec)).toEqual([FETCH]);
      expect(fake.runs.addMessage).not.toHaveBeenCalled();
      expect((await call(OP_CHECK)).json.pullBlockers).toEqual(["The checkout has a merge in progress."]);
    });

    it("a merge that fails with MERGE_HEAD from before the merge step: aborts nothing, so the merge of the person stays", async () => {
      const concluded = { [MERGE_STEP]: { exitCode: 128, output: "fatal: You have not concluded your merge (MERGE_HEAD exists).\n" } };
      const exec = fakeExec({ ahead: 1, behind: 2, mergeInProgress: true, fail: concluded });
      const ops = createOps({ exec: exec.exec, cwd: "/repo", env: {} });
      const res = await ops.execute(action, null, 1);
      expect(res).toMatchObject({ exitCode: 128, failedStep: MERGE_STEP, headMoved: false });
      expect(res.aborted).toBeUndefined();
      expect(res.conflicts).toBeUndefined();
      expect(exec.lines()).not.toContain(ABORT);
      expect(exec.state.mergeInProgress).toBe(true);
    });

    for (const [why, failed] of [
      ["is rejected", { exitCode: 1, output: " ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n" }],
      ["times out", { exitCode: 124, output: `${PUSH_STEP} timed out after 120 s\n` }],
    ] as const) {
      it(`a push that ${why}: fails at the push step, the merge commit stays, and nothing is reset`, async () => {
        const files = ["pnpm-lock.yaml"];
        const { call, exec, tools, fake } = await setup(action, { ahead: 1, behind: 2, files, fail: { [PUSH_STEP]: failed } });
        if (action === "release") fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
        if (action === "release") exec.state.diffs[`${PREV}..${MERGED}`] = files;
        const res = await call(OP_EXECUTE);
        expect(res.json).toMatchObject({ exitCode: failed.exitCode, failedStep: PUSH_STEP, headMoved: true });
        expect(res.json.outputTail).toContain(failed.output.trim().split("\n")[0]);
        expect(actions(exec)).toEqual([FETCH, FETCH, MERGE_STEP, PUSH_STEP]);
        expect(exec.state.head).toBe(MERGED);
        expect(exec.lines().some((l) => /reset|stash|--force|abort/.test(l))).toBe(false);
        await finish(call, action, "failed", "The push failed.");
        const finished = tools.finished()!;
        if (failed.exitCode === 124) {
          expect(finished.summary).toContain(
            "The merge commit of origin/main stays on main. `git push origin main` timed out, so origin/main can have the local commits. Nothing was reset. The next pull or release fetches origin/main and pushes what it does not have.",
          );
          expect(finished.summary).not.toContain("does not have the local commits");
        } else {
          expect(finished.summary).toContain(
            "The merge commit of origin/main stays on main. `git push origin main` failed, so origin/main does not have the local commits. Nothing was reset. The next pull or release merges and pushes again.",
          );
        }
        if (action === "pull") {
          // A pull names the follow-up of the merged files, as after a failed make install.
          expect(res.json).toMatchObject({ changedFiles: files, followUp: "up" });
          expect(finished.followUp).toBe("up");
          expect(finished.summary).toContain("After the push and the install succeed, run up.");
        } else {
          expect(finished.followUp).toBeNull();
          expect(finished.release).toMatchObject({ status: "failed", sha: MERGED, failedStep: PUSH_STEP });
        }
        // pnpm-lock.yaml changes the supervisor, and make install did not run after the push: the supervisor keeps its
        // old code (WT-800).
        expect(tools.supervisorChange()).toBe("not-installed");
        expect(finished.summary).not.toContain(SUPERVISOR_RESTART);
      });
    }

    it("the next run after a failed push: the merge is a no-op, and the push and the install run again", async () => {
      const { call, exec, make } = await setup(action, { ahead: 1, behind: 2, fail: { [PUSH_STEP]: { exitCode: 1, output: "rejected\n" } } });
      await call(OP_EXECUTE);
      delete (exec.state.fail as Record<string, unknown>)[PUSH_STEP];
      const again = await callTool(make(), OP_EXECUTE);
      // The merge commit counts as a local commit too.
      expect(again.json).toMatchObject({ exitCode: 0, headMoved: false, localCommits: 2 });
      expect(exec.state.ahead).toBe(0);
      expect(exec.lines().filter((l) => l === PUSH_STEP)).toHaveLength(2);
    });

    it("the next run after a rejected push, with origin/main moved: merges origin/main again, and pushes again", async () => {
      const { call, exec, make } = await setup(action, { ahead: 1, behind: 2, fail: { [PUSH_STEP]: { exitCode: 1, output: "rejected\n" } } });
      await call(OP_EXECUTE);
      expect(exec.state.head).toBe(MERGED);
      delete (exec.state.fail as Record<string, unknown>)[PUSH_STEP];
      // The push was rejected because origin/main moved: the next fetch brings a new commit.
      exec.state.fetched = { behind: 1 };
      const again = await callTool(make(), OP_EXECUTE);
      expect(again.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, localCommits: 2 });
      expect(exec.state.head).not.toBe(MERGED);
      expect(exec.state.ahead).toBe(0);
      expect(exec.lines().filter((l) => l === MERGE_STEP)).toHaveLength(2);
      expect(exec.lines().filter((l) => l === PUSH_STEP)).toHaveLength(2);
    });
  });
}

// The summary of a failed step after the merge of origin/main into local commits: each branch of the summary.
describe("the summary of a step that fails after the merge into local commits", () => {
  const installFails = { "make install": { exitCode: 2, output: "make: *** [install] Error 1\n" } };

  async function failedSummary(action: Action, over: Partial<ExecState>, before?: (exec: ReturnType<typeof fakeExec>) => void) {
    const { call, exec, tools } = await setup(action, over);
    before?.(exec);
    await call(OP_EXECUTE);
    await finish(call, action, "failed", "A step failed.");
    return tools.finished()!.summary;
  }

  it("a pull with a merge commit whose install fails says that the merge and the push happened", async () => {
    const summary = await failedSummary("pull", { ahead: 1, behind: 2, fail: installFails });
    expect(summary).toContain(
      "The merge of origin/main into the local commits and the push of main happened, and make install failed. Nothing was reset. A new pull runs the install again.",
    );
  });

  it("a pull with a no-op merge whose install fails says that the push happened, not a merge", async () => {
    const summary = await failedSummary("pull", { ahead: 1, behind: 0, fail: installFails });
    expect(summary).toContain("The push of main happened, and make install failed. Nothing was reset. A new pull runs the install again.");
    expect(summary).not.toContain("The merge of origin/main into the local commits and the push");
  });

  for (const action of ACTIONS) {
    it(`${action}: a merge that makes its commit and then times out says that the merge happened, and that a new ${action} pushes main`, async () => {
      const summary = await failedSummary(action, { ahead: 1, behind: 2 }, (exec) => mergesThenStops(exec));
      expect(summary).toContain(
        `The merge of origin/main into the local commits happened before \`${MERGE_STEP}\` stopped. Nothing was reset. A new ${action} pushes main and runs make install.`,
      );
    });

    it(`${action}: a merge that times out with HEAD that git cannot read after it says that the merge can have happened`, async () => {
      const summary = await failedSummary(action, { ahead: 1, behind: 2 }, (exec) => mergesThenStops(exec, true));
      expect(summary).toContain(
        `git cannot read HEAD after \`${MERGE_STEP}\` stopped, so the merge of origin/main into the local commits can have happened. Nothing was reset. A new ${action} pushes main and runs make install.`,
      );
    });

    it(`${action}: a push that fails after a no-op merge says that the merge was a no-op`, async () => {
      const summary = await failedSummary(action, { ahead: 1, behind: 0, fail: { [PUSH_STEP]: { exitCode: 1, output: "rejected\n" } } });
      expect(summary).toContain(
        "origin/main had no commits that main did not have, so the merge was a no-op. `git push origin main` failed, so origin/main does not have the local commits.",
      );
    });
  }

  it("a release with a merge commit whose install fails says that the merge and the push happened", async () => {
    const summary = await failedSummary("release", { ahead: 1, behind: 2, fail: installFails });
    expect(summary).toContain("The merge of origin/main into the local commits and the push of main happened, and make install failed. Nothing was reset or rolled back.");
  });

  it("a release with a merge commit whose follow-up fails says that the merge, the push and the install happened", async () => {
    const summary = await failedSummary("release", { ahead: 1, behind: 2, fail: { "make up": { exitCode: 2, output: "up failed\n" } } });
    expect(summary).toContain(
      "The merge of origin/main into the local commits, the push of main and make install happened, and the follow-up up failed. Nothing was reset or rolled back.",
    );
  });

  it("a release with local commits and a no-op merge whose install fails says that the push happened, not a merge", async () => {
    const summary = await failedSummary("release", { ahead: 1, behind: 0, fail: installFails });
    expect(summary).toContain("The push of main happened, and make install failed. Nothing was reset or rolled back.");
    expect(summary).not.toContain("The merge of origin/main into the local commits");
  });

  it("a release with local commits and a no-op merge whose follow-up fails says that the push and the install happened", async () => {
    const summary = await failedSummary("release", { ahead: 1, behind: 0, fail: { "make up": { exitCode: 2, output: "up failed\n" } } });
    expect(summary).toContain("The push of main and make install happened, and the follow-up up failed. Nothing was reset or rolled back.");
  });
});

// A merge that makes its merge commit, then exits 124 as a timeout, with no merge in progress. headUnknown: git then
// cannot read HEAD.
function mergesThenStops(exec: ReturnType<typeof fakeExec>, headUnknown = false) {
  const fake = exec.exec.getMockImplementation()!;
  exec.exec.mockImplementation(async (file, args, options) => {
    const out = await fake(file, args, options);
    if ([file, ...args].join(" ") !== MERGE_STEP) return out;
    if (headUnknown) exec.state.fail["git rev-parse HEAD"] = { exitCode: 128, output: "fatal: bad object HEAD\n" };
    return { exitCode: 124, output: `${MERGE_STEP} timed out after 60 s\n` };
  });
}

// A merge that stops with the result and a merge in progress.
function stopsInMerge(exec: { exec: ReturnType<typeof vi.fn<Exec>>; state: ExecState }, result: { exitCode: number; output: string }) {
  exec.state.fail[MERGE_STEP] = result;
  const fake = exec.exec.getMockImplementation()!;
  exec.exec.mockImplementation(async (file, args, options) => {
    const out = await fake(file, args, options);
    if ([file, ...args].join(" ") === MERGE_STEP) exec.state.mergeInProgress = true;
    return out;
  });
}

// A bare origin and a clone of it on main with a Makefile whose install and runner exit 0. A second clone pushes to
// origin.
// Each commit has its own minute, so that the order of the log is fixed.
async function gitOrigin() {
  const root = await mkdtemp(join(tmpdir(), "ops-merge-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const other = join(root, "other");
  let minute = 0;
  // The identity of the merge commit, and no signature, as the git config of the checkout of the supervisor gives them.
  // The merge commit takes the git identity of the checkout (ADR 0035).
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@x",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@x",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
  };
  const git = (cwd: string, ...args: string[]) => {
    const at = `2026-11-13T10:${String(minute++).padStart(2, "0")}:00Z`;
    return execFileSync("git", args, { cwd, env: { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }, encoding: "utf8" }).trim();
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, checkout], { env });
  await writeFile(join(checkout, "Makefile"), "install:\n\t@echo installed\nrunner:\n\t@echo runner restarted\n");
  await writeFile(join(checkout, "a.txt"), "one\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-q", "-m", "base");
  git(checkout, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, other], { env });
  // A commit of the file with the text, in the repo at cwd.
  const commit = async (cwd: string, file: string, text: string) => {
    await writeFile(join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", `${file}: ${text.trim()}`);
    return git(cwd, "rev-parse", "HEAD");
  };
  // docker goes to the stub: the stack of the host never pauses.
  const { exec, docker } = stubDocker();
  const ops = createOps({ exec, cwd: checkout, env, origin: fakeOrigin(exec) });
  return { git, commit, ops, checkout, other, origin, env, docker };
}

describe("a pull with local commits in a git repo", () => {
  it("merges origin/main into the local commit and pushes main", async () => {
    const { git, commit, ops, checkout, other, origin, docker } = await gitOrigin();
    const remote = await commit(other, "b.txt", "from origin\n");
    git(other, "push", "-q", "origin", "main");
    const local = await commit(checkout, "c.txt", "local\n");
    await ops.fetch();
    const facts = await ops.checkout();
    expect(facts).toEqual({ branch: "main", changedFiles: [], ahead: 1, behind: 1, mergeInProgress: false });
    const res = await ops.execute("pull", null, facts.ahead);
    expect(res).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, changedFiles: ["b.txt"], localCommits: 1 });
    const head = git(checkout, "rev-parse", "HEAD");
    expect(git(checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([local, remote]);
    expect(git(origin, "rev-parse", "main")).toBe(head);
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(res.outputTail).toContain("installed");
    // The stub of docker gives no service, so nothing paused.
    expect(docker).toEqual([expect.stringMatching(/^docker compose ps --all /)]);
  });

  it("the check finds a conflict: no merge step, and HEAD and the work tree stay as before, with no push and no MERGE_HEAD", async () => {
    const { git, commit, ops, checkout, other, origin } = await gitOrigin();
    await commit(other, "a.txt", "theirs\n");
    git(other, "push", "-q", "origin", "main");
    const originMain = git(origin, "rev-parse", "main");
    const local = await commit(checkout, "a.txt", "ours\n");
    await ops.fetch();
    const facts = await ops.checkout();
    const res = await ops.execute("pull", null, facts.ahead);
    expect(res).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflictCheck: { conflicts: ["a.txt"] }, headMoved: false });
    expect(res.aborted).toBeUndefined();
    expect(res.outputTail).toContain("CONFLICT (content): Merge conflict in a.txt");
    expect(res.outputTail).not.toContain(`$ ${MERGE_STEP}`);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(local);
    expect(git(checkout, "status", "--porcelain")).toBe("");
    expect(execFileSync("cat", [join(checkout, "a.txt")], { encoding: "utf8" })).toBe("ours\n");
    expect(() => git(checkout, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
    expect(git(origin, "rev-parse", "main")).toBe(originMain);
  });

  it("gives a file with a conflict and a name that is not ASCII as it is, not in the quotes of git", async () => {
    const { git, commit, ops, checkout, other } = await gitOrigin();
    await commit(other, "ü.txt", "theirs\n");
    git(other, "push", "-q", "origin", "main");
    await commit(checkout, "ü.txt", "ours\n");
    await ops.fetch();
    const res = await ops.execute("pull", null, (await ops.checkout()).ahead);
    expect(res).toMatchObject({ failedStep: MERGE_STEP, conflictCheck: { conflicts: ["ü.txt"] } });
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });

  it("refuses the merge of a person in progress with a clean status, and does not abort it", async () => {
    const { git, commit, checkout, other, origin } = await gitOrigin();
    await commit(other, "a.txt", "theirs\n");
    git(other, "push", "-q", "origin", "main");
    await commit(checkout, "a.txt", "ours\n");
    git(checkout, "fetch", "-q", "origin", "main");
    // The person resolves the conflict with the local side: the index is at HEAD, so git status is clean.
    expect(() => git(checkout, "merge", "--no-edit", "origin/main")).toThrow();
    git(checkout, "checkout", "--ours", "a.txt");
    git(checkout, "add", "a.txt");
    expect(git(checkout, "status", "--porcelain", "--untracked-files=no")).toBe("");
    const mergeHead = git(checkout, "rev-parse", "-q", "--verify", "MERGE_HEAD");
    const { exec, docker } = stubDocker();
    const ops = createOps({ exec, cwd: checkout, env: process.env });
    const { call } = await opsSetup("pull", {}, { ops });
    expect(await call(OP_EXECUTE)).toMatchObject({ error: true, text: "The pull does not run. The checkout has a merge in progress. Nothing ran." });
    expect(exec.mock.calls.map(([file, args]) => [file, ...args].join(" "))).not.toContain(ABORT);
    expect(git(checkout, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toBe(mergeHead);
    expect(docker.every((line) => line.startsWith("docker compose ps "))).toBe(true);
  });
});

// A merge that fails all the same after a check with no conflict, as when origin/main moves between the check and the
// merge. Before the abort, a process changes the mtime of a file of HEAD that the merge changed with no conflict, as
// the watchers of the stack can: its stat entry in the index is stale, and git merge --abort fails with "not
// uptodate" (ADR 0041, 2026-11-27).
describe("a failed merge with a stale stat entry in the index, in a git repo", () => {
  // The checkout with a local commit of a.txt, and origin/main with a commit of a.txt, a conflict, and a commit of
  // m.txt, which the merge changes with no conflict. refresh: the exec of git update-index --refresh, null for git.
  async function staleMerge(refresh: Exec | null) {
    const o = await gitOrigin();
    // m.txt is in HEAD: the stale entry of a file that the merge adds makes no abort fail.
    await o.commit(o.other, "m.txt", "base\n");
    o.git(o.other, "push", "-q", "origin", "main");
    o.git(o.checkout, "pull", "-q", "--ff-only", "origin", "main");
    await o.commit(o.other, "m.txt", "from origin\n");
    await o.commit(o.other, "a.txt", "theirs\n");
    o.git(o.other, "push", "-q", "origin", "main");
    const local = await o.commit(o.checkout, "a.txt", "ours\n");
    const lines: string[] = [];
    const inner: Exec = async (file, args, options) => {
      const line = [file, ...args].join(" ");
      lines.push(line);
      if (line === MERGE_TREE) return { exitCode: 0, output: `${"f".repeat(40)}\0` };
      if (line === REFRESH && refresh) return refresh(file, args, options);
      const result = await spawnExec(file, args, options);
      // The read of the files with a conflict, git diff, refreshes the index too: the mtime changes after it, before
      // the refresh of abortMerge.
      if (line === CONFLICTS) await utimes(join(o.checkout, "m.txt"), new Date("2020-01-01"), new Date("2020-01-01"));
      return result;
    };
    const { exec } = stubDocker(inner);
    const ops = createOps({ exec, cwd: o.checkout, env: o.env, origin: fakeOrigin(exec) });
    await ops.fetch();
    const res = await ops.execute("pull", null, (await ops.checkout()).ahead);
    const mergeHead = () => {
      try {
        return o.git(o.checkout, "rev-parse", "-q", "--verify", "MERGE_HEAD");
      } catch {
        return null;
      }
    };
    return { ...o, res, local, lines, mergeHead };
  }

  it("with no refresh, git merge --abort and git reset --merge fail on it, and the merge stays in progress", async () => {
    const { res, lines, mergeHead } = await staleMerge(async () => ({ exitCode: 0, output: "" }));
    expect(res).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflicts: ["a.txt"], aborted: false, resetMerge: false });
    expect(res.outputTail).toContain("error: Entry 'm.txt' not uptodate. Cannot merge.");
    expect(lines).toEqual(expect.arrayContaining([MERGE_STEP, REFRESH, "git merge --abort", RESET_MERGE]));
    expect(mergeHead()).not.toBeNull();
  });

  it("git update-index --refresh before git merge --abort: the checkout goes back to HEAD, with no MERGE_HEAD", async () => {
    const { res, git, checkout, local, lines, mergeHead } = await staleMerge(null);
    expect(res).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflicts: ["a.txt"], aborted: true, headMoved: false });
    expect(res.resetMerge).toBeUndefined();
    // The refresh exits 1 on the file with a conflict, and the abort runs all the same.
    expect(res.outputTail).toContain(`$ ${REFRESH}\na.txt: needs merge\n`);
    expect(res.outputTail).toContain(`${REFRESH} exited with 1.\n$ git merge --abort\n`);
    expect(lines).not.toContain(RESET_MERGE);
    expect(mergeHead()).toBeNull();
    expect(git(checkout, "rev-parse", "HEAD")).toBe(local);
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });
});

// A commit that renames a file: git gives the delete of the old path and the add of the new path, so changedFiles of a
// pull and of a release has both paths, and a move out of packages/runner/src/ still restarts the runner.
describe("a pull and a release over a commit that renames a file, in a git repo", () => {
  const CASES = [
    { from: "packages/runner/src/x.ts", to: "docs/x.ts" },
    { from: "docs/x.ts", to: "packages/contract/x.ts" },
  ];

  // The checkout at a commit with the file at from, and origin/main with the rename of the file to to. Gives the sha
  // of the commit before the rename.
  async function renamed(from: string, to: string) {
    const o = await gitOrigin();
    await mkdir(dirname(join(o.other, from)), { recursive: true });
    const prev = await o.commit(o.other, from, "export const x = 1;\n");
    o.git(o.other, "push", "-q", "origin", "main");
    o.git(o.checkout, "pull", "-q", "--ff-only", "origin", "main");
    await mkdir(dirname(join(o.other, to)), { recursive: true });
    o.git(o.other, "mv", from, to);
    o.git(o.other, "commit", "-q", "-m", `move ${from} to ${to}`);
    o.git(o.other, "push", "-q", "origin", "main");
    await o.ops.fetch();
    return { ...o, prev };
  }

  for (const { from, to } of CASES) {
    it(`pull: git mv ${from} ${to} gives both paths, and the follow-up is the restart of the runner`, async () => {
      const { ops } = await renamed(from, to);
      const res = await ops.execute("pull", null, 0);
      expect(res).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true });
      expect([...res.changedFiles!].sort()).toEqual([from, to].sort());
      expect(pullFollowUp(res.changedFiles!)).toBe("runner");
    });

    it(`release: git mv ${from} ${to} gives both paths since the previous release, and runs make runner`, async () => {
      const { ops, prev } = await renamed(from, to);
      const res = await ops.execute("release", prev, 0);
      expect(res).toMatchObject({ exitCode: 0, failedStep: null, prevSha: prev, followUp: "runner" });
      expect([...res.changedFiles!].sort()).toEqual([from, to].sort());
      expect(res.outputTail).toContain("runner restarted");
    });
  }

  it("pull: a commit with no rename gives its files as before", async () => {
    const { git, commit, ops, other } = await gitOrigin();
    await commit(other, "b.txt", "from origin\n");
    git(other, "push", "-q", "origin", "main");
    await ops.fetch();
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, changedFiles: ["b.txt"] });
  });
});

// A release whose fetch, merge or push failed leaves HEAD with commits that origin/main does not have. The record of
// the release lists only commits that both HEAD and origin/main have: GitHub has no page for a commit that only HEAD
// has, and the release did not deploy a commit that only origin/main has.
describe("the record of a failed release with local commits in a git repo", () => {
  // The ops of the checkout on real git. origin is a GitHub repo, and the push exits 1 when push fails. first: the
  // tool that runs before op_finish failed, op_execute or only op_check. prepare can give the sha of the previous
  // release, else it is the base commit.
  async function failedRelease(push: "fails" | "runs", prepare: (o: Awaited<ReturnType<typeof gitOrigin>>) => Promise<string | void>, first = OP_EXECUTE) {
    const o = await gitOrigin();
    const base = o.git(o.checkout, "rev-parse", "HEAD");
    const prev = (await prepare(o)) || base;
    const { exec } = stubDocker((file, args, options) => {
      const line = [file, ...args].join(" ");
      if (line === "git remote get-url origin") return Promise.resolve({ exitCode: 0, output: "git@github.com:o/r.git\n" });
      if (line === PUSH_STEP && push === "fails") return Promise.resolve({ exitCode: 1, output: " ! [rejected]        main -> main (fetch first)\n" });
      return spawnExec(file, args, options);
    });
    const ops = createOps({ exec, cwd: o.checkout, env: o.env, origin: fakeOrigin(exec) });
    const s = await opsSetup("release", {}, { ops });
    s.fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: prev }), releaseItem({ prevSha: prev })]);
    const res = await s.call(first);
    await s.call(OP_FINISH, { status: "failed", summary: "The release failed." });
    const onOrigin = new Set(o.git(o.origin, "rev-list", "main").split("\n"));
    const put = s.tools.finished()!.release!;
    // The sha of each commit with no PR in the record.
    const commits = (put.commits ?? []).map((c) => c.sha);
    return { res, put, commits, onOrigin, base, head: o.git(o.checkout, "rev-parse", "HEAD") };
  }

  it("a push that exits 1 after the merge commit: the commits are those of origin/main, not the local commit", async () => {
    let remote = "";
    let local = "";
    const { res, put, commits, onOrigin, head } = await failedRelease("fails", async ({ git, commit, checkout, other }) => {
      remote = await commit(other, "b.txt", "from origin\n");
      git(other, "push", "-q", "origin", "main");
      local = await commit(checkout, "c.txt", "local\n");
    });
    expect(res.json).toMatchObject({ exitCode: 1, failedStep: PUSH_STEP, headMoved: true, localCommits: 1 });
    expect(put).toMatchObject({ status: "failed", failedStep: PUSH_STEP, prsError: null });
    expect(commits).toEqual([remote]);
    for (const sha of commits) expect(onOrigin.has(sha)).toBe(true);
    expect(commits).not.toContain(local);
    // sha stays the sha of HEAD, the merge commit: the summary says that the checkout stays there (ADR 0023).
    expect(put.sha).toBe(head);
    expect(onOrigin.has(head)).toBe(false);
  });

  it("a merge with a conflict that the check stops: the commits have neither the local commit nor the commit of origin/main that HEAD does not have", async () => {
    let remote = "";
    let local = "";
    const { res, put, commits, head } = await failedRelease("runs", async ({ git, commit, checkout, other }) => {
      remote = await commit(other, "a.txt", "theirs\n");
      git(other, "push", "-q", "origin", "main");
      local = await commit(checkout, "a.txt", "ours\n");
    });
    expect(res.json).toMatchObject({ failedStep: MERGE_STEP, conflictCheck: { conflicts: ["a.txt"] }, localCommits: 1 });
    expect(head).toBe(local);
    expect(put).toMatchObject({ status: "failed", sha: local, failedStep: MERGE_STEP, prsError: null });
    // The merge did not run: the commit of origin/main was not deployed.
    expect(commits).toEqual([]);
    expect(put?.prs).toEqual([]);
  });

  it("a local commit and only op_check, which fetched a new origin/main: the commits have neither the local commit nor the commit of origin/main", async () => {
    let remote = "";
    let local = "";
    const { res, put, commits, head } = await failedRelease("runs", async ({ git, commit, checkout, other }) => {
      remote = await commit(other, "b.txt", "from origin\n");
      git(other, "push", "-q", "origin", "main");
      local = await commit(checkout, "c.txt", "local\n");
    }, OP_CHECK);
    expect(res.json.checkout).toMatchObject({ ahead: 1, behind: 1 });
    expect(head).toBe(local);
    expect(put).toMatchObject({ status: "failed", sha: local, failedStep: null, prsError: null });
    expect(commits).toEqual([]);
    expect(put?.prs).toEqual([]);
  });

  it("a second failed release whose previous sha is the local HEAD of the first: the commits are only commits that HEAD and origin/main have", async () => {
    const { put, commits } = await failedRelease("runs", async ({ git, commit, checkout, other }) => {
      await commit(other, "b.txt", "from origin\n");
      git(other, "push", "-q", "origin", "main");
      // The api gives the sha of a done release as prevSha: this case guards a prevSha that origin/main does not have.
      const first = await commit(checkout, "c.txt", "local\n");
      await commit(checkout, "d.txt", "more local\n");
      return first;
    }, OP_CHECK);
    expect(put).toMatchObject({ status: "failed", failedStep: null, prsError: null });
    expect(commits).toEqual([]);
    expect(put?.prs).toEqual([]);
  });

  it("op_check fetched origin/main ahead of HEAD with no local commits, and no op_execute: the main line goes to HEAD", async () => {
    let remote = "";
    const { res, put, commits, base, head } = await failedRelease("runs", async ({ git, commit, other }) => {
      remote = await commit(other, "b.txt", "from origin\n");
      git(other, "push", "-q", "origin", "main");
    }, OP_CHECK);
    expect(res.json.checkout).toMatchObject({ ahead: 0, behind: 1 });
    expect(head).toBe(base);
    expect(put).toMatchObject({ status: "failed", sha: base, failedStep: null, prsError: null });
    // The commit of origin/main was not deployed: HEAD is base.
    expect(commits).not.toContain(remote);
  });
});
