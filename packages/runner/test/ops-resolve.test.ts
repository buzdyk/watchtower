import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Question } from "@watchtower/contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH, OP_RESOLVE, type OpsToolContext, RESOLVE_NEXT, RESOLVE_STOP, type ResolveState } from "../src/ops-tools.ts";
import { TOOL_TIMEOUT_MS } from "../src/mcp-servers.ts";
import { DRAIN_MS } from "@watchtower/contract";
import { createOps, type Exec, INSTALL_TIMEOUT_MS, SCRATCH_GIT_TIMEOUT_MS, MERGE_TIMEOUT_MS, MERGE_STEP, PUSH_STEP, PUSH_TIMEOUT_MS, resolvedStep, scratchName, spawnExec } from "../src/ops.ts";
import { REPEATED_CHANGE, RESOLVER_TEST_ALONE, mergePrompt, resolverPrompt } from "../src/prompts.ts";
import { BLOCKS } from "../src/handoff/blocks.ts";
import { testKey } from "../src/test-command.ts";
import { createResolveSession, RESOLVER_TIMEOUT_MS, type ResolveSession, type ResolveSessionInput, type TestRun, testRun } from "../src/resolver.ts";
import { assistant, init, question, releaseItem, result } from "./fakes.ts";
import { callTool, fakeOrigin, HEALTHY, opsSetup, stubDocker } from "./ops-fakes.ts";

// op_resolve of a release whose check of git merge-tree found a conflict (ADR 0041, WT-1036): a resolver session in a
// scratch worktree commits the merge, and the supervisor fast-forwards the checkout to it. Each row of the contract,
// on a real git repo with a fake session.

const TESTS: TestRun[] = [
  { command: "pnpm --filter @watchtower/runner test", exitCode: 0 },
  { command: "pnpm typecheck", exitCode: 0 },
];

// The hook input of a Bash call of the session in the scratch worktree /x that exits 0, with the extra fields of the
// tool response. cwd: the working directory of the Bash call, which carries over from the cd of an earlier call.
const HOOK_BASE = { session_id: "s", transcript_path: "", cwd: "/x", tool_use_id: "t" };
const bash = (command: string, response: Record<string, unknown> = {}, cwd = "/x") =>
  testRun({ ...HOOK_BASE, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "", stderr: "", interrupted: false, ...response } } as HookInput, "/x");
const bashFails = (command: string, error: string, cwd = "/x") =>
  testRun({ ...HOOK_BASE, cwd, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error } as HookInput, "/x");

