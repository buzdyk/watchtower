import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError, ApiTimeoutError, type BundleVersion, type Question } from "@watchtower/contract";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH, OP_RESOLVE, type OpsToolContext, RESOLVE_NEXT, RESOLVE_STOP, type ResolveState } from "../src/ops-tools.ts";
import { TEST_FAILURE_TAIL } from "../src/ops-resolve-report.ts";
import { TOOL_TIMEOUT_MS } from "../src/mcp-servers.ts";
import { DRAIN_MS } from "@watchtower/contract";
import {
  createOps,
  type Exec,
  INSTALL_DEPS,
  INSTALL_TIMEOUT_MS,
  SCRATCH_GIT_TIMEOUT_MS,
  MERGE_TIMEOUT_MS,
  MERGE_STEP,
  PUSH_STEP,
  PUSH_TIMEOUT_MS,
  resolvedStep,
  scratchName,
  spawnExec,
  TEST_PHASE_TIMEOUT_MS,
  type TestCommand,
  TYPECHECK_RESERVE_MS,
  type TestPhaseRun,
  conflictedPackages,
  testPhaseCommands,
} from "../src/ops.ts";
import { REPEATED_CHANGE, mergePrompt, resolverPrompt } from "../src/prompts.ts";
import { TEAM_AGENTS_HEADING } from "../src/team-agents.ts";
import { BLOCKS } from "../src/handoff/blocks.ts";
import { createResolveSession, RESOLVER_TIMEOUT_MS, type ResolveSession, type ResolveSessionInput } from "../src/resolver.ts";
import { assistant, BUNDLE_FILES, bundleVersion, init, question, releaseItem, result } from "./fakes.ts";
import { callTool, fakeOrigin, HEALTHY, opsSetup, stubDocker } from "./ops-fakes.ts";

// op_resolve of a release whose check of git merge-tree found a conflict (ADR 0041, WT-1036): a resolver session in a
// scratch worktree commits the merge, and the supervisor fast-forwards the checkout to it. Each row of the contract,
// on a real git repo with a fake session.

// The test phase of the supervisor for a conflict in ops.ts: no conflicted file is under packages/, and the repo has no
// scripts/install-deps.
const INSTALL = "pnpm install --frozen-lockfile";
const TYPECHECK = "pnpm typecheck";
const PASSED: TestPhaseRun = { exitCode: 0, output: "", timedOut: false };

// A run of the test phase in the fake port: the line of the command, its cwd and the options of the run.
type TestCall = { line: string; cwd: string; timeout: number; signal: AbortSignal };

// The env of the git commands of the tests: a fixed author and committer, and no signature.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@x",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@x",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};

// A git of the env that gives each command its own minute, from the minute start.
function minuteGit(start: number) {
  const clock = { minute: start };
  const git = (cwd: string, ...args: string[]) => {
    const at = `2026-11-27T10:${String(clock.minute++).padStart(2, "0")}:00Z`;
    return execFileSync("git", args, { cwd, env: { ...GIT_ENV, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  };
  return { git, clock };
}

// The template of gitRepo, built once for the file: origin.git, checkout and other in root, the commit base, and the
// minute of the next git command. Each test copies it, which is faster than the git commands of each build.
let template: { root: string; base: string; minute: number };

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "ops-resolve-template-"));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const { git, clock } = minuteGit(0);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, checkout], { env: GIT_ENV, stdio: "ignore" });
  await writeFile(join(checkout, "Makefile"), "install:\n\t@echo installed\nrunner:\n\t@echo runner restarted\n");
  await writeFile(join(checkout, ".gitignore"), "/.worktrees\n");
  await writeFile(join(checkout, "ops.ts"), "export const step = 1;\nexport const abort = \"git merge --abort\";\n");
  // The manifests of the packages of conflictIn: the test phase runs the tests of a package only when the scratch
  // worktree has its manifest.
  for (const p of ["api", "runner"]) {
    await mkdir(join(checkout, "packages", p), { recursive: true });
    await writeFile(join(checkout, "packages", p, "package.json"), "{}\n");
  }
  git(checkout, "add", ".");
  git(checkout, "commit", "-q", "-m", "base");
  git(checkout, "push", "-q", "origin", "main");
  const base = git(checkout, "rev-parse", "HEAD");
  execFileSync("git", ["clone", "-q", origin, join(root, "other")], { env: GIT_ENV, stdio: "ignore" });
  template = { root, base, minute: clock.minute };
});

afterAll(async () => {
  if (template) await rm(template.root, { recursive: true, force: true });
});

// A bare origin, the checkout of the supervisor and a second clone that pushes to origin: a copy of the template. Each
// commit has its own minute. The checkout logs MERGE_HEAD after each command of the supervisor, in mergeHeads.
async function gitRepo() {
  const root = await mkdtemp(join(tmpdir(), "ops-resolve-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const other = join(root, "other");
  const env = GIT_ENV;
  execFileSync("cp", ["-a", `${template.root}/.`, root]);
  // The clones of the copy push to the origin of the copy, not to the origin of the template.
  for (const clone of [checkout, other]) execFileSync("git", ["remote", "set-url", "origin", origin], { cwd: clone, env });
  const base = template.base;
  const { git } = minuteGit(template.minute);
  const tryGit = (cwd: string, ...args: string[]) => {
    try {
      return git(cwd, ...args);
    } catch {
      return null;
    }
  };
  const commit = async (cwd: string, file: string, text: string) => {
    await writeFile(join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", `${file}: ${text.trim().split("\n").at(-1)}`);
    return git(cwd, "rev-parse", "HEAD");
  };
  // MERGE_HEAD of the checkout after each command of the supervisor: the checkout never has a merge in progress.
  const mergeHeads: string[] = [];
  const lines: string[] = [];
  const inner: Exec = async (file, args, options) => {
    const line = [file, ...args].join(" ");
    if (line === "git remote get-url origin") return { exitCode: 0, output: "git@github.com:o/r.git\n" };
    const out = await spawnExec(file, args, options);
    lines.push(line);
    if (existsSync(join(checkout, ".git", "MERGE_HEAD"))) mergeHeads.push(line);
    return out;
  };
  const { exec } = stubDocker(inner);
  // The test phase runs in a fake port: each run is in testCalls, and testResult gives its result, exit 0 by default.
  const testCalls: TestCall[] = [];
  const phase = { testResult: async (_call: TestCall): Promise<TestPhaseRun> => PASSED };
  const ops = {
    ...createOps({ exec, cwd: checkout, env, origin: fakeOrigin(exec) }),
    runTest: async (cwd: string, command: TestCommand, { timeout, signal }: { timeout: number; signal: AbortSignal }) => {
      const call = { line: command.join(" "), cwd, timeout, signal };
      testCalls.push(call);
      return phase.testResult(call);
    },
  };
  return { root, origin, checkout, other, base, env, git, tryGit, commit, ops, mergeHeads, lines, testCalls, phase };
}

type Repo = Awaited<ReturnType<typeof gitRepo>>;

// The conflict of 2026-11-27: PR #580 on origin/main changed ops.ts, and the local commit d044ed74 on main repeats
// that change in another form. The check of git merge-tree finds a conflict in ops.ts.
async function repeatedChange(o: Repo) {
  const merged = await o.commit(o.other, "ops.ts", "export const step = 2; // #580\nexport const abort = \"git merge --abort\";\n");
  o.git(o.other, "push", "-q", "origin", "main");
  const local = await o.commit(o.checkout, "ops.ts", "export const step = 2;\nexport const abort = \"git merge --abort\";\n");
  return { merged, local };
}

// What a fake session does in a turn: work in the scratch worktree with real git, then give the end of the turn.
type Turn = (input: ResolveSessionInput, o: Repo) => Promise<Partial<{ question: string | null; error: string | null }>>;

// A session that merges the commit of origin/main, keeps the side of origin/main for each conflict (the rule for a
// repeated change), and commits the merge.
const keepOrigin: Turn = async ({ cwd, prompt }, o) => {
  if ("answer" in prompt) throw new Error("no answer expected");
  expect(o.tryGit(cwd, "merge", "--no-edit", prompt.origin)).toBeNull();
  for (const f of prompt.files) {
    o.git(cwd, "checkout", "--theirs", f);
    o.git(cwd, "add", f);
  }
  o.git(cwd, "commit", "--no-edit", "-q");
  return {};
};

// The fake session of the turns, in order. Each call records its input.
function fakeSession(o: Repo, turns: Turn[]) {
  const inputs: ResolveSessionInput[] = [];
  const session: ResolveSession = async (input) => {
    inputs.push(input);
    const turn = turns[inputs.length - 1];
    if (!turn) throw new Error(`no turn ${inputs.length}`);
    // The checkout never has a merge in progress, also while the session merges in the scratch worktree.
    const end = await turn(input, o);
    if (existsSync(join(o.checkout, ".git", "MERGE_HEAD"))) o.mergeHeads.push(`session turn ${inputs.length}`);
    return { sessionId: `s${inputs.length}`, question: null, error: null, ...end };
  };
  return { session, inputs };
}

// The ops tools of a release on the checkout of o, with the fake session of the turns. The previous release is at
// base, so no follow-up runs: the files since it are not of the runner or the stack.
async function release(o: Repo, turns: Turn[], resolves = new Map<string, ResolveState>(), context: Partial<OpsToolContext> = {}) {
  const { session, inputs } = fakeSession(o, turns);
  // The stack of the test is healthy: docker goes to the stub, which gives no service.
  const s = await opsSetup("release", {}, { ops: { ...o.ops, services: async () => HEALTHY }, resolveSession: session, resolves, ...context });
  s.fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: o.base }), releaseItem({ prevSha: o.base })]);
  const scratch = join(o.checkout, ".worktrees", scratchName("ops1"));
  const branchGone = () => o.tryGit(o.checkout, "rev-parse", "-q", "--verify", `refs/heads/${scratchName("ops1")}`) === null;
  return { ...s, inputs, resolves, scratch, branchGone };
}

