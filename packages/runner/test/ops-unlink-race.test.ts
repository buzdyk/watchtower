import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH } from "../src/ops-tools.ts";
import { CLEANUP_TRIES, createOps, type Exec, FF_MERGE_STEP, spawnExec } from "../src/ops.ts";
import { opsPrompt } from "../src/prompts.ts";
import { type ExecState, fakeExec, HEALTHY, isPause, opsSetup, RESTORE } from "./ops-fakes.ts";

// The merge of pull and release races the watchers of the stack on the virtiofs mount of a Mac host (WT-850): the
// supervisor pauses the api and the web app for the merge step, restores the tracked files that a failed merge
// changed, and names the race in the summary.

const ACTIONS = ["pull", "release"] as const;
type Action = (typeof ACTIONS)[number];
const UNLINK = { exitCode: 128, output: "error: unable to unlink old 'packages/web/src/NavLinks.tsx': Permission denied\n" };
const CHANGES = ["packages/web/src/NavLinks.tsx", "packages/web/src/StartWatchDialog.tsx"];
const PAUSES = ["pause watchtower-api", "pause watchtower-web"];
const UNPAUSES = ["unpause watchtower-api", "unpause watchtower-web"];

async function finish(call: (name: string, args?: Record<string, unknown>) => Promise<unknown>, action: Action) {
  if (action === "release") await call(OP_HEALTH);
  await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
}

// A setup whose fast-forward fails on "unable to unlink" and leaves CHANGES changed.
const failing = (action: Action, over: Partial<ExecState> = {}) => opsSetup(action, { fail: { [FF_MERGE_STEP]: UNLINK }, failChanges: CHANGES, ...over });

for (const action of ACTIONS) {
  describe(`${action}: the pause of the watchers around the merge`, () => {
    it("pauses the api and the web app before the merge step, and unpauses them after it", async () => {
      const { call, exec } = await opsSetup(action);
      expect((await call(OP_EXECUTE)).json.exitCode).toBe(0);
      const lines = exec.lines().filter((l) => isPause(l) || l === FF_MERGE_STEP || l === "make install");
      expect(lines).toEqual([
        "docker compose pause watchtower-api",
        "docker compose pause watchtower-web",
        FF_MERGE_STEP,
        "docker compose unpause watchtower-api",
        "docker compose unpause watchtower-web",
        "make install",
      ]);
    });

    it("pauses no other service, and no watcher that does not run", async () => {
      const services = HEALTHY.map((s) => (s.name === "watchtower-api" ? { ...s, state: "exited" } : s));
      const { call, exec } = await opsSetup(action, { services });
      await call(OP_EXECUTE);
      expect(exec.state.composeLog).toEqual(["pause watchtower-web", "unpause watchtower-web"]);
    });

    it("uses the project name of .env", async () => {
      const { call, exec, cwd } = await opsSetup(action);
      await writeFile(join(cwd, ".env"), "COMPOSE_PROJECT_NAME=wt-main\n");
      await call(OP_EXECUTE);
      expect(exec.lines()).toContain("docker compose -p wt-main pause watchtower-web");
      expect(exec.lines()).toContain("docker compose -p wt-main unpause watchtower-web");
    });

    it("a pause that fails: the merge runs all the same, and only the paused watcher gets an unpause", async () => {
      const { call, exec } = await opsSetup(action, { fail: { "docker compose pause watchtower-api": { exitCode: 1, output: "no such container\n" } } });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.outputTail).toContain("docker compose pause exited with 1, so watchtower-api runs during the merge.");
      expect(exec.lines().filter((l) => l.includes(" unpause "))).toEqual(["docker compose unpause watchtower-web"]);
    });

    it("an unpause that keeps failing: the result and the summary name the service that stays paused", async () => {
      const stuck = "docker compose unpause watchtower-web";
      const { call, exec, tools } = await opsSetup(action, { fail: { [stuck]: { exitCode: 1, output: "daemon error\n" } } });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, stillPaused: ["watchtower-web"] });
      expect(exec.lines().filter((l) => l === stuck)).toHaveLength(CLEANUP_TRIES);
      // The paused web app is not healthy, so a release ends failed.
      if (action === "release") await call(OP_HEALTH);
      await call(OP_FINISH, { status: action === "release" ? "failed" : "done", summary: "Done." });
      expect(tools.finished()!.summary).toContain(`watchtower-web stays paused. A person runs \`docker compose unpause watchtower-web\` in the checkout.`);
    });

    it("unpauses the watchers also when the merge step throws", async () => {
      const { call, exec } = await opsSetup(action);
      const inner = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        if ([file, ...args].join(" ") === FF_MERGE_STEP) throw new Error("spawn failed");
        return inner(file, args, options);
      });
      await call(OP_EXECUTE).catch(() => null);
      expect(exec.state.composeLog).toEqual([...PAUSES, ...UNPAUSES]);
    });
  });

  describe(`${action}: the restore of tracked files after a failed merge`, () => {
    it("puts back the tracked files that the failed fast-forward changed, before the unpause, and names them", async () => {
      const { call, exec, tools } = await failing(action);
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 128, failedStep: FF_MERGE_STEP, headMoved: false, restoredFiles: CHANGES, changesLeft: [] });
      expect(exec.state.changed).toEqual([]);
      const order = exec.lines().filter((l) => l.startsWith(`${RESTORE} `) || isPause(l));
      expect(order).toEqual([...PAUSES.map((p) => `docker compose ${p}`), `${RESTORE} ${CHANGES.join(" ")}`, ...UNPAUSES.map((p) => `docker compose ${p}`)]);
      await finish(call, action);
      const { summary } = tools.finished()!;
      expect(summary).toContain(`The failed merge changed 2 tracked files. The supervisor put them back to HEAD: ${CHANGES.join(", ")}.`);
      expect(summary).not.toContain("refuses until a person cleans them");
    });

    it("tries the restore again after it fails, and ends with a clean tree", async () => {
      const { call, exec } = await failing(action, { restoreFails: CLEANUP_TRIES - 1 });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ restoredFiles: CHANGES, changesLeft: [] });
      expect(exec.lines().filter((l) => l.startsWith(`${RESTORE} `))).toHaveLength(CLEANUP_TRIES);
    });

    it("a restore that keeps failing: the summary names the files and the command for a person", async () => {
      const { call, exec, tools } = await failing(action, { restoreFails: CLEANUP_TRIES });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ restoredFiles: [], changesLeft: CHANGES });
      expect(exec.lines().filter((l) => l.startsWith(`${RESTORE} `))).toHaveLength(CLEANUP_TRIES);
      await finish(call, action);
      expect(tools.finished()!.summary).toContain(
        `git cannot restore these files: ${CHANGES.join(", ")}. The new ${action} refuses until a person runs \`git restore --source=HEAD --staged --worktree -- ${CHANGES.join(" ")}\` in the checkout.`,
      );
    });

    it("a merge that exits 0 runs no restore", async () => {
      const { call, exec } = await opsSetup(action);
      const res = await call(OP_EXECUTE);
      expect(res.json.restoredFiles).toBeUndefined();
      expect(exec.lines().some((l) => l.startsWith(`${RESTORE} `))).toBe(false);
    });

    it("a failed merge that moved HEAD runs no restore", async () => {
      const { call, exec } = await failing(action, { failHead: "b".repeat(40) });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ headMoved: true });
      expect(res.json.restoredFiles).toBeUndefined();
      expect(exec.lines().some((l) => l.startsWith(`${RESTORE} `))).toBe(false);
    });
  });

  describe(`${action}: the summary of a merge that fails with Permission denied`, () => {
    it("names the race with a process that has the file open, not the file permissions", async () => {
      const { call, tools } = await failing(action);
      await call(OP_EXECUTE);
      await finish(call, action);
      const { summary } = tools.finished()!;
      expect(summary).toContain("git got Permission denied on a file of the checkout. The owner and the mode of the file are not the cause, so do not change the file permissions.");
      expect(summary).toContain(`A new ${action} runs the merge again.`);
    });

    it("a merge that fails for another reason has no line about the race", async () => {
      const { call, tools } = await opsSetup(action, { fail: { [FF_MERGE_STEP]: { exitCode: 128, output: "fatal: Not possible to fast-forward, aborting.\n" } } });
      await call(OP_EXECUTE);
      await finish(call, action);
      expect(tools.finished()!.summary).not.toContain("Permission denied");
    });

    it("the prompt tells the agent not to blame the file permissions", () => {
      expect(opsPrompt(action)).toContain("do not tell the user to fix the file permissions");
    });
  });
}

