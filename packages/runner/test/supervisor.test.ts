import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HookCallback, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ApiRequestError,
  ApiTimeoutError,
  type Client,
  createClient,
  type Question,
  releaseIs,
  RUN_IS_NOT_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
  type Run,
  UnreadableRunError,
  type Wakeup,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { RESOLVE_NEXT, RESOLVE_STOP, OP_RESOLVE, createOpsTools, executeNote, GO_ON, PROJECT_RESTART_LINE, PROJECT_RESTART_SAME_LINE, NOT_IN_LOOP, NOT_INSTALLED, OP_CHECK, OP_EXECUTE, OP_FINISH, OP_HEALTH, OPS_TOOLS, STOP, SUPERVISOR_RESTART, type OpsToolset } from "../src/ops-tools.ts";
import { OPS_TOOL_NAMES } from "../src/mcp-servers.ts";
import { waitOpsIdle } from "../src/ops-idle.ts";
import { createOps, type OpsPort } from "../src/ops.ts";
import { PACKAGE_DIGEST_FILE, readPackageDigest } from "../src/package-digest.ts";
import type { ResolveSession } from "../src/resolver.ts";
import { noAnswer, POST_TIMEOUT_MS, POST_WAITS_MS, retryPost } from "../src/post.ts";
import { OPS_RESTART_PROMPT, opsPrompt, opsRestartPrompt } from "../src/prompts.ts";
import type { QueryFn } from "../src/runner.ts";
import {
  createSupervisor,
  NO_FINISH,
  NOT_WT_ACTION,
  patientClient,
  PACKAGE_RETRY_MS,
  packageInstalls,
  packageWaits,
  PROJECT_SUPERVISOR_CONTRACT,
  PROJECT_SUPERVISOR_CONTRACT_BY_HAND,
  runnerNotStarted,
  RUNNER_NOT_RESTARTED,
  runnerRestarts,
  runnerRestartWaits,
  runnerWaits,
  runsNotRead,
  SUPERVISOR_CONTRACT,
  SUPERVISOR_UPDATED,
  SUPERVISOR_RESTART_EXIT,
  SUPERVISOR_RESTARTS,
  SUPERVISOR_RESTARTS_SAME,
  SUPERVISOR_NO_HEARTBEAT,
  SUPERVISOR_STOP_WAITS,
  SUPERVISOR_STOPPED,
  stopOnSignals,
  superviseFromEnv,
  superviseThenExit,
} from "../src/supervisor.ts";
import { ASK_QUESTION } from "../src/tools.ts";
import { assistant, deferred, fakeClient, init, modelUsage, question, release, releaseItem, result, run, serveRuns, settled, wakeup } from "./fakes.ts";
import { callTool, DIFF, fakeExec, fakeOrigin, isRead, isScratchRemoval, tempCheckout } from "./ops-fakes.ts";

type Turn = (ctx: {
  options: Options;
  prompt: string;
  tools: OpsToolset;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ error: boolean; text: string; json: any }>;
}) => AsyncGenerator<SDKMessage>;

// A stand-in for the Agent SDK query: each query call runs the next turn with the real ops tools of the turn.
function fakeOpsQuery(turns: Turn[]) {
  const calls: { prompt: string; options: Options }[] = [];
  let tools: OpsToolset | undefined;
  const opsTools: typeof createOpsTools = (ctx) =>
    (tools = createOpsTools({ ...ctx, sleep: async () => {}, healthWaitMs: { up: 0, runner: 0, pull: 0, release: 0 } }));
  const query: QueryFn = (params) => {
    calls.push(params);
    const turn = turns[calls.length - 1];
    if (!turn) throw new Error(`no turn ${calls.length}`);
    const current = tools!;
    return turn({ options: params.options, prompt: params.prompt, tools: current, call: (name, args = {}) => callTool(current, name, args) });
  };
  return { query, opsTools, calls };
}

const opsRun = (over: Partial<Run> = {}) =>
  run({ id: "ops1", watchId: "wops", issue: null, kind: "ops", opsAction: "up", status: "running", ...over });
const running = [run({ id: "dev1", kind: "dev", issue: "WT-7", status: "running" })];
// The ID of the supervisor process. The claim, the change to running, the end and the interrupt of a turn carry it.
const SUPERVISOR_ID = "00000000-0000-4000-8000-0000000000c3";

async function setup(
  turns: Turn[],
  over: {
    exec?: Parameters<typeof fakeExec>[0];
    now?: () => number;
    probe?: Client;
    heartbeatMs?: number;
    wrap?: (c: Client) => Client;
    team?: string;
    inLoop?: boolean;
    packageDigest?: string | null;
    pollMs?: number;
    // The DIGEST of the package of the runner that runs, as ops.runnerPackageDigest gives it, or a function that gives
    // it at each read.
    runnerDigest?: string | null | (() => string | null);
    // The resolver session of op_resolve, and the parts of the ops port that replace those of createOps.
    resolveSession?: ResolveSession;
    ops?: Partial<OpsPort>;
  } = {},
) {
  const { fake, client, lease } = fakeClient();
  const exec = fakeExec(over.exec);
  const cwd = await tempCheckout();
  const q = fakeOpsQuery(turns);
  const log = vi.fn();
  const supervisor = createSupervisor({
    client: over.wrap ? over.wrap(client) : client,
    query: q.query,
    ops: {
      ...createOps({ exec: exec.exec, cwd, env: { PATH: "/usr/bin" }, origin: fakeOrigin(exec.exec) }),
      ...(over.runnerDigest !== undefined
        ? { runnerPackageDigest: async () => (typeof over.runnerDigest === "function" ? over.runnerDigest() : (over.runnerDigest ?? null)) }
        : {}),
      ...over.ops,
    },
    cwd,
    team: over.team ?? "WT",
    env: { PATH: "/usr/bin", WATCHTOWER_TOKEN: "s3cret" },
    pid: 4242,
    id: SUPERVISOR_ID,
    opsTools: q.opsTools,
    log,
    // The supervisor of make supervisor runs in the loop.
    inLoop: over.inLoop ?? true,
    ...(over.now ? { now: over.now } : {}),
    ...(over.probe ? { probe: over.probe } : {}),
    ...(over.heartbeatMs ? { heartbeatMs: over.heartbeatMs } : {}),
    ...(over.pollMs ? { pollMs: over.pollMs } : {}),
    ...(over.packageDigest !== undefined ? { packageDigest: over.packageDigest } : {}),
    ...(over.resolveSession ? { resolveSession: over.resolveSession } : {}),
  });
  return { fake, client, lease, exec, cwd, supervisor, calls: q.calls, log };
}

// One tick and the turn that it starts.
async function tickAndWait(supervisor: ReturnType<typeof createSupervisor>) {
  await supervisor.tick();
  await supervisor.idle();
}

// Moves the fake timers on until the promise settles: the turn has its own waits before and after the report.
// Each step also waits for real I/O (setImmediate is not fake): with no fake timer due, a step takes no real time,
// and a fixed count of steps can end before slow real I/O sets the next fake timer (WT-668).
async function withTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  void promise.finally(() => (settled = true)).catch(() => {});
  while (!settled) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return promise;
}

const goOnQuestion = {
  question: "Two runs are running. Run make up now?",
  options: [
    { key: GO_ON, label: "Go on" },
    { key: STOP, label: "Stop" },
  ],
  recommendation: STOP,
  context: "dev1 (dev, WT-7)",
};

// The first turn of runner or up while runs are running: the agent checks and asks.
const askTurn: Turn = async function* ({ call }) {
  yield init("sdk-ops");
  const check = await call(OP_CHECK);
  expect(check.json.runningRuns).toHaveLength(1);
  await call(ASK_QUESTION, goOnQuestion);
  yield result();
};

function answeredWith(key: string) {
  return question({ id: "q1", runId: "ops1", issue: null, ...goOnQuestion, options: goOnQuestion.options.map((o) => ({ ...o, description: null })), status: "answered", answer: { optionKey: key, text: null, answeredBy: "greg", answeredAt: "2026-10-28T10:00:00.000Z", via: null } });
}

// The supervisor claims the ops run, and the agent asks. The answer then resumes the run.
async function askThenAnswer(action: "runner" | "up", key: string, second: Turn) {
  const s = await setup([askTurn, second]);
  s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: action }));
  s.fake.runs.list.mockResolvedValue(running);
  await tickAndWait(s.supervisor);
  expect(s.fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "ops1", recommendation: STOP }));
  // The supervisor sets the run waiting after the turn, and does not end it.
  expect(s.fake.runs.update.mock.calls.filter(([id, u]) => id === "ops1" && "status" in (u as object))).toEqual([
    ["ops1", { status: "waiting", runner: SUPERVISOR_ID }],
  ]);
  s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
  s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(key)]));
  s.fake.questions.get.mockResolvedValue(answeredWith(key));
  s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: action, status: "waiting", sdkSessionId: "sdk-ops" }));
  await tickAndWait(s.supervisor);
  return s;
}

describe("the supervisor and op_resolve (ADR 0041)", () => {
  it("a question of the resolver session ends the turn, the run waits, and the answer stop ends the release failed at op_resolve", async () => {
    const removed: string[] = [];
    const sessions: string[] = [];
    const s = await setup(
      [
        async function* ({ call }) {
          yield init("sdk-ops");
          expect((await call(OP_EXECUTE)).json).toMatchObject({ failedStep: "git merge --no-edit origin/main", conflictCheck: { conflicts: ["ops.ts"] }, next: RESOLVE_NEXT });
          expect((await call(OP_RESOLVE)).json).toMatchObject({ waiting: true, questionId: "q7" });
          yield result();
        },
        async function* ({ call, prompt }) {
          expect(prompt).toContain("Your question has an answer.");
          expect((await call(OP_RESOLVE)).json).toMatchObject({ status: "asked-stop", files: ["ops.ts"] });
          await call(OP_FINISH, { status: "failed", summary: "The user stopped the release." });
          yield result();
        },
      ],
      {
        exec: { ahead: 1, behind: 1, checkConflicts: ["ops.ts"] },
        resolveSession: async ({ runId }) => {
          sessions.push(runId);
          return { sessionId: "sr1", question: "q7", error: null, tests: [] };
        },
        ops: {
          addScratch: async (runId) => `/scratch/${runId}`,
          removeScratch: async (runId) => {
            removed.push(runId);
            return [];
          },
        },
      },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
    await tickAndWait(s.supervisor);
    expect(sessions).toEqual(["ops1"]);
    // The PostToolUse hook of op_resolve ends the turn after the question, as for ask_question.
    expect(s.calls[0]!.options.hooks!.PostToolUse!.map((m) => m.matcher)).toContain(`mcp__watchtower__${OP_RESOLVE}`);
    expect(s.fake.runs.update.mock.calls.filter(([id, u]) => id === "ops1" && "status" in (u as object))).toEqual([["ops1", { status: "waiting", runner: SUPERVISOR_ID }]]);
    expect(removed).toEqual([]);
    const stop = question({ id: "q7", runId: "ops1", issue: null, status: "answered", answer: { optionKey: RESOLVE_STOP, text: null, answeredBy: "greg", answeredAt: "2026-10-28T10:00:00.000Z", via: null } });
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q7" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [stop]));
    s.fake.questions.get.mockResolvedValue(stop);
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "release", status: "waiting", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    expect(sessions).toEqual(["ops1"]);
    expect(removed).toEqual(["ops1"]);
    expect(s.exec.lines().filter((l) => !isRead(l) && l !== "git fetch origin main")).toEqual([]);
    expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "failed", failedStep: OP_RESOLVE }), { timeoutMs: POST_TIMEOUT_MS });
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: expect.stringContaining("The user stopped the resolver session of the conflict in ops.ts") }));
  });

  it("a run that ends with no op_resolve after its question removes the scratch worktree", async () => {
    const removed: string[] = [];
    const s = await setup(
      [
        async function* ({ call }) {
          yield init("sdk-ops");
          await call(OP_EXECUTE);
          await call(OP_RESOLVE);
          yield result();
        },
        async function* ({ call }) {
          await call(OP_FINISH, { status: "failed", summary: "Stopped." });
          yield result();
        },
      ],
      {
        exec: { ahead: 1, behind: 1, checkConflicts: ["ops.ts"] },
        resolveSession: async () => ({ sessionId: "sr1", question: "q7", error: null, tests: [] }),
        ops: {
          addScratch: async (runId) => `/scratch/${runId}`,
          removeScratch: async (runId) => {
            removed.push(runId);
            return [];
          },
        },
      },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
    await tickAndWait(s.supervisor);
    const answer = question({ id: "q7", runId: "ops1", issue: null, status: "answered" });
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q7" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answer]));
    s.fake.questions.get.mockResolvedValue(answer);
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "release", status: "waiting", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    await vi.waitFor(() => expect(removed).toEqual(["ops1"]));
  });
});

