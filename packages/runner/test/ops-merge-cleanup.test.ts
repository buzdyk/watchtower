import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH } from "../src/ops-tools.ts";
import { createOps, FF_MERGE_STEP, MERGE_STEP } from "../src/ops.ts";
import { ADDED, type ExecState, isRead, opsSetup, stubDocker, UNTRACKED } from "./ops-fakes.ts";

// The cleanup after a failed merge of pull and release (WT-842): the untracked files of origin/main that the merge
// wrote go, and each other file stays. Each row of the contract, for pull and for release.

const ACTIONS = ["pull", "release"] as const;
type Action = (typeof ACTIONS)[number];
const ABORT = "git merge --abort";
const UNLINK = { exitCode: 128, output: "error: unable to unlink old 'packages/api/src/app.ts': Permission denied\n" };
const NEW = ["packages/api/src/db/migrations/0042_new.sql", "packages/api/src/new.ts"];

const exists = (cwd: string, path: string) => readFile(join(cwd, path)).then(
  () => true,
  () => false,
);

// Ends the run: a release reads op_health first.
async function finish(call: (name: string, args?: Record<string, unknown>) => Promise<unknown>, action: Action) {
  if (action === "release") await call(OP_HEALTH);
  await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
}

// A setup whose merge step fails with output after it writes the files of failWrites. local: a checkout with a
// local commit, so the merge step is the merge with --no-edit.
async function failing(action: Action, over: Partial<ExecState> = {}, local = false) {
  const step = local ? MERGE_STEP : FF_MERGE_STEP;
  const s = await opsSetup(action, { added: NEW, failWrites: NEW, fail: { [step]: UNLINK }, ...(local ? { ahead: 1 } : {}), ...over });
  return { ...s, step };
}