describe("op_execute of a release with a conflict", () => {
  it("stops after the check, and tells the agent to call op_resolve", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const s = await release(o, []);
    const res = await s.call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 1, failedStep: MERGE_STEP, conflictCheck: { conflicts: ["ops.ts"] }, next: RESOLVE_NEXT });
    expect(res.json.conflictRefs).toBeUndefined();
    expect(s.resolves.get("ops1")).toMatchObject({ refs: { head: local, origin: o.git(o.origin, "rev-parse", "main") }, files: ["ops.ts"], ahead: 1, ended: false });
    expect(o.lines).not.toContain(MERGE_STEP);
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
  });

  it("op_resolve refuses with no conflict of op_execute, and for a pull", async () => {
    const o = await gitRepo();
    const s = await release(o, []);
    expect((await s.call(OP_RESOLVE)).text).toContain("op_resolve has no conflict to resolve");
    const pull = await opsSetup("pull", {}, { ops: o.ops });
    expect((await pull.call(OP_RESOLVE)).text).toBe("op_resolve resolves only the conflict of a release. Nothing ran.");
  });
});

describe("op_resolve", () => {
  it("2026-11-27: a local commit that repeats a merged change resolves to origin/main, and the release ends done with no MERGE_HEAD in the checkout at any step", async () => {
    const o = await gitRepo();
    const { local, merged } = await repeatedChange(o);
    const s = await release(o, [keepOrigin]);
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    const sha = o.git(o.checkout, "rev-parse", "HEAD");
    expect(res.json).toMatchObject({
      status: "resolved",
      sha,
      files: ["ops.ts"],
      tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (exit 0)`],
      exitCode: 0,
      failedStep: null,
      resolvedSha: sha,
      headMoved: true,
    });
    // The checkout moved only by the fast-forward to the merge commit of the session, then the push.
    expect(o.git(o.checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([local, merged]);
    expect(o.git(o.origin, "rev-parse", "main")).toBe(sha);
    expect(await readFile(join(o.checkout, "ops.ts"), "utf8")).toBe("export const step = 2; // #580\nexport const abort = \"git merge --abort\";\n");
    expect(o.lines).toEqual(expect.arrayContaining([resolvedStep(sha), PUSH_STEP, "make install"]));
    // The supervisor ran the test phase in the scratch worktree, with no conflicted file under packages/: only the
    // install and the type check, the first with the whole deadline of the phase.
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL, TYPECHECK]);
    for (const c of o.testCalls) expect(c.cwd).toBe(s.scratch);
    expect(o.testCalls[0]!.timeout).toBe(TEST_PHASE_TIMEOUT_MS);
    expect(o.lines).not.toContain(MERGE_STEP);
    expect(o.mergeHeads).toEqual([]);
    expect(o.git(o.checkout, "status", "--porcelain")).toBe("");
    // Each end: the scratch worktree and its branch go.
    expect(existsSync(s.scratch)).toBe(false);
    expect(s.branchGone()).toBe(true);
    // The session worked in the scratch worktree, at HEAD of main, on the commit of origin/main of the check.
    expect(s.inputs[0]).toMatchObject({ runId: "ops1", cwd: s.scratch, resume: null, prompt: { head: local, origin: merged, files: ["ops.ts"], branch: scratchName("ops1") } });
    await s.call(OP_HEALTH);
    await s.call(OP_FINISH, { status: "done", summary: "The release resolved the conflict and is done." });
    const finished = s.tools.finished()!;
    expect(finished.status).toBe("done");
    expect(finished.release).toMatchObject({ status: "done", sha, failedStep: null });
    expect(finished.summary).toContain(`A resolver session resolved the conflict in ops.ts in a scratch worktree with the merge commit ${sha}, and the supervisor fast-forwarded the checkout to it.`);
    // A second call refuses.
    expect((await s.call(OP_RESOLVE)).error).toBe(true);
  });

  it("a conflict that changes behavior: the session asks on the ops run, the run waits, and the answer resumes the session", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const resolves = new Map<string, ResolveState>();
    const asks: Turn = async ({ cwd, prompt }, r) => {
      if ("answer" in prompt) throw new Error("no answer expected");
      expect(r.tryGit(cwd, "merge", "--no-edit", prompt.origin)).toBeNull();
      return { question: "q7" };
    };
    const answered: Turn = async ({ cwd, prompt }, r) => {
      expect(prompt).toMatchObject({ answer: { id: "q7" } });
      r.git(cwd, "checkout", "--theirs", "ops.ts");
      r.git(cwd, "add", "ops.ts");
      r.git(cwd, "commit", "--no-edit", "-q");
      return {};
    };
    const first = await release(o, [asks, answered], resolves);
    await first.call(OP_EXECUTE);
    const waiting = await first.call(OP_RESOLVE);
    expect(waiting.json).toMatchObject({ waiting: true, questionId: "q7", files: ["ops.ts"] });
    // The supervisor ends the turn after the call, and the run waits for the answer.
    expect(first.tools.asked()).toBe(true);
    expect(existsSync(first.scratch)).toBe(true);
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(o.mergeHeads).toEqual([]);
    // The turn of the answer: a new toolset of the supervisor, with the same state.
    first.fake.questions.get.mockResolvedValue(question({ id: "q7", runId: "ops1", options: [{ key: "go", label: "Keep #580", description: null }, { key: RESOLVE_STOP, label: "Stop", description: null }], answer: { ...question().answer!, optionKey: "go" } }));
    const second = first.make();
    const res = await callTool(second, OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "resolved", exitCode: 0 });
    expect(first.inputs[1]).toMatchObject({ resume: "s1", cwd: first.scratch });
    expect(o.git(o.origin, "rev-parse", "main")).toBe(o.git(o.checkout, "rev-parse", "HEAD"));
    expect(existsSync(first.scratch)).toBe(false);
    expect(o.mergeHeads).toEqual([]);
  });

  it("the user answers stop: asked-stop, the checkout does not move, and the release fails at op_resolve", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const s = await release(o, [async () => ({ question: "q7" })]);
    await s.call(OP_EXECUTE);
    await s.call(OP_RESOLVE);
    s.fake.questions.get.mockResolvedValue(question({ id: "q7", runId: "ops1", answer: { ...question().answer!, optionKey: RESOLVE_STOP } }));
    const next = s.make();
    const res = await callTool(next, OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "asked-stop", files: ["ops.ts"], reason: expect.stringContaining("The user answered stop") });
    expect(s.inputs).toHaveLength(1);
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(existsSync(s.scratch)).toBe(false);
    expect(s.branchGone()).toBe(true);
    await callTool(next, OP_FINISH, { status: "failed", summary: "The user stopped the release." });
    const finished = next.finished()!;
    expect(finished.release).toMatchObject({ status: "failed", sha: local, failedStep: OP_RESOLVE });
    expect(finished.summary.split("\n\n")[0]).toBe(
      "Failed at op_resolve: the user stopped the resolver session of the conflict in ops.ts. Next: a person merges origin/main into main, resolves the conflict and pushes main, or starts a new release.",
    );
    expect(finished.summary).toContain("The user stopped the resolver session of the conflict in ops.ts");
  });

  const FAILS: [string, Turn, RegExp][] = [
    ["the session ends with no commit", async () => ({}), /The session ended with no commit\./],
    [
      "the session ends with a merge in progress",
      async ({ cwd, prompt }, o) => {
        o.tryGit(cwd, "merge", "--no-edit", (prompt as { origin: string }).origin);
        return { error: "error_max_turns" };
      },
      /The session ended with a merge in progress and no merge commit\. The session ended with: error_max_turns\./,
    ],
    [
      "the commit does not have the parents HEAD and origin/main",
      async ({ cwd }, o) => {
        await writeFile(join(cwd, "ops.ts"), "export const step = 3;\n");
        o.git(cwd, "commit", "-q", "-am", "not a merge");
        return {};
      },
      /does not have the parents/,
    ],
    [
      "the session writes a tracked file of the checkout",
      async (input, o) => {
        await keepOrigin(input, o);
        await writeFile(join(o.checkout, "Makefile"), "install:\n\t@echo changed\n");
        return {};
      },
      /The checkout changed during the resolver session.*These tracked files changed: Makefile\./,
    ],
    [
      "the tree is not clean after the commit",
      async (input, o) => {
        await keepOrigin(input, o);
        await writeFile(join(input.cwd, "left.txt"), "x\n");
        return {};
      },
      /The scratch worktree has changes after the commit [0-9a-f]{40}: left\.txt\./,
    ],
  ];

  for (const [name, turn, reason] of FAILS) {
    it(`${name}: failed, and the checkout does not move`, async () => {
      const o = await gitRepo();
      const { local } = await repeatedChange(o);
      const originMain = o.git(o.origin, "rev-parse", "main");
      const s = await release(o, [turn]);
      await s.call(OP_EXECUTE);
      const res = await s.call(OP_RESOLVE);
      expect(res.json).toMatchObject({ status: "failed", files: ["ops.ts"] });
      expect(res.json.reason).toMatch(reason);
      expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
      expect(o.git(o.origin, "rev-parse", "main")).toBe(originMain);
      // A change of the checkout by the session stays: the supervisor resets nothing.
      expect(o.git(o.checkout, "status", "--porcelain")).toBe(name.includes("tracked file") ? "M Makefile" : "");
      expect(o.mergeHeads).toEqual([]);
      expect(existsSync(s.scratch)).toBe(false);
      expect(s.branchGone()).toBe(true);
      await s.call(OP_FINISH, { status: "failed", summary: "The release failed." });
      expect(s.tools.finished()!.release).toMatchObject({ status: "failed", sha: local, failedStep: OP_RESOLVE });
      expect(s.tools.finished()!.summary.split("\n\n")[0]).toBe(
        "Failed at op_resolve: the resolver session did not resolve the conflict in ops.ts. Next: a person merges origin/main into main, resolves the conflict and pushes main, or starts a new release.",
      );
    });
  }

  it("main moved during the session: failed, the checkout does not move to the commit, and nothing is aborted", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    let moved = "";
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        // A write of the session outside the scratch worktree, or of a person, in the checkout.
        moved = await r.commit(r.checkout, "late.txt", "late\n");
        return {};
      },
    ]);
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "failed" });
    expect(res.json.reason).toContain("The checkout changed during the resolver session");
    expect(res.json.reason).toContain(`HEAD moved from`);
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(moved);
    expect(o.lines.some((l) => l.startsWith("git merge --ff-only "))).toBe(false);
    expect(existsSync(s.scratch)).toBe(false);
  });

  it("origin/main moved during the session: the push fails, and the merge commit stays unpushed on main", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        await r.commit(r.other, "new.txt", "new\n");
        r.git(r.other, "push", "-q", "origin", "main");
        return {};
      },
    ]);
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    const sha = res.json.sha as string;
    expect(res.json).toMatchObject({ status: "resolved", exitCode: 1, failedStep: PUSH_STEP, headMoved: true });
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(sha);
    expect(o.git(o.origin, "rev-parse", "main")).not.toBe(sha);
    expect(o.mergeHeads).toEqual([]);
    expect(existsSync(s.scratch)).toBe(false);
    expect(s.branchGone()).toBe(true);
    await s.call(OP_FINISH, { status: "failed", summary: "The push failed." });
    const finished = s.tools.finished()!;
    expect(finished.release).toMatchObject({ status: "failed", sha, failedStep: PUSH_STEP });
    expect(finished.summary).toContain("The merge commit of origin/main stays on main.");
    expect(finished.summary).toContain(`with the merge commit ${sha}, and the supervisor fast-forwarded the checkout to it.`);
  });
});

// A conflict in each of files: origin/main and the local commit on main write each file with other text. Gives the
// commit of origin/main.
async function conflictIn(o: Repo, files: string[]) {
  for (const [cwd, text] of [[o.other, "origin\n"], [o.checkout, "local\n"]] as const) {
    for (const f of files) {
      await mkdir(join(cwd, f, ".."), { recursive: true });
      await writeFile(join(cwd, f), text);
      o.git(cwd, "add", f);
    }
    o.git(cwd, "commit", "-q", "-m", text.trim());
  }
  o.git(o.other, "push", "-q", "origin", "main");
}

describe("the test phase of op_resolve (WT-1045)", () => {
  // Each row: the release, the result of op_resolve, and the checkout that did not move when it failed.
  async function phase(o: Repo, context: Partial<OpsToolContext> = {}) {
    const s = await release(o, [keepOrigin], new Map(), context);
    await s.call(OP_EXECUTE);
    const local = o.git(o.checkout, "rev-parse", "HEAD");
    const originMain = o.git(o.origin, "rev-parse", "main");
    const res = await s.call(OP_RESOLVE);
    const unmoved = () => {
      expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
      expect(o.git(o.origin, "rev-parse", "main")).toBe(originMain);
      expect(o.lines.some((l) => l.startsWith("git merge --ff-only "))).toBe(false);
      expect(existsSync(s.scratch)).toBe(false);
      expect(s.branchGone()).toBe(true);
    };
    return { s, res, unmoved };
  }

  it("each command exits 0: the tests of each conflicted package run in sorted order, then the type check, then the checkout check and the fast-forward", async () => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/runner/src/a.ts", "packages/api/src/b.ts", "packages/runner/test/c.ts", "Makefile.inc"]);
    const checkoutChanges = vi.fn(o.ops.checkoutChanges);
    const { res } = await phase(o, { ops: { ...o.ops, services: async () => HEALTHY, checkoutChanges } });
    const lines = [INSTALL, "pnpm --filter @watchtower/api --fail-if-no-match test", "pnpm --filter @watchtower/runner --fail-if-no-match test", TYPECHECK];
    expect(o.testCalls.map((c) => c.line)).toEqual(lines);
    expect(res.json).toMatchObject({ status: "resolved", exitCode: 0, failedStep: null, tests: lines.map((l) => `${l} (exit 0)`) });
    // The checkout check runs after the phase.
    expect(checkoutChanges).toHaveBeenCalledTimes(1);
    expect(o.git(o.origin, "rev-parse", "main")).toBe(res.json.sha);
  });

  // A command of the phase runs the code of the commit of the session, and can write outside the scratch worktree: the
  // checkout check comes after the phase.
  it("the type check writes a tracked file of the checkout: failed, and the checkout does not move", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    o.phase.testResult = async (c) => {
      if (c.line === TYPECHECK) await writeFile(join(o.checkout, "Makefile"), "install:\n\t@echo changed by the type check\n");
      return PASSED;
    };
    const { res, unmoved } = await phase(o);
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL, TYPECHECK]);
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (exit 0)`] });
    expect(res.json.reason).toMatch(/The checkout changed during the resolver session.*These tracked files changed: Makefile\./);
    unmoved();
  });

  it("no conflicted file under packages/: only the install and the type check run", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const { res } = await phase(o);
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL, TYPECHECK]);
    expect(res.json).toMatchObject({ status: "resolved", tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (exit 0)`] });
  });

  // The type check stays a gate: a type error means that the resolution does not compile (WT-1154).
  it("the type check exits with a code other than 0: failed, the reason names the command and the end of its output, and the checkout does not move", async () => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/runner/src/a.ts"]);
    const output = `${"x".repeat(5000)}\nsrc/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.\n`;
    o.phase.testResult = async (c) => (c.line === TYPECHECK ? { exitCode: 2, output, timedOut: false } : PASSED);
    const { s, res, unmoved } = await phase(o);
    const runner = "pnpm --filter @watchtower/runner --fail-if-no-match test";
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (exit 0)`, `${runner} (exit 0)`, `${TYPECHECK} (exit 2)`] });
    const reason = res.json.reason as string;
    expect(reason).toContain("`pnpm typecheck` exited with 2 in the scratch worktree, so the supervisor does not take the commit");
    expect(reason).toContain("The checkout did not move.");
    expect(reason).toContain("error TS2322");
    expect(reason).not.toContain("x".repeat(TEST_FAILURE_TAIL));
    expect(s.fake.extractions.record).not.toHaveBeenCalled();
    unmoved();
    await s.call(OP_FINISH, { status: "failed", summary: "The type check failed." });
    expect(s.tools.finished()!.release).toMatchObject({ status: "failed", failedStep: OP_RESOLVE });
    expect(s.tools.finished()!.release).not.toHaveProperty("testFailures");
  });

  it("the install exits with a code other than 0: failed, and the commands after it do not run", async () => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/api/src/b.ts"]);
    o.phase.testResult = async (c) => (c.line === INSTALL ? { exitCode: 1, output: "ERR_PNPM_OUTDATED_LOCKFILE\n", timedOut: false } : PASSED);
    const { res, unmoved } = await phase(o);
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL]);
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (exit 1)`] });
    expect(res.json.reason).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
    unmoved();
  });

  it("the tests of a package fail: the release goes on to the commit, ends done, and files an extraction for each failed test file", async () => {
    const o = await gitRepo();
    // A conflict in packages/api only: the follow-up is up, with no new runner lease to wait for.
    await conflictIn(o, ["packages/api/src/b.ts"]);
    const api = "pnpm --filter @watchtower/api --fail-if-no-match test";
    const output = [
      " FAIL  test/migrations.test.ts > migrations > removes the schema copy",
      "Error: ENOTEMPTY: directory not empty",
      " FAIL  test/migrations.test.ts > migrations > applies each file",
      " FAIL  test/runs.test.ts > runs > lists the runs",
      "Tests  3 failed | 99 passed",
    ].join("\n");
    o.phase.testResult = async (c) => (c.line === api ? { exitCode: 1, output, timedOut: false } : PASSED);
    const s = await release(o, [keepOrigin]);
    s.fake.extractions.record.mockImplementation(async (input) => ({ ...(await s.fake.extractions.get("x")), id: `e-${(input as { title: string }).title.split("/").at(-1)}` }));
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    // The commands after the failed tests run: the type check stays a gate.
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL, api, TYPECHECK]);
    const sha = o.git(o.checkout, "rev-parse", "HEAD");
    expect(o.git(o.origin, "rev-parse", "main")).toBe(sha);
    expect(res.json).toMatchObject({ status: "resolved", sha, exitCode: 0, failedStep: null });
    expect(res.json.testFailures).toEqual([
      { package: "api", file: "packages/api/test/migrations.test.ts", tests: ["migrations > removes the schema copy", "migrations > applies each file"], extractionId: "e-migrations.test.ts" },
      { package: "api", file: "packages/api/test/runs.test.ts", tests: ["runs > lists the runs"], extractionId: "e-runs.test.ts" },
    ]);
    // One extraction on the ops run for each file, filed at once: the runner creates the Linear issue.
    expect(s.fake.extractions.record.mock.calls.map(([input]) => (input as { title: string }).title)).toEqual([
      "Test fails after a release resolve: packages/api/test/migrations.test.ts",
      "Test fails after a release resolve: packages/api/test/runs.test.ts",
    ]);
    const first = s.fake.extractions.record.mock.calls[0]![0] as { runId: string; team: string; body: string };
    expect(first).toMatchObject({ runId: "ops1", team: "WT" });
    expect(first.body).toContain(`\`${api}\` failed in the test phase of op_resolve of the release of ops run ops1, on the merge commit ${sha}.`);
    expect(first.body).toContain("Package: api\nFile: packages/api/test/migrations.test.ts");
    expect(first.body).toContain("- migrations > removes the schema copy\n- migrations > applies each file");
    expect(first.body).toContain("Error: ENOTEMPTY: directory not empty");
    expect(first.body).toContain("The release went on: a failed test does not stop a release (ADR 0041).");
    expect(s.fake.extractions.file.mock.calls).toEqual([["e-migrations.test.ts", { leftover: true }], ["e-runs.test.ts", { leftover: true }]]);
    await s.call(OP_HEALTH);
    await s.call(OP_FINISH, { status: "done", summary: "Released with failed tests." });
    const finished = s.tools.finished()!;
    expect(finished.status).toBe("done");
    expect(finished.release).toMatchObject({
      status: "done",
      sha,
      failedStep: null,
      testFailures: [
        { package: "api", file: "packages/api/test/migrations.test.ts", extractionId: "e-migrations.test.ts" },
        { package: "api", file: "packages/api/test/runs.test.ts", extractionId: "e-runs.test.ts" },
      ],
    });
    expect(finished.summary).toContain(
      "The supervisor filed an extraction for each failed test file, and the runner creates its Linear issue: packages/api/test/migrations.test.ts: extraction e-migrations.test.ts, filed; packages/api/test/runs.test.ts: extraction e-runs.test.ts, filed.",
    );
  });

  it("a failed test whose extraction cannot be recorded or filed: the release goes on, and the result names the error", async () => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/api/src/b.ts", "packages/runner/src/a.ts"]);
    // The output of the runner tests names no test file: one failure for the package.
    o.phase.testResult = async (c) => (c.line.includes("@watchtower/") ? { exitCode: 1, output: c.line.includes("api") ? " FAIL  test/a.test.ts > a > fails\n" : "Segmentation fault\n", timedOut: false } : PASSED);
    const s = await release(o, [keepOrigin]);
    s.fake.extractions.record.mockRejectedValueOnce(new Error("api is down"));
    s.fake.extractions.file.mockRejectedValueOnce(new Error("no runner of the team"));
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "resolved", exitCode: 0 });
    expect(res.json.testFailures).toEqual([
      { package: "api", file: "packages/api/test/a.test.ts", tests: ["a > fails"], extractionId: null, error: "The supervisor cannot record the extraction: api is down." },
      { package: "runner", file: null, tests: [], extractionId: expect.any(String), error: "The extraction stays unfiled: no runner of the team." },
    ]);
    expect((s.fake.extractions.record.mock.calls[1]![0] as { title: string }).title).toBe("Test fails after a release resolve: packages/runner");
  });

  // The extractions of the failed tests come only after the steps returned: else the release row names none, and the
  // filed issues say that a release went on that failed.
  describe("failed tests and a release that does not reach the steps: no extraction", () => {
    const api = "pnpm --filter @watchtower/api --fail-if-no-match test";
    async function failing() {
      const o = await gitRepo();
      await conflictIn(o, ["packages/api/src/b.ts"]);
      o.phase.testResult = async (c) => (c.line === api ? { exitCode: 1, output: " FAIL  test/a.test.ts > a > fails\n", timedOut: false } : PASSED);
      return o;
    }

    it("a stop of the supervisor during the reads after the session", async () => {
      const o = await failing();
      const controller = new AbortController();
      const s = await release(o, [keepOrigin], new Map(), { signal: controller.signal });
      await s.call(OP_EXECUTE);
      const items = [releaseItem({ id: "rel0", runId: "old", status: "done", sha: o.base }), releaseItem({ prevSha: o.base })];
      s.fake.releases.list.mockImplementation(async () => {
        controller.abort();
        return items;
      });
      const res = await s.call(OP_RESOLVE);
      expect(res.json).toMatchObject({ status: "failed", reason: expect.stringContaining("The supervisor stopped before the fast-forward") });
      expect(s.fake.extractions.record).not.toHaveBeenCalled();
      expect(s.fake.extractions.file).not.toHaveBeenCalled();
    });

    it("the steps of op_resolve reject", async () => {
      const o = await failing();
      const execute = vi.fn<typeof o.ops.execute>(async (...args) => {
        if (execute.mock.calls.length === 1) return o.ops.execute(...args);
        throw new Error("spawn git ENOENT");
      });
      const s = await release(o, [keepOrigin], new Map(), { ops: { ...o.ops, services: async () => HEALTHY, execute } });
      await s.call(OP_EXECUTE);
      await expect(s.call(OP_RESOLVE)).rejects.toThrow("spawn git ENOENT");
      expect(s.fake.extractions.record).not.toHaveBeenCalled();
    });

    it("a step after the fast-forward fails: the extraction names the step, and does not say that the release went on", async () => {
      const o = await failing();
      const execute = vi.fn<typeof o.ops.execute>(async (...args) => {
        if (execute.mock.calls.length === 1) return o.ops.execute(...args);
        return { exitCode: 1, outputTail: "rejected", failedStep: "make install", headMoved: true };
      });
      const s = await release(o, [keepOrigin], new Map(), { ops: { ...o.ops, services: async () => HEALTHY, execute } });
      await s.call(OP_EXECUTE);
      const res = await s.call(OP_RESOLVE);
      expect(res.json.testFailures).toEqual([{ package: "api", file: "packages/api/test/a.test.ts", tests: ["a > fails"], extractionId: expect.any(String) }]);
      const body = (s.fake.extractions.record.mock.calls[0]![0] as { body: string }).body;
      expect(body).toContain("The checkout moved to the merge commit, then `make install` of the release failed.");
      expect(body).not.toContain("The release went on");
    });
  });

  // A test that hangs is not a gate (WT-1154): the test command gets the phase less TYPECHECK_RESERVE_MS, so the type
  // check after it keeps its time, and the timeout files an extraction as a failed test does.
  it.each([
    ["names a file: an extraction for the file", " FAIL  test/a.test.ts > a > fails\n", "packages/api/test/a.test.ts", ["a > fails"]],
    ["names no file: one extraction for the package", "RUN  v3\n", null, []],
  ])("a test command runs to its deadline, and its output %s, the type check keeps its reserve, and the release goes on", async (_name, output, file, failed) => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/api/src/b.ts"]);
    const api = "pnpm --filter @watchtower/api --fail-if-no-match test";
    let clock!: { at: number };
    o.phase.testResult = async (c) => {
      if (c.line !== api) return PASSED;
      clock.at += c.timeout;
      return { exitCode: 124, output, timedOut: true };
    };
    const s = await release(o, [keepOrigin]);
    clock = s.clock;
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    const testsTime = TEST_PHASE_TIMEOUT_MS - TYPECHECK_RESERVE_MS;
    expect(o.testCalls.map((c) => [c.line, c.timeout])).toEqual([
      [INSTALL, TEST_PHASE_TIMEOUT_MS],
      [api, testsTime],
      [TYPECHECK, TYPECHECK_RESERVE_MS],
    ]);
    const sha = o.git(o.checkout, "rev-parse", "HEAD");
    expect(o.git(o.origin, "rev-parse", "main")).toBe(sha);
    expect(res.json).toMatchObject({ status: "resolved", sha, exitCode: 0, failedStep: null, tests: [`${INSTALL} (exit 0)`, `${api} (timed out after 15 min)`, `${TYPECHECK} (exit 0)`] });
    expect(res.json.testFailures).toEqual([{ package: "api", file, tests: failed, extractionId: expect.any(String) }]);
    const body = (s.fake.extractions.record.mock.calls[0]![0] as { body: string }).body;
    expect(body).toContain(`\`${api}\` timed out after 15 min, so the supervisor killed it, in the test phase of op_resolve of the release of ops run ops1, on the merge commit ${sha}.`);
    expect(s.fake.extractions.file).toHaveBeenCalledTimes(1);
  });

  // The first test command uses the whole time of the tests: the second does not start with a timeout of 1 ms, as
  // then its extraction blames tests that did not run. It does not run, and its extraction says so.
  it("a conflict in two packages, and the first test command runs to its deadline: the second does not run, its extraction says so, and the type check runs", async () => {
    const o = await gitRepo();
    await conflictIn(o, ["packages/api/src/b.ts", "packages/runner/src/a.ts"]);
    const api = "pnpm --filter @watchtower/api --fail-if-no-match test";
    const runner = "pnpm --filter @watchtower/runner --fail-if-no-match test";
    let clock!: { at: number };
    o.phase.testResult = async (c) => {
      if (c.line !== api) return PASSED;
      clock.at += c.timeout;
      return { exitCode: 124, output: "RUN  v3\n", timedOut: true };
    };
    const s = await release(o, [keepOrigin]);
    clock = s.clock;
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(o.testCalls.map((c) => [c.line, c.timeout])).toEqual([
      [INSTALL, TEST_PHASE_TIMEOUT_MS],
      [api, TEST_PHASE_TIMEOUT_MS - TYPECHECK_RESERVE_MS],
      [TYPECHECK, TYPECHECK_RESERVE_MS],
    ]);
    expect(res.json).toMatchObject({
      status: "resolved",
      exitCode: 0,
      tests: [`${INSTALL} (exit 0)`, `${api} (timed out after 15 min)`, `${runner} (did not run: less than 1 min left before the type check)`, `${TYPECHECK} (exit 0)`],
    });
    expect(res.json.testFailures).toEqual([
      { package: "api", file: null, tests: [], extractionId: expect.any(String) },
      { package: "runner", file: null, tests: [], notRun: true, extractionId: expect.any(String) },
    ]);
    const bodies = s.fake.extractions.record.mock.calls.map(([input]) => (input as { body: string }).body);
    expect(bodies[1]).toContain(`\`${runner}\` did not run in the test phase of op_resolve`);
    expect(bodies[1]).toContain("the phase had less than 1 min left before the 5 min that it keeps for the type check.");
    for (const body of bodies) expect(body).not.toContain("timed out after 0 min");
  });

  it("the install runs to the deadline of the phase: failed, the commands after it do not run, and the checkout does not move", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    o.phase.testResult = async () => ({ exitCode: 124, output: "", timedOut: true });
    const { res, unmoved } = await phase(o);
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL]);
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (timed out after 20 min)`] });
    unmoved();
  });

  it("the phase deadline passes: the command is killed, failed, the reason gives the timeout, and the checkout does not move", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    let clock!: { at: number };
    // The install takes 15 of the 20 minutes: the type check gets the 5 minutes left, and passes them.
    o.phase.testResult = async (c) => {
      if (c.line === INSTALL) {
        clock.at += 15 * 60_000;
        return PASSED;
      }
      return { exitCode: 124, output: "pnpm typecheck timed out after 300 s\n", timedOut: true };
    };
    const s = await release(o, [keepOrigin]);
    clock = s.clock;
    await s.call(OP_EXECUTE);
    const local = o.git(o.checkout, "rev-parse", "HEAD");
    const res = await s.call(OP_RESOLVE);
    expect(o.testCalls.map((c) => [c.line, c.timeout])).toEqual([
      [INSTALL, TEST_PHASE_TIMEOUT_MS],
      [TYPECHECK, 5 * 60_000],
    ]);
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (timed out after 20 min)`] });
    expect(res.json.reason).toBe("The test phase ran longer than 20 min, so the supervisor killed `pnpm typecheck`. The checkout did not move.");
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(existsSync(s.scratch)).toBe(false);
  });

  // The line of a timeout gives the deadline of the phase, not the time that was left for the command.
  it("the type check times out with 6 s of the phase left: its line gives the deadline of the phase", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    let clock!: { at: number };
    o.phase.testResult = async (c) => {
      if (c.line === INSTALL) {
        clock.at += TEST_PHASE_TIMEOUT_MS - 6_000;
        return PASSED;
      }
      return { exitCode: 124, output: "pnpm typecheck timed out after 6 s\n", timedOut: true };
    };
    const s = await release(o, [keepOrigin]);
    clock = s.clock;
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(o.testCalls.map((c) => [c.line, c.timeout])).toEqual([
      [INSTALL, TEST_PHASE_TIMEOUT_MS],
      [TYPECHECK, 6_000],
    ]);
    expect((res.json.tests as string[])[1]).toBe("pnpm typecheck (timed out after 20 min)");
  });

  // A timeout of 0 is no timeout: the command after the deadline still gets one.
  it("the install uses the whole phase and passes: the type check gets a timeout of 1 ms", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    let clock!: { at: number };
    o.phase.testResult = async (c) => {
      if (c.line === INSTALL) {
        clock.at += TEST_PHASE_TIMEOUT_MS;
        return PASSED;
      }
      return { exitCode: 124, output: "pnpm typecheck timed out after 0.001 s\n", timedOut: true };
    };
    const s = await release(o, [keepOrigin]);
    clock = s.clock;
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(o.testCalls.map((c) => [c.line, c.timeout])).toEqual([
      [INSTALL, TEST_PHASE_TIMEOUT_MS],
      [TYPECHECK, 1],
    ]);
    expect(res.json).toMatchObject({ status: "failed", tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (timed out after 20 min)`] });
  });

  it("the supervisor stops during the phase: the command is killed, failed with the stop line, and the checkout does not move", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const controller = new AbortController();
    o.phase.testResult = async (c) => {
      expect(c.signal).toBe(controller.signal);
      controller.abort();
      return { exitCode: 127, output: "The operation was aborted\n", timedOut: false };
    };
    const { res, unmoved } = await phase(o, { signal: controller.signal });
    expect(o.testCalls.map((c) => c.line)).toEqual([INSTALL]);
    expect(res.json).toMatchObject({ status: "failed", reason: "The supervisor stopped, so it stopped `pnpm install --frozen-lockfile` of the test phase. The checkout did not move." });
    expect(res.json.tests).toBeUndefined();
    unmoved();
  });

  it("the supervisor stops before the phase: no command starts, failed with the stop line, and the checkout does not move", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const controller = new AbortController();
    // The stop comes after the check of the commit, before the first command of the phase.
    const testPhase = async (path: string, files: string[]) => {
      const commands = await o.ops.testPhase(path, files);
      controller.abort();
      return commands;
    };
    const { res, unmoved } = await phase(o, { signal: controller.signal, ops: { ...o.ops, services: async () => HEALTHY, testPhase } });
    expect(o.testCalls).toEqual([]);
    expect(res.json).toMatchObject({ status: "failed", reason: "The supervisor stopped before `pnpm install --frozen-lockfile` of the test phase, so it did not run. The checkout did not move." });
    expect(res.json.tests).toBeUndefined();
    unmoved();
  });

  it("the session runs no tests: the release resolves with the runs of the supervisor only", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    // The fake session runs no test. The session end has no tests: the supervisor reads none of its Bash calls.
    const { res } = await phase(o);
    expect(res.json).toMatchObject({ status: "resolved", exitCode: 0, tests: [`${INSTALL} (exit 0)`, `${TYPECHECK} (exit 0)`] });
  });

  it("the session that asks first: the phase runs only in the turn of the answer, after the commit", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const s = await release(o, [async () => ({ question: "q7" })]);
    await s.call(OP_EXECUTE);
    expect((await s.call(OP_RESOLVE)).json).toMatchObject({ waiting: true });
    expect(o.testCalls).toEqual([]);
  });
});

describe("the commands of the test phase", () => {
  it("are the install, the tests of each package of a conflicted file in sorted order, each with --fail-if-no-match, and the type check", () => {
    const packages = conflictedPackages(["packages/web/src/a.tsx", "packages/api/x.ts", "packages/web/b.ts", "Makefile", "packages/README.md", "docs/adrs/x.md"]);
    expect(packages).toEqual(["api", "web"]);
    expect(testPhaseCommands(packages, false)).toEqual([
      ["pnpm", "install", "--frozen-lockfile"],
      ["pnpm", "--filter", "@watchtower/api", "--fail-if-no-match", "test"],
      ["pnpm", "--filter", "@watchtower/web", "--fail-if-no-match", "test"],
      ["pnpm", "typecheck"],
    ]);
    expect(testPhaseCommands([], true)).toEqual([[INSTALL_DEPS], ["pnpm", "typecheck"]]);
  });

  // pnpm exits 0 for a filter that matches no package: a deleted package is not in the phase.
  it("leave out a conflicted package with no package.json in the scratch worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "ops-phase-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const ops = createOps({ exec: spawnExec, cwd: root, env: process.env });
    const files = ["packages/gone/x.ts"];
    expect(await ops.testPhase(root, files)).toEqual([["pnpm", "install", "--frozen-lockfile"], ["pnpm", "typecheck"]]);
    await mkdir(join(root, "packages", "gone"), { recursive: true });
    await writeFile(join(root, "packages", "gone", "package.json"), "{}\n");
    expect(await ops.testPhase(root, files)).toEqual([
      ["pnpm", "install", "--frozen-lockfile"],
      ["pnpm", "--filter", "@watchtower/gone", "--fail-if-no-match", "test"],
      ["pnpm", "typecheck"],
    ]);
  });

  it("install with scripts/install-deps when the scratch worktree has it", async () => {
    const root = await mkdtemp(join(tmpdir(), "ops-phase-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const ops = createOps({ exec: spawnExec, cwd: root, env: process.env });
    expect((await ops.testPhase(root, ["ops.ts"]))[0]).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, INSTALL_DEPS), "#!/bin/sh\necho installed in \"$PWD\"\n", { mode: 0o755 });
    const commands = await ops.testPhase(root, ["ops.ts"]);
    expect(commands[0]).toEqual([INSTALL_DEPS]);
    // The relative path runs in the scratch worktree.
    const run = await ops.runTest(root, commands[0]!, { timeout: 10_000, signal: new AbortController().signal });
    expect(run).toMatchObject({ exitCode: 0, timedOut: false });
    expect(run.output).toContain(`installed in ${root}`);
  });
});

describe("runTest of the ops port", () => {
  async function scratch() {
    const root = await mkdtemp(join(tmpdir(), "ops-run-test-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    return root;
  }

  it("kills a command that runs longer than its timeout, and the run gives the timeout", async () => {
    const root = await scratch();
    const ops = createOps({ exec: spawnExec, cwd: root, env: process.env });
    const started = Date.now();
    const run = await ops.runTest(root, ["sh", "-c", "echo $$ > pid; exec sleep 30"], { timeout: 300, signal: new AbortController().signal });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(run).toMatchObject({ exitCode: 124, timedOut: true });
    expect(run.output).toContain("timed out after 0.3 s");
    const pid = Number((await readFile(join(root, "pid"), "utf8")).trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  // The result settles only after the kill: op_resolve then removes the scratch worktree of a command that stopped.
  it("kills the command on an abort of the signal", async () => {
    const root = await scratch();
    const ops = createOps({ exec: spawnExec, cwd: root, env: process.env, killGrace: 100 });
    const controller = new AbortController();
    // The command does not exit on SIGTERM: only the SIGKILL after killGrace stops it.
    const run = ops.runTest(root, ["sh", "-c", 'trap "" TERM; echo $$ > pid; exec sleep 30'], { timeout: 60_000, signal: controller.signal });
    await vi.waitFor(() => expect(existsSync(join(root, "pid"))).toBe(true));
    const pid = Number((await readFile(join(root, "pid"), "utf8")).trim());
    controller.abort();
    expect(await run).toMatchObject({ exitCode: 127, timedOut: false });
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("starts no command when the signal aborted before the call", async () => {
    const root = await scratch();
    const ops = createOps({ exec: spawnExec, cwd: root, env: process.env });
    const controller = new AbortController();
    controller.abort();
    const run = await ops.runTest(root, ["sh", "-c", "echo started > started"], { timeout: 60_000, signal: controller.signal });
    expect(run).toMatchObject({ exitCode: 127, timedOut: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(join(root, "started"))).toBe(false);
  });

  it("runs in the scratch worktree with the env of the resolver session: no token", async () => {
    const root = await scratch();
    const ops = createOps({ exec: spawnExec, cwd: "/", env: { PATH: process.env.PATH, GH_TOKEN: "gh-secret", WATCHTOWER_TOKEN: "wt-secret" } });
    const run = await ops.runTest(root, ["sh", "-c", 'echo "$PWD ${GH_TOKEN:-none} ${WATCHTOWER_TOKEN:-none} $WATCHTOWER_RUN"'], { timeout: 10_000, signal: new AbortController().signal });
    expect(run).toEqual({ exitCode: 0, output: `${root} none none 1\n`, timedOut: false });
  });
});

describe("op_resolve at the edges", () => {
  it("a session that leaves a merge in progress in the checkout: failed, and HEAD does not move", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        r.tryGit(r.checkout, "merge", "--no-edit", "origin/main");
        return {};
      },
    ]);
    await s.call(OP_EXECUTE);
    const res = await s.call(OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "failed" });
    expect(res.json.reason).toContain("A merge is in progress (MERGE_HEAD).");
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(o.lines.some((l) => l.startsWith("git merge --ff-only "))).toBe(false);
    expect(existsSync(s.scratch)).toBe(false);
  });

  it("with no state, op_resolve refuses and removes a scratch worktree and its branch of a supervisor before a restart", async () => {
    const o = await gitRepo();
    const s = await release(o, []);
    o.git(o.checkout, "worktree", "add", "-q", "-b", scratchName("ops1"), join(".worktrees", scratchName("ops1")));
    expect(existsSync(s.scratch)).toBe(true);
    const res = await s.call(OP_RESOLVE);
    expect(res.error).toBe(true);
    expect(res.text).toContain("op_resolve has no conflict to resolve");
    expect(existsSync(s.scratch)).toBe(false);
    expect(s.branchGone()).toBe(true);
  });

  it("a removal of the scratch worktree that gives errors logs each error", async () => {
    const o = await gitRepo();
    const log = vi.fn<(line: string) => void>();
    const s = await release(o, [], new Map(), { log, ops: { ...o.ops, removeScratch: async () => ["git branch -D release-merge-ops1 exited with 1: locked"] } });
    expect((await s.call(OP_RESOLVE)).error).toBe(true);
    expect(log).toHaveBeenCalledWith("ops run ops1: the scratch worktree stays: git branch -D release-merge-ops1 exited with 1: locked");
  });

  it("each git command of the removal of the scratch worktree has a timeout, and a rev-parse that times out is an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "ops-scratch-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, ".worktrees", scratchName("ops1")), { recursive: true });
    const calls: { line: string; timeout?: number }[] = [];
    const exec: Exec = async (file, args, options) => {
      calls.push({ line: [file, ...args].join(" "), timeout: options.timeout });
      return { exitCode: 0, output: "" };
    };
    const ops = createOps({ exec, cwd: root, env: {}, origin: fakeOrigin(exec) });
    expect(await ops.removeScratch("ops1")).toEqual([]);
    expect(calls.map((c) => c.line.split(" ").slice(0, 3).join(" "))).toEqual(["git worktree remove", "git worktree prune", "git rev-parse -q", "git branch -D"]);
    for (const c of calls) expect(c.timeout, c.line).toBe(SCRATCH_GIT_TIMEOUT_MS);
    // A git command that times out exits 124: the removal goes on and gives the error.
    const timedOut: Exec = async (file, args) => ({ exitCode: args[0] === "rev-parse" ? 124 : 0, output: "" });
    const errors = await createOps({ exec: timedOut, cwd: root, env: {}, origin: fakeOrigin(timedOut) }).removeScratch("ops1");
    expect(errors).toEqual([`git rev-parse of the branch ${scratchName("ops1")} exited with 124: no output`]);
  });

  it("a message that fails after the checks: op_resolve throws, and the scratch worktree and its branch go", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const s = await release(o, [keepOrigin]);
    await s.call(OP_EXECUTE);
    s.fake.runs.addMessage.mockImplementation(async (_id: string, input: { text: string }) => {
      if (input.text.startsWith("The supervisor runs `git merge --ff-only")) throw new Error("the api does not answer");
      return undefined as never;
    });
    await expect(s.call(OP_RESOLVE)).rejects.toThrow("the api does not answer");
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(existsSync(s.scratch)).toBe(false);
    expect(s.branchGone()).toBe(true);
  });

  it("steps of op_resolve that reject after the session committed: op_resolve throws, and the release fails at op_resolve with the commit and the reason", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    // The first call is the one of op_execute, the second the one of op_resolve.
    const execute = vi.fn<typeof o.ops.execute>(async (...args) => {
      if (execute.mock.calls.length === 1) return o.ops.execute(...args);
      throw new Error("spawn git ENOENT");
    });
    let sha = "";
    const turn: Turn = async (input, r) => {
      const end = await keepOrigin(input, r);
      sha = r.git(input.cwd, "rev-parse", "HEAD");
      return end;
    };
    const s = await release(o, [turn], new Map(), { ops: { ...o.ops, services: async () => HEALTHY, execute } });
    await s.call(OP_EXECUTE);
    await expect(s.call(OP_RESOLVE)).rejects.toThrow("spawn git ENOENT");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(s.resolves.get("ops1")!.ended).toBe(true);
    const line = `Failed at op_resolve: op_resolve failed in this turn after the resolver session committed ${sha.slice(0, 12)}: spawn git ENOENT. Next: fix the cause, then start a new release.`;
    // The turn ends with no op_finish: the supervisor gives the same line.
    expect((await s.tools.failedRelease()).first).toBe(line);
    const done = await s.call(OP_FINISH, { status: "done", summary: "Released." });
    expect(done.error).toBe(true);
    expect(done.text).toContain("op_resolve failed in this turn: spawn git ENOENT.");
    await s.call(OP_FINISH, { status: "failed", summary: "The release failed." });
    const finished = s.tools.finished()!;
    expect(finished.release).toMatchObject({ status: "failed", failedStep: OP_RESOLVE });
    const [first, , fact] = finished.summary.split("\n\n");
    expect(first).toBe(line);
    expect(fact).toBe(
      `op_resolve failed after the resolver session committed ${sha}: spawn git ENOENT. The supervisor does not know which steps from the fast-forward on ran: read the output on the watch, and check HEAD and origin/main.`,
    );
    expect(finished.summary).not.toContain("git merge-tree");
    expect(existsSync(s.scratch)).toBe(false);
  });

  it("a note before the steps of op_resolve that rejects after the session committed: the release fails at op_resolve, and the summary says that no step ran", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    let sha = "";
    const turn: Turn = async (input, r) => {
      const end = await keepOrigin(input, r);
      sha = r.git(input.cwd, "rev-parse", "HEAD");
      return end;
    };
    const s = await release(o, [turn]);
    await s.call(OP_EXECUTE);
    s.fake.runs.addMessage.mockImplementation(async (_id: string, input: { text: string }) => {
      if (input.text.startsWith("The supervisor runs `git merge --ff-only")) throw new Error("the api does not answer");
      return undefined as never;
    });
    const execute = vi.spyOn(o.ops, "execute");
    await expect(s.call(OP_RESOLVE)).rejects.toThrow("the api does not answer");
    expect(execute).not.toHaveBeenCalled();
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    const line = `Failed at op_resolve: op_resolve failed in this turn after the resolver session committed ${sha.slice(0, 12)}, before the fast-forward: the api does not answer. Next: fix the cause, then start a new release.`;
    expect((await s.tools.failedRelease()).first).toBe(line);
    const done = await s.call(OP_FINISH, { status: "done", summary: "Released." });
    expect(done.error).toBe(true);
    expect(done.text).toContain("op_resolve failed in this turn: the api does not answer.");
    await s.call(OP_FINISH, { status: "failed", summary: "The release failed." });
    const finished = s.tools.finished()!;
    expect(finished.release).toMatchObject({ status: "failed", failedStep: OP_RESOLVE });
    const [first, , fact] = finished.summary.split("\n\n");
    expect(first).toBe(line);
    expect(fact).toBe(`op_resolve failed after the resolver session committed ${sha}, before the fast-forward: the api does not answer. No step ran, so the checkout did not move.`);
    expect(finished.summary).not.toContain("does not know which steps");
  });

  it("a stop of the supervisor during the reads after the session: failed, no step runs, and nothing is pushed", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const originMain = o.git(o.origin, "rev-parse", "main");
    const controller = new AbortController();
    const s = await release(o, [keepOrigin], new Map(), { signal: controller.signal });
    await s.call(OP_EXECUTE);
    const items = [releaseItem({ id: "rel0", runId: "old", status: "done", sha: o.base }), releaseItem({ prevSha: o.base })];
    s.fake.releases.list.mockImplementation(async () => {
      controller.abort();
      return items;
    });
    const execute = vi.spyOn(o.ops, "execute");
    const res = await s.call(OP_RESOLVE);
    expect(res.json).toMatchObject({ status: "failed", reason: expect.stringContaining("The supervisor stopped before the fast-forward") });
    expect(execute).not.toHaveBeenCalled();
    expect(o.git(o.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(o.git(o.origin, "rev-parse", "main")).toBe(originMain);
    expect(existsSync(s.scratch)).toBe(false);
  });

  it("the turn of the resolver session, the test phase, the steps after it, the drain and a restart stay within the MCP timeout of an ops tool", () => {
    // The restart step after the drain (make runner or make up) has no timeout in STEP_TIMEOUTS: this is its allowance,
    // as in makefile-timeouts.test.ts.
    const RESTART_STEP_MS = 5 * 60_000;
    expect(RESOLVER_TIMEOUT_MS + TEST_PHASE_TIMEOUT_MS + MERGE_TIMEOUT_MS + PUSH_TIMEOUT_MS + INSTALL_TIMEOUT_MS + DRAIN_MS + RESTART_STEP_MS).toBeLessThanOrEqual(TOOL_TIMEOUT_MS);
    expect([TOOL_TIMEOUT_MS, RESOLVER_TIMEOUT_MS, TEST_PHASE_TIMEOUT_MS]).toEqual([90 * 60_000, 20 * 60_000, 20 * 60_000]);
  });
});