describe("the supervisor and a scratch worktree with no state of op_resolve (ADR 0041)", () => {
  // A supervisor that stopped during a resolver session leaves the scratch worktree. The turn after the restart has no
  // state, and ends the run with no op_resolve.
  it("removes the scratch worktree of a release run at its end, and of no other run", async () => {
    const removed: string[] = [];
    const finishTurn = async function* ({ call }: { call: (name: string, args?: Record<string, unknown>) => Promise<unknown> }) {
      yield init("sdk-ops");
      await call(OP_FINISH, { status: "failed", summary: "The supervisor restarted during the resolver session." });
      yield result();
    };
    const s = await setup([finishTurn, finishTurn], {
      ops: {
        removeScratch: async (runId) => {
          removed.push(runId);
          return [];
        },
      },
    });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
    await tickAndWait(s.supervisor);
    await vi.waitFor(() => expect(removed).toEqual(["ops1"]));
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ id: "ops2", opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops2", expect.objectContaining({ status: "failed" }));
    expect(removed).toEqual(["ops1"]);
  });

  it("the end of a release run waits for the removal of the scratch worktree, so a restart after it does not cut the removal", async () => {
    const removal = deferred();
    const removed: string[] = [];
    const s = await setup(
      [
        async function* ({ call }) {
          yield init("sdk-ops");
          await call(OP_FINISH, { status: "failed", summary: "The supervisor restarted during the resolver session." });
          yield result();
        },
      ],
      {
        ops: {
          removeScratch: async (runId) => {
            removed.push(runId);
            await removal.promise;
            removed.push(`${runId} removed`);
            return [];
          },
        },
      },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
    await s.supervisor.tick();
    let ended = false;
    const idle = s.supervisor.idle().then(() => (ended = true));
    await vi.waitFor(() => expect(removed).toEqual(["ops1"]));
    await settled();
    expect(ended).toBe(false);
    removal.resolve();
    await idle;
    expect(removed).toEqual(["ops1", "ops1 removed"]);
  });
});

describe("the supervisor", () => {
  it("claims only ops runs, and starts the agent with only the ops tools", async () => {
    const s = await setup([
      async function* ({ call }) {
        yield init("sdk-ops");
        yield assistant([{ type: "text", text: "I start the stack." }]);
        await call(OP_EXECUTE);
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "The stack is up." });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.claim).toHaveBeenCalledWith({ kind: "ops", runner: SUPERVISOR_ID, team: "WT" });
    expect(s.fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: "I start the stack.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
    expect(s.fake.wakeups.pending).toHaveBeenCalledWith({ kind: "ops", team: "WT" });
    const { prompt, options } = s.calls[0]!;
    expect(prompt).toBe(opsPrompt("up"));
    // No built-in tool, no settings, only the watchtower server with the five ops tools.
    expect(options.tools).toEqual([]);
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(Object.keys(options.mcpServers!)).toEqual(["watchtower"]);
    // A call of an ops tool can take as long as make up, or op_resolve with its test phase.
    expect(options.mcpServers!.watchtower).toHaveProperty("timeout", 90 * 60_000);
    expect(options.allowedTools).toEqual(OPS_TOOLS.map((t) => `mcp__watchtower__${t}`));
    expect(OPS_TOOL_NAMES).toEqual(options.allowedTools);
    // An ops run gets no drain request: no drain_stop, and no PostToolUse hook adds context in a drain.
    expect(options.allowedTools).not.toContain("mcp__watchtower__drain_stop");
    for (const event of ["PostToolUse", "PostToolUseFailure"] as const) {
      for (const m of options.hooks![event] ?? []) {
        if (m.matcher !== undefined) continue;
        for (const hook of m.hooks) {
          const out = await (hook as HookCallback)(
            { hook_event_name: event, tool_name: `mcp__watchtower__${OP_CHECK}`, tool_input: {}, tool_response: "", error: "", tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "" } as never,
            "t1",
            { signal: new AbortController().signal },
          );
          expect(JSON.stringify(out ?? {})).not.toContain("additionalContext");
        }
      }
    }
    expect(options).not.toHaveProperty("permissionMode");
    expect(options.disallowedTools).toBeUndefined();
    expect(typeof options.systemPrompt).toBe("string");
    expect(options.cwd).toBe(s.cwd);
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    // The hook denies each tool that is not an ops tool.
    const gate = options.hooks!.PreToolUse![0]!.hooks[0]! as HookCallback;
    const pre = (tool_name: string) =>
      gate({ hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "" } as never, "t1", { signal: new AbortController().signal });
    for (const name of ["Bash", "Read", "Edit", "Write", "Agent", "Skill", "mcp__linear__list_issues", "mcp__github__merge", "mcp__watchtower__open_pr"]) {
      expect(await pre(name), name).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    for (const name of OPS_TOOL_NAMES) expect(await pre(name), name).toEqual({});

    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { sdkSessionId: "sdk-ops" });
    // op_execute drains before each restart (WT-997). The fake has no live lease, so no drain ran.
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", { status: "done", summary: "The stack is up.\n\nNo drain ran. The restart ran at once. The timeline of the run says why.", opsFollowUp: null, error: null, runner: SUPERVISOR_ID });
    expect(s.fake.runs.addMessage).toHaveBeenLastCalledWith("ops1", { text: "The stack is up.\n\nNo drain ran. The restart ran at once. The timeline of the run says why.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["make up"]);
    // The supervisor does not end the watch of an ops run: the api ends it with the run (WT-556).
    expect(s.fake.watches.done).not.toHaveBeenCalled();
  });

  // Another supervisor process resumed the run since this turn began: the api refuses the end with 409. The run
  // of the turn logs it, and the tick does not throw (WT-589).
  it("logs a refused end of a turn of another supervisor process", async () => {
    // The turn ends with no op_finish, so the supervisor fails the run.
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    s.fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as Partial<Run>).status === "failed") throw new ApiRequestError(409, { error: RUN_TURN_OF_OTHER_RUNNER });
      return run({ id });
    });
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", runner: SUPERVISOR_ID }));
    expect(s.log).toHaveBeenCalledWith(`ops run ops1: ApiRequestError: ${RUN_TURN_OF_OTHER_RUNNER}`);
    await tickAndWait(s.supervisor);
  });

  // The api gives only ops runs to a claim with kind ops. A claimed run of another kind fails with the ID of the
  // supervisor, as the end of a turn does.
  it("fails a claimed run that is not an ops run, with the ID of the supervisor", async () => {
    const s = await setup([]);
    s.fake.runs.claim.mockResolvedValueOnce(run({ id: "dev1", kind: "dev", issue: "WT-7", status: "running" }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(0);
    expect(s.fake.runs.update.mock.calls).toEqual([
      ["dev1", { status: "failed", error: "The supervisor runs only ops runs with an action.", runner: SUPERVISOR_ID }],
    ]);
  });

  describe("a release", () => {
    const HEAD = "b".repeat(40);
    const PREV = "c".repeat(40);
    // The main line: a PR merge, then a direct commit (HEAD).
    const [M1, C2] = ["1".repeat(40), "2".repeat(40)];
    const LOG = `${M1}\x1f${PREV} ${"4".repeat(40)}\x1fMerge pull request #281 from buzdyk/x\x1fRunner: send the replies\n\x1e\n${C2}\x1f${M1}\x1fdocs: a typo\x1f\x1e`;
    const releaseTurn = (status: "done" | "failed", summary: string): Turn =>
      async function* ({ call }) {
        const check = await call(OP_CHECK);
        if (check.json.pullBlockers.length === 0) {
          await call(OP_EXECUTE);
          await call(OP_HEALTH);
        }
        await call(OP_FINISH, { status, summary });
        yield result();
      };
    // The calls of the end of the run: the report of the release, then the end of the run.
    const ends = (s: Awaited<ReturnType<typeof setup>>) => {
      const report = s.fake.releases.finish.mock.invocationCallOrder;
      const end = s.fake.runs.update.mock.calls.findIndex(([, u]) => "summary" in (u as object));
      return { report, end: s.fake.runs.update.mock.invocationCallOrder[end]! };
    };

    it("runs the pull and the follow-up, reports the release done with its PRs, then ends the run done", async () => {
      const s = await setup([releaseTurn("done", "Released.")], { exec: { diffs: { [`${PREV}..${HEAD}`]: ["pnpm-lock.yaml"] }, log: LOG } });
      s.fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.calls[0]!.prompt).toBe(opsPrompt("release"));
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l))).toEqual([
        "git fetch origin main",
        "git fetch origin main",
        "git fetch origin main",
        "git merge --ff-only origin/main",
        "make install",
        "make up",
      ]);
      expect(s.exec.lines()).toContain(`${DIFF} ${PREV} HEAD`);
      expect(s.fake.releases.finish.mock.calls).toEqual([
        ["ops1", { status: "done", sha: HEAD, failedStep: null, prs: [{ number: 281, title: "Runner: send the replies", url: "https://github.com/buzdyk/watchtower/pull/281" }], commits: [{ sha: C2, subject: "docs: a typo", url: `https://github.com/buzdyk/watchtower/commit/${C2}` }], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ]);
      expect(s.log).toHaveBeenCalledWith(`ops run ops1: release done at ${HEAD}, 1 PR, 1 commit with no PR`);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done", opsFollowUp: null, error: null }));
      const { report, end } = ends(s);
      expect(report[0]!).toBeLessThan(end);
    });

    it("runs make up in a first release, and reports it with no PRs", async () => {
      const s = await setup([releaseTurn("done", "Released.")], { exec: { files: ["docs/x.md"], log: LOG } });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l)).at(-1)).toBe("make up");
      expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", { status: "done", sha: HEAD, failedStep: null, prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS });
    });

    it("asks while runs are running, and runs the steps only on go-on", async () => {
      const s = await setup([
        askTurn,
        async function* ({ call }) {
          expect((await call(OP_EXECUTE)).error).toBe(false);
          await call(OP_HEALTH);
          await call(OP_FINISH, { status: "done", summary: "Released." });
          yield result();
        },
      ]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      s.fake.runs.list.mockResolvedValue(running);
      await tickAndWait(s.supervisor);
      expect(s.exec.lines().filter((l) => !isRead(l) && l !== "git fetch origin main")).toEqual([]);
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
      s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
      s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
      s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "release", status: "waiting", sdkSessionId: "sdk-ops" }));
      await tickAndWait(s.supervisor);
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l) && l !== "git fetch origin main")).toEqual(["git merge --ff-only origin/main", "make install", "make up"]);
      expect(s.fake.releases.finish).toHaveBeenCalledTimes(1);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done" }));
    });

    it("finishes failed with the blockers and no step on another branch, and reports the release failed", async () => {
      const s = await setup([releaseTurn("failed", "The release cannot run.")], { exec: { branch: "feature" } });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.questions.create).not.toHaveBeenCalled();
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l))).toEqual(["git fetch origin main"]);
      expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", { status: "failed", sha: "a".repeat(40), failedStep: null, prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS });
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
      expect(end.status).toBe("failed");
      expect(end.summary).toContain("The release did not run. The checkout is on feature, not on main.");
    });

    it("a failed step ends the run failed, and the release failed with the step and the sha of HEAD, with no rollback", async () => {
      const s = await setup([releaseTurn("failed", "make up failed.")], { exec: { diffs: { [`${PREV}..${HEAD}`]: ["compose.yaml"] }, fail: { "make up": { exitCode: 2, output: "boom\n" } } } });
      s.fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", { status: "failed", sha: HEAD, failedStep: "make up", prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS });
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", opsFollowUp: null, error: expect.stringContaining("`make up` exited with 2.") }));
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l)).at(-1)).toBe("make up");
    });

    it("a health that is not healthy ends the run failed, and the release failed with failedStep op_health", async () => {
      const s = await setup([releaseTurn("failed", "The stack is not healthy.")], { exec: { services: [{ name: "watchtower-db", state: "exited", health: null }] } });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", { status: "failed", sha: HEAD, failedStep: "op_health", prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS });
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", error: expect.stringContaining("watchtower-db is exited") }));
    });

    it("says in the summary that the supervisor starts again when the files since the previous release change the contract, and restarts after the report", async () => {
      // The fast-forward is a no-op: the files come from the previous SHA, not from this pull.
      const s = await setup([releaseTurn("done", "Released.")], { exec: { behind: 0, diffs: { [`${PREV}..${"a".repeat(40)}`]: ["packages/contract/src/schemas/runs.ts", "compose.yaml"] } } });
      s.fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done", summary: expect.stringContaining("The supervisor starts again on the new code after this run.") }));
      expect(s.fake.releases.finish).toHaveBeenCalledTimes(1);
      expect(s.supervisor.restarting()).toBe(true);
    });

    it("resumes after a restart in the middle of a release, runs no step again, and reports the release once, at op_finish, with failedStep op_execute", async () => {
      const s = await setup([
        async function* ({ call, prompt }) {
          expect(prompt).toBe(OPS_RESTART_PROMPT);
          expect((await call(OP_EXECUTE)).error).toBe(true);
          await call(OP_HEALTH);
          // No report before op_finish.
          expect(s.fake.releases.finish).not.toHaveBeenCalled();
          await call(OP_FINISH, { status: "failed", summary: "The supervisor stopped during the release." });
          yield result();
        },
      ]);
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
      s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "release", status: "interrupted", sdkSessionId: "sdk-ops" }));
      s.fake.watches.messages.mockResolvedValue([
        { id: "m1", watchId: "wops", chatId: null, author: "agent", runId: "ops1", text: executeNote("release"), subagent: null, note: false, createdAt: "2026-10-28T10:00:00.000Z", withdrawnAt: null },
      ]);
      await tickAndWait(s.supervisor);
      expect(s.exec.lines().filter((l) => !isRead(l) && !isScratchRemoval(l))).toEqual([]);
      // The restart lost the result of the steps: the failed step is op_execute, not null.
      expect(s.fake.releases.finish.mock.calls).toEqual([["ops1", { status: "failed", sha: "a".repeat(40), failedStep: "op_execute", prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }]]);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
    });

    // A 409 of a release that is not running: the report went out already. No failure in the log or the summary, and
    // a line only when the release is not the status of the report.
    for (const error of [releaseIs("done"), releaseIs("not running")]) {
      it(`counts a 409 "${error}" on a done report as a report that went out already, with no added line`, async () => {
        const s = await setup([releaseTurn("done", "Released.")]);
        s.fake.releases.finish.mockRejectedValueOnce(new ApiRequestError(409, { error }));
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await tickAndWait(s.supervisor);
        expect(s.log).not.toHaveBeenCalledWith(expect.stringContaining("cannot report the release"));
        const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
        expect(end.status).toBe("done");
        expect(end.summary).not.toContain("could not record");
        expect(end.summary).not.toContain("has its report already");
      });
    }

    it(`counts a 409 "${releaseIs("not running")}" on a failed report as a report that went out already, with no added line`, async () => {
      const s = await setup([releaseTurn("failed", "The stack is not healthy.")], { exec: { services: [{ name: "watchtower-db", state: "exited", health: null }] } });
      s.fake.releases.finish.mockRejectedValueOnce(new ApiRequestError(409, { error: releaseIs("not running") }));
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
      expect(end.status).toBe("failed");
      expect(end.summary).not.toContain("could not record");
      expect(end.summary).not.toContain("has its report already");
    });

    it("says in the summary that the release is done when a failed report gets the 409 of a done release, and ends the run failed", async () => {
      const s = await setup([releaseTurn("failed", "The stack is not healthy.")], { exec: { services: [{ name: "watchtower-db", state: "exited", health: null }] } });
      s.fake.releases.finish.mockRejectedValueOnce(new ApiRequestError(409, { error: releaseIs("done") }));
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.log).not.toHaveBeenCalledWith(expect.stringContaining("cannot report the release"));
      const line = "The release has its report already: it is done.";
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
      expect(end.status).toBe("failed");
      expect(end.summary).toContain(line);
      expect(end.summary).not.toContain("could not record");
      expect(s.fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: expect.stringContaining(line), note: true }, expect.anything());
    });

    it("ends the run failed with no report when op_finish done cannot read the sha of HEAD", async () => {
      let finish: { error: boolean; json: unknown } | undefined;
      const s = await setup([
        async function* ({ call }) {
          await call(OP_CHECK);
          expect((await call(OP_EXECUTE)).error).toBe(false);
          expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
          s.exec.state.fail = { "git rev-parse HEAD": { exitCode: 128, output: "fatal: broken\n" } };
          finish = await call(OP_FINISH, { status: "done", summary: "Released." });
          yield result();
        },
      ]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(finish).toMatchObject({ error: false, json: { status: "failed" } });
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string; error: string };
      expect(end.status).toBe("failed");
      expect(end.summary).toContain("The supervisor cannot record the release: it cannot read the sha of HEAD: git rev-parse HEAD exited with 128: fatal: broken.");
      expect(end.summary).toContain("The run ends failed, not done: a done release needs the sha of HEAD.");
      expect(end.summary).not.toContain(NO_FINISH);
      expect(end.error).toBe(end.summary);
    });

    it("ends the run failed with the line of the release when the release block throws after a turn with no op_finish", async () => {
      const s = await setup([
        async function* () {
          yield result();
        },
      ]);
      s.fake.releases.list.mockImplementation(() => {
        throw new Error("x");
      });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      expect(s.log).toHaveBeenCalledWith(expect.stringContaining("ops run ops1: the supervisor cannot report the release:"));
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
      expect(end.status).toBe("failed");
      expect(end.summary).toContain(NO_FINISH);
      expect(end.summary).toContain("The supervisor could not record the release: x.");
    });

    // A run that ends done has a done release. A done report that the api does not record ends the run failed: the
    // line of the failed release comes first, and the line of the report and then this line come last.
    const notDone = "The run ends failed, not done: the api did not record the done release.";
    const notDoneLine = "Failed: the api did not record the done release. Open the watch for the cause.";
    for (const [error, line] of [
      [new ApiRequestError(409, { error: "the run is failed" }), "The supervisor could not record the release: the run is failed."],
      [new ApiRequestError(400, { error: "sha: Required" }), "The supervisor could not record the release: sha: Required."],
      [new ApiRequestError(500, { error: "x" }), "The supervisor could not record the release: x."],
      [new ApiRequestError(409, { error: releaseIs("failed") }), "The release has its report already: it is failed."],
    ] as const) {
      it(`ends the run failed, not done, when the done report gets "${error.message}"`, async () => {
        const s = await setup([releaseTurn("done", "Released.")]);
        s.fake.releases.finish.mockRejectedValueOnce(error);
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await tickAndWait(s.supervisor);
        const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string; error: string };
        expect(end.status).toBe("failed");
        expect(end.summary.startsWith(`${notDoneLine}\n\nReleased.\n\n`)).toBe(true);
        expect(end.summary.endsWith(`\n\n${line}\n\n${notDone}`)).toBe(true);
        expect(end.error).toBe(end.summary);
        expect(s.fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: end.summary, note: true }, expect.anything());
      });
    }

    // The report has a timeout on each try. The api answers a retry of a PUT that it wrote with the stored release.
    it("tries the report again when the api does not answer, and ends the run done with the release of the retry", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const s = await setup([releaseTurn("done", "Released.")]);
        s.fake.releases.finish.mockRejectedValueOnce(new ApiTimeoutError(POST_TIMEOUT_MS));
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await withTimers(tickAndWait(s.supervisor));
        expect(s.fake.releases.finish).toHaveBeenCalledTimes(2);
        expect(s.fake.releases.finish).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done" }), { timeoutMs: POST_TIMEOUT_MS });
        const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
        expect(end.status).toBe("done");
        expect(end.summary).not.toContain("could not record");
        expect(end.summary).not.toContain(notDoneLine);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends the run failed, not done, when the api answers no try of the done report", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const s = await setup([releaseTurn("done", "Released.")]);
        s.fake.releases.finish.mockRejectedValue(new ApiTimeoutError(POST_TIMEOUT_MS));
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await withTimers(tickAndWait(s.supervisor));
        expect(s.fake.releases.finish).toHaveBeenCalledTimes(POST_WAITS_MS.length + 1);
        const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
        expect(end.status).toBe("failed");
        expect(end.summary).toContain("The supervisor could not record the release:");
        expect(end.summary.startsWith(`${notDoneLine}\n\n`)).toBe(true);
        expect(end.summary.endsWith(`\n\n${notDone}`)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("logs a failure of the report of the release", async () => {
      const s = await setup([releaseTurn("done", "Released.")]);
      s.fake.releases.finish.mockRejectedValueOnce(new ApiRequestError(409, { error: "the run is failed" }));
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.log).toHaveBeenCalledWith(expect.stringContaining("ops run ops1: the supervisor cannot report the release:"));
    });

    // The turn runs op_execute, and then ends with no op_finish: with a result, or with an error of the query.
    for (const [how, end] of [
      ["with a result", async function* () { yield result(); }],
      ["with an error", async function* () { throw new Error("the SDK broke"); }],
    ] as const) {
      it(`reports a release failed once, before the end of the run, when the turn ends ${how} and no op_finish`, async () => {
        const s = await setup(
          [
            async function* ({ call }) {
              await call(OP_EXECUTE);
              yield* end();
            },
          ],
          { exec: { fail: { "make up": { exitCode: 2, output: "boom\n" } } } },
        );
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await tickAndWait(s.supervisor);
        expect(s.fake.releases.finish.mock.calls).toEqual([["ops1", { status: "failed", sha: HEAD, failedStep: "make up", prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }]]);
        const update = s.fake.runs.update.mock.calls.findIndex(([, u]) => (u as { status?: string }).status === "failed");
        expect(s.fake.releases.finish.mock.invocationCallOrder[0]!).toBeLessThan(s.fake.runs.update.mock.invocationCallOrder[update]!);
        expect(s.fake.runs.update.mock.calls[update]![1]).toMatchObject({ status: "failed", summary: expect.stringContaining(NO_FINISH) });
      });
    }

    // Each step exits 0, and the turn ends with no op_finish: the failed step is op_finish when the health is healthy or
    // not read, and op_health when it is not healthy.
    for (const [how, health, services, step] of [
      ["after a healthy op_health", true, undefined, "op_finish"],
      ["with no op_health", false, undefined, "op_finish"],
      ["after an op_health that is not healthy", true, [{ name: "watchtower-db", state: "exited", health: null }], "op_health"],
    ] as const) {
      it(`reports failedStep ${step} when each step exits 0 and the turn ends ${how} and no op_finish`, async () => {
        const s = await setup(
          [
            async function* ({ call }) {
              await call(OP_CHECK);
              expect((await call(OP_EXECUTE)).error).toBe(false);
              if (health) await call(OP_HEALTH);
              yield result();
            },
          ],
          { exec: services ? { services: [...services] } : {} },
        );
        s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
        await tickAndWait(s.supervisor);
        expect(s.fake.releases.finish.mock.calls).toEqual([["ops1", { status: "failed", sha: HEAD, failedStep: step, prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }]]);
        expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: expect.stringContaining(NO_FINISH) }));
      });
    }

    it("waits for the op_execute in progress when the query throws, and then reports the release with the failed step", async () => {
      const s = await setup([
        async function* ({ call }) {
          void call(OP_EXECUTE);
          await vi.waitFor(() => expect(finish).toBeDefined());
          throw new Error("the SDK broke");
        },
      ]);
      const real = s.exec.exec.getMockImplementation()!;
      let finish!: (r: { exitCode: number; output: string }) => void;
      s.exec.exec.mockImplementation(async (file, args, o) => {
        if ([file, ...args].join(" ") !== "make up") return real(file, args, o);
        return new Promise((resolve) => (finish = resolve));
      });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await s.supervisor.tick();
      await vi.waitFor(() => expect(finish).toBeDefined());
      await settled();
      // No report and no end of the run while make up runs.
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "failed" }));
      finish({ exitCode: 2, output: "boom\n" });
      await s.supervisor.idle();
      expect(s.fake.releases.finish.mock.calls).toEqual([["ops1", { status: "failed", sha: HEAD, failedStep: "make up", prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }]]);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: expect.stringContaining(NO_FINISH) }));
    });

    it("says in the summary that it cannot record the release when the turn ends with no op_finish and HEAD cannot be read", async () => {
      const s = await setup(
        [
          async function* ({ call }) {
            await call(OP_CHECK);
            yield result();
          },
        ],
        { exec: { fail: { "git rev-parse HEAD": { exitCode: 128, output: "fatal: broken\n" } } } },
      );
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      expect(s.fake.runs.update).toHaveBeenLastCalledWith(
        "ops1",
        expect.objectContaining({ status: "failed", summary: expect.stringMatching(/The supervisor cannot record the release: it cannot read the sha of HEAD: .*\. The api ends the release failed, with no sha and no failed step\./) }),
      );
    });

    it("ends the run failed, with the reason in the summary, when the turn ends with no op_execute and the messages of the watch cannot be read", async () => {
      const s = await setup([
        async function* () {
          yield result();
        },
      ]);
      s.fake.watches.messages.mockRejectedValue(new Error("the api is down"));
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish.mock.calls).toEqual([["ops1", { status: "failed", sha: "a".repeat(40), failedStep: null, prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }]]);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith(
        "ops1",
        expect.objectContaining({
          status: "failed",
          summary: expect.stringContaining("The release has no failed step: the supervisor cannot tell whether op_execute ran: the api is down."),
        }),
      );
      // The line of the failed release says that the supervisor cannot tell, not that op_execute did not run.
      expect((s.fake.runs.update.mock.lastCall![1] as { summary: string }).summary).toMatch(/^Failed: the supervisor cannot tell whether op_execute ran\. Open the watch for the cause\.\n\n/);
    });

    it("sends no release report for an ops run of another action", async () => {
      const s = await setup([releaseTurn("done", "Pulled.")]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      expect(s.fake.releases.list).not.toHaveBeenCalled();
    });
  });

  for (const action of ["runner", "up"] as const) {
    it(`${action}: asks with the list of the running runs, and executes on go-on`, async () => {
      const s = await askThenAnswer(action, GO_ON, async function* ({ call, prompt }) {
        expect(prompt).toContain(`Chosen option: ${GO_ON} (Go on)`);
        expect((await call(OP_EXECUTE)).error).toBe(false);
        await call(OP_FINISH, { status: "failed", summary: "Test end." });
        yield result();
      });
      expect(s.calls[1]!.options.resume).toBe("sdk-ops");
      expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: SUPERVISOR_ID });
      expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk1");
      expect(s.exec.lines().filter((l) => !isRead(l))).toEqual([`make ${action}`]);
    });

    it(`${action}: finishes failed on stop, and executes nothing`, async () => {
      const s = await askThenAnswer(action, STOP, async function* ({ call }) {
        await call(OP_FINISH, { status: "failed", summary: "Stopped by the user." });
        yield result();
      });
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", {
        status: "failed",
        summary: "Stopped by the user.",
        opsFollowUp: null,
        error: "Stopped by the user.",
        runner: SUPERVISOR_ID,
      });
      expect(s.exec.lines().filter((l) => !isRead(l))).toEqual([]);
    });

    it(`${action}: executes with no question when no run is running`, async () => {
      const s = await setup([
        async function* ({ call }) {
          expect((await call(OP_CHECK)).json.runningRuns).toEqual([]);
          expect((await call(OP_EXECUTE)).error).toBe(false);
          await call(OP_HEALTH);
          await call(OP_FINISH, { status: "failed", summary: "Test end." });
          yield result();
        },
      ]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: action }));
      await tickAndWait(s.supervisor);
      expect(s.fake.questions.create).not.toHaveBeenCalled();
      expect(s.exec.lines()).toContain(`make ${action}`);
    });
  }

  // WT-997: no go-on question. op_execute runs while runs are running, and drains just before the restart.
  it("up: an agent that executes while runs are running with no answer runs make up, with the drain", async () => {
    const s = await setup([
      async function* ({ call }) {
        const res = await call(OP_EXECUTE);
        expect(res.error).toBe(false);
        expect(res.json).toMatchObject({ exitCode: 0, drain: { end: "skipped" } });
        await call(OP_FINISH, { status: "failed", summary: "Test." });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    s.fake.runs.list.mockResolvedValue(running);
    await tickAndWait(s.supervisor);
    expect(s.fake.questions.create).not.toHaveBeenCalled();
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["make up"]);
  });

  it("pull: finishes failed with the reason, with no question and no execute, on another branch", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          const check = await call(OP_CHECK);
          await call(OP_FINISH, { status: "failed", summary: `The pull cannot run: ${check.json.pullBlockers.join(" ")}` });
          yield result();
        },
      ],
      { exec: { branch: "feature", changed: ["Makefile"], ahead: 1 } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.questions.create).not.toHaveBeenCalled();
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["git fetch origin main"]);
    const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
    expect(end.status).toBe("failed");
    expect(end.summary).toContain("The pull did not run. The checkout is on feature, not on main.");
  });

  it("pull: a merge that fails ends failed with the git output", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          await call(OP_EXECUTE);
          await call(OP_FINISH, { status: "failed", summary: "The fast-forward failed." });
          yield result();
        },
      ],
      { exec: { fail: { "git merge --ff-only origin/main": { exitCode: 128, output: "fatal: Not possible to fast-forward, aborting.\n" } } } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; error: string };
    expect(end.status).toBe("failed");
    expect(end.error).toContain("fatal: Not possible to fast-forward, aborting.");
    expect(end.error).toContain("Nothing was reset, stashed or forced.");
  });

  it("pull: done with the follow-up up after a change to the lockfile, and runner after a change to the runner only", async () => {
    for (const [files, followUp] of [
      [["pnpm-lock.yaml"], "up"],
      [["packages/runner/package.json", "packages/runner/src/ops.ts"], "runner"],
    ] as const) {
      const s = await setup(
        [
          async function* ({ call }) {
            await call(OP_EXECUTE);
            await call(OP_FINISH, { status: "done", summary: "Pulled." });
            yield result();
          },
        ],
        { exec: { files: [...files] } },
      );
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done", opsFollowUp: followUp, error: null }));
    }
  });

  it("up: an unhealthy service ends the run failed with the service and its state", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          await call(OP_EXECUTE);
          const health = await call(OP_HEALTH);
          expect((await call(OP_FINISH, { status: "done", summary: "Up." })).error).toBe(true);
          await call(OP_FINISH, { status: "failed", summary: `The stack is not healthy: ${health.json.problem}.` });
          yield result();
        },
      ],
      { exec: { services: [{ name: "watchtower-db", state: "exited", health: null }] } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", error: expect.stringContaining("watchtower-db is exited") }));
  });

  it("fails the run when the agent ends the turn with no op_finish", async () => {
    const s = await setup([
      async function* () {
        yield result({ subtype: "error_max_turns" });
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", {
      status: "failed",
      error: `error_max_turns. ${NO_FINISH}`,
      summary: `error_max_turns. ${NO_FINISH}`,
      runner: SUPERVISOR_ID,
    });
  });

  it("interrupts its run on a stop, so that a runner-restarted wakeup resumes it", async () => {
    let release!: () => void;
    const s = await setup([
      async function* ({ options }) {
        yield init("sdk-ops");
        await new Promise<void>((resolve) => {
          release = resolve;
          options.abortController!.signal.addEventListener("abort", () => resolve());
        });
        if (options.abortController!.signal.aborted) throw new Error("aborted");
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await s.supervisor.tick();
    await settled();
    await s.supervisor.stop();
    expect(release).toBeDefined();
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
  });

  it("records a stop activity for a turn that a stop aborts", async () => {
    const s = await setup([
      async function* ({ options }) {
        yield init("sdk-ops");
        await new Promise<void>((resolve) => options.abortController!.signal.addEventListener("abort", () => resolve()));
        throw new Error("aborted");
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await s.supervisor.tick();
    await settled();
    await s.supervisor.stop();
    expect(s.fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["ops1", "stop", null]]);
  });

  // stopAfter ends the turn with continue: false, and the SDK then fires no Stop hook (WT-782).
  it("records a stop activity for a turn that ends after ask_question", async () => {
    const s = await setup([askOnly]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.questions.create).toHaveBeenCalledTimes(1);
    expect(s.fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["ops1", "stop", null]]);
  });

  it("records a stop activity for a turn that ends after op_finish", async () => {
    const s = await setup([
      async function* ({ call }) {
        yield init("sdk-ops");
        await call(OP_FINISH, { status: "failed", summary: "Test end." });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: "Test end." }));
    expect(s.fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["ops1", "stop", null]]);
  });

  it("records no second stop activity for a turn whose Stop hook fired", async () => {
    const s = await setup([
      async function* ({ options }) {
        yield init("sdk-ops");
        const stop = options.hooks!.Stop![0]!.hooks[0]! as HookCallback;
        await stop({ hook_event_name: "Stop", stop_hook_active: false, session_id: "s", transcript_path: "", cwd: "" } as never, undefined, { signal: new AbortController().signal });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["ops1", "stop", null]]);
  });

  it("posts the modelUsage of the result of an ops turn with the source ops, also for an error result", async () => {
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        yield result({ subtype: "error_max_turns", session_id: "sdk-ops-result", modelUsage: { "claude-opus-5-5": modelUsage({ costBasis: undefined }) } });
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.addUsage.mock.calls).toEqual([
      [
        "ops1",
        {
          key: expect.any(String),
          sessionId: "sdk-ops-result",
          source: "ops",
          models: { "claude-opus-5-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400, costUsd: 0.05, costBasis: "list" } },
          at: expect.any(String),
        },
        { timeoutMs: POST_TIMEOUT_MS },
      ],
    ]);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
  });

  it("gives the ops run its status after the usage post", async () => {
    const posted = deferred();
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        yield result({ subtype: "error_max_turns", modelUsage: { m: modelUsage() } });
      },
    ]);
    s.fake.runs.addUsage.mockImplementationOnce(async () => {
      await posted.promise;
      return { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400, costUsd: 0.05, queries: 1 };
    });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await s.supervisor.tick();
    await vi.waitFor(() => expect(s.fake.runs.addUsage).toHaveBeenCalled());
    await settled();
    expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ status: expect.anything() }));
    posted.resolve();
    await s.supervisor.idle();
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
  });

  it("posts no usage for an ops turn whose query ends with no result message", async () => {
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        throw new Error("the Claude Code process exited");
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("gives the ops run its status when the usage post fails", async () => {
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        yield result({ subtype: "error_max_turns", modelUsage: { m: modelUsage() } });
      },
    ]);
    s.fake.runs.addUsage.mockRejectedValueOnce(new Error("down"));
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.log).toHaveBeenCalledWith("usage ops1: Error: down");
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
  });

  it("records a stop activity for a turn whose query throws with no abort", async () => {
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        throw new Error("the Claude Code process exited");
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.addActivity.mock.calls.map(([runId, a]) => [runId, a.kind, a.agent ?? null])).toEqual([["ops1", "stop", null]]);
  });

  it("waits on a stop for the op_execute in progress, with the heartbeat, then aborts the query and interrupts the run", async () => {
    let aborted = false;
    const s = await setup(
      [
        async function* ({ options, call }) {
          yield init("sdk-ops");
          options.abortController!.signal.addEventListener("abort", () => (aborted = true));
          await call(OP_EXECUTE);
          await new Promise<void>((resolve) => options.abortController!.signal.addEventListener("abort", () => resolve()));
          throw new Error("aborted");
        },
      ],
      { heartbeatMs: 1 },
    );
    const real = s.exec.exec.getMockImplementation()!;
    let finish!: () => void;
    s.exec.exec.mockImplementation(async (file, args, o) => {
      if ([file, ...args].join(" ") !== "make up") return real(file, args, o);
      await new Promise<void>((resolve) => (finish = resolve));
      return { exitCode: 0, output: "make up: ok\n" };
    });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await s.supervisor.tick();
    await vi.waitFor(() => expect(finish).toBeDefined());
    let stopped = false;
    const stop = s.supervisor.stop().then(() => (stopped = true));
    const beats = s.fake.runs.heartbeat.mock.calls.length;
    await vi.waitFor(() => expect(s.fake.runs.heartbeat.mock.calls.length).toBeGreaterThan(beats + 2));
    expect(stopped).toBe(false);
    expect(aborted).toBe(false);
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
    finish();
    await stop;
    expect(aborted).toBe(true);
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
  });

  it("a stop while start awaits the first heartbeat interrupts the run and runs no command", async () => {
    const s = await setup([
      async function* ({ call }) {
        yield init("sdk-ops");
        await call(OP_EXECUTE);
        yield result();
      },
    ]);
    let release!: () => void;
    s.fake.runs.heartbeat.mockImplementationOnce(() => new Promise<Run>((resolve) => (release = () => resolve(opsRun()))));
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    await s.supervisor.tick();
    await vi.waitFor(() => expect(release).toBeDefined());
    const stop = s.supervisor.stop();
    release();
    await stop;
    expect(s.calls).toHaveLength(0);
    expect(s.exec.lines()).not.toContain("make up");
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
  });

  it("a stop while resume changes the run to running interrupts the run, and the answer stays pending", async () => {
    const s = await setup([
      async function* ({ call }) {
        yield init("sdk-ops");
        await call(OP_EXECUTE);
        yield result();
      },
    ]);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "waiting", sdkSessionId: "sdk-ops" }));
    let release!: () => void;
    s.fake.runs.update.mockImplementationOnce(() => new Promise<Run>((resolve) => (release = () => resolve(opsRun()))));
    await s.supervisor.tick();
    await vi.waitFor(() => expect(release).toBeDefined());
    const stop = s.supervisor.stop();
    release();
    await stop;
    expect(s.calls).toHaveLength(0);
    expect(s.exec.lines()).not.toContain("make up");
    expect(s.fake.wakeups.ack).not.toHaveBeenCalled();
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
  });

  it("interrupts a running ops run with a stale heartbeat, and skips the other kinds", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([], { now: () => at });
    const old = new Date(at - 91_000).toISOString();
    s.fake.runs.list.mockResolvedValue([
      opsRun({ lastHeartbeatAt: old }),
      run({ id: "dev1", kind: "dev", lastHeartbeatAt: old }),
      opsRun({ id: "ops2", lastHeartbeatAt: new Date(at - 10_000).toISOString() }),
    ]);
    s.fake.runs.interrupt.mockRejectedValueOnce(new ApiRequestError(409, { error: "only a running run can be interrupted" }));
    await s.supervisor.tick();
    expect(s.fake.runs.interrupt.mock.calls).toEqual([["ops1", SUPERVISOR_NO_HEARTBEAT]]);
    await s.supervisor.tick();
    expect(s.fake.runs.interrupt.mock.calls).toEqual([
      ["ops1", SUPERVISOR_NO_HEARTBEAT],
      ["ops1", SUPERVISOR_NO_HEARTBEAT],
    ]);
  });

  it("interrupts and reads no ops run when runs.listReadable answers after the stop", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([], { now: () => at });
    const gate = deferred();
    // Another supervisor can resume the run after the stop and run its turn.
    const stale = opsRun({ lastHeartbeatAt: new Date(at - 91_000).toISOString() });
    const raw = { ...opsRun({ id: "ops9" }), opsAction: "reboot" };
    const parseError = new z.ZodError([{ code: "custom", path: ["opsAction"], message: "Invalid input", input: "reboot" }]);
    const unreadable = [new UnreadableRunError("ops9", raw, parseError)];
    s.fake.runs.listReadable.mockImplementationOnce(() => gate.promise.then(() => ({ runs: [stale], unreadable })));
    const tick = s.supervisor.tick();
    await settled();
    await s.supervisor.stop();
    gate.resolve();
    await tick;
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
    expect(s.log.mock.calls.filter(([l]) => String(l).startsWith("interrupt stale"))).toEqual([]);
  });

  it("interrupts no second stale ops run when the interrupt of the first answers after the stop", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([], { now: () => at });
    const gate = deferred();
    const old = new Date(at - 91_000).toISOString();
    s.fake.runs.list.mockResolvedValue([opsRun({ lastHeartbeatAt: old }), opsRun({ id: "ops2", lastHeartbeatAt: old })]);
    s.fake.runs.interrupt.mockImplementationOnce((id: string, reason: string) =>
      gate.promise.then(() => opsRun({ id, status: "interrupted", error: reason })),
    );
    const tick = s.supervisor.tick();
    await vi.waitFor(() => expect(s.fake.runs.interrupt).toHaveBeenCalled());
    await s.supervisor.stop();
    gate.resolve();
    await tick;
    expect(s.fake.runs.interrupt.mock.calls.map(([id]) => id)).toEqual(["ops1"]);
  });

  // The api was down for more than STALE_BEATS heartbeats during the turn of a resumed run. The stale check does
  // not interrupt the run of the supervisor's own turn: the wakeup has another ID than its run.
  it("does not interrupt its own resumed run while its turn runs", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    let release!: () => void;
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        await new Promise<void>((resolve) => (release = resolve));
        yield result();
      },
    ], { now: () => at });
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "waiting", sdkSessionId: "sdk-ops" }));
    await s.supervisor.tick();
    await vi.waitFor(() => expect(release).toBeDefined());
    s.fake.runs.list.mockResolvedValue([opsRun({ lastHeartbeatAt: new Date(at - 91_000).toISOString() })]);
    await s.supervisor.tick();
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
    release();
    await s.supervisor.idle();
    expect(s.calls).toHaveLength(1);
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk1");
  });

  describe("a run that the contract cannot read", () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const old = new Date(at - 91_000).toISOString();
    // An ops run with an action that is newer than this supervisor.
    const newer = (status: Run["status"]) => ({ ...opsRun({ id: "ops9", status, lastHeartbeatAt: old, sdkSessionId: "sdk-9" }), opsAction: "reboot" });
    const lines = (log: ReturnType<typeof vi.fn>) =>
      log.mock.calls.map(([l]) => l as string).filter((l) => l.includes("The run ops9 does not parse"));

    it("interrupts the stale readable run, leaves the unreadable run as it is, and logs it once", async () => {
      const s = await setup([], { now: () => at });
      serveRuns(s.fake, [newer("running"), opsRun({ lastHeartbeatAt: old })]);
      await s.supervisor.tick();
      await s.supervisor.tick();
      expect(s.fake.runs.interrupt.mock.calls).toEqual([
        ["ops1", SUPERVISOR_NO_HEARTBEAT],
        ["ops1", SUPERVISOR_NO_HEARTBEAT],
      ]);
      expect(s.fake.runs.update).not.toHaveBeenCalled();
      expect(s.fake.runs.failUnreadable).not.toHaveBeenCalled();
      expect(lines(s.log)).toHaveLength(1);
      expect(lines(s.log)[0]).toMatch(/^interrupt stale: The run ops9 does not parse: opsAction: .+\. The supervisor skips the run/);
      expect(s.log.mock.calls.filter(([l]) => String(l).startsWith("interrupt stale: Error"))).toEqual([]);
    });

    it("leaves a runner-restarted wakeup of the unreadable run pending, and goes on to the claim at the next tick", async () => {
      const s = await setup([], { now: () => at });
      serveRuns(s.fake, [newer("interrupted")]);
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk9", runId: "ops9", reason: "runner-restarted" })]);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).not.toHaveBeenCalled();
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim.mock.calls).toEqual([[{ kind: "ops", runner: SUPERVISOR_ID, team: "WT" }], [{ kind: "ops", runner: SUPERVISOR_ID, team: "WT" }]]);
      expect(s.calls).toEqual([]);
      expect(s.fake.wakeups.ack).not.toHaveBeenCalled();
      expect(s.fake.runs.update).not.toHaveBeenCalled();
      expect(lines(s.log)).toHaveLength(1);
      expect(lines(s.log)[0]).toMatch(/^resume: /);
      expect(s.log.mock.calls.filter(([l]) => String(l).startsWith("ops run ops9:"))).toEqual([]);
    });

    it("resumes the next wakeup after a skipped wakeup of the unreadable run", async () => {
      const s = await setup([
        async function* ({ prompt, options }) {
          expect(prompt).toBe(OPS_RESTART_PROMPT);
          expect(options.resume).toBe("sdk-1");
          yield result();
        },
      ], { now: () => at });
      serveRuns(s.fake, [newer("interrupted"), opsRun({ status: "interrupted", sdkSessionId: "sdk-1" })]);
      s.fake.wakeups.pending.mockResolvedValue([
        wakeup({ id: "wk9", runId: "ops9", reason: "runner-restarted" }),
        wakeup({ id: "wk1", runId: "ops1", reason: "runner-restarted" }),
      ]);
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(s.calls).toHaveLength(1);
      expect(s.fake.wakeups.ack.mock.calls.filter(([id]) => id === "wk9")).toEqual([]);
      expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk1");
    });

    it("resumes the run when it reads again, and logs it only once", async () => {
      const s = await setup([
        async function* ({ prompt, options }) {
          expect(prompt).toBe(OPS_RESTART_PROMPT);
          expect(options.resume).toBe("sdk-9");
          yield result();
        },
      ], { now: () => at });
      // A status that is newer than this supervisor.
      const rows: unknown[] = [{ ...opsRun({ id: "ops9", sdkSessionId: "sdk-9" }), status: "paused" }];
      serveRuns(s.fake, rows);
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk9", runId: "ops9", reason: "runner-restarted" })]);
      await tickAndWait(s.supervisor);
      expect(s.calls).toEqual([]);
      rows[0] = opsRun({ id: "ops9", status: "interrupted", sdkSessionId: "sdk-9" });
      await tickAndWait(s.supervisor);
      expect(s.calls).toHaveLength(1);
      expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk9");
      expect(lines(s.log)).toHaveLength(1);
    });

    it("gives the wakeup to resume when the read of a skipped run fails with another error", async () => {
      const s = await setup([], { now: () => at });
      serveRuns(s.fake, [newer("interrupted")]);
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk9", runId: "ops9", reason: "runner-restarted" })]);
      await tickAndWait(s.supervisor);
      s.fake.runs.get.mockRejectedValue(new Error("the api is down"));
      await tickAndWait(s.supervisor);
      expect(s.log).toHaveBeenCalledWith("ops run ops9: Error: the api is down");
      expect(s.fake.runs.claim).not.toHaveBeenCalled();
    });

    it("skips with no log an unreadable running run that is not an ops run: the runner checks it", async () => {
      const s = await setup([], { now: () => at });
      serveRuns(s.fake, [{ ...run({ id: "ops9", status: "running", lastHeartbeatAt: old }), kind: "deploy" }]);
      await s.supervisor.tick();
      expect(s.log.mock.calls.filter(([l]) => String(l).includes("does not parse"))).toEqual([]);
      expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
    });

    it("does not say that a newer supervisor can read a claimed run that it fails later", async () => {
      const s = await setup([], { now: () => at });
      const raw = newer("running");
      // The claim sets the run running.
      const rows: unknown[] = [];
      serveRuns(s.fake, rows);
      const parseError = new z.ZodError([{ code: "custom", path: ["opsAction"], message: "Invalid input", input: "reboot" }]);
      s.fake.runs.claim.mockRejectedValueOnce(new UnreadableRunError("ops9", raw, parseError));
      s.fake.runs.failUnreadable.mockRejectedValueOnce(new Error("503"));
      await s.supervisor.tick();
      rows.push(raw);
      await s.supervisor.tick();
      expect(s.log.mock.calls.filter(([l]) => String(l).includes("can read it"))).toEqual([]);
      expect(s.fake.runs.failUnreadable.mock.calls.map(([id]) => id)).toEqual(["ops9", "ops9"]);
    });

    it("keys the skip of a wakeup on the run ID of the wakeup, not on the ID of the error", async () => {
      const s = await setup([], { now: () => at });
      const raw = newer("interrupted");
      const parseError = new z.ZodError([{ code: "custom", path: ["id"], message: "Invalid input", input: null }]);
      s.fake.runs.get.mockRejectedValue(new UnreadableRunError(null, raw, parseError));
      s.fake.wakeups.pending.mockResolvedValue([
        wakeup({ id: "wk9", runId: "ops9", reason: "runner-restarted" }),
        wakeup({ id: "wk8", runId: "other", reason: "runner-restarted" }),
      ]);
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(s.fake.wakeups.ack).not.toHaveBeenCalled();
      expect(s.log.mock.calls.map(([l]) => String(l)).filter((l) => l.startsWith("resume:"))).toEqual([
        expect.stringMatching(/^resume: The run ops9 does not parse: /),
        expect.stringMatching(/^resume: The run other does not parse: /),
      ]);
    });
  });

  it("fails a claimed run that it cannot read, and claims again at the next tick", async () => {
    const s = await setup([]);
    const parseError = new z.ZodError([{ code: "custom", path: ["opsAction"], message: "Invalid input", input: "reboot" }]);
    s.fake.runs.claim.mockRejectedValueOnce(new UnreadableRunError("ops9", { id: "ops9", opsAction: "reboot" }, parseError));
    await s.supervisor.tick();
    expect(s.fake.runs.failUnreadable).toHaveBeenCalledWith("ops9", expect.stringContaining("The run ops9 does not parse"));
    await s.supervisor.tick();
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
  });

  it("fails the unreadable run again at the next tick when the first fail does not reach the api", async () => {
    const s = await setup([]);
    const parseError = new z.ZodError([{ code: "custom", path: ["opsAction"], message: "Invalid input", input: "reboot" }]);
    s.fake.runs.claim.mockRejectedValueOnce(new UnreadableRunError("ops9", { id: "ops9", opsAction: "reboot" }, parseError));
    s.fake.runs.failUnreadable.mockRejectedValueOnce(new Error("fetch failed"));
    await s.supervisor.tick();
    await s.supervisor.tick();
    expect(s.fake.runs.failUnreadable.mock.calls.map(([id]) => id)).toEqual(["ops9", "ops9"]);
    await s.supervisor.tick();
    expect(s.fake.runs.failUnreadable).toHaveBeenCalledTimes(2);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(3);
  });

  it("claims when the read of the running runs fails", async () => {
    const s = await setup([]);
    s.fake.runs.list.mockRejectedValue(new Error("runs do not parse"));
    await s.supervisor.tick();
    expect(s.fake.runs.claim).toHaveBeenCalledWith({ kind: "ops", runner: SUPERVISOR_ID, team: "WT" });
    expect(s.log).toHaveBeenCalledWith(expect.stringContaining("runs do not parse"));
  });

  it("logs a failed stale check once while the error stays the same, and again after a success", async () => {
    const s = await setup([]);
    const lines = () => s.log.mock.calls.map(([l]) => l as string).filter((l) => l.startsWith("interrupt stale:"));
    s.fake.runs.list.mockRejectedValue(new Error("runs do not parse"));
    await s.supervisor.tick();
    await s.supervisor.tick();
    expect(lines()).toEqual(["interrupt stale: Error: runs do not parse"]);
    s.fake.runs.list.mockRejectedValue(new Error("the api is down"));
    await s.supervisor.tick();
    expect(lines()).toHaveLength(2);
    s.fake.runs.list.mockResolvedValue([]);
    await s.supervisor.tick();
    s.fake.runs.list.mockRejectedValue(new Error("the api is down"));
    await s.supervisor.tick();
    expect(lines()).toEqual(["interrupt stale: Error: runs do not parse", "interrupt stale: Error: the api is down", "interrupt stale: Error: the api is down"]);
  });

  it("resumes an interrupted ops run from its runner-restarted wakeup, and op_execute does not run again", async () => {
    const s = await setup([
      async function* ({ call, prompt, options }) {
        expect(prompt).toBe(OPS_RESTART_PROMPT);
        expect(options.resume).toBe("sdk-ops");
        expect((await call(OP_EXECUTE)).error).toBe(true);
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "failed", summary: "The supervisor stopped during make up. The stack is healthy now." });
        yield result();
      },
    ]);
    const restart: Wakeup = wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" });
    s.fake.wakeups.pending.mockResolvedValue([restart]);
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "interrupted", sdkSessionId: "sdk-ops" }));
    s.fake.watches.messages.mockResolvedValue([{ id: "m1", watchId: "wops", chatId: null, author: "agent", runId: "ops1", text: "The supervisor runs `make up`.", subagent: null, note: false, createdAt: "2026-10-28T10:00:00.000Z", withdrawnAt: null }]);
    await tickAndWait(s.supervisor);
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk2");
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual([]);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
  });

  // patientClient tried a claim again after the api claimed the run: the run has no turn and no session. The
  // stale check interrupts it, and its wakeup starts a new turn.
  it("starts a new turn with the ops prompt when the resumed run has no Agent SDK session", async () => {
    const s = await setup([
      async function* ({ call, prompt, options }) {
        expect(prompt).toBe(opsPrompt("up"));
        expect(options.resume).toBeUndefined();
        yield init("sdk-new");
        expect((await call(OP_EXECUTE)).error).toBe(false);
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "The stack is up." });
        yield result();
      },
    ]);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "interrupted", sdkSessionId: null }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { status: "running", error: null, wakeupId: "wk2", wakeupIds: ["wk2"], runner: SUPERVISOR_ID });
    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { sdkSessionId: "sdk-new" });
    expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ error: "No Agent SDK session to resume." }));
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done" }));
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk2");
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["make up"]);
  });

  it("refuses op_execute in the new turn of a run with no session when a turn before posted the note", async () => {
    const s = await setup([
      async function* ({ call, prompt }) {
        expect(prompt).toBe(opsPrompt("up"));
        const res = await call(OP_EXECUTE);
        expect(res).toMatchObject({ error: true, text: expect.stringContaining("Nothing ran.") });
        await call(OP_FINISH, { status: "failed", summary: "make up ran in an earlier turn." });
        yield result();
      },
    ]);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "interrupted", sdkSessionId: null }));
    s.fake.watches.messages.mockResolvedValue([{ id: "m1", watchId: "wops", chatId: null, author: "agent", runId: "ops1", text: "The supervisor runs `make up`.", subagent: null, note: false, createdAt: "2026-10-28T10:00:00.000Z", withdrawnAt: null }]);
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual([]);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: "make up ran in an earlier turn." }));
  });

  // A turn that only asks.
  const askOnly: Turn = async function* ({ call }) {
    yield init("sdk-ops");
    await call(ASK_QUESTION, goOnQuestion);
    yield result();
  };

  it("logs a failed change to waiting after the question, and leaves the run to the stale check", async () => {
    const s = await setup([askOnly]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun());
    s.fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as Partial<Run>).status === "waiting") throw new Error("the api is down");
      return run({ id });
    });
    await tickAndWait(s.supervisor);
    expect(s.fake.questions.create).toHaveBeenCalledTimes(1);
    expect(s.log).toHaveBeenCalledWith("wait run ops1: Error: the api is down");
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
  });

  // The change to waiting after the question fails, as after a crash of the supervisor. The stale check
  // interrupts the run. A restart turn does not know of the question and asks again, so the restart sets the
  // run waiting with no turn, and the answer resumes it.
  it("sets an interrupted ops run with an open question waiting, with no restart turn", async () => {
    let at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([askOnly], { now: () => at });
    // The run, the wakeups and the open questions, as the api keeps them.
    let current = opsRun({ claimedAt: new Date(at).toISOString(), lastHeartbeatAt: new Date(at).toISOString() });
    const pending: Wakeup[] = [];
    const open: Question[] = [];
    let down = true;
    s.fake.runs.claim.mockResolvedValueOnce(current);
    s.fake.runs.get.mockImplementation(async () => current);
    s.fake.runs.list.mockImplementation(async (params) => (params?.status === current.status ? [current] : []));
    s.fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const change = input as Partial<Run>;
      if (change.status === "waiting" && down) throw new Error("the api is down");
      if (change.status === "waiting" && current.status === "waiting") return current;
      if (change.status === "waiting" && current.status !== "running") {
        throw new ApiRequestError(409, { error: RUN_IS_NOT_RUNNING });
      }
      return (current = { ...current, ...change });
    });
    s.fake.runs.interrupt.mockImplementation(async (id: string, reason: string) => {
      pending.push(wakeup({ id: "wr", runId: id, reason: "runner-restarted", refId: id }));
      return (current = { ...current, status: "interrupted", error: reason });
    });
    s.fake.questions.create.mockImplementation(async () => {
      const q = question({ id: "q1", runId: "ops1", issue: null, status: "open", answer: null });
      open.push(q);
      return q;
    });
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [...open] : []));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);

    await tickAndWait(s.supervisor);
    expect(current.status).toBe("running");
    expect(s.log).toHaveBeenCalledWith("wait run ops1: Error: the api is down");

    down = false;
    at += 91_000;
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_NO_HEARTBEAT);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.questions.create).toHaveBeenCalledTimes(1);
    expect(current.status).toBe("waiting");
    // The change to waiting carries the ID of the supervisor, as the change to running before it does.
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", { status: "waiting", runner: SUPERVISOR_ID });
    expect(pending).toEqual([]);
  });

  // The change to waiting after the question fails, so the run stays running with no beats. The user answers,
  // and the stale check interrupts the run. The restart turn goes first, so it gets the answer: a restart turn
  // without it does not know of the answer and asks again.
  it("gives the pending answer to the restart turn of an ops run whose change to waiting failed", async () => {
    let at = Date.parse("2026-10-28T10:00:00.000Z");
    const prompts: string[] = [];
    const after: Turn = async function* ({ prompt }) {
      prompts.push(prompt);
      yield init("sdk-ops");
      yield result();
    };
    const s = await setup([askOnly, after], { now: () => at });
    let current = opsRun({ claimedAt: new Date(at).toISOString(), lastHeartbeatAt: new Date(at).toISOString() });
    const pending: Wakeup[] = [];
    let down = true;
    s.fake.runs.claim.mockResolvedValueOnce(current);
    s.fake.runs.get.mockImplementation(async () => current);
    s.fake.runs.list.mockImplementation(async (params) => (params?.status === current.status ? [current] : []));
    s.fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const change = input as Partial<Run>;
      if (change.status === "waiting" && down) throw new Error("the api is down");
      return (current = { ...current, ...change });
    });
    s.fake.runs.interrupt.mockImplementation(async (id: string, reason: string) => {
      pending.push(wakeup({ id: "wr", runId: id, reason: "runner-restarted", refId: id }));
      return (current = { ...current, status: "interrupted", error: reason });
    });
    s.fake.questions.list.mockResolvedValue([]);
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);

    await tickAndWait(s.supervisor);
    expect(current.status).toBe("running");

    // The user answers. The next tick interrupts the run and resumes it.
    down = false;
    pending.push(wakeup({ id: "wk1", runId: "ops1", refId: "q1" }));
    at += 91_000;
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_NO_HEARTBEAT);
    expect(s.calls).toHaveLength(2);
    expect(prompts[0]!.startsWith(OPS_RESTART_PROMPT)).toBe(true);
    expect(prompts[0]).toContain("Your question has an answer.");
    expect(prompts[0]).toContain(`Chosen option: ${GO_ON} (Go on)`);
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wr");
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk1");
    expect(pending).toEqual([]);

    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(2);
  });

  // The ack of one wakeup of a turn fails and the ack of the other succeeds. The prompt has both, so the turn goes
  // on, and a later tick acks the failed one with no second turn.
  it("runs the restart turn with the answer when the ack of the restart wakeup fails, and acks it later with no turn", async () => {
    let at = Date.parse("2026-10-28T10:00:00.000Z");
    const prompts: string[] = [];
    const after: Turn = async function* ({ prompt }) {
      prompts.push(prompt);
      yield init("sdk-ops");
      yield result();
    };
    const s = await setup([askOnly, after], { now: () => at });
    let current = opsRun({ claimedAt: new Date(at).toISOString(), lastHeartbeatAt: new Date(at).toISOString() });
    const pending: Wakeup[] = [];
    let down = true;
    let ackDown = true;
    s.fake.runs.claim.mockResolvedValueOnce(current);
    s.fake.runs.get.mockImplementation(async () => current);
    s.fake.runs.list.mockImplementation(async (params) => (params?.status === current.status ? [current] : []));
    s.fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const change = input as Partial<Run>;
      if (change.status === "waiting" && down) throw new Error("the api is down");
      return (current = { ...current, ...change });
    });
    s.fake.runs.interrupt.mockImplementation(async (id: string, reason: string) => {
      pending.push(wakeup({ id: "wr", runId: id, reason: "runner-restarted", refId: id }));
      return (current = { ...current, status: "interrupted", error: reason });
    });
    s.fake.questions.list.mockResolvedValue([]);
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => {
      if (id === "wr" && ackDown) throw new Error("the ack is lost");
      return pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!;
    });

    await tickAndWait(s.supervisor);
    down = false;
    pending.push(wakeup({ id: "wk1", runId: "ops1", refId: "q1" }));
    at += 91_000;
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(2);
    expect(prompts[0]!.startsWith(OPS_RESTART_PROMPT)).toBe(true);
    expect(prompts[0]).toContain(`Chosen option: ${GO_ON} (Go on)`);
    // The change to running of the restart turn carries the answer in its batch, after the restart wakeup.
    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { status: "running", error: null, wakeupId: "wr", wakeupIds: ["wr", "wk1"], runner: SUPERVISOR_ID });
    expect(s.log).toHaveBeenCalledWith("ack runner-restarted ops1: Error: the ack is lost. A later tick acks it.");
    expect(pending.map((w) => w.id)).toEqual(["wr"]);

    ackDown = false;
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(2);
    expect(pending).toEqual([]);
  });

  // A second runner-restarted wakeup of a run that waits again. Its ack does not take the answer of the run.
  it("keeps a pending answer pending when it acks a runner-restarted wakeup of a run that is not interrupted", async () => {
    const prompts: string[] = [];
    const s = await setup([
      async function* ({ prompt }) {
        prompts.push(prompt);
        yield init("sdk-ops");
        yield result();
      },
    ]);
    const pending = [
      wakeup({ id: "wr", runId: "ops1", reason: "runner-restarted", refId: "ops1" }),
      wakeup({ id: "wk1", runId: "ops1", refId: "q1" }),
    ];
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "waiting", sdkSessionId: "sdk-ops" }));
    s.fake.questions.list.mockResolvedValue([]);
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);

    await tickAndWait(s.supervisor);
    expect(s.calls).toEqual([]);
    expect(pending.map((w) => w.id)).toEqual(["wk1"]);

    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(prompts[0]).toContain(`Chosen option: ${GO_ON} (Go on)`);
    expect(pending).toEqual([]);
  });

  // The run has another open question, so the restart sets it waiting with no turn. The answer of the first
  // question stays pending, and the answer turn of the last question gets both answers.
  it("keeps a pending answer pending in the restart of an ops run with another open question", async () => {
    const s = await setup([
      async function* () {
        yield init("sdk-ops");
        yield result();
      },
    ]);
    let current = opsRun({ status: "interrupted", sdkSessionId: "sdk-ops" });
    const open = [question({ id: "q2", runId: "ops1", issue: null, status: "open", answer: null })];
    const pending = [
      wakeup({ id: "wr", runId: "ops1", reason: "runner-restarted", refId: "ops1" }),
      wakeup({ id: "wk1", runId: "ops1", refId: "q1" }),
    ];
    s.fake.runs.get.mockImplementation(async () => current);
    s.fake.runs.update.mockImplementation(async (_id: string, input: unknown) => (current = { ...current, ...(input as Partial<Run>) }));
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [...open] : []));
    s.fake.questions.get.mockImplementation(async (id: string) => ({ ...answeredWith(GO_ON), id }));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);

    await tickAndWait(s.supervisor);
    expect(s.calls).toEqual([]);
    expect(current.status).toBe("waiting");
    expect(pending.map((w) => w.id)).toEqual(["wk1"]);
    // The change to running of the restart that only waits carries the restart wakeup.
    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { status: "running", error: null, wakeupId: "wr", wakeupIds: ["wr"], runner: SUPERVISOR_ID });

    // The user answers the open question.
    open.length = 0;
    pending.push(wakeup({ id: "wk2", runId: "ops1", refId: "q2" }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.questions.get).toHaveBeenCalledWith("q1");
    expect(s.fake.questions.get).toHaveBeenCalledWith("q2");
    // The answer turn carries the first wakeup of its batch.
    expect(s.fake.runs.update).toHaveBeenCalledWith("ops1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1", "wk2"], runner: SUPERVISOR_ID });
    expect(pending).toEqual([]);
  });

  // The api applies the change to running, and its response is lost. patientClient sends it again, and the api
  // gives the run as it is for the same wakeup and runner.
  it("starts one turn when the response to the change to running is lost and the retry gets the run", async () => {
    const s = await setup(
      [
        async function* () {
          yield init("sdk-ops");
          yield result();
        },
      ],
      { wrap: (c) => patientClient(c, { retryMs: 1, log: () => {} }) },
    );
    let current = opsRun({ status: "waiting", sdkSessionId: "sdk-ops" });
    let turnOf: { wakeupId: unknown; runner: unknown } | null = null;
    let lost = true;
    const pending = [wakeup({ id: "wk1", runId: "ops1", refId: "q1" })];
    s.fake.runs.get.mockImplementation(async () => current);
    s.fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const change = input as Partial<Run> & { wakeupId?: string; runner?: string };
      if (change.status === "running") {
        if (current.status === "running") {
          if (change.wakeupId !== undefined && turnOf?.wakeupId === change.wakeupId && turnOf?.runner === change.runner)
            return current;
          throw new ApiRequestError(409, { error: "the run is running" });
        }
        current = { ...current, status: "running", error: null };
        turnOf = { wakeupId: change.wakeupId, runner: change.runner };
        if (lost) {
          lost = false;
          throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
        }
        return current;
      }
      return (current = { ...current, ...change });
    });
    s.fake.questions.list.mockResolvedValue([]);
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);

    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update.mock.calls.filter(([, u]) => (u as Partial<Run>).status === "running")).toEqual([
      ["ops1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: SUPERVISOR_ID }],
      ["ops1", { status: "running", error: null, wakeupId: "wk1", wakeupIds: ["wk1"], runner: SUPERVISOR_ID }],
    ]);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wk1");
    expect(pending).toEqual([]);
  });

  // Another process ended the turn of the wakeup after this supervisor read it.
  it("starts no turn and acks nothing when the change to running gets 409 WAKEUP_NOT_PENDING", async () => {
    const s = await setup([]);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockResolvedValue([]);
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "waiting", sdkSessionId: "sdk-ops" }));
    s.fake.runs.update.mockRejectedValueOnce(new ApiRequestError(409, { error: WAKEUP_NOT_PENDING }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toEqual([]);
    expect(s.fake.wakeups.ack).not.toHaveBeenCalled();
    expect(s.log).toHaveBeenCalledWith(`question-answered q1: ${WAKEUP_NOT_PENDING}. Run ops1 does not resume for it.`);
  });

  it("gives a chat message back, and acks a runner-restarted wakeup of a run that is not interrupted", async () => {
    const s = await setup([]);
    s.fake.wakeups.pending.mockResolvedValue([
      wakeup({ id: "c1", runId: "ops1", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "r1", runId: "ops1", reason: "runner-restarted", refId: "ops1" }),
    ]);
    s.fake.runs.get.mockResolvedValue(opsRun({ status: "done" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("c1", { delivered: false });
    expect(s.fake.wakeups.ack).toHaveBeenCalledWith("r1");
    expect(s.calls).toEqual([]);
  });

  it("reports PUT /supervisor with its pid when it starts and each minute", async () => {
    vi.useFakeTimers();
    try {
      const s = await setup([]);
      const stop = new AbortController();
      const serving = s.supervisor.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.supervisor.report).toHaveBeenCalledWith({ pid: 4242 }, { team: "WT" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.fake.supervisor.report).toHaveBeenCalledTimes(2);
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      await serving;
    } finally {
      vi.useRealTimers();
    }
  });

  // A stop during a report or a tick: the sleep after it sees the aborted signal and does not wait (WT-731).
  it("stops at once when the signal aborts while the report is in progress", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const s = await setup([]);
      const reporting = deferred();
      s.fake.supervisor.report.mockImplementationOnce(async (input) => {
        await reporting.promise;
        return { ...input, reportedAt: "2026-10-28T10:00:00.000Z" };
      });
      const stop = new AbortController();
      let done = false;
      const serving = s.supervisor.serve(stop.signal).then(() => (done = true));
      await settled();
      expect(s.fake.supervisor.report).toHaveBeenCalledTimes(1);
      stop.abort();
      reporting.resolve();
      await settled();
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      await serving;
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at once when the signal aborts while a tick is in progress", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const s = await setup([]);
      const claiming = deferred();
      s.fake.runs.claim.mockImplementationOnce(async () => {
        await claiming.promise;
        return null;
      });
      const stop = new AbortController();
      let done = false;
      const serving = s.supervisor.serve(stop.signal).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      await settled();
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
      stop.abort();
      claiming.resolve();
      await settled();
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      await serving;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the contract version before an ops claim", () => {
    const lines = (log: ReturnType<typeof vi.fn>, text: string) => log.mock.calls.map(([l]) => l as string).filter((l) => l.includes(text));
    const unread = "the supervisor cannot read the contract version of the api";

    it("logs the restart line once over two ticks when the api has another contract, and claims at each tick", async () => {
      const s = await setup([]);
      s.fake.health.mockResolvedValue({ ok: true, contract: "other" });
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(s.log.mock.calls.filter(([l]) => l === SUPERVISOR_CONTRACT)).toHaveLength(1);
      expect(SUPERVISOR_CONTRACT).toBe(
        "supervisor: the contract of this supervisor is not the contract of the api. Restart the supervisor: make supervisor",
      );
    });

    it("logs no line and claims when the api has the contract of this supervisor", async () => {
      const s = await setup([]);
      await tickAndWait(s.supervisor);
      expect(s.fake.health).toHaveBeenCalledWith({ timeoutMs: 5_000 });
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
      expect(lines(s.log, "contract")).toEqual([]);
    });

    it("logs the restart line again when the versions are the same and then not the same again", async () => {
      const s = await setup([]);
      s.fake.health
        .mockResolvedValueOnce({ ok: true, contract: "other" })
        .mockResolvedValueOnce({ ok: true, contract: CONTRACT_VERSION })
        .mockResolvedValueOnce({ ok: true, contract: "other" });
      for (let i = 0; i < 3; i++) await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(3);
      expect(s.log.mock.calls.filter(([l]) => l === SUPERVISOR_CONTRACT)).toHaveLength(2);
    });

    it("claims when GET /health fails, and logs the failed read once over two ticks", async () => {
      const s = await setup([]);
      s.fake.health.mockRejectedValue(new TypeError("fetch failed"));
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(lines(s.log, unread)).toEqual([
        "supervisor: the supervisor cannot read the contract version of the api, so it claims without the check: TypeError: fetch failed",
      ]);
    });

    it("logs no restart line when GET /health fails, and logs it at a later read of another contract", async () => {
      const s = await setup([]);
      s.fake.health.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce({ ok: true, contract: "other" });
      await tickAndWait(s.supervisor);
      expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_CONTRACT);
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(s.log.mock.calls.filter(([l]) => l === SUPERVISOR_CONTRACT)).toHaveLength(1);
    });

    it("logs no restart line and claims when GET /health has no contract", async () => {
      const s = await setup([]);
      s.fake.health.mockResolvedValue({ ok: true });
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
      expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_CONTRACT);
    });

    it("claims no run when the supervisor stops while it reads the version", async () => {
      const s = await setup([]);
      let answer!: (h: { ok: true; contract: string }) => void;
      s.fake.health.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const tick = s.supervisor.tick();
      await vi.waitFor(() => expect(s.fake.health).toHaveBeenCalled());
      await s.supervisor.stop();
      answer({ ok: true, contract: CONTRACT_VERSION });
      await tick;
      expect(s.fake.runs.claim).not.toHaveBeenCalled();
    });

    it("starts no run when the supervisor stops while it reads the wakeups", async () => {
      const s = await setup([]);
      let answer!: (w: Wakeup[]) => void;
      s.fake.wakeups.pending.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const tick = s.supervisor.tick();
      await vi.waitFor(() => expect(s.fake.wakeups.pending).toHaveBeenCalled());
      await s.supervisor.stop();
      answer([wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
      await tick;
      await s.supervisor.idle();
      expect(s.fake.runs.get).not.toHaveBeenCalled();
      expect(s.fake.health).not.toHaveBeenCalled();
      expect(s.fake.runs.claim).not.toHaveBeenCalled();
    });

    it("reads the version through probe, not through the client with retries", async () => {
      const probe = fakeClient();
      probe.fake.health.mockResolvedValue({ ok: true, contract: "other" });
      const s = await setup([], { probe: probe.client });
      await tickAndWait(s.supervisor);
      expect(probe.fake.health).toHaveBeenCalledWith({ timeoutMs: 5_000 });
      expect(s.fake.health).not.toHaveBeenCalled();
      expect(s.log).toHaveBeenCalledWith(SUPERVISOR_CONTRACT);
    });
  });
});