// A bare origin, the checkout of the supervisor and a second clone that pushes to origin. Each commit has its own
// minute. The checkout logs MERGE_HEAD after each command of the supervisor, in mergeHeads.
async function gitRepo() {
  const root = await mkdtemp(join(tmpdir(), "ops-resolve-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const other = join(root, "other");
  let minute = 0;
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
    const at = `2026-11-27T10:${String(minute++).padStart(2, "0")}:00Z`;
    return execFileSync("git", args, { cwd, env: { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  };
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
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, checkout], { env, stdio: "ignore" });
  await writeFile(join(checkout, "Makefile"), "install:\n\t@echo installed\nrunner:\n\t@echo runner restarted\n");
  await writeFile(join(checkout, ".gitignore"), "/.worktrees\n");
  await writeFile(join(checkout, "ops.ts"), "export const step = 1;\nexport const abort = \"git merge --abort\";\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-q", "-m", "base");
  git(checkout, "push", "-q", "origin", "main");
  const base = git(checkout, "rev-parse", "HEAD");
  execFileSync("git", ["clone", "-q", origin, other], { env, stdio: "ignore" });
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
  const ops = createOps({ exec, cwd: checkout, env, origin: fakeOrigin(exec) });
  return { root, origin, checkout, other, base, env, git, tryGit, commit, ops, mergeHeads, lines };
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
type Turn = (input: ResolveSessionInput, o: Repo) => Promise<Partial<{ question: string | null; error: string | null; tests: TestRun[] }>>;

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
  return { tests: TESTS };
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
    return { sessionId: `s${inputs.length}`, question: null, error: null, tests: [], ...end };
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
      tests: ["pnpm --filter @watchtower/runner test (exit 0)", "pnpm typecheck (exit 0)"],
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
      return { tests: TESTS };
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
    ["the session ends with no commit", async () => ({ tests: TESTS }), /The session ended with no commit\./],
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
        return { tests: TESTS };
      },
      /does not have the parents/,
    ],
    [
      "the tests fail",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [{ command: "pnpm typecheck", exitCode: 2 }, ...TESTS.slice(0, 1)] };
      },
      /The tests fail: pnpm typecheck \(exit 2\)\./,
    ],
    [
      "the only run of the runner tests is piped, so its exit code is not known",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [bash("pnpm --filter @watchtower/runner test 2>&1 | tail -40")!, TESTS[1]!] };
      },
      /The exit code of pnpm --filter @watchtower\/runner test 2>&1 \| tail -40 \(exit unknown\) is not known: a test counts only when it runs alone/,
    ],
    [
      "the runner tests fail in their directory and the api tests pass in theirs, with the same command",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [bashFails("cd packages/runner && pnpm test", "Exit code 1")!, bash("cd packages/api && pnpm test")!] };
      },
      /The tests fail: cd packages\/runner && pnpm test \(exit 1\)\./,
    ],
    [
      "the runner tests fail and the api tests pass with the same line, in the directory of an earlier cd of Bash",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [bashFails("pnpm test", "Exit code 1", "/x/packages/runner")!, bash("pnpm test", {}, "/x/packages/api")!] };
      },
      /The tests fail: pnpm test \(in packages\/runner, exit 1\)\./,
    ],
    [
      "the runner tests fail and the api tests pass with the same line, each with env -C",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [bashFails("env -C packages/runner pnpm test", "Exit code 1")!, bash("env -C packages/api pnpm test")!] };
      },
      /The tests fail: env -C packages\/runner pnpm test \(exit 1\)\./,
    ],
    [
      "the session writes a tracked file of the checkout",
      async (input, o) => {
        await keepOrigin(input, o);
        await writeFile(join(o.checkout, "Makefile"), "install:\n\t@echo changed\n");
        return { tests: TESTS };
      },
      /The checkout changed during the resolver session.*These tracked files changed: Makefile\./,
    ],
    [
      "the session runs no tests",
      async (input, o) => {
        await keepOrigin(input, o);
        return { tests: [] };
      },
      /ran no tests/,
    ],
    [
      "the tree is not clean after the commit",
      async (input, o) => {
        await keepOrigin(input, o);
        await writeFile(join(input.cwd, "left.txt"), "x\n");
        return { tests: TESTS };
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

  it("the last run of a test counts: a test that failed and then passed does not fail the release", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        return { tests: [{ command: "pnpm typecheck", exitCode: 2 }, ...TESTS] };
      },
    ]);
    await s.call(OP_EXECUTE);
    expect((await s.call(OP_RESOLVE)).json).toMatchObject({ status: "resolved", exitCode: 0 });
  });

  it("a run alone after a piped run of the same test counts as its last run", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        return { tests: [bash("pnpm --filter @watchtower/runner test 2>&1 | tail -40")!, ...TESTS] };
      },
    ]);
    await s.call(OP_EXECUTE);
    expect((await s.call(OP_RESOLVE)).json).toMatchObject({ status: "resolved", exitCode: 0, tests: ["pnpm --filter @watchtower/runner test (exit 0)", "pnpm typecheck (exit 0)"] });
  });

  it("a test with cd from the scratch worktree and the same test from its directory with no cd are one test: the last run counts", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        return { tests: [bashFails("cd packages/runner && pnpm test", "Exit code 1")!, bash("pnpm test", {}, "/x/packages/runner")!, TESTS[1]!] };
      },
    ]);
    await s.call(OP_EXECUTE);
    expect((await s.call(OP_RESOLVE)).json).toMatchObject({ status: "resolved", exitCode: 0, tests: ["pnpm test (in packages/runner, exit 0)", "pnpm typecheck (exit 0)"] });
  });

  it("main moved during the session: failed, the checkout does not move to the commit, and nothing is aborted", async () => {
    const o = await gitRepo();
    await repeatedChange(o);
    let moved = "";
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        // A write of the session outside the scratch worktree, or of a person, in the checkout.
        moved = await r.commit(r.checkout, "late.txt", "late\n");
        return { tests: TESTS };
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
        return { tests: TESTS };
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

describe("op_resolve at the edges", () => {
  it("a session that leaves a merge in progress in the checkout: failed, and HEAD does not move", async () => {
    const o = await gitRepo();
    const { local } = await repeatedChange(o);
    const s = await release(o, [
      async (input, r) => {
        await keepOrigin(input, r);
        r.tryGit(r.checkout, "merge", "--no-edit", "origin/main");
        return { tests: TESTS };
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

  it("the turn of the resolver session, the steps after it, the drain and a restart stay within the MCP timeout of an ops tool", () => {
    // The restart step after the drain (make runner or make up) has no timeout in STEP_TIMEOUTS: this is its allowance,
    // as in makefile-timeouts.test.ts.
    const RESTART_STEP_MS = 5 * 60_000;
    expect(RESOLVER_TIMEOUT_MS + MERGE_TIMEOUT_MS + PUSH_TIMEOUT_MS + INSTALL_TIMEOUT_MS + DRAIN_MS + RESTART_STEP_MS).toBeLessThanOrEqual(TOOL_TIMEOUT_MS);
  });
});

describe("the resolver session", () => {
  it("knows the exit code only of a Bash line that is one test command, and records no run for a line with no test command", () => {
    // One test command, also after cd <dir> && and with a redirection of its output.
    expect(bash("cd packages/runner && pnpm test")).toEqual({ command: "cd packages/runner && pnpm test", exitCode: 0 });
    expect(bash("CI=1 pnpm --filter @watchtower/runner exec vitest run test/a.test.ts > out.txt 2>&1")?.exitCode).toBe(0);
    expect(bash("pnpm typecheck", { interrupted: true })?.exitCode).toBe(130);
    // A pipe, a chain or a background part: the exit of the line is not the exit of the test.
    for (const line of [
      "pnpm --filter @watchtower/runner test 2>&1 | tail -40",
      "pnpm typecheck || true",
      "pnpm test; echo done",
      "pnpm test && echo ok",
      "pnpm test &",
      "cd packages/runner && pnpm test | tail",
      "(pnpm test)",
    ]) {
      expect(bash(line), line).toEqual({ command: line, exitCode: null });
      expect(bashFails(line, "Exit code 1"), line).toEqual({ command: line, exitCode: null });
    }
    // A call in the background.
    expect(bash("pnpm test", { backgroundTaskId: "b1" })).toEqual({ command: "pnpm test", exitCode: null });
    // A wrapper (env, timeout, time) before the test, and a newline or a ; at the end of the line.
    for (const line of ["timeout 900 pnpm test", "env CI=1 pnpm test", "env -u HOME CI=1 pnpm test", "timeout -k 5 10m pnpm typecheck", "time pnpm test", "pnpm test\n", "pnpm test\n  \n", "pnpm test;"]) {
      expect(bash(line), line).toEqual({ command: line, exitCode: 0 });
      expect(bashFails(line, "Exit code 1"), line).toEqual({ command: line, exitCode: 1 });
    }
    // Lines that only name a test.
    for (const line of ["npx prettier --check test/a.ts", "pnpm --filter @watchtower/test-utils build", "echo 'run pnpm test later'", "git status", "cat test/make.sh"]) {
      expect(bash(line), line).toBeNull();
    }
  });

  it("counts a test word only as the command of pnpm, npm or yarn, after run or exec, or as the program of npx, and not a call for the version or the help", () => {
    for (const line of [
      "pnpm test",
      "pnpm typecheck",
      "pnpm --filter @watchtower/runner test",
      "pnpm --filter @watchtower/runner exec vitest run test/x.test.ts",
      "pnpm -F @watchtower/api test",
      "pnpm -C packages/runner exec tsc --noEmit",
      "pnpm -r test",
      "npx vitest run",
      "npx tsc --noEmit",
      "pnpm run test:unit",
      "npm test",
      "npm run typecheck",
      "npm -w packages/api test",
      "yarn test",
      "yarn workspace @watchtower/api test",
      "bash test/make.sh",
      "make test",
    ]) {
      expect(bash(line), line).toEqual({ command: line, exitCode: 0 });
    }
    for (const line of ["pnpm add -D vitest", "pnpm why vitest", "pnpm install vitest", "npm install --save-dev typescript tsc", "npx tsc --version", "npx vitest --help", "pnpm exec tsc -v", "pnpm test --help", "pnpm --filter test build"]) {
      expect(bash(line), line).toBeNull();
    }
  });

  it("records each Bash test command with its exit code, not other commands, and no exit code for a background command", () => {
    const base = { session_id: "s", transcript_path: "", cwd: "/x", tool_use_id: "t" };
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm --filter @watchtower/runner test" }, tool_response: { stdout: "", stderr: "", interrupted: false } }, "/x")).toEqual({
      command: "pnpm --filter @watchtower/runner test",
      exitCode: 0,
    });
    expect(testRun({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, error: "Exit code 2\nsrc/a.ts(1,1): error" }, "/x")).toEqual({ command: "pnpm typecheck", exitCode: 2 });
    expect(testRun({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "WATCHTOWER_RUN=1 bash test/make.sh" }, error: "failed" }, "/x")).toEqual({
      command: "WATCHTOWER_RUN=1 bash test/make.sh",
      exitCode: 1,
    });
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status" }, tool_response: {} }, "/x")).toBeNull();
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, tool_response: { backgroundTaskId: "b1" } }, "/x")).toEqual({ command: "pnpm typecheck", exitCode: null });
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { command: "pnpm test" }, tool_response: {} }, "/x")).toBeNull();
  });

  it("keys a test by the directory of the Bash call, each cd before it and each -C of env", () => {
    // The directory of the Bash call and the cd of the line give one directory.
    expect(testKey("pnpm test", "packages/runner")).toBe("cd packages/runner && pnpm test");
    expect(testKey("cd packages/runner && pnpm test")).toBe("cd packages/runner && pnpm test");
    expect(testKey("cd ../api && pnpm test", "packages/runner")).toBe("cd packages/api && pnpm test");
    expect(testKey("cd /w/packages/api && pnpm test", "packages/runner")).toBe("cd /w/packages/api && pnpm test");
    expect(testKey("pushd packages/runner && pnpm test")).toBe("cd packages/runner && pnpm test");
    expect(testKey("pnpm test", "packages/api")).not.toBe(testKey("pnpm test", "packages/runner"));
    // Each form of the -C option of env.
    for (const line of ["env -C packages/runner pnpm test", "env -Cpackages/runner pnpm test", "env --chdir=packages/runner pnpm test", "env --chdir packages/runner pnpm test", "env -u HOME -C packages/runner CI=1 pnpm test"]) {
      expect(testKey(line), line).toBe("cd packages/runner && pnpm test");
    }
    expect(testKey("env -C runner pnpm test", "packages")).toBe("cd packages/runner && pnpm test");
    // An option of the program that changes its directory stays in the key.
    for (const [a, b] of [
      ["pnpm -C packages/runner test", "pnpm -C packages/api test"],
      ["pnpm --dir packages/runner test", "pnpm --dir packages/api test"],
      ["pnpm --dir=packages/runner test", "pnpm --dir=packages/api test"],
      ["npm --prefix packages/runner test", "npm --prefix packages/api test"],
      ["yarn --cwd packages/runner test", "yarn --cwd packages/api test"],
      ["make -C packages/runner test", "make -C packages/api test"],
    ]) {
      expect(testKey(a!), a).not.toBeNull();
      expect(testKey(a!), a).not.toBe(testKey(b!));
    }
  });

  it("records the directory of the Bash call relative to the scratch worktree, and an absolute directory outside it", () => {
    expect(bash("pnpm test", {}, "/x/packages/runner")).toEqual({ command: "pnpm test", exitCode: 0, dir: "packages/runner" });
    expect(bashFails("pnpm test", "Exit code 1", "/x/packages/runner/")).toEqual({ command: "pnpm test", exitCode: 1, dir: "packages/runner" });
    expect(bash("pnpm test", {}, "/x")).toEqual({ command: "pnpm test", exitCode: 0 });
    expect(bash("pnpm test", {}, "/y/packages/runner")).toEqual({ command: "pnpm test", exitCode: 0, dir: "/y/packages/runner" });
    expect(bash("pnpm test", {}, "/x2")).toEqual({ command: "pnpm test", exitCode: 0, dir: "/x2" });
  });

  it("asks on the ops run with no token in its env, and gives the session, the question and the tests", async () => {
    const { fakeClient } = await import("./fakes.ts");
    const { fake, client } = fakeClient();
    fake.questions.create.mockResolvedValue(question({ id: "q9", runId: "ops1", status: "open", answer: null }) as Question);
    let seen: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options } | null = null;
    const query = ((params: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options }) => {
      seen = params;
      return (async function* () {
        yield init("sess1");
        const hooks = params.options.hooks!;
        const input = { session_id: "sess1", transcript_path: "", cwd: "/w", tool_use_id: "t1" };
        // The directory of the call is the cwd before it runs (PreToolUse): the cwd after it can differ.
        for (const m of hooks.PreToolUse!.filter((m) => m.matcher === "Bash")) for (const h of m.hooks) await h({ ...input, cwd: "/w/packages/runner", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "pnpm typecheck" } }, "t1", { signal: new AbortController().signal });
        for (const m of hooks.PostToolUseFailure!) for (const h of m.hooks) await h({ ...input, cwd: "/w/packages/api", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, error: "Exit code 1" }, "t1", { signal: new AbortController().signal });
        const server = params.options.mcpServers!.watchtower as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } };
        const ask = server.instance._registeredTools.ask_question!;
        await ask.handler({ question: "Keep #580?", options: [{ key: "go", label: "Go" }, { key: RESOLVE_STOP, label: "Stop" }], recommendation: "go" }, {});
        yield assistant([{ type: "text", text: "I asked the user." }]);
        yield result();
      })();
    }) as unknown as import("../src/runner.ts").QueryFn;
    const session = createResolveSession({ query, client, env: { PATH: "/usr/bin", GH_TOKEN: "gh-secret", WATCHTOWER_TOKEN: "wt-secret", HOME: "/home/x" } });
    const end = await session({ runId: "ops1", cwd: "/w", prompt: { head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" }, resume: null, signal: new AbortController().signal });
    expect(end).toEqual({ sessionId: "sess1", question: "q9", error: null, tests: [{ command: "pnpm typecheck", exitCode: 1, dir: "packages/runner" }] });
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "ops1", question: "Keep #580?" }));
    const options = seen!.options;
    expect(options.cwd).toBe("/w");
    expect(options.env).not.toHaveProperty("GH_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).not.toContain("mcp__watchtower__push_branch");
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

describe("the rule for a repeated change", () => {
  it("is in the merge run, the merge-base block and the resolver session (ADR 0041)", () => {
    expect(mergePrompt(42, "main")).toContain(REPEATED_CHANGE);
    expect(BLOCKS.mergeBase.replace(/\n\s*/g, " ")).toContain(REPEATED_CHANGE);
    const prompt = resolverPrompt({ head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" });
    expect(prompt).toContain(REPEATED_CHANGE);
    expect(prompt).toContain("Do not fetch");
    expect(prompt).toContain(`"${RESOLVE_STOP}"`);
    expect(prompt).toContain(RESOLVER_TEST_ALONE);
  });
});