for (const action of ACTIONS) {
  describe(`${action}: the cleanup after a failed merge`, () => {
    it("a merge that exits 0: no cleanup and no removedFiles, and an untracked file stays", async () => {
      const { call, cwd, exec } = await opsSetup(action, { added: NEW });
      await writeFile(join(cwd, "notes.txt"), "mine\n");
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.removedFiles).toBeUndefined();
      expect(exec.lines()).toContain(ADDED);
      expect(exec.lines().some((l) => l.startsWith(UNTRACKED))).toBe(false);
      expect(await exists(cwd, "notes.txt")).toBe(true);
    });

    it("a failed fast-forward that did not move HEAD: removes the new untracked files of origin/main, and names them", async () => {
      const { call, cwd, exec, tools, step } = await failing(action);
      await writeFile(join(cwd, "notes.txt"), "mine\n");
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 128, failedStep: step, headMoved: false, removedFiles: NEW });
      for (const f of NEW) {
        expect(await exists(cwd, f)).toBe(false);
        expect(res.json.outputTail).toContain(`removed ${f}`);
      }
      // The directories that the merge made go too. The untracked file from before stays.
      expect(await readdir(cwd)).toEqual(["notes.txt"]);
      expect(exec.lines().filter((l) => !isRead(l)).some((l) => /reset|stash|--force|checkout|clean/.test(l))).toBe(false);
      await finish(call, action);
      expect(tools.finished()!.summary).toContain(`The failed merge wrote 2 new files of origin/main. The supervisor removed them: ${NEW.join(", ")}.`);
    });

    it("a failed fast-forward that exits 128 and did not move HEAD: the summary says that it left no changes to tracked files", async () => {
      const { call, tools } = await failing(action);
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 128, headMoved: false, restoredFiles: [], changesLeft: [] });
      await finish(call, action);
      expect(tools.finished()!.summary).toContain("The failed merge left no changes to tracked files.");
    });

    it("keeps an added path that existed before the merge step, and a tracked one", async () => {
      const { call, cwd } = await failing(action, { tracked: [NEW[1]!] });
      await mkdir(join(cwd, "packages/api/src/db/migrations"), { recursive: true });
      await writeFile(join(cwd, NEW[0]!), "mine\n");
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toEqual([]);
      expect(await exists(cwd, NEW[0]!)).toBe(true);
      expect(await exists(cwd, NEW[1]!)).toBe(true);
    });

    it("keeps an empty directory from before the merge step: only the new directories go", async () => {
      const { call, cwd } = await failing(action, { added: ["d/e/new.sql"], failWrites: ["d/e/new.sql"] });
      await mkdir(join(cwd, "d/e"), { recursive: true });
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toEqual(["d/e/new.sql"]);
      expect(await readdir(join(cwd, "d/e"))).toEqual([]);
    });

    it("removes the new directories the deepest first, so a parent that held one goes too", async () => {
      const { call, cwd } = await failing(action, { added: ["n/a.txt", "n/b/c.txt"], failWrites: ["n/a.txt", "n/b/c.txt"] });
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toEqual(["n/a.txt", "n/b/c.txt"]);
      expect(await readdir(cwd)).toEqual([]);
    });

    it("a failed merge that wrote no file: removedFiles is empty, and the summary says that no file was removed", async () => {
      const { call, cwd, exec, tools } = await failing(action, { failWrites: [] });
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toEqual([]);
      expect(exec.lines().some((l) => l.startsWith(UNTRACKED))).toBe(false);
      expect(await readdir(cwd)).toEqual([]);
      await finish(call, action);
      expect(tools.finished()!.summary).toContain("After the failed merge, the supervisor removed no untracked file of origin/main.");
    });

    it("a merge into local commits that stops in progress: aborts it first, then removes the untracked files", async () => {
      const { call, cwd, exec } = await failing(action, {}, true);
      const fake = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        const out = await fake(file, args, options);
        if ([file, ...args].join(" ") === MERGE_STEP) exec.state.mergeInProgress = true;
        return out;
      });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ failedStep: MERGE_STEP, aborted: true, headMoved: false, removedFiles: NEW });
      const lines = exec.lines();
      expect(lines.indexOf(ABORT)).toBeGreaterThan(-1);
      expect(lines.indexOf(ABORT)).toBeLessThan(lines.findIndex((l) => l.startsWith(UNTRACKED)));
      expect(await readdir(cwd)).toEqual([]);
    });

    it("a failed merge that moved HEAD: no cleanup, as the files are in HEAD", async () => {
      const { call, cwd, exec } = await failing(action, { failHead: "b".repeat(40), files: NEW, diffs: { [`${"a".repeat(40)}..${"b".repeat(40)}`]: NEW } });
      const res = await call(OP_EXECUTE);
      expect(res.json.headMoved).toBe(true);
      expect(res.json.removedFiles).toBeUndefined();
      expect(exec.lines().some((l) => l.startsWith(UNTRACKED))).toBe(false);
      for (const f of NEW) expect(await exists(cwd, f)).toBe(true);
    });

    it("a failed merge after which git cannot read HEAD: no cleanup", async () => {
      const { call, cwd, exec, step } = await failing(action);
      const fake = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        const out = await fake(file, args, options);
        if ([file, ...args].join(" ") === step) exec.state.fail["git rev-parse HEAD"] = { exitCode: 128, output: "fatal: bad object HEAD\n" };
        return out;
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.headMoved).toBeUndefined();
      expect(res.json.removedFiles).toBeUndefined();
      for (const f of NEW) expect(await exists(cwd, f)).toBe(true);
    });

    it("git cannot read the added paths before the merge step: the merge runs, no cleanup, and the output has the read", async () => {
      const { call, cwd, exec, step } = await failing(action);
      exec.state.fail[ADDED] = { exitCode: 128, output: "fatal: bad revision 'origin/main'\n" };
      const res = await call(OP_EXECUTE);
      expect(exec.lines()).toContain(step);
      expect(res.json.removedFiles).toBeUndefined();
      expect(res.json.outputTail).toContain(`$ ${ADDED}\nfatal: bad revision 'origin/main'\ngit exited with 128, so no cleanup runs after a failed merge.`);
      for (const f of NEW) expect(await exists(cwd, f)).toBe(true);
    });

    // chmod 0o555 does not stop root from removing a file.
    it.skipIf(process.getuid?.() === 0)("a remove that fails: the other paths are still removed, the output has the error, and the summary names the file that stays", async () => {
      const { call, cwd, exec, step, tools } = await failing(action);
      const fake = exec.exec.getMockImplementation()!;
      const locked = join(cwd, "packages/api/src/db/migrations");
      exec.exec.mockImplementation(async (file, args, options) => {
        const out = await fake(file, args, options);
        if ([file, ...args].join(" ") === step) await chmod(locked, 0o555);
        return out;
      });
      onTestFinished(() => chmod(locked, 0o755).catch(() => {}));
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toEqual([NEW[1]]);
      expect(res.json.keptFiles).toEqual([NEW[0]]);
      expect(res.json.outputTail).toContain(`cannot remove ${NEW[0]}: EACCES`);
      expect(await exists(cwd, NEW[0]!)).toBe(true);
      expect(await exists(cwd, NEW[1]!)).toBe(false);
      await finish(call, action);
      const summary = tools.finished()!.summary;
      expect(summary).not.toContain("wrote 1 new file");
      expect(summary).toContain(
        `The failed merge wrote 2 new files of origin/main. The supervisor removed 1 of 2: ${NEW[1]}. This file stays: ${NEW[0]}. The next pull or release fails on it until a person removes it.`,
      );
    });

    // chmod 0o000 does not stop root from reading a directory.
    it.skipIf(process.getuid?.() === 0)("keeps an untracked file at an added path that lstat cannot read before the merge step", async () => {
      const { call, cwd, exec, step } = await failing(action, { added: ["locked/a.txt"], failWrites: [] });
      const locked = join(cwd, "locked");
      await mkdir(locked);
      await writeFile(join(locked, "a.txt"), "mine\n");
      await chmod(locked, 0o000);
      onTestFinished(() => chmod(locked, 0o755).catch(() => {}));
      const fake = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        if ([file, ...args].join(" ") === step) await chmod(locked, 0o755);
        return fake(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.failedStep).toBe(step);
      expect(res.json.removedFiles ?? []).not.toContain("locked/a.txt");
      expect(await exists(cwd, "locked/a.txt")).toBe(true);
    });

    it("git cannot read which written paths are untracked: nothing is removed, and the summary names the paths that stay", async () => {
      const { call, cwd, exec, tools } = await failing(action);
      exec.state.fail[`${UNTRACKED} ${NEW.join(" ")}`] = { exitCode: 128, output: "fatal: not a git repository\n" };
      const res = await call(OP_EXECUTE);
      expect(res.json.removedFiles).toBeUndefined();
      expect(res.json.keptFiles).toEqual(NEW);
      for (const f of NEW) expect(await exists(cwd, f)).toBe(true);
      await finish(call, action);
      const summary = tools.finished()!.summary;
      expect(summary).not.toContain("removed no untracked file");
      expect(summary).toContain(
        `git cannot read which new paths of origin/main are untracked, so the supervisor removed no file. These new paths stay: ${NEW.join(", ")}. The next pull or release fails on each untracked one of them until a person removes it.`,
      );
    });

    it("git cannot read which written path is untracked, with one written path: the summary names it in the singular", async () => {
      const one = NEW[0]!;
      const { call, exec, tools } = await failing(action, { added: [one], failWrites: [one] });
      exec.state.fail[`${UNTRACKED} ${one}`] = { exitCode: 128, output: "fatal: not a git repository\n" };
      const res = await call(OP_EXECUTE);
      expect(res.json.keptFiles).toEqual([one]);
      await finish(call, action);
      const summary = tools.finished()!.summary;
      expect(summary).not.toContain("These new paths stay");
      expect(summary).toContain(
        `git cannot read which new paths of origin/main are untracked, so the supervisor removed no file. This new path stays: ${one}. The next pull or release fails on it until a person removes it.`,
      );
    });
  });
}