// After the end of a run whose steps changed the code that the supervisor loads, the supervisor stops and cli.ts exits
// with SUPERVISOR_RESTART_EXIT. The loop of the Makefile starts it again on the new code.
describe("the restart of the supervisor after a run that changed it", () => {
  const pullTurn = (status: "done" | "failed", summary: string): Turn =>
    async function* ({ call }) {
      await call(OP_EXECUTE);
      await call(OP_FINISH, { status, summary });
      yield result();
    };

  // Each row: the pull, its files, the end of the run, and whether the supervisor restarts. A supervisor that restarts
  // claims no other run first. Out of the loop, an exit with SUPERVISOR_RESTART_EXIT starts no new supervisor.
  it.each<[string, Turn, Parameters<typeof setup>[1], Record<string, unknown>, boolean]>([
    [
      "restarts after a done pull that changed the supervisor, and claims no other run first",
      pullTurn("done", "Pulled."),
      { exec: { files: ["packages/runner/src/supervisor.ts"] } },
      { status: "done", summary: expect.stringContaining("The supervisor starts again on the new code after this run.") },
      true,
    ],
    ["restarts after a failed pull that changed the supervisor, when its make install succeeded", pullTurn("failed", "The agent stopped."), { exec: { files: ["packages/contract/src/client.ts"] } }, { status: "failed" }, true],
    [
      "does not restart out of the loop, says to run make supervisor, and claims the next run",
      pullTurn("done", "Pulled."),
      { exec: { files: ["packages/runner/src/supervisor.ts"] }, inLoop: false },
      { status: "done", summary: expect.stringContaining(`The pull changed the supervisor. ${NOT_IN_LOOP}`) },
      false,
    ],
    [
      "does not restart after a run whose steps changed no file that the supervisor loads",
      pullTurn("done", "Pulled."),
      { exec: { files: ["packages/api/src/app.ts", "packages/runner/test/runs.test.ts"] } },
      { status: "done", opsFollowUp: "runner" },
      false,
    ],
  ])("%s", async (_name, turn, over, end, restarts) => {
    const s = await setup([turn], over);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining(end));
    expect(s.supervisor.restarting()).toBe(restarts);
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(restarts ? 1 : 2);
    if (restarts) expect(s.fake.wakeups.pending).toHaveBeenCalledTimes(1);
  });

  // A new start on the new code with the old node_modules can fail to import: the loop then ends with no supervisor.
  it("does not restart after a pull whose make install fails, and restarts after the next pull whose make install succeeds, with no change", async () => {
    const s = await setup([pullTurn("failed", "make install failed."), pullTurn("done", "Pulled again.")], {
      exec: { files: ["packages/runner/src/x.ts", "pnpm-lock.yaml"] },
    });
    const real = s.exec.exec.getMockImplementation()!;
    let installs = 0;
    s.exec.exec.mockImplementation(async (file, args, o) => {
      if ([file, ...args].join(" ") === "make install" && ++installs === 1) return { exitCode: 1, output: "ERR\n" };
      return real(file, args, o);
    });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: expect.stringContaining(NOT_INSTALLED) }));
    expect(s.supervisor.restarting()).toBe(false);
    // The second pull is a no-op: the checkout is at origin/main.
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ id: "ops2", watchId: "wops2", opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(installs).toBe(2);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops2",
      expect.objectContaining({ status: "done", summary: expect.stringContaining(`An earlier pull or release changed the supervisor, and the make install of this run succeeded. ${SUPERVISOR_RESTART}`) }),
    );
    expect(s.supervisor.restarting()).toBe(true);
  });

  // The steps change the supervisor after the query threw: the end of the run waits for them (WT-800).
  for (const action of ["release", "pull"] as const) {
    it(`restarts after a turn whose query throws while op_execute runs, when the steps change the supervisor: ${action}`, async () => {
      const PREV = "c".repeat(40);
      const s = await setup(
        [
          async function* ({ call }) {
            void call(OP_EXECUTE);
            await vi.waitFor(() => expect(finish).toBeDefined());
            throw new Error("the SDK broke");
          },
        ],
        { exec: action === "release" ? { diffs: { [`${PREV}..${"b".repeat(40)}`]: ["packages/runner/src/supervisor.ts"] } } : { files: ["packages/runner/src/supervisor.ts"] } },
      );
      const real = s.exec.exec.getMockImplementation()!;
      let finish!: (r: { exitCode: number; output: string }) => void;
      s.exec.exec.mockImplementation(async (file, args, o) => {
        if ([file, ...args].join(" ") !== "make install") return real(file, args, o);
        return new Promise((resolve) => (finish = resolve));
      });
      if (action === "release") s.fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: action }));
      await s.supervisor.tick();
      await vi.waitFor(() => expect(finish).toBeDefined());
      await settled();
      expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "failed" }));
      finish({ exitCode: 0, output: "" });
      await s.supervisor.idle();
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed", summary: expect.stringContaining(SUPERVISOR_RESTART) }));
      expect(s.supervisor.restarting()).toBe(true);
    });
  }

  it("restarts after a release that ends failed with no op_finish, after its report", async () => {
    const PREV = "c".repeat(40);
    const s = await setup(
      [
        async function* ({ call }) {
          await call(OP_EXECUTE);
          yield result({ subtype: "error_max_turns" });
        },
      ],
      { exec: { diffs: { [`${PREV}..${"b".repeat(40)}`]: ["pnpm-lock.yaml"] } } },
    );
    s.fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "failed", failedStep: "op_finish" }), { timeoutMs: POST_TIMEOUT_MS });
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
    // The line of the failed release comes first, for the Ops page.
    const { summary } = s.fake.runs.update.mock.calls.at(-1)![1] as { summary: string };
    expect(summary).toMatch(new RegExp(`^Failed at op_finish: the ops agent ended the turn with no op_finish\\. Next: start a new release\\.\n\nerror_max_turns\\. ${NO_FINISH}`));
    expect(s.supervisor.restarting()).toBe(true);
  });

  it("does not restart after a run with no op_execute", async () => {
    const s = await setup([
      async function* ({ call }) {
        await call(OP_FINISH, { status: "failed", summary: "Not now." });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "failed" }));
    expect(s.supervisor.restarting()).toBe(false);
  });

  it("does not restart while the run waits for an answer, and restarts when the answer turn ends the run", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          yield init("sdk-ops");
          await call(OP_EXECUTE);
          await call(ASK_QUESTION, goOnQuestion);
          yield result();
        },
        async function* ({ call }) {
          await call(OP_FINISH, { status: "failed", summary: "Stopped on the answer." });
          yield result();
        },
      ],
      { exec: { files: ["packages/runner/src/ops.ts"] } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "waiting" }));
    expect(s.supervisor.restarting()).toBe(false);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(STOP)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(STOP));
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "waiting", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops1",
      expect.objectContaining({ status: "failed", summary: expect.stringContaining("The steps of this run changed the supervisor. The supervisor starts again on the new code after this run.") }),
    );
    expect(s.supervisor.restarting()).toBe(true);
  });

  it("says that the supervisor keeps its old code in the answer turn that ends the run, when the make install of the first turn failed", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          yield init("sdk-ops");
          await call(OP_EXECUTE);
          await call(ASK_QUESTION, goOnQuestion);
          yield result();
        },
        async function* ({ call }) {
          await call(OP_FINISH, { status: "failed", summary: "Stopped on the answer." });
          yield result();
        },
      ],
      { exec: { files: ["packages/runner/src/ops.ts"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "waiting" }));
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(STOP)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(STOP));
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "waiting", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops1",
      expect.objectContaining({ status: "failed", summary: expect.stringContaining(`The steps of this run changed the supervisor. ${NOT_INSTALLED}`) }),
    );
    expect(s.supervisor.restarting()).toBe(false);
  });

  // Two runs at a time: ops1 waits for an answer, and ops2 runs. ops1 asks after op_execute.
  const executeAndAsk: Turn = async function* ({ call }) {
    yield init("sdk-ops");
    await call(OP_EXECUTE);
    await call(ASK_QUESTION, goOnQuestion);
    yield result();
  };
  const finishOnAnswer: Turn = async function* ({ call }) {
    await call(OP_FINISH, { status: "failed", summary: "Stopped on the answer." });
    yield result();
  };

  // The pulls fast-forward each time, with a file that the supervisor loads. The make install calls with a number in
  // fails fail: 1 is the call of ops1, 2 the call of ops2.
  async function twoRuns(turns: Turn[], fails: number[], inLoop: boolean) {
    const s = await setup(turns, { exec: { files: ["packages/runner/src/ops.ts"] }, inLoop });
    const real = s.exec.exec.getMockImplementation()!;
    let installs = 0;
    s.exec.exec.mockImplementation(async (file, args, o) => {
      if ([file, ...args].join(" ") === "make install" && fails.includes(++installs)) return { exitCode: 1, output: "ERR\n" };
      return real(file, args, o);
    });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "waiting" }));
    // The pull of ops2 fast-forwards too, with the same files.
    Object.assign(s.exec.state, { head: "a".repeat(40), behind: 2 });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ id: "ops2", watchId: "wops2", opsAction: "pull" }));
    await tickAndWait(s.supervisor);
    const answer = async () => {
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
      s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(STOP)]));
      s.fake.questions.get.mockResolvedValue(answeredWith(STOP));
      s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "waiting", sdkSessionId: "sdk-ops" }));
      await tickAndWait(s.supervisor);
    };
    return { ...s, answer };
  }

  // The make install of ops2 installed the change of ops1 too, but out of the loop nothing loads it (WT-800).
  it("says to run make supervisor in the answer turn of a run whose make install failed, after the make install of another run succeeded, out of the loop", async () => {
    const s = await twoRuns([executeAndAsk, pullTurn("done", "Pulled."), finishOnAnswer], [1], false);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops2", expect.objectContaining({ status: "done", summary: expect.stringContaining(`The pull changed the supervisor. ${NOT_IN_LOOP}`) }));
    await s.answer();
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops1",
      expect.objectContaining({ status: "failed", summary: expect.stringContaining(`The steps of this run changed the supervisor. ${NOT_IN_LOOP}`) }),
    );
    expect(s.supervisor.restarting()).toBe(false);
  });

  it("restarts after the answer turn of a run whose make install failed, after the make install of a run that waits succeeded, in the loop", async () => {
    const s = await twoRuns([executeAndAsk, executeAndAsk, finishOnAnswer], [1], true);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops2", expect.objectContaining({ status: "waiting" }));
    expect(s.supervisor.restarting()).toBe(false);
    await s.answer();
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops1",
      expect.objectContaining({ status: "failed", summary: expect.stringContaining(`The steps of this run changed the supervisor. ${SUPERVISOR_RESTART}`) }),
    );
    expect(s.supervisor.restarting()).toBe(true);
  });

  // The make install of ops2 failed after the make install of ops1 succeeded: a new start can fail on the
  // dependencies of ops2 (WT-800).
  it("does not restart after the answer turn of a run whose make install succeeded, when the make install of another run failed after it", async () => {
    const s = await twoRuns([executeAndAsk, pullTurn("failed", "make install failed."), finishOnAnswer], [2], true);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops2", expect.objectContaining({ status: "failed", summary: expect.stringContaining(NOT_INSTALLED) }));
    expect(s.supervisor.restarting()).toBe(false);
    await s.answer();
    expect(s.fake.runs.update).toHaveBeenLastCalledWith(
      "ops1",
      expect.objectContaining({ status: "failed", summary: expect.stringContaining(`The steps of this run changed the supervisor, and the make install of a later run did not succeed. ${NOT_INSTALLED}`) }),
    );
    expect(s.fake.runs.update).not.toHaveBeenLastCalledWith("ops1", expect.objectContaining({ summary: expect.stringContaining(SUPERVISOR_RESTART) }));
    expect(s.supervisor.restarting()).toBe(false);
  });

  it("serve returns after the run, with no stop signal", async () => {
    const s = await setup([pullTurn("done", "Pulled.")], { exec: { files: ["packages/runner/src/ops.ts"] } });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await s.supervisor.serve(new AbortController().signal);
    expect(s.supervisor.restarting()).toBe(true);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
    expect(s.log).toHaveBeenCalledWith("ops run ops1: the run changed the supervisor. The supervisor stops and starts again on the new code.");
  });

  it("does not restart on a stop: the stop interrupts the run", async () => {
    const started = deferred();
    const s = await setup(
      [
        async function* ({ call, options }) {
          await call(OP_EXECUTE);
          started.resolve();
          await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
          yield result();
        },
      ],
      { exec: { files: ["packages/runner/src/ops.ts"] } },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "pull" }));
    await s.supervisor.tick();
    await started.promise;
    await s.supervisor.stop();
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
    expect(s.supervisor.restarting()).toBe(false);
  });
});

