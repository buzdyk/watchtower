import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OP_EXECUTE } from "../src/ops-tools.ts";
import { createOps, FF_MERGE_STEP, spawnExec } from "../src/ops.ts";
import { releaseItem } from "./fakes.ts";
import { ADDED, CHANGED, CONFLICTS, DIFF, fakeExec, MERGE_BASE, MERGE_TREE, opsSetup, RESTORE, STATUS, tempCheckout, UNTRACKED } from "./ops-fakes.ts";

// The parsed git reads of ops.ts read stdout only (WT-849): a warning of git on stderr with exit 0 does not join the
// first path of the list, and goes in the output of the action.

const UNLINK = { exitCode: 128, output: "error: unable to unlink old 'packages/api/src/app.ts': Permission denied\n" };
const NEW = ["packages/api/src/db/migrations/0042_new.sql", "packages/api/src/new.ts"];
const WARNING = "warning: unable to access '/home/x/.config/git/attributes': Permission denied\n";
// The sha of the previous release.
const PREV = "c".repeat(40);

const exists = (cwd: string, path: string) => readFile(join(cwd, path)).then(
  () => true,
  () => false,
);

// A setup whose fast-forward fails after it writes the added files NEW.
const failing = (over: Parameters<typeof opsSetup>[1] = {}) => opsSetup("pull", { added: NEW, failWrites: NEW, fail: { [FF_MERGE_STEP]: UNLINK }, ...over });

describe("the parsed git reads of an action", () => {
  it("the pin: an untracked read with a warning on stderr and exit 0 after a failed merge removes the first path too, and the warning is in the output", async () => {
    const { call, cwd } = await failing({ warnings: { [UNTRACKED]: WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json.removedFiles).toEqual(NEW);
    expect(res.json.removedFiles).toContain(NEW[0]);
    for (const f of NEW) expect(await exists(cwd, f)).toBe(false);
    expect(res.json.outputTail).toContain(`$ ${UNTRACKED} <2 paths>\n${WARNING}`);
  });

  it("a read that exits 0 with stderr empty: the paths come from stdout, and the output does not change", async () => {
    const plain = await (await failing()).call(OP_EXECUTE);
    const res = await (await failing({ warnings: { [UNTRACKED]: "", [ADDED]: "", [STATUS]: "", [CHANGED]: "" } })).call(OP_EXECUTE);
    expect(res.json.removedFiles).toEqual(NEW);
    expect(res.json.outputTail).toBe(plain.json.outputTail);
    expect(res.json.outputTail).not.toContain(`$ ${UNTRACKED}`);
  });

  it("the added read with a warning: each added path is cleaned up, and the warning is in the output", async () => {
    const { call, cwd } = await failing({ warnings: { [ADDED]: WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json.removedFiles).toEqual(NEW);
    for (const f of NEW) expect(await exists(cwd, f)).toBe(false);
    expect(res.json.outputTail).toContain(`$ ${ADDED}\n${WARNING}`);
  });

  it("the changed and status reads with a warning: the tracked files of the failed merge are restored", async () => {
    const changes = ["packages/api/src/app.ts"];
    const { call } = await failing({ failChanges: changes, warnings: { [CHANGED]: WARNING, [STATUS]: WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ restoredFiles: changes, changesLeft: [] });
    expect(res.json.outputTail).toContain(`$ ${CHANGED}\n${WARNING}`);
    expect(res.json.outputTail).toContain(`$ ${STATUS}\n${WARNING}`);
  });

  // op_execute refuses a pull with changes to tracked files, so the test calls execute of the ops.
  it("the status read before the merge with a warning: a file that was changed before the merge is not restored", async () => {
    const local = "docs/local.md";
    const exec = fakeExec({ fail: { [FF_MERGE_STEP]: UNLINK }, changed: [local], failChanges: [local, "packages/api/src/app.ts"], warnings: { [STATUS]: WARNING } });
    const ops = createOps({ exec: exec.exec, cwd: await tempCheckout(), env: {}, retryMs: 0 });
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ restoredFiles: ["packages/api/src/app.ts"], changesLeft: [] });
    expect(exec.lines().filter((l) => l.startsWith(`${RESTORE} `))).toEqual([`${RESTORE} packages/api/src/app.ts`]);
    expect(exec.state.changed).toEqual([local]);
    expect(res.outputTail).toContain(`$ ${STATUS}\n${WARNING}`);
  });

  it("the conflicts read with a warning: conflicts has each path, and the warning is in the output", async () => {
    const { call } = await opsSetup("pull", { ahead: 1, behind: 2, conflicts: ["docs/x.md", "docs/y.md"], checkConflicts: [], warnings: { [CONFLICTS]: WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ conflicts: ["docs/x.md", "docs/y.md"], aborted: true });
    expect(res.json.outputTail).toContain(`$ ${CONFLICTS}\n${WARNING}`);
  });

  it("the diff of a release since the previous release with a warning: changedFiles has each file, and the warning is in the output", async () => {
    const since = `${DIFF} ${PREV} HEAD`;
    const { call, fake } = await opsSetup("release", { files: ["docs/x.md"], diffs: { [`${PREV}..${"b".repeat(40)}`]: ["packages/api/src/app.ts"] }, warnings: { [since]: WARNING } });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, changedFiles: ["packages/api/src/app.ts"] });
    expect(res.json.outputTail).toContain(`$ ${since}\n${WARNING}`);
  });

  it("the diff of the pull with a warning: changedFiles has each file, and the warning is in the output", async () => {
    const { call } = await opsSetup("pull", { files: ["a.ts", "b.ts"], warnings: { [DIFF]: WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, changedFiles: ["a.ts", "b.ts"] });
    expect(res.json.outputTail).toContain(`$ ${DIFF} ${"a".repeat(40)} ${"b".repeat(40)}\n${WARNING}`);
  });

  it("the HEAD reads of the pull with a warning: changedFiles and headMoved come from stdout, and the warning of each read is in the output", async () => {
    const { call } = await opsSetup("pull", { files: ["a.ts", "b.ts"], warnings: { "git rev-parse HEAD": WARNING } });
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, changedFiles: ["a.ts", "b.ts"], headMoved: true });
    expect(res.json.outputTail.split(`$ git rev-parse HEAD\n${WARNING}`)).toHaveLength(3);
  });

  for (const checkConflicts of [[], ["docs/x.md"]]) {
    it(`the check of git merge-tree with a warning and ${checkConflicts.length ? "a conflict" : "no conflict"}: the warning is in the output after the command line`, async () => {
      const { call } = await opsSetup("pull", { ahead: 1, behind: 2, checkConflicts, warnings: { [MERGE_TREE]: WARNING } });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ conflictCheck: { conflicts: checkConflicts } });
      expect(res.json.outputTail).toContain(`$ ${MERGE_TREE}\n${WARNING}`);
    });
  }

  it("a read that exits not 0: the command line and the whole output go in the output, as before", async () => {
    const failed = { exitCode: 128, output: `${WARNING}fatal: bad revision 'origin/main'\n`, stdout: "", stderr: `${WARNING}fatal: bad revision 'origin/main'\n` };
    const { call } = await failing({ fail: { [FF_MERGE_STEP]: UNLINK, [ADDED]: failed } });
    const res = await call(OP_EXECUTE);
    expect(res.json.removedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain(`$ ${ADDED}\n${failed.output}git exited with 128, so no cleanup runs after a failed merge.`);
  });

  it("a fake exec with no stdout: the read parses output, as before", async () => {
    const { call, exec } = await failing();
    const res = await call(OP_EXECUTE);
    const untracked = exec.exec.mock.results[exec.lines().findIndex((l) => l.startsWith(UNTRACKED))]!;
    expect((await untracked.value).stdout).toBeUndefined();
    expect(res.json.removedFiles).toEqual(NEW);
  });
});