// A clone on main of a bare origin, and a second clone whose commits go to origin. a.txt is in a directory that the
// clone cannot write to after the fetch, as a file of root on the mount of the Mac host: git cannot unlink it.
// base: more files of the first commit, by path.
async function gitOrigin(base: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "ops-cleanup-"));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const other = join(root, "other");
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
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, other], { env, stdio: "ignore" });
  await writeFile(join(other, "Makefile"), "install:\n\t@echo installed\n");
  await mkdir(join(other, "ro"));
  await writeFile(join(other, "ro/a.txt"), "one\n");
  for (const [path, text] of Object.entries(base)) await writeFile(join(other, path), text);
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "base");
  git(other, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, checkout], { env });
  onTestFinished(async () => {
    await chmod(join(checkout, "ro"), 0o755).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  // docker goes to the stub: the stack of the host never pauses.
  const { exec, docker } = stubDocker();
  return { git, checkout, other, docker, ops: createOps({ exec, cwd: checkout, env }) };
}

// chmod 0o555 does not stop root from writing to ro/, so the merge does not fail.
describe.skipIf(process.getuid?.() === 0)("a pull whose fast-forward fails with unable to unlink, in a git repo", () => {
  it("leaves no untracked file of the merge, and an untracked file from before stays", async () => {
    const { git, checkout, other, ops, docker } = await gitOrigin();
    await writeFile(join(other, "a-new.txt"), "new\n");
    await mkdir(join(other, "nd/deep"), { recursive: true });
    await writeFile(join(other, "nd/deep/n.txt"), "new\n");
    await writeFile(join(other, "ro/a.txt"), "two\n");
    // A symlink to no file: lstat finds it, so the cleanup removes it too.
    await symlink("nowhere", join(other, "dangling"));
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "update");
    git(other, "push", "-q", "origin", "main");
    const head = git(checkout, "rev-parse", "HEAD");
    await writeFile(join(checkout, "notes.txt"), "mine\n");
    await ops.fetch();
    await chmod(join(checkout, "ro"), 0o555);
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ failedStep: FF_MERGE_STEP, headMoved: false, removedFiles: ["a-new.txt", "dangling", "nd/deep/n.txt"] });
    expect(res.outputTail).toContain("unable to unlink old 'ro/a.txt'");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("?? notes.txt");
    expect((await readdir(checkout)).sort()).toEqual([".git", "Makefile", "notes.txt", "ro"]);
    // The stub of docker gives no service, so nothing paused.
    expect(docker).toEqual([expect.stringMatching(/^docker compose ps --all /)]);
  });

  it("removes the new path of a renamed file: git diff --no-renames gives it as added", async () => {
    const { git, checkout, other, ops } = await gitOrigin({ "old.ts": "export const a = 1;\n" });
    git(other, "mv", "old.ts", "renamed.ts");
    await writeFile(join(other, "ro/a.txt"), "two\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "rename");
    git(other, "push", "-q", "origin", "main");
    await ops.fetch();
    await chmod(join(checkout, "ro"), 0o555);
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ failedStep: FF_MERGE_STEP, headMoved: false });
    expect(res.removedFiles).toContain("renamed.ts");
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all").split("\n")).not.toContain("?? renamed.ts");
  });
});