describe("superviseFromEnv", () => {
  // A supervisor whose serve resolves at once, as after the end of a run that changed it, and gives "restart" for the
  // inLoop of its deps: in the loop, that run makes it restart.
  const start = async (env: NodeJS.ProcessEnv) => {
    const create = vi.fn((deps: { inLoop?: boolean }) => ({
      serve: async () => (deps.inLoop === true ? ("restart" as const) : ("stopped" as const)),
      stop: vi.fn(async () => {}),
    }));
    const exit = vi.fn();
    const signals = new EventEmitter();
    const shutdown = new AbortController();
    const { client } = fakeClient();
    await superviseFromEnv({ client, query: vi.fn() as unknown as QueryFn, ops: createOps({ exec: vi.fn(), cwd: "/x" }), cwd: "/x", team: "WT" }, shutdown, {
      env,
      signals,
      create,
      exit,
      log: vi.fn(),
    });
    return { create, exit, signals, shutdown };
  };

  it("gives inLoop true with SUPERVISOR_LOOP=1, and exits with 75 after a restart", async () => {
    const { create, exit } = await start({ SUPERVISOR_LOOP: "1" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ inLoop: true, cwd: "/x" }));
    expect(exit.mock.calls).toEqual([[75]]);
  });

  it("gives inLoop false without SUPERVISOR_LOOP=1, and exits with 0", async () => {
    for (const env of [{}, { SUPERVISOR_LOOP: "0" }]) {
      const { create, exit } = await start(env);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ inLoop: false }));
      expect(exit.mock.calls).toEqual([[0]]);
    }
  });

  it("stops the supervisor on SIGTERM, then aborts shutdown", async () => {
    const { create, signals, shutdown } = await start({ SUPERVISOR_LOOP: "1" });
    signals.emit("SIGTERM");
    const supervisor = create.mock.results[0]!.value;
    expect(supervisor.stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(shutdown.signal.aborted).toBe(true));
  });
});