describe("gitOutput and git()", () => {
  const env = { PATH: "/usr/bin", HOME: "/home/x" };

  it("a read of checkout() that exits 0 with a warning: the value comes from stdout, without the warning", async () => {
    const exec = fakeExec({ changed: ["a.ts", "b.ts"], warnings: { [STATUS]: WARNING, "git rev-parse --abbrev-ref HEAD": WARNING, "git rev-list --left-right --count HEAD...origin/main": WARNING } });
    const ops = createOps({ exec: exec.exec, cwd: await tempCheckout(), env });
    expect(await ops.checkout()).toEqual({ branch: "main", changedFiles: ["a.ts", "b.ts"], ahead: 0, behind: 2, mergeInProgress: false });
  });

  it("the merge-base read of mergedPrs with a warning: the end of the range comes from stdout, so the PR list is read", async () => {
    const exec = fakeExec({ origin: "git@github.com:buzdyk/watchtower.git", warnings: { [MERGE_BASE]: WARNING } });
    const ops = createOps({ exec: exec.exec, cwd: await tempCheckout(), env, origin: async () => ({ repo: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower" }) });
    await expect(ops.mergedPrs(PREV)).resolves.toEqual({ prs: [], commits: [] });
    expect(exec.lines()).toContain(`git log --date-order --reverse --format=%H%x1f%P%x1f%s%x1f%b%x1e ${PREV}..${"a".repeat(40)}`);
  });

  it("a read that exits not 0: the error has the command line and the whole output", async () => {
    const failed = { exitCode: 128, output: `${WARNING}fatal: not a git repository\n`, stdout: "", stderr: `${WARNING}fatal: not a git repository\n` };
    const exec = fakeExec({ fail: { [STATUS]: failed } });
    const ops = createOps({ exec: exec.exec, cwd: await tempCheckout(), env });
    await expect(ops.checkout()).rejects.toThrow(`${STATUS} exited with 128: ${failed.output.trim()}`);
  });
});

describe("spawnExec", () => {
  it("gives stdout and stderr each with only its own stream, and output with both", async () => {
    const res = await spawnExec("sh", ["-c", "printf 'out1\\n'; printf 'err1\\n' >&2; sleep 0.05; printf 'out2\\n'"], { cwd: await tempCheckout(), env: { PATH: process.env.PATH } });
    expect(res).toMatchObject({ exitCode: 0, stdout: "out1\nout2\n", stderr: "err1\n" });
    for (const line of ["out1\n", "err1\n", "out2\n"]) expect(res.output).toContain(line);
    expect(res.output.length).toBe("out1\nerr1\nout2\n".length);
  });
});
