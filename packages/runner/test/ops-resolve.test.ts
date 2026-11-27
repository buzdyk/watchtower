import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Question } from "@watchtower/contract";
import { describe, expect, it, onTestFinished } from "vitest";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH, OP_RESOLVE, RESOLVE_NEXT, RESOLVE_STOP, type ResolveState } from "../src/ops-tools.ts";
import { createOps, type Exec, MERGE_STEP, PUSH_STEP, resolvedStep, scratchName, spawnExec } from "../src/ops.ts";
import { REPEATED_CHANGE, mergePrompt, resolverPrompt } from "../src/prompts.ts";
import { BLOCKS } from "../src/handoff/blocks.ts";
import { createResolveSession, type ResolveSession, type ResolveSessionInput, type TestRun, testRun } from "../src/resolver.ts";
import { assistant, init, question, releaseItem, result } from "./fakes.ts";
import { callTool, fakeOrigin, HEALTHY, opsSetup, stubDocker } from "./ops-fakes.ts";

// op_resolve of a release whose check of git merge-tree found a conflict (ADR 0041, WT-1036): a resolver session in a
// scratch worktree commits the merge, and the supervisor fast-forwards the checkout to it. Each row of the contract,
// on a real git repo with a fake session.

const TESTS: TestRun[] = [
  { command: "pnpm --filter @watchtower/runner test", exitCode: 0 },
  { command: "pnpm typecheck", exitCode: 0 },
];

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
async function release(o: Repo, turns: Turn[], resolves = new Map<string, ResolveState>()) {
  const { session, inputs } = fakeSession(o, turns);
  // The stack of the test is healthy: docker goes to the stub, which gives no service.
  const s = await opsSetup("release", {}, { ops: { ...o.ops, services: async () => HEALTHY }, resolveSession: session, resolves });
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
      expect(o.git(o.checkout, "status", "--porcelain")).toBe("");
      expect(o.mergeHeads).toEqual([]);
      expect(existsSync(s.scratch)).toBe(false);
      expect(s.branchGone()).toBe(true);
      await s.call(OP_FINISH, { status: "failed", summary: "The release failed." });
      expect(s.tools.finished()!.release).toMatchObject({ status: "failed", sha: local, failedStep: OP_RESOLVE });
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

describe("the resolver session", () => {
  it("records each Bash test command with its exit code, and not other commands or a background command", () => {
    const base = { session_id: "s", transcript_path: "", cwd: "/x", tool_use_id: "t" };
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm --filter @watchtower/runner test" }, tool_response: { stdout: "", stderr: "", interrupted: false } })).toEqual({
      command: "pnpm --filter @watchtower/runner test",
      exitCode: 0,
    });
    expect(testRun({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, error: "Exit code 2\nsrc/a.ts(1,1): error" })).toEqual({ command: "pnpm typecheck", exitCode: 2 });
    expect(testRun({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "WATCHTOWER_RUN=1 bash test/make.sh" }, error: "failed" })).toEqual({
      command: "WATCHTOWER_RUN=1 bash test/make.sh",
      exitCode: 1,
    });
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status" }, tool_response: {} })).toBeNull();
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, tool_response: { backgroundTaskId: "b1" } })).toBeNull();
    expect(testRun({ ...base, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { command: "pnpm test" }, tool_response: {} })).toBeNull();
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
        for (const m of hooks.PostToolUseFailure!) for (const h of m.hooks) await h({ ...input, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "pnpm typecheck" }, error: "Exit code 1" }, "t1", { signal: new AbortController().signal });
        const server = params.options.mcpServers!.watchtower as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } };
        const ask = server.instance._registeredTools.ask_question!;
        await ask.handler({ question: "Keep #580?", options: [{ key: "go", label: "Go" }, { key: RESOLVE_STOP, label: "Stop" }], recommendation: "go" }, {});
        yield assistant([{ type: "text", text: "I asked the user." }]);
        yield result();
      })();
    }) as unknown as import("../src/runner.ts").QueryFn;
    const session = createResolveSession({ query, client, env: { PATH: "/usr/bin", GH_TOKEN: "gh-secret", WATCHTOWER_TOKEN: "wt-secret", HOME: "/home/x" } });
    const end = await session({ runId: "ops1", cwd: "/w", prompt: { head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" }, resume: null, signal: new AbortController().signal });
    expect(end).toEqual({ sessionId: "sess1", question: "q9", error: null, tests: [{ command: "pnpm typecheck", exitCode: 1 }] });
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "ops1", question: "Keep #580?" }));
    const options = seen!.options;
    expect(options.cwd).toBe("/w");
    expect(options.env).not.toHaveProperty("GH_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).not.toContain("mcp__watchtower__push_branch");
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
  });
});