describe("waitOpsIdle", () => {
  it("waits while an ops run is running and through an api error, then resolves", async () => {
    const { fake, client } = fakeClient();
    fake.runs.listReadable
      .mockResolvedValueOnce({ runs: [run({ id: "ops1", kind: "ops", status: "running" })], unreadable: [] })
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce({ runs: [run({ id: "dev1", kind: "dev", status: "running" })], unreadable: [] });
    const log = vi.fn();
    await waitOpsIdle({ client, pollMs: 1, log });
    expect(fake.runs.listReadable).toHaveBeenCalledTimes(3);
    expect(fake.runs.listReadable).toHaveBeenCalledWith({ status: "running" });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      "wait-ops-idle: the ops run ops1 is running. A new read each 0.001 s.",
      "wait-ops-idle: no list of the running runs (Error: fetch failed). A new read each 0.001 s.",
    ]);
  });

  it("counts a running run that the contract cannot read with the raw kind ops, and no unreadable run of another kind", async () => {
    const { fake, client } = fakeClient();
    serveRuns(fake, [{ id: "x1", kind: "nope", status: "running" }]);
    const other = await client.runs.listReadable({ status: "running" });
    serveRuns(fake, [{ id: "ops9", kind: "ops", status: "running" }]);
    const ops = await client.runs.listReadable({ status: "running" });
    expect([other.unreadable.length, ops.unreadable.length]).toEqual([1, 1]);
    fake.runs.listReadable.mockReset().mockResolvedValueOnce(ops).mockResolvedValueOnce(other);
    const log = vi.fn();
    await waitOpsIdle({ client, pollMs: 1, log });
    expect(fake.runs.listReadable).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith("wait-ops-idle: the ops run ops9 is running. A new read each 0.001 s.");
  });
});