describe("the resolver session", () => {
  it("asks on the ops run with no token in its env, and gives the session and the question", async () => {
    const { fakeClient } = await import("./fakes.ts");
    const { fake, client } = fakeClient();
    fake.questions.create.mockResolvedValue(question({ id: "q9", runId: "ops1", status: "open", answer: null }) as Question);
    let seen: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options } | null = null;
    const query = ((params: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options }) => {
      seen = params;
      return (async function* () {
        yield init("sess1");
        const server = params.options.mcpServers!.watchtower as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } };
        const ask = server.instance._registeredTools.ask_question!;
        await ask.handler({ question: "Keep #580?", options: [{ key: "go", label: "Go" }, { key: RESOLVE_STOP, label: "Stop" }], recommendation: "go" }, {});
        yield assistant([{ type: "text", text: "I asked the user." }]);
        yield result();
      })();
    }) as unknown as import("../src/runner.ts").QueryFn;
    const session = createResolveSession({ query, client, team: "WT", env: { PATH: "/usr/bin", GH_TOKEN: "gh-secret", WATCHTOWER_TOKEN: "wt-secret", HOME: "/home/x" } });
    const end = await session({ runId: "ops1", cwd: "/w", prompt: { head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" }, resume: null, signal: new AbortController().signal });
    expect(end).toEqual({ sessionId: "sess1", question: "q9", error: null });
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "ops1", question: "Keep #580?" }));
    const options = seen!.options;
    expect(options.cwd).toBe("/w");
    expect(options.env).not.toHaveProperty("GH_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).not.toContain("mcp__watchtower__push_branch");
    // No hook reads the Bash calls of the session: only the runs of the supervisor count.
    expect(Object.keys(options.hooks!).toSorted()).toEqual(["PostToolUse", "PreToolUse"]);
    expect(options.hooks!.PreToolUse!.map((m) => m.matcher)).toEqual([undefined]);
    expect(options.hooks!.PostToolUse!.map((m) => m.matcher)).toEqual(["mcp__watchtower__ask_question"]);
    // The gate of an agent run denies a push.
    const gate = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
    const push = { session_id: "sess1", transcript_path: "", cwd: "/w", hook_event_name: "PreToolUse" as const, tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" }, tool_use_id: "t2" };
    const decisions = await Promise.all(gate.map((h) => h(push, "t2", { signal: new AbortController().signal })));
    expect(decisions).toContainEqual(expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }) }));
    // Its deny reasons name the work of the resolver session: it has no open_pr and no push_branch.
    for (const command of ["git push origin HEAD:main", "gh pr create --fill", "gh issue comment 1 -b x", "gh api -X POST repos/o/r/issues"]) {
      const denied = await Promise.all(gate.map((h) => h({ ...push, tool_input: { command } }, "t2", { signal: new AbortController().signal })));
      const reasons = denied.map((d) => (d as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason ?? "");
      expect(reasons.join(" "), command).toContain("Commit the merge in this worktree and end your turn: the supervisor checks the commit, moves the checkout to it and pushes main.");
      expect(reasons.join(" "), command).not.toMatch(/open_pr|push_branch|update_pr/);
    }
    expect(seen!.prompt).toContain(`git merge --no-edit ${"b".repeat(40)}`);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: "Resolver session: I asked the user." }, expect.anything());
  });
});