it("execute does not restore a tracked file that was changed before the merge step", async () => {
  const exec = fakeExec({ fail: { [FF_MERGE_STEP]: UNLINK }, changed: [CHANGES[0]!], failChanges: CHANGES });
  const ops = createOps({ exec: exec.exec, cwd: await mkdtemp(join(tmpdir(), "ops-")), env: {}, retryMs: 0 });
  const res = await ops.execute("pull", null, 0);
  expect(res).toMatchObject({ restoredFiles: [CHANGES[1]], changesLeft: [] });
  expect(exec.state.changed).toEqual([CHANGES[0]]);
});

// A real git repo: the fake merge step changes, deletes and stages files as a merge that stopped part way, then
// fails on "unable to unlink". The restore of the supervisor puts each one back to HEAD.
describe("a pull whose fast-forward stops part way, in a git repo", () => {
  it("restores the changed, the deleted and the staged files of the merge, and keeps a change from before", async () => {
    const root = await mkdtemp(join(tmpdir(), "ops-race-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false" };
    const origin = join(root, "origin.git");
    const checkout = join(root, "checkout");
    const other = join(root, "other");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, other], { env, stdio: "ignore" });
    for (const f of ["a.ts", "b.ts", "mine.ts", "Makefile"]) await writeFile(join(other, f), `${f} one\n`);
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "base");
    git(other, "push", "-q", "origin", "main");
    execFileSync("git", ["clone", "-q", origin, checkout], { env });
    await writeFile(join(other, "a.ts"), "a.ts two\n");
    await writeFile(join(other, "mine.ts"), "mine.ts two\n");
    git(other, "rm", "-q", "b.ts");
    await writeFile(join(other, "c.ts"), "c.ts new\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "update");
    git(other, "push", "-q", "origin", "main");
    const exec: Exec = async (file, args, options) => {
      if ([file, ...args].join(" ") !== FF_MERGE_STEP) return spawnExec(file, args, options);
      await writeFile(join(checkout, "a.ts"), "a.ts two\n");
      await unlink(join(checkout, "b.ts"));
      await writeFile(join(checkout, "c.ts"), "c.ts new\n");
      git(checkout, "add", "c.ts");
      return UNLINK;
    };
    const ops = createOps({ exec, cwd: checkout, env, retryMs: 0 });
    await ops.fetch();
    const head = git(checkout, "rev-parse", "HEAD");
    await writeFile(join(checkout, "mine.ts"), "mine.ts edited\n");
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ failedStep: FF_MERGE_STEP, headMoved: false, changesLeft: [] });
    expect([...res.restoredFiles!].sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("M mine.ts");
    expect(await readFile(join(checkout, "b.ts"), "utf8")).toBe("b.ts one\n");
  });
});