// The supervisor of a team other than WT (ADR 0033, Ops). The api filters by the team: the tests check that each
// call sends it.
describe("the supervisor of a team", () => {
  it("reports, claims and reads the wakeups only for its team", async () => {
    vi.useFakeTimers();
    try {
      const s = await setup([], { team: "NS" });
      const stop = new AbortController();
      const serving = s.supervisor.serve(stop.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(s.fake.supervisor.report).toHaveBeenCalledWith({ pid: 4242 }, { team: "NS" });
      expect(s.fake.runs.list).toHaveBeenCalledWith({ status: "running", team: "NS" });
      expect(s.fake.wakeups.pending).toHaveBeenCalledWith({ kind: "ops", team: "NS" });
      expect(s.fake.runs.claim).toHaveBeenCalledWith({ kind: "ops", runner: SUPERVISOR_ID, team: "NS" });
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      await serving;
    } finally {
      vi.useRealTimers();
    }
  });

  it("interrupts a stale ops run of the list of its team", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([], { now: () => at, team: "NS" });
    s.fake.runs.list.mockImplementation(async (params) =>
      params?.team === "NS" ? [opsRun({ id: "ops-ns", lastHeartbeatAt: new Date(at - 91_000).toISOString() })] : [opsRun({ lastHeartbeatAt: new Date(at - 91_000).toISOString() })],
    );
    await s.supervisor.tick();
    expect(s.fake.runs.interrupt.mock.calls).toEqual([["ops-ns", SUPERVISOR_NO_HEARTBEAT]]);
  });

  it("sends its team in the query of the stale check", async () => {
    const at = Date.parse("2026-10-28T10:00:00.000Z");
    const s = await setup([], { now: () => at, team: "NS" });
    const { lists } = serveRuns(s.fake, [opsRun({ id: "ops-ns", lastHeartbeatAt: new Date(at - 91_000).toISOString() })]);
    await s.supervisor.tick();
    expect(s.fake.runs.interrupt.mock.calls).toEqual([["ops-ns", SUPERVISOR_NO_HEARTBEAT]]);
    expect(lists.map((q) => q.toString())).toEqual(["status=running&team=NS"]);
  });

  it("resumes an ops run from a wakeup of its team, and reads the answers of its team", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          await call(OP_FINISH, { status: "failed", summary: "The runner did not start." });
          yield result();
        },
      ],
      { team: "NS" },
    );
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wr", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "runner", status: "interrupted", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.wakeups.pending.mock.calls.every(([p]) => p?.team === "NS")).toBe(true);
  });

  for (const action of ["pull", "up"] as const) {
    it(`fails a claimed ${action} run with NOT_WT_ACTION, and starts no turn`, async () => {
      const s = await setup([], { team: "NS" });
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: action }));
      await tickAndWait(s.supervisor);
      expect(s.calls).toHaveLength(0);
      expect(s.fake.runs.update.mock.calls).toEqual([
        ["ops1", { status: "failed", error: NOT_WT_ACTION, summary: NOT_WT_ACTION, runner: SUPERVISOR_ID }],
      ]);
      expect(s.fake.runs.heartbeat).not.toHaveBeenCalled();
      expect(s.log).toHaveBeenCalledWith(`ops run ops1: ${action} failed: ${NOT_WT_ACTION}`);
      expect(s.exec.lines()).toEqual([]);
    });
  }

  for (const action of ["pull", "up"] as const) {
    it(`fails a resumed ${action} run with NOT_WT_ACTION, and starts no turn`, async () => {
      const s = await setup([], { team: "NS" });
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wr", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
      s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: action, status: "interrupted", sdkSessionId: "sdk-ops" }));
      await tickAndWait(s.supervisor);
      expect(s.calls).toHaveLength(0);
      expect(s.fake.runs.update.mock.calls).toEqual([
        ["ops1", { status: "running", error: null, wakeupId: "wr", wakeupIds: ["wr"], runner: SUPERVISOR_ID }],
        ["ops1", { status: "failed", error: NOT_WT_ACTION, summary: NOT_WT_ACTION, runner: SUPERVISOR_ID }],
      ]);
      expect(s.fake.wakeups.ack).toHaveBeenCalledWith("wr");
      expect(s.log).toHaveBeenCalledWith(`ops run ops1: ${action} failed: ${NOT_WT_ACTION}`);
      expect(s.exec.lines()).toEqual([]);
    });
  }

  it("NOT_WT_ACTION names only pull and up (WT-1171)", () => {
    expect(NOT_WT_ACTION).toBe("Only the supervisor of WT runs pull and up.");
  });

  // A project runs release as a record only (WT-1171): a fetch in the repo of the runner, then the report.
  describe("a release of a project", () => {
    const ORIGIN_MAIN = "b".repeat(40);
    const fetchTurn: Turn = async function* ({ call }) {
      yield init("sdk-ops");
      expect((await call(OP_CHECK)).json.blockers).toEqual([]);
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, sha: ORIGIN_MAIN });
      await call(OP_FINISH, { status: "done", summary: "Released." });
      yield result();
    };

    it("runs only the fetch, reports the release done at origin/main, and does not stop the supervisor", async () => {
      const s = await setup([fetchTurn], { team: "NS", packageDigest: "d".repeat(64) });
      s.fake.releases.list.mockResolvedValue([releaseItem({ team: "NS" })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.calls[0]!.prompt).toBe(opsPrompt("release", "NS"));
      // No merge, no make, no compose, no scratch removal: the checkout and the runner do not change.
      expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["git fetch origin main", "git fetch origin main"]);
      expect(s.fake.releases.finish.mock.calls).toEqual([
        ["ops1", { status: "done", sha: ORIGIN_MAIN, failedStep: null, prs: [], commits: [], prsError: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ]);
      expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", expect.objectContaining({ status: "done", opsFollowUp: null, error: null }));
      expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
      expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
      // The supervisor goes on: the next tick claims.
      const claims = s.fake.runs.claim.mock.calls.length;
      await tickAndWait(s.supervisor);
      expect(s.fake.runs.claim.mock.calls.length).toBeGreaterThan(claims);
    });

    it("resumes an interrupted release after a restart with the prompt of a project release: no op_health and no op_resolve, and the fetch runs again", async () => {
      const s = await setup([
        async function* ({ call, prompt, options }) {
          expect(prompt).toBe(opsRestartPrompt("release", "NS"));
          for (const absent of ["op_health", "op_resolve", "does not run again"]) expect(prompt, absent).not.toContain(absent);
          expect(options.resume).toBe("sdk-ops");
          expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, sha: ORIGIN_MAIN });
          await call(OP_FINISH, { status: "done", summary: "Released." });
          yield result();
        },
      ], { team: "NS" });
      s.fake.releases.list.mockResolvedValue([releaseItem({ team: "NS" })]);
      s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk2", runId: "ops1", reason: "runner-restarted", refId: "ops1" })]);
      s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "release", status: "interrupted", sdkSessionId: "sdk-ops" }));
      await tickAndWait(s.supervisor);
      expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["git fetch origin main"]);
      expect(s.fake.releases.finish).toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "done", sha: ORIGIN_MAIN }), { timeoutMs: POST_TIMEOUT_MS });
    });

    it("a failed fetch ends the run failed with no report, and the first line names the fetch", async () => {
      const s = await setup(
        [
          async function* ({ call }) {
            expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 128, failedStep: "git fetch origin main", sha: null });
            await call(OP_FINISH, { status: "failed", summary: "The fetch failed." });
            yield result();
          },
        ],
        { team: "NS", exec: { fail: { "git fetch origin main": { exitCode: 128, output: "fatal: no remote\n" } } } },
      );
      s.fake.releases.list.mockResolvedValue([releaseItem({ team: "NS" })]);
      s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "release" }));
      await tickAndWait(s.supervisor);
      expect(s.fake.releases.finish).not.toHaveBeenCalled();
      const end = s.fake.runs.update.mock.calls.at(-1)![1] as { status: string; summary: string };
      expect(end.status).toBe("failed");
      expect(end.summary.split("\n")[0]).toMatch(/^Failed at git fetch origin main: /);
    });
  });

  // The run has an open question, so the restart alone does not get the answer of the other question. The run
  // fails, so no later turn reads that answer.
  it("acks each pending answer of a resumed pull run that it fails with NOT_WT_ACTION", async () => {
    const s = await setup([], { team: "NS" });
    const pending = [
      wakeup({ id: "wr", runId: "ops1", reason: "runner-restarted", refId: "ops1" }),
      wakeup({ id: "wk1", runId: "ops1", refId: "q1" }),
    ];
    s.fake.wakeups.pending.mockImplementation(async () => [...pending]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => pending.splice(pending.findIndex((w) => w.id === id), 1)[0]!);
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "interrupted", sdkSessionId: "sdk-ops" }));
    s.fake.questions.list.mockImplementation(async (params) =>
      params?.status === "open" ? [question({ id: "q2", runId: "ops1", issue: null, status: "open", answer: null })] : [],
    );
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(0);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", { status: "failed", error: NOT_WT_ACTION, summary: NOT_WT_ACTION, runner: SUPERVISOR_ID });
    expect(s.fake.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["wr", "wk1"]);
    expect(pending).toEqual([]);
  });

  it("acks each answer of a run that it fails with NOT_WT_ACTION when an ack fails, and logs the failure", async () => {
    const s = await setup([], { team: "NS" });
    s.fake.wakeups.pending.mockResolvedValue([
      wakeup({ id: "wk1", runId: "ops1", refId: "q1" }),
      wakeup({ id: "wk2", runId: "ops1", refId: "q2" }),
    ]);
    s.fake.wakeups.ack.mockImplementation(async (id: string) => {
      if (id === "wk1") throw new Error("api down");
      return wakeup({ id });
    });
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "waiting", sdkSessionId: "sdk-ops" }));
    s.fake.questions.list.mockResolvedValue([]);
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(0);
    expect(s.fake.runs.update).toHaveBeenLastCalledWith("ops1", { status: "failed", error: NOT_WT_ACTION, summary: NOT_WT_ACTION, runner: SUPERVISOR_ID });
    expect(s.fake.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["wk1", "wk2"]);
    expect(s.log).toHaveBeenCalledWith("ack question-answered q1: Error: api down. A later tick acks it.");

    // The next tick acks wk1 once, and does not resume the failed run for it.
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.wakeups.ack.mockReset().mockImplementation(async (id: string) => wakeup({ id }));
    s.fake.runs.update.mockClear();
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "pull", status: "failed", sdkSessionId: "sdk-ops" }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(0);
    expect(s.fake.wakeups.ack.mock.calls.map(([id]) => id)).toEqual(["wk1"]);
    expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ status: "running" }));
  });

  it("starts the turn of a claimed runner run", async () => {
    const s = await setup(
      [
        async function* ({ call }) {
          await call(OP_FINISH, { status: "failed", summary: "Stop." });
          yield result();
        },
      ],
      { team: "NS" },
    );
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "runner" }));
    await tickAndWait(s.supervisor);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.runs.update).not.toHaveBeenCalledWith("ops1", expect.objectContaining({ error: NOT_WT_ACTION }));
  });
});