// The resolver session ends its system prompt with the AGENTS.md of the current version of the bundle of the team of the
// supervisor, read on each start and resume (WT-1165).
describe("the AGENTS.md of the team in the resolver session", () => {
  const INPUT = { runId: "ops1", cwd: "/w", prompt: { head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" }, resume: null };
  function setup(bundle: (team: string) => Promise<BundleVersion>) {
    return import("./fakes.ts").then(({ fakeClient }) => {
      const { fake, client } = fakeClient();
      fake.teams.bundle.mockImplementation(bundle);
      const appends: string[] = [];
      const query = ((params: { options: import("@anthropic-ai/claude-agent-sdk").Options }) => {
        appends.push((params.options.systemPrompt as { append: string }).append);
        return (async function* () {
          yield init("sess1");
          yield result();
        })();
      }) as unknown as import("../src/runner.ts").QueryFn;
      const logs: string[] = [];
      const session = createResolveSession({ query, client, team: "NS", env: {}, log: (l) => logs.push(l) });
      const call = (resume: string | null = null) => session({ ...INPUT, resume, signal: new AbortController().signal });
      return { fake, appends, logs, call };
    });
  }
  const withAgents = (content: string) => bundleVersion({ files: [...BUNDLE_FILES, { path: "AGENTS.md", content, executable: false }] });

  // The runner reads the bundle on each start and resume, and passes the section in the options of the query. Where the
  // CLI records the system prompt of a session, a resumed session can keep the append of its first turn (docs/runner.md).
  it("the options of a start and of a resume of one session end the append with the section of the current version of the bundle of the team", async () => {
    const { fake, appends, call } = await setup(async () => withAgents(""));
    fake.teams.bundle.mockResolvedValueOnce(withAgents("Old rule.\n")).mockResolvedValueOnce(withAgents("New rule.\n"));
    expect((await call(null)).error).toBeNull();
    expect((await call("sess1")).error).toBeNull();
    expect(fake.teams.bundle.mock.calls).toEqual([["NS"], ["NS"]]);
    expect(appends).toHaveLength(2);
    expect(appends[0]!.endsWith(`\n${TEAM_AGENTS_HEADING}\nOld rule.`)).toBe(true);
    expect(appends[1]!.endsWith(`\n${TEAM_AGENTS_HEADING}\nNew rule.`)).toBe(true);
  });

  it.each<[string, (team: string) => Promise<BundleVersion>, string[]]>([
    ["a version with no AGENTS.md", async () => bundleVersion(), []],
    ["no bundle (404)", async () => { throw new ApiRequestError(404, { error: "no bundle" }); }, ["resolver: team NS has no bundle"]],
    ["a read that failed (500)", async () => { throw new ApiRequestError(500, { error: "boom" }); }, ["resolver: the read of the bundle of team NS failed: boom"]],
    ["a read with no answer", async () => { throw new ApiTimeoutError(30_000); }, ["resolver: the read of the bundle of team NS failed: the API did not answer in 30 s"]],
  ])("%s gives no section, logs its cause, and the session runs", async (_name, bundle, logged) => {
    const { appends, logs, call } = await setup(bundle);
    const end = await call();
    expect(appends).toHaveLength(1);
    expect(appends[0]).not.toContain(TEAM_AGENTS_HEADING);
    expect(appends[0]).toMatch(/^You are the resolver session of a release of Watch Tower\./);
    expect(logs).toEqual(logged);
    expect(end).toEqual({ sessionId: "sess1", question: null, error: null });
  });
});

describe("the rule for a repeated change", () => {
  it("is in the merge run, the default merge-base block and the resolver session", () => {
    expect(mergePrompt(42, "main")).toContain(REPEATED_CHANGE);
    expect(BLOCKS.mergeBase.replace(/\n\s*/g, " ")).toContain(REPEATED_CHANGE);
    const prompt = resolverPrompt({ head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" });
    expect(prompt).toContain(REPEATED_CHANGE);
    expect(prompt).toContain("Do not fetch");
    expect(prompt).toContain(`"${RESOLVE_STOP}"`);
    expect(prompt).toContain("After your commit, the supervisor runs the tests of each conflicted package and the type check in this worktree.");
    expect(prompt).not.toContain("alone in its Bash call");
  });
});