// runner in a project devcontainer (ADR 0033, Ops and Runner package): the bin of the runner package installs the
// package at the contract version of the api and starts the runner, and the supervisor then exits to start again.
describe("the runner action of a project", () => {
  const NEW_LEASE = { runner: "runner-new", pid: 5151, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  const OLD_LEASE = { runner: "runner-old", pid: 5150, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  const steps = [`watchtower install ${CONTRACT_VERSION}`, "watchtower runner"];
  const statusUpdates = (s: Awaited<ReturnType<typeof setup>>) => s.fake.runs.update.mock.calls.filter(([, u]) => "status" in (u as object));

  // The report of a runner of the contract. op_execute installs CONTRACT_VERSION, the contract of the fake api.
  const reportOf = (contract: string | null) => ({ claimStop: null, usageLimit: null, repo: null, contract, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: new Date().toISOString() });

  // The lease before op_execute is the old runner, and each read after it the new runner, which reports the contract.
  const newRunner = (s: Awaited<ReturnType<typeof setup>>, contract: string | null = CONTRACT_VERSION) => {
    s.fake.runner.get.mockResolvedValueOnce({ team: "NS", report: null, lease: OLD_LEASE, drain: null, heartbeatAt: null }).mockResolvedValue({ team: "NS", report: reportOf(contract), lease: NEW_LEASE, drain: null, heartbeatAt: null });
  };

  const doneTurn: Turn = async function* ({ call }) {
    yield init("sdk-ops");
    expect((await call(OP_CHECK)).json.runningRuns).toEqual([]);
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null });
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
    await call(OP_FINISH, { status: "done", summary: "The runner runs on the new package." });
    yield result();
  };

  // A supervisor of NS that claims a runner run once.
  async function project(turns: Turn[], over: Parameters<typeof setup>[1] = {}) {
    const s = await setup(turns, { team: "NS", ...over });
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "runner" }));
    return s;
  }

  it("starts the turn with the prompt of a project", async () => {
    const s = await project([doneTurn]);
    newRunner(s);
    await tickAndWait(s.supervisor);
    expect(s.calls[0]!.prompt).toBe(opsPrompt("runner", "NS"));
    expect(s.calls[0]!.prompt).toContain("watchtower install <contract> && watchtower runner");
    expect(s.calls[0]!.prompt).not.toContain("make runner");
  });

  it("op_check reads the running runs, the runner pid and the two contracts, with no git and no compose", async () => {
    let check: any;
    const s = await project([
      async function* ({ call }) {
        check = (await call(OP_CHECK)).json;
        await call(OP_FINISH, { status: "failed", summary: "Stop." });
        yield result();
      },
    ]);
    s.fake.runs.list.mockResolvedValue(running);
    s.fake.health.mockResolvedValue({ ok: true, contract: "c".repeat(64) });
    await tickAndWait(s.supervisor);
    expect(check).toEqual({
      action: "runner",
      command: "watchtower install <contract> && watchtower runner",
      runningRuns: [{ id: "dev1", kind: "dev", issue: "WT-7", watchId: running[0]!.watchId }],
      runnerPid: null,
      apiContract: "c".repeat(64),
      supervisorContract: CONTRACT_VERSION,
    });
    expect(s.fake.runs.list).toHaveBeenCalledWith({ status: "running", team: "NS" });
    expect(s.exec.lines()).toEqual([]);
  });

  for (const [name, arrange, apiContract] of [
    ["gives no contract", (s: Awaited<ReturnType<typeof setup>>) => s.fake.health.mockResolvedValue({ ok: true }), null],
    ["does not answer", (s: Awaited<ReturnType<typeof setup>>) => s.fake.health.mockRejectedValue(new TypeError("fetch failed")), { error: "fetch failed" }],
  ] as const) {
    it(`op_check gives apiContract ${JSON.stringify(apiContract)} when the api ${name}`, async () => {
      let check: any;
      const s = await project([
        async function* ({ call }) {
          check = (await call(OP_CHECK)).json;
          await call(OP_FINISH, { status: "failed", summary: "Stop." });
          yield result();
        },
      ]);
      arrange(s);
      await tickAndWait(s.supervisor);
      expect(check.apiContract).toEqual(apiContract);
    });
  }

  for (const [name, health] of [
    ["no contract", { ok: true as const }],
    ["a contract that is not 64 lowercase hex characters", { ok: true as const, contract: "C".repeat(64) }],
  ] as const) {
    it(`op_execute refuses when the api gives ${name}, and nothing runs`, async () => {
      let refused: { error: boolean; text: string } | undefined;
      const s = await project([
        async function* ({ call }) {
          refused = await call(OP_EXECUTE);
          await call(OP_FINISH, { status: "failed", summary: "No contract." });
          yield result();
        },
      ]);
      s.fake.health.mockResolvedValue(health);
      await tickAndWait(s.supervisor);
      expect(refused!.error).toBe(true);
      expect(refused!.text).toMatch(/Nothing ran\.$/);
      expect(s.exec.lines()).toEqual([]);
      expect(s.fake.runs.addMessage).not.toHaveBeenCalledWith("ops1", { text: executeNote("runner", 0, "NS"), note: true });
    });
  }

  it("op_execute refuses when the read of the contract of the api fails, and nothing runs", async () => {
    let refused: { error: boolean; text: string } | undefined;
    const s = await project([
      async function* ({ call }) {
        refused = await call(OP_EXECUTE);
        await call(OP_FINISH, { status: "failed", summary: "No contract." });
        yield result();
      },
    ]);
    // The read of the tick fails too: the tick then claims with no check.
    s.fake.health.mockRejectedValue(new ApiRequestError(500, null));
    await tickAndWait(s.supervisor);
    expect(refused!.error).toBe(true);
    expect(refused!.text).toBe("watchtower install <contract> && watchtower runner does not run: the supervisor cannot read the contract version of the api: HTTP 500. Nothing ran.");
    expect(s.exec.lines()).toEqual([]);
    expect(s.fake.runs.addMessage).not.toHaveBeenCalledWith("ops1", { text: executeNote("runner", 0, "NS"), note: true });
  });

  // An op that started before WT-997 waits on its go-on question. The answer go-on runs the steps with no drain.
  it("an older op that waits on its go-on question runs after the answer go-on, with no drain, and serve gives restart", async () => {
    const s = await project([
      async function* ({ call }) {
        await call(ASK_QUESTION, goOnQuestion);
        yield result();
      },
      async function* ({ call }) {
        const res = await call(OP_EXECUTE);
        expect(res.json).toMatchObject({ exitCode: 0 });
        expect(res.json).not.toHaveProperty("drain");
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "Done." });
        yield result();
      },
    ]);
    s.fake.runs.list.mockResolvedValue(running);
    await tickAndWait(s.supervisor);
    expect(s.exec.lines()).toEqual([]);
    newRunner(s);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "runner", status: "waiting", sdkSessionId: "sdk-ops" }));
    // The resumed run ends, and the supervisor stops to start again, as after a claimed run.
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    expect(s.exec.lines()).toEqual(steps);
    expect(s.fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: executeNote("runner", 0, "NS"), note: true });
    expect(statusUpdates(s).at(-1)).toEqual(["ops1", expect.objectContaining({ status: "done" })]);
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
  });

  it("runs watchtower install at the contract of the api, then watchtower runner, in the checkout", async () => {
    const s = await project([doneTurn]);
    newRunner(s);
    await tickAndWait(s.supervisor);
    expect(s.exec.lines()).toEqual(steps);
    expect(s.exec.calls.every((c) => c.cwd === s.cwd && !("WATCHTOWER_RUN" in c.env))).toBe(true);
    expect(s.fake.runner.get).toHaveBeenCalledWith({ team: "NS" });
  });

  it("does not run watchtower runner when watchtower install fails, and the run fails with the step and the output", async () => {
    const s = await project(
      [
        async function* ({ call }) {
          expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 1, failedStep: steps[0] });
          await call(OP_FINISH, { status: "failed", summary: "The install failed." });
          yield result();
        },
      ],
      { exec: { fail: { [steps[0]!]: { exitCode: 1, output: "npm ERR! no package for this contract\n" } } } },
    );
    await tickAndWait(s.supervisor);
    expect(s.exec.lines()).toEqual([steps[0]]);
    const [, end] = statusUpdates(s).at(-1)!;
    expect(end).toMatchObject({ status: "failed" });
    const summary = (end as { summary: string }).summary;
    expect(summary).toContain(`\`${steps[0]}\` exited with 1.`);
    expect(summary).toContain("npm ERR! no package for this contract");
    // No new package was installed.
    expect(summary).toContain(PROJECT_RESTART_SAME_LINE);
    expect(summary).not.toContain("new package");
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
  });

  it("op_health is healthy when the api answers, a new runner lease of the team is live and the runner reports the installed contract, with no compose", async () => {
    let health: any;
    const s = await project([
      async function* ({ call }) {
        await call(OP_EXECUTE);
        health = (await call(OP_HEALTH)).json;
        await call(OP_FINISH, { status: "done", summary: "Done." });
        yield result();
      },
    ]);
    newRunner(s);
    await tickAndWait(s.supervisor);
    expect(health).toEqual({ healthy: true, problem: null, api: "answers", lease: NEW_LEASE, runnerPid: null });
    expect(s.exec.lines().some((l) => l.startsWith("docker "))).toBe(false);
    expect(s.fake.runner.get).toHaveBeenLastCalledWith({ team: "NS", timeoutMs: 5_000 });
  });

  for (const [name, arrange, problem] of [
    ["the same runner holds the lease", (s: Awaited<ReturnType<typeof setup>>) => s.fake.runner.get.mockResolvedValue({ team: "NS", report: null, lease: OLD_LEASE, drain: null, heartbeatAt: null }), "No new runner holds the runner lease."],
    [
      "the api does not answer",
      (s: Awaited<ReturnType<typeof setup>>) => {
        newRunner(s);
        // The reads of the contract of the tick and of op_execute answer. The reads of op_health do not.
        s.fake.health
          .mockResolvedValueOnce({ ok: true, contract: CONTRACT_VERSION })
          .mockResolvedValueOnce({ ok: true, contract: CONTRACT_VERSION })
          .mockRejectedValue(new TypeError("fetch failed"));
      },
      "The api does not answer GET /health.",
    ],
    [
      "the supervisor cannot read the runner lease",
      (s: Awaited<ReturnType<typeof setup>>) => {
        // The read of op_execute gives the lease before. The reads of op_health fail, and the api answers GET /health.
        s.fake.runner.get.mockResolvedValueOnce({ team: "NS", report: null, lease: OLD_LEASE, drain: null, heartbeatAt: null }).mockRejectedValue(new ApiRequestError(500, null));
      },
      "The supervisor cannot read the runner lease: HTTP 500.",
    ],
    [
      "the new runner runs another contract",
      (s: Awaited<ReturnType<typeof setup>>) => newRunner(s, "d".repeat(64)),
      `The new runner runs contract ${"d".repeat(64)}, not the installed contract ${CONTRACT_VERSION}.`,
    ],
    [
      "the new runner reports no contract",
      (s: Awaited<ReturnType<typeof setup>>) => newRunner(s, null),
      `The new runner reports no contract, not the installed contract ${CONTRACT_VERSION}.`,
    ],
    [
      "the new runner has no report",
      (s: Awaited<ReturnType<typeof setup>>) => {
        s.fake.runner.get.mockResolvedValueOnce({ team: "NS", report: null, lease: OLD_LEASE, drain: null, heartbeatAt: null }).mockResolvedValue({ team: "NS", report: null, lease: NEW_LEASE, drain: null, heartbeatAt: null });
      },
      `The new runner reports no contract, not the installed contract ${CONTRACT_VERSION}.`,
    ],
  ] as const) {
    it(`op_health is not healthy when ${name}, and done is refused`, async () => {
      let health: any;
      let done: { error: boolean; text: string } | undefined;
      const s = await project([
        async function* ({ call }) {
          await call(OP_EXECUTE);
          health = (await call(OP_HEALTH)).json;
          done = await call(OP_FINISH, { status: "done", summary: "Done." });
          await call(OP_FINISH, { status: "failed", summary: "Not healthy." });
          yield result();
        },
      ]);
      arrange(s);
      await tickAndWait(s.supervisor);
      expect(health).toMatchObject({ healthy: false, problem });
      expect(health).not.toHaveProperty("services");
      // op_execute ran, so done is refused for the health.
      expect(s.exec.lines()).toEqual(steps);
      expect(done!.error).toBe(true);
      expect(done!.text).toBe(`done needs a healthy op_health. ${problem} Use status failed.`);
    });
  }

  it("the summary of op_finish says that the supervisor starts again on the new package", async () => {
    const s = await project([doneTurn]);
    newRunner(s);
    await tickAndWait(s.supervisor);
    const summary = "The runner runs on the new package.\n\nNo drain ran. The restart ran at once. The timeline of the run says why.\n\n" + PROJECT_RESTART_LINE;
    expect(statusUpdates(s).at(-1)).toEqual(["ops1", { status: "done", summary, opsFollowUp: null, error: null, runner: SUPERVISOR_ID }]);
    expect(s.fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: summary, note: true }, { timeoutMs: POST_TIMEOUT_MS });
  });

  for (const status of ["done", "failed"] as const) {
    it(`posts the end of a ${status} run, stops, and serve gives restart`, async () => {
      const s = await project([
        status === "done"
          ? doneTurn
          : async function* ({ call }) {
              await call(OP_FINISH, { status: "failed", summary: "Stop." });
              yield result();
            },
      ]);
      newRunner(s);
      expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
      expect(statusUpdates(s).at(-1)).toEqual(["ops1", expect.objectContaining({ status })]);
      // The failed run ran no op_execute, so no new package was installed.
      expect(s.log).toHaveBeenCalledWith(status === "done" ? SUPERVISOR_RESTARTS : SUPERVISOR_RESTARTS_SAME);
      // The supervisor stopped: no claim after the run.
      const claims = s.fake.runs.claim.mock.calls.length;
      await s.supervisor.tick();
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(claims);
    });
  }

  it("gives restart after a turn that ends with no op_finish, with the restart line of no install in the summary", async () => {
    const s = await project([
      async function* () {
        yield init("sdk-ops");
        yield result();
      },
    ]);
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    const [, end] = statusUpdates(s).at(-1)!;
    expect(end).toMatchObject({ status: "failed", summary: `${NO_FINISH}\n\n${PROJECT_RESTART_SAME_LINE}` });
  });

  it("gives the restart line of the new package after a turn with an install that exited 0 and no op_finish", async () => {
    const s = await project([
      async function* ({ call }) {
        yield init("sdk-ops");
        expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0 });
        yield result();
      },
    ]);
    newRunner(s);
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    const [, end] = statusUpdates(s).at(-1)!;
    expect(end).toMatchObject({ status: "failed", summary: `${NO_FINISH}\n\n${PROJECT_RESTART_LINE}` });
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
  });

  it("does not give restart while the run waits for an answer, and gives stopped at the stop", async () => {
    const s = await project([
      async function* ({ call }) {
        await call(ASK_QUESTION, goOnQuestion);
        yield result();
      },
    ]);
    const stop = new AbortController();
    const serving = s.supervisor.serve(stop.signal);
    await vi.waitFor(() => expect(statusUpdates(s)).toEqual([["ops1", { status: "waiting", runner: SUPERVISOR_ID }]]));
    stop.abort();
    expect(await serving).toBe("stopped");
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
  });

  it("does not give restart when the stop interrupts the run", async () => {
    const started = deferred();
    const s = await project([
      async function* ({ options }) {
        yield init("sdk-ops");
        started.resolve();
        await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
        throw new Error("aborted");
      },
    ]);
    const stop = new AbortController();
    const serving = s.supervisor.serve(stop.signal);
    await started.promise;
    await s.supervisor.stop();
    stop.abort();
    expect(await serving).toBe("stopped");
    expect(s.fake.runs.interrupt).toHaveBeenCalledWith("ops1", SUPERVISOR_STOPPED, { runner: SUPERVISOR_ID });
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
  });

  // stopOnSignals: stop() first, then the abort of the signal of serve. The run ends between the two.
  it("exits with 0 when the stop of the user comes after op_finish and before the end of the turn", async () => {
    const finished = deferred();
    const s = await project([
      async function* ({ call, options }) {
        yield init("sdk-ops");
        await call(OP_FINISH, { status: "failed", summary: "Stop." });
        finished.resolve();
        await new Promise((resolve) => options.abortController!.signal.addEventListener("abort", resolve));
        throw new Error("aborted");
      },
    ]);
    const ctl = new AbortController();
    const exit = vi.fn();
    const serving = superviseThenExit(s.supervisor, ctl.signal, exit);
    await finished.promise;
    void s.supervisor.stop().then(() => ctl.abort());
    await serving;
    expect(exit.mock.calls).toEqual([[0]]);
    expect(statusUpdates(s).at(-1)).toEqual(["ops1", expect.objectContaining({ status: "failed" })]);
    // The summary has no restart line: the supervisor does not restart.
    const summary = (statusUpdates(s).at(-1)![1] as { summary: string }).summary;
    expect(summary).not.toContain(PROJECT_RESTART_LINE);
    expect(summary).not.toContain(PROJECT_RESTART_SAME_LINE);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
  });

  // stopOnSignals after the restart decision: stop() comes while serve stops the supervisor, and the abort of the
  // signal of serve only after it. The stop of the user wins.
  it("exits with 0 when the stop of the user comes after the restart decision of the turn", async () => {
    const s = await project([
      async function* ({ call }) {
        yield init("sdk-ops");
        await call(OP_FINISH, { status: "failed", summary: "Stop." });
        yield result();
      },
    ]);
    const ctl = new AbortController();
    const exit = vi.fn();
    s.log.mockImplementation((line: string) => {
      if (line === SUPERVISOR_RESTARTS_SAME) void s.supervisor.stop().then(() => ctl.abort());
    });
    await superviseThenExit(s.supervisor, ctl.signal, exit);
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("logs the line of the runner action for another contract of the api, and claims, when the supervisor runs from no package", async () => {
    const s = await setup([], { team: "NS" });
    s.fake.health.mockResolvedValue({ ok: true, contract: "other" });
    await tickAndWait(s.supervisor);
    expect(s.log).toHaveBeenCalledWith(PROJECT_SUPERVISOR_CONTRACT_BY_HAND);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_CONTRACT);
    expect(PROJECT_SUPERVISOR_CONTRACT_BY_HAND).toContain("Run the runner action");
    expect(PROJECT_SUPERVISOR_CONTRACT_BY_HAND).not.toContain("make supervisor");
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
  });

  it("in WT, runs make runner and does not give restart", async () => {
    const s = await setup([
      async function* ({ call }) {
        await call(OP_EXECUTE);
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "The runner restarted." });
        yield result();
      },
    ]);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "runner" }));
    newRunner(s);
    const stop = new AbortController();
    const serving = s.supervisor.serve(stop.signal);
    await vi.waitFor(() => expect(statusUpdates(s).at(-1)).toEqual(["ops1", expect.objectContaining({ status: "done" })]));
    expect(s.exec.lines().filter((l) => !isRead(l))).toEqual(["make runner"]);
    expect((statusUpdates(s).at(-1)![1] as { summary: string }).summary).not.toContain(PROJECT_RESTART_LINE);
    expect(s.calls[0]!.prompt).toBe(opsPrompt("runner"));
    stop.abort();
    expect(await serving).toBe("stopped");
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_RESTARTS_SAME);
  });
});

// A supervisor of a project in the loop, from a runner package, installs the package of the api with no ops run and no
// agent turn when the api gives another contract or digest, then exits with SUPERVISOR_RESTART_EXIT (WT-794).
describe("the install of the package of the api in a project", () => {
  const OWN = "a".repeat(64);
  const NEW = "b".repeat(64);
  const OTHER_CONTRACT = "c".repeat(64);
  const steps = (contract: string) => [`watchtower install ${contract}`, "watchtower runner"];
  const binLines = (s: Awaited<ReturnType<typeof setup>>) => s.exec.lines().filter((l) => l.startsWith("watchtower "));

  async function project(over: Parameters<typeof setup>[1] = {}, turns: Turn[] = []) {
    const s = await setup(turns, { team: "NS", packageDigest: OWN, ...over });
    s.fake.health.mockResolvedValue({ ok: true, contract: CONTRACT_VERSION, digest: NEW });
    return s;
  }

  it(`installs the package of a new digest, starts the runner, and exits with ${SUPERVISOR_RESTART_EXIT}, with no turn and no claim`, async () => {
    const s = await project();
    const exit = vi.fn();
    await superviseThenExit(s.supervisor, new AbortController().signal, exit);
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(exit.mock.calls).toEqual([[SUPERVISOR_RESTART_EXIT]]);
    expect(s.log).toHaveBeenCalledWith(packageInstalls(CONTRACT_VERSION, NEW));
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_UPDATED);
    expect(s.calls).toEqual([]);
    expect(s.fake.runs.claim).not.toHaveBeenCalled();
  });

  it("installs the package of another contract of the api, and logs the line of the install of the supervisor", async () => {
    const s = await project();
    s.fake.health.mockResolvedValue({ ok: true, contract: OTHER_CONTRACT, digest: NEW });
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    expect(binLines(s)).toEqual(steps(OTHER_CONTRACT));
    expect(s.log).toHaveBeenCalledWith(PROJECT_SUPERVISOR_CONTRACT);
    expect(PROJECT_SUPERVISOR_CONTRACT).not.toContain("Run the runner action");
  });

  it("installs the package of another contract also when the api gives no digest", async () => {
    const s = await project();
    s.fake.health.mockResolvedValue({ ok: true, contract: OTHER_CONTRACT });
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    expect(binLines(s)).toEqual(steps(OTHER_CONTRACT));
  });

  for (const [name, health] of [
    ["the digest of its own package", { ok: true as const, contract: CONTRACT_VERSION, digest: OWN }],
    ["no digest and the same contract", { ok: true as const, contract: CONTRACT_VERSION }],
    ["no contract", { ok: true as const }],
  ] as const) {
    it(`installs nothing and claims when the api gives ${name}`, async () => {
      const s = await project();
      s.fake.health.mockResolvedValue(health);
      await tickAndWait(s.supervisor);
      await tickAndWait(s.supervisor);
      expect(binLines(s)).toEqual([]);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(s.supervisor.restarting()).toBe(false);
    });
  }

  it("does not try a failed install again at each poll: once for each package, and again after PACKAGE_RETRY_MS", async () => {
    let at = Date.parse("2026-11-14T10:00:00.000Z");
    const s = await project({
      now: () => at,
      exec: { fail: { [`watchtower install ${CONTRACT_VERSION}`]: { exitCode: 1, output: "install: the api did not give the package\n" } } },
    });
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(s.log.mock.calls.map(([l]) => l as string).filter((l) => l.includes("the install of the runner package of the api failed"))).toHaveLength(1);
    expect(s.supervisor.restarting()).toBe(false);
    // The ticks after the failure claim, and run no install.
    for (let i = 0; i < 3; i++) await tickAndWait(s.supervisor);
    expect(binLines(s)).toHaveLength(1);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(3);
    at += PACKAGE_RETRY_MS;
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toHaveLength(2);
    // Another digest of the api gets a try at once.
    s.fake.health.mockResolvedValue({ ok: true, contract: CONTRACT_VERSION, digest: "e".repeat(64) });
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toHaveLength(3);
  });

  it("tries a failed install again after the clock steps back past the failure", async () => {
    let at = Date.parse("2026-11-14T10:00:00.000Z");
    const s = await project({
      now: () => at,
      exec: { fail: { [`watchtower install ${CONTRACT_VERSION}`]: { exitCode: 1, output: "install: the api did not give the package\n" } } },
    });
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toHaveLength(1);
    at -= 60 * 60_000;
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toHaveLength(2);
  });

  it(`exits with ${SUPERVISOR_RESTART_EXIT} also when watchtower runner fails after the install`, async () => {
    const s = await project({ exec: { fail: { "watchtower runner": { exitCode: 1, output: "runner: no pid\n" } } } });
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(s.log).toHaveBeenCalledWith(runnerNotStarted("$ watchtower runner\nrunner: no pid"));
  });

  it("waits while a run of the team is running, logs the wait once, and claims; it installs after the run ends", async () => {
    const s = await project();
    s.fake.runs.list.mockResolvedValue([opsRun({ id: "ops7", opsAction: "runner", lastHeartbeatAt: new Date().toISOString() }), ...running]);
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([]);
    expect(s.log.mock.calls.filter(([l]) => l === packageWaits(CONTRACT_VERSION, NEW, ["ops7", "dev1"]))).toHaveLength(1);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(s.fake.runs.listReadable).toHaveBeenCalledWith({ status: "running", team: "NS" });
    s.fake.runs.list.mockResolvedValue([]);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(s.supervisor.restarting()).toBe(true);
  });

  it("counts a running run that the contract cannot read as a running run", async () => {
    const s = await project();
    serveRuns(s.fake, [{ id: "odd1", kind: "future-kind", status: "running" }]);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([]);
    expect(s.log).toHaveBeenCalledWith(packageWaits(CONTRACT_VERSION, NEW, ["odd1"]));
  });

  it("does not exit with the restart code when the user stops the supervisor during the install", async () => {
    const s = await project();
    const installed = deferred();
    const go = deferred();
    s.exec.exec.mockImplementationOnce(async (file, args) => {
      installed.resolve();
      await go.promise;
      return { exitCode: 0, output: `${[file, ...args].join(" ")}: ok\n` };
    });
    const ctl = new AbortController();
    const exit = vi.fn();
    const serving = superviseThenExit(s.supervisor, ctl.signal, exit);
    await installed.promise;
    const stopping = s.supervisor.stop().then(() => ctl.abort());
    go.resolve();
    await stopping;
    await serving;
    expect(exit.mock.calls).toEqual([[0]]);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_UPDATED);
  });

  it("runs watchtower runner only after a run that starts during the install ends", async () => {
    const s = await project({ pollMs: 1 });
    let active = false;
    s.fake.runs.list.mockImplementation(async () => (active ? [opsRun({ id: "ops7", opsAction: "up", lastHeartbeatAt: new Date().toISOString() })] : []));
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      // The runner claims a run during the install.
      active = true;
      return real(file, args, options);
    });
    const serving = s.supervisor.serve(new AbortController().signal);
    await vi.waitFor(() => expect(s.log).toHaveBeenCalledWith(runnerWaits(["ops7"])));
    // More reads of the running runs, and still no watchtower runner.
    const reads = s.fake.runs.list.mock.calls.length;
    await vi.waitFor(() => expect(s.fake.runs.list.mock.calls.length).toBeGreaterThan(reads + 2));
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    active = false;
    expect(await serving).toBe("restart");
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(s.log.mock.calls.filter(([l]) => l === runnerWaits(["ops7"]))).toHaveLength(1);
  });

  it("claims during the wait for watchtower runner, and a queued runner run starts, gets the answer go-on, and starts the runner once", async () => {
    const s = await project({}, [
      askTurn,
      async function* ({ call }) {
        expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null });
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "The runner runs on the new package." });
        yield result();
      },
    ]);
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      // The runner claims a run during the install.
      s.fake.runs.list.mockResolvedValue(running);
      return real(file, args, options);
    });
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(s.log).toHaveBeenCalledWith(runnerWaits(["dev1"]));
    expect(s.supervisor.restarting()).toBe(false);
    // The user presses the runner action. The next tick claims it, and its agent asks.
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "runner" }));
    await tickAndWait(s.supervisor);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
    expect(s.calls).toHaveLength(1);
    expect(s.fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "ops1" }));
    // The user answers go-on. The answer resumes the run, and op_execute installs and starts the runner. The run of the
    // team ends during op_execute.
    s.fake.runner.get.mockResolvedValue({ team: "WT", report: { claimStop: null, usageLimit: null, repo: null, contract: CONTRACT_VERSION, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: new Date().toISOString() }, lease: { runner: "runner-new", pid: 5151, expiresAt: new Date(Date.now() + 600_000).toISOString() }, drain: null, heartbeatAt: null });
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "runner", status: "waiting", sdkSessionId: "sdk-ops" }));
    expect(await s.supervisor.serve(new AbortController().signal)).toBe("restart");
    expect(s.calls).toHaveLength(2);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`, ...steps(CONTRACT_VERSION)]);
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_RESTARTS);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_UPDATED);
  });

  it("after a runner run that installed the package, a stop logs no line of a pending start", async () => {
    const s = await project({}, [
      askTurn,
      async function* ({ call }) {
        expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null });
        await call(OP_HEALTH);
        await call(OP_FINISH, { status: "done", summary: "The runner runs on the new package." });
        yield result();
      },
    ]);
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      s.fake.runs.list.mockResolvedValue(running);
      return real(file, args, options);
    });
    await tickAndWait(s.supervisor);
    s.fake.runs.claim.mockResolvedValueOnce(opsRun({ opsAction: "runner" }));
    await tickAndWait(s.supervisor);
    s.fake.wakeups.pending.mockResolvedValue([wakeup({ id: "wk1", runId: "ops1", refId: "q1" })]);
    s.fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [answeredWith(GO_ON)]));
    s.fake.questions.get.mockResolvedValue(answeredWith(GO_ON));
    s.fake.runs.get.mockResolvedValue(opsRun({ opsAction: "runner", status: "waiting", sdkSessionId: "sdk-ops" }));
    s.fake.runs.list.mockResolvedValue([]);
    // The stop comes during the turn of the answer, after op_execute.
    const stopped = deferred();
    s.fake.runs.addMessage.mockImplementation(async (_id, body) => {
      if ((body as { text: string }).text === executeNote("runner", 0, "NS")) void s.supervisor.stop().then(() => stopped.resolve());
      return undefined as never;
    });
    await s.supervisor.tick();
    await stopped.promise;
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`, ...steps(CONTRACT_VERSION)]);
    expect(s.supervisor.restarting()).toBe(false);
    expect(s.log).not.toHaveBeenCalledWith(RUNNER_NOT_RESTARTED);
  });

  it("runs watchtower runner of a pending start once no run of the team runs, and claims until then", async () => {
    const s = await project();
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      s.fake.runs.list.mockResolvedValue(running);
      return real(file, args, options);
    });
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(s.log.mock.calls.filter(([l]) => l === runnerWaits(["dev1"]))).toHaveLength(1);
    s.fake.runs.list.mockResolvedValue([]);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(s.log).toHaveBeenCalledWith(SUPERVISOR_UPDATED);
    expect(s.supervisor.restarting()).toBe(true);
  });

  it("logs once when it cannot read the running runs after the install, and runs watchtower runner after a read that succeeds", async () => {
    const s = await project();
    const real = s.exec.exec.getMockImplementation()!;
    const read = s.fake.runs.listReadable.getMockImplementation()!;
    let fails = 0;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      // The next read of the running runs, after the install, fails.
      fails = 1;
      return real(file, args, options);
    });
    s.fake.runs.listReadable.mockImplementation(async (params) => {
      if (fails > 0) {
        fails--;
        throw new ApiRequestError(500, { error: "db down" });
      }
      return read(params);
    });
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(s.supervisor.restarting()).toBe(false);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(steps(CONTRACT_VERSION));
    expect(s.supervisor.restarting()).toBe(true);
    expect(s.log.mock.calls.filter(([l]) => (l as string).startsWith(runsNotRead("").trimEnd()))).toHaveLength(1);
  });

  // A poll of 60 s: the stop does not wait for the next poll.
  it("exits with 0 and runs no watchtower runner when the user stops the supervisor while watchtower runner waits, and the stop ends at once", async () => {
    const s = await project({ pollMs: 60_000 });
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementationOnce(async (file, args, options) => {
      s.fake.runs.list.mockResolvedValue([opsRun({ id: "ops7", opsAction: "up", lastHeartbeatAt: new Date().toISOString() })]);
      return real(file, args, options);
    });
    const ctl = new AbortController();
    const exit = vi.fn();
    const serving = superviseThenExit(s.supervisor, ctl.signal, exit);
    await vi.waitFor(() => expect(s.log).toHaveBeenCalledWith(runnerWaits(["ops7"])));
    const started = performance.now();
    const stopping = s.supervisor.stop().then(() => "stopped");
    expect(await Promise.race([stopping, new Promise((resolve) => setTimeout(() => resolve("waits"), 1_000))])).toBe("stopped");
    expect(performance.now() - started).toBeLessThan(1_000);
    ctl.abort();
    await serving;
    expect(exit.mock.calls).toEqual([[0]]);
    expect(binLines(s)).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(s.log).toHaveBeenCalledWith(RUNNER_NOT_RESTARTED);
    expect(s.log).not.toHaveBeenCalledWith(SUPERVISOR_UPDATED);
  });

  // The supervisor after that stop runs on the new package, and the runner runs the old one.
  it("runs watchtower runner once, with no exit, when the runner runs another package and no run of the team runs", async () => {
    const s = await project({ packageDigest: NEW, runnerDigest: OWN });
    s.fake.runs.list.mockResolvedValue([opsRun({ id: "ops7", opsAction: "up", lastHeartbeatAt: new Date().toISOString() })]);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([]);
    expect(s.log).toHaveBeenCalledWith(runnerRestartWaits(OWN, ["ops7"]));
    s.fake.runs.list.mockResolvedValue([]);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(["watchtower runner"]);
    expect(s.log).toHaveBeenCalledWith(runnerRestarts(OWN));
    expect(s.supervisor.restarting()).toBe(false);
    // One try for each package of the runner.
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(["watchtower runner"]);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
  });

  // A watchtower install by hand made another package current, so watchtower runner starts the runner on it.
  it("runs no second watchtower runner when the runner runs another package after the first one", async () => {
    const HAND = "d".repeat(64);
    let started = false;
    const s = await project({ packageDigest: NEW, runnerDigest: () => (started ? HAND : OWN) });
    const real = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementation(async (file, args, options) => {
      if (file === "watchtower" && args[0] === "runner") started = true;
      return real(file, args, options);
    });
    for (let i = 0; i < 3; i++) await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual(["watchtower runner"]);
    expect(s.log).not.toHaveBeenCalledWith(runnerRestarts(HAND));
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
  });

  it("runs no watchtower runner when the runner runs the package of the supervisor, or no package with a digest", async () => {
    for (const runnerDigest of [NEW, null]) {
      const s = await project({ packageDigest: NEW, runnerDigest });
      await tickAndWait(s.supervisor);
      expect(binLines(s)).toEqual([]);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
    }
  });

  it("logs once and claims when it cannot read the running runs, and installs nothing", async () => {
    const s = await project();
    s.fake.runs.listReadable.mockRejectedValue(new ApiRequestError(400, { error: "bad query" }));
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([]);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(s.log.mock.calls.filter(([l]) => (l as string).startsWith(runsNotRead("").trimEnd()))).toHaveLength(1);
  });

  // CONTRACT_VERSION is of the code that runs. A package with the digest of this package is this package: an install
  // and a restart would give the same supervisor, again and again.
  it("installs nothing when the api gives the digest of its own package with another contract, and logs the line by hand once", async () => {
    const s = await project();
    s.fake.health.mockResolvedValue({ ok: true, contract: OTHER_CONTRACT, digest: OWN });
    await tickAndWait(s.supervisor);
    await tickAndWait(s.supervisor);
    expect(binLines(s)).toEqual([]);
    expect(s.fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(s.supervisor.restarting()).toBe(false);
    expect(s.log.mock.calls.filter(([l]) => l === PROJECT_SUPERVISOR_CONTRACT_BY_HAND)).toHaveLength(1);
    expect(s.log).not.toHaveBeenCalledWith(PROJECT_SUPERVISOR_CONTRACT);
  });

  it("installs nothing in WT, out of the loop, or out of a package", async () => {
    for (const over of [{ team: "WT" }, { inLoop: false }, { packageDigest: null }]) {
      const s = await project(over);
      await tickAndWait(s.supervisor);
      expect(binLines(s)).toEqual([]);
      expect(s.fake.runs.claim).toHaveBeenCalledTimes(1);
      expect(s.supervisor.restarting()).toBe(false);
    }
  });

  it("reads the DIGEST of the package, and null for a checkout with no DIGEST, as the checkout of WT", async () => {
    const dir = await tempCheckout();
    await writeFile(join(dir, "DIGEST"), `${NEW}\n`);
    await writeFile(join(dir, "BAD"), "not a digest\n");
    expect(readPackageDigest(join(dir, "DIGEST"))).toBe(NEW);
    expect(readPackageDigest(join(dir, "BAD"))).toBeNull();
    expect(readPackageDigest(join(dir, "NONE"))).toBeNull();
    expect(readPackageDigest()).toBeNull();
  });

  // scripts/runner-package writes DIGEST at the root of the package, and the package has this module at
  // packages/runner/src/package-digest.ts.
  it("reads by default the DIGEST at the root of the package of this module", () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    expect(PACKAGE_DIGEST_FILE).toBe(join(root, "DIGEST"));
    expect(existsSync(join(dirname(PACKAGE_DIGEST_FILE), "packages", "runner", "src", "package-digest.ts"))).toBe(true);
    expect(readFileSync(join(root, "scripts", "runner-package"), "utf8")).toContain('>"$stage/DIGEST"');
  });
});

describe("superviseThenExit", () => {
  it(`exits with ${SUPERVISOR_RESTART_EXIT} when serve gives restart, and with 0 when it gives stopped`, async () => {
    const exit = vi.fn();
    await superviseThenExit({ serve: async () => "restart" }, new AbortController().signal, exit);
    await superviseThenExit({ serve: async () => "stopped" }, new AbortController().signal, exit);
    expect(exit.mock.calls).toEqual([[75], [0]]);
  });
});

describe("patientClient", () => {
  it("tries each call again until the api answers", async () => {
    let fails = 3;
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (fails-- > 0) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:8100") });
      expect(String(url)).toBe("http://api/runs/ops1/heartbeat");
      return new Response(JSON.stringify(opsRun()), { status: 200, headers: { "content-type": "application/json" } });
    });
    const log = vi.fn();
    const client = patientClient(createClient({ baseUrl: "http://api", fetch: fetch as typeof globalThis.fetch }), { retryMs: 1, log });
    expect(await client.runs.heartbeat("ops1")).toMatchObject({ id: "ops1" });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(log.mock.calls.map(([l]) => l)).toEqual([expect.stringContaining("api: no answer"), "api: the api answers again."]);
  });

  it("does not try again on an answer with an error", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "the run is running" }), { status: 409 }));
    const client = patientClient(createClient({ baseUrl: "http://api", fetch: fetch as typeof globalThis.fetch }), { retryMs: 1 });
    await expect(client.runs.update("ops1", { status: "running" })).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops the tries on the signal", async () => {
    const stop = new AbortController();
    const fetch = vi.fn(async () => {
      stop.abort();
      throw new TypeError("fetch failed");
    });
    const client = patientClient(createClient({ baseUrl: "http://api", fetch: fetch as typeof globalThis.fetch }), { retryMs: 1, signal: stop.signal, log: () => {} });
    await expect(client.runs.list()).rejects.toThrow("fetch failed");
  });

  it("does not try again a call with a timeoutMs that times out: retryPost gives it 3 tries", async () => {
    vi.useFakeTimers();
    try {
      const { fake, client: api } = fakeClient();
      fake.runs.addMessage.mockRejectedValue(new ApiTimeoutError(POST_TIMEOUT_MS));
      const client = patientClient(api, { retryMs: 1, log: () => {} });
      const post = retryPost((o) => client.runs.addMessage("ops1", { text: "Hi." }, o));
      const done = expect(post).rejects.toBeInstanceOf(ApiTimeoutError);
      await vi.runAllTimersAsync();
      await done;
      expect(fake.runs.addMessage).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries again a call with a timeoutMs that gets no connection, until the api answers", async () => {
    vi.useFakeTimers();
    try {
      const { fake, client: api } = fakeClient();
      for (let i = 0; i < 5; i += 1) fake.runs.addMessage.mockRejectedValueOnce(new TypeError("fetch failed"));
      const client = patientClient(api, { retryMs: 1, log: () => {} });
      const post = retryPost((o) => client.runs.addMessage("ops1", { text: "Hi." }, o));
      await vi.runAllTimersAsync();
      await expect(post).resolves.toBeDefined();
      expect(fake.runs.addMessage).toHaveBeenCalledTimes(6);
      expect(fake.runs.addMessage).toHaveBeenLastCalledWith("ops1", { text: "Hi." }, { timeoutMs: POST_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });

  // A fetch that never answers the first `fails` calls, then answers with the run. It stops like a real fetch when the
  // signal aborts.
  function hangingFetch(fails: number) {
    return vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      fails-- > 0
        ? new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))
        : Promise.resolve(Response.json(opsRun())),
    );
  }

  it("tries again a call with no timeoutMs that gets the default timeout, until the api answers", async () => {
    const fetch = hangingFetch(2);
    const log = vi.fn();
    const api = createClient({ baseUrl: "http://api", fetch: fetch as typeof globalThis.fetch, timeoutMs: 20 });
    const client = patientClient(api, { retryMs: 1, log });
    expect(await client.runs.heartbeat("ops1")).toMatchObject({ id: "ops1" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(log.mock.calls.map(([l]) => l)).toEqual([expect.stringContaining("the API did not answer in 0.02 s"), "api: the api answers again."]);
  });

  it("throws the timeout of a call with a timeoutMs, with no new try", async () => {
    const fetch = hangingFetch(1);
    const api = createClient({ baseUrl: "http://api", fetch: fetch as typeof globalThis.fetch });
    const client = patientClient(api, { retryMs: 1, log: () => {} });
    const err = await client.runs.addMessage("ops1", { text: "Hi." }, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as ApiTimeoutError).timeoutMs).toBe(20);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("counts no connection, a timeout and a 502, 503 or 504 as no answer", () => {
    expect(noAnswer(new TypeError("fetch failed"))).toBe(true);
    expect(noAnswer(new ApiTimeoutError(5000))).toBe(true);
    for (const status of [502, 503, 504]) expect(noAnswer(new ApiRequestError(status, null))).toBe(true);
    for (const status of [400, 404, 409, 500]) expect(noAnswer(new ApiRequestError(status, null))).toBe(false);
    expect(noAnswer(new Error("Invalid input"))).toBe(false);
  });
});

describe("stopOnSignals", () => {
  it("stops once on the first signal, and only logs on a signal again", () => {
    const signals = new EventEmitter();
    const stop = vi.fn();
    const log = vi.fn();
    stopOnSignals(signals, stop, log);
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    signals.emit("SIGTERM");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([[SUPERVISOR_STOP_WAITS], [SUPERVISOR_STOP_WAITS]]);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);
  });
});
