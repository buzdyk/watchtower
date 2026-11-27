import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ApiRequestError, DRAIN_MS, drainedError, OpsAction, RunnerDrain } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { DRAIN, drainEndLine, executeNote, GO_ON, NOT_IN_LOOP, NOT_INSTALLED, OP_CHECK, OP_EXECUTE, OP_FINISH, OP_HEALTH, OP_RESOLVE, OPS_TOOLS, STOP, SUPERVISOR_RESTART } from "../src/ops-tools.ts";
import { changesSupervisor, commandEnv, composeJson, createOps, type Exec, FETCH_TIMEOUT_MS, githubRepo, INSTALL_TIMEOUT_MS, EXEC_OUTPUT_MAX, KILL_GRACE_MS, MERGE_STEP, MERGE_TIMEOUT_MS, OPS_COMMANDS, MAIN_LINE_FORMAT, OUTPUT_TAIL, parseComposePs, parseMainLine, parseStatus, pullFollowUp, spawnExec, spawnStreams, STEP_TIMEOUTS } from "../src/ops.ts";
import { readOrigin } from "../src/repos.ts";
import { ASK_QUESTION } from "../src/tools.ts";
import { drainRunner, RESUME_AFTER_CUT } from "../src/drain.ts";
import { deferred, message, question, releaseItem, run, serveRuns, settled } from "./fakes.ts";
import { ADDED, callTool, CHANGED, CONFLICTS, DIFF, type ExecState, fakeExec, HEALTHY, isRead, MERGE_BASE, MERGE_TREE, opsSetup, stubDocker } from "./ops-fakes.ts";

// drainRunner is the real function, unless a test makes it throw: so a test pins the catch of op_execute alone.
vi.mock("../src/drain.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/drain.ts")>();
  return { ...actual, drainRunner: vi.fn(actual.drainRunner) };
});

const running = [run({ id: "dev1", kind: "dev", issue: "WT-7", status: "running" })];
// The options of the go-on question of an op that started before WT-997.
const GO_ON_OPTIONS = [GO_ON, DRAIN, STOP].map((key) => ({ key, label: key, description: null }));
const answered = (optionKey: string, runId = "ops1", options = GO_ON_OPTIONS) =>
  question({ id: `q-${optionKey}`, runId, status: "answered", options, answer: { optionKey, text: null, answeredBy: "greg", answeredAt: "2026-10-28T10:00:00.000Z", via: null } });
// The command lines of an action, as the fake exec records them.
const commandLines = (action: OpsAction) => OPS_COMMANDS[action].map((s) => s.join(" "));
// The command lines that op_execute runs with the fake client: the release of the fake is the first release, so it
// runs make up after the pull.
const executeLines = (action: OpsAction) => [...commandLines(action), ...(action === "release" ? ["make up"] : [])];
// The fetch that op_check and op_execute of a pull and a release run before they read the checkout. runner and up
// fetch nothing.
const FETCH = "git fetch origin main";
const fetches = (action: OpsAction) => (action === "pull" || action === "release" ? [FETCH] : []);

describe("the ops tools", () => {
  it("are only op_check, op_execute, op_resolve, op_health, ask_question and op_finish (ADR 0041)", async () => {
    for (const action of OpsAction.options) {
      const { tools } = await opsSetup(action);
      expect(tools.tools.map((t) => t.name)).toEqual([OP_CHECK, OP_EXECUTE, OP_RESOLVE, OP_HEALTH, ASK_QUESTION, OP_FINISH]);
      expect([...OPS_TOOLS]).toEqual([OP_CHECK, OP_EXECUTE, OP_RESOLVE, OP_HEALTH, ASK_QUESTION, OP_FINISH]);
    }
  });

  // Each tool runs only reads, and op_execute runs only the fixed command of the action of the run.
  it("run only the command of the action of the run", async () => {
    for (const action of OpsAction.options) {
      const { call, exec } = await opsSetup(action);
      await call(OP_CHECK);
      await call(OP_HEALTH);
      expect(exec.lines().filter((l) => !isRead(l)), action).toEqual(fetches(action));
      expect((await call(OP_EXECUTE)).error, action).toBe(false);
      await call(OP_HEALTH);
      await call(OP_FINISH, { status: "failed", summary: "Test." });
      expect(exec.lines().filter((l) => !isRead(l)), action).toEqual([...fetches(action), ...fetches(action), ...executeLines(action)]);
    }
  });

  it("run the command in the checkout, with no WATCHTOWER_RUN in its env", async () => {
    const { call, exec, cwd } = await opsSetup("up");
    await call(OP_EXECUTE);
    const make = exec.calls.find((c) => c.line === "make up")!;
    expect(make.cwd).toBe(cwd);
    expect(make.env).not.toHaveProperty("WATCHTOWER_RUN");
    expect(make.env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/x" });
  });
});

// WT-822: the supervisor runs make runner and make up with DRAIN=0, so that make does not drain after a go-on.
describe("the env of the make commands of the supervisor", () => {
  it("has DRAIN=0 for runner, up and the follow-up of a release, also when the shell has another DRAIN", async () => {
    for (const action of ["runner", "up", "release"] as const) {
      const exec = fakeExec();
      const ops = createOps({ exec: exec.exec, cwd: "/nowhere", env: { PATH: "/usr/bin", DRAIN: "1" } });
      await ops.execute(action);
      const line = action === "runner" ? "make runner" : "make up";
      const make = exec.calls.filter((c) => c.line === line);
      expect(make, action).toHaveLength(1);
      expect(make[0]!.env, action).toMatchObject({ PATH: "/usr/bin", DRAIN: "0" });
    }
  });

  it("is not in commandEnv, which the prune, the make down of a sweep and the worktree removal use", () => {
    expect(commandEnv({ PATH: "/usr/bin" })).not.toHaveProperty("DRAIN");
  });
});

describe("commandEnv", () => {
  // A supervisor in a worktree has WORKTREE_RUNNER=1. Its make up must start the worktree runner again.
  it("keeps WORKTREE_RUNNER, and drops WATCHTOWER_RUN, the marker of the supervisor loop and the state of make", () => {
    const make = ["MAKEFLAGS", "MFLAGS", "MAKELEVEL", "MAKEOVERRIDES", "MAKE_TERMOUT", "MAKE_TERMERR", "WORKTREE", "DATA", "ENV_FILE", "PRIMARY_ENV_FILE"];
    const env = commandEnv({ PATH: "/usr/bin", WORKTREE_RUNNER: "1", WATCHTOWER_RUN: "1", SUPERVISOR_LOOP: "1", ...Object.fromEntries(make.map((key) => [key, "1"])) });
    expect(env).toEqual({ PATH: "/usr/bin", WORKTREE_RUNNER: "1" });
  });

  // The supervisor starts through pnpm start. Its make runner must not read as a recursion of that script.
  it("drops the state of the pnpm script that started the supervisor", () => {
    const pnpm = ["npm_lifecycle_event", "npm_lifecycle_script", "npm_package_json", "npm_package_name", "npm_command", "npm_execpath", "npm_config_user_agent", "pnpm_config_verify_deps_before_run", "PNPM_SCRIPT_SRC_DIR", "INIT_CWD"];
    const env = commandEnv({ PATH: "/usr/bin", NPMRC: "keep", ...Object.fromEntries(pnpm.map((key) => [key, "1"])) });
    expect(env).toEqual({ PATH: "/usr/bin", NPMRC: "keep" });
  });
});

describe("op_check", () => {
  it("gives the running runs, the checkout, the services and the runner pid", async () => {
    const { call, fake } = await opsSetup("up", { behind: 3 });
    fake.runs.list.mockResolvedValue([...running, run({ id: "ops1", kind: "ops", status: "running" })]);
    const { json } = await call(OP_CHECK);
    expect(fake.runs.list).toHaveBeenCalledWith({ status: "running" });
    expect(json).toEqual({
      action: "up",
      command: "make up",
      runningRuns: [{ id: "dev1", kind: "dev", issue: "WT-7", watchId: "w1", drainWaits: true }],
      checkout: { branch: "main", changedFiles: [], ahead: 0, behind: 3, mergeInProgress: false },
      services: HEALTHY,
      runnerPid: null,
    });
  });

  it("counts a running run that the contract cannot read, with its raw fields, and logs it once", async () => {
    const logs: string[] = [];
    const { call, fake, exec } = await opsSetup("up", {}, { log: (line) => logs.push(line) });
    serveRuns(fake, [{ ...run({ id: "newer", issue: "WT-8", status: "running" }), kind: "deploy" }, ...running]);
    expect((await call(OP_CHECK)).json.runningRuns).toEqual([
      { id: "dev1", kind: "dev", issue: "WT-7", watchId: "w1", drainWaits: true },
      { id: "newer", kind: "deploy", issue: "WT-8", watchId: "w1", unreadable: true, drainWaits: true },
    ]);
    await call(OP_CHECK);
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^ops run ops1: The run newer does not parse: kind: .+\. The check counts it as a running run\.$/);
  });

  it("counts an unreadable running run without an ID", async () => {
    const { call, fake } = await opsSetup("up", {}, { log: () => {} });
    serveRuns(fake, [{ kind: "deploy", status: "running" }]);
    expect((await call(OP_CHECK)).json.runningRuns).toEqual([{ id: null, kind: "deploy", issue: null, watchId: null, unreadable: true, drainWaits: null }]);
  });

  // Commits that origin/main does not have are no blocker: the pull merges origin/main into them (ADR 0035).
  it("gives the blockers of a pull: another branch, changed tracked files, and not the commits ahead of origin/main", async () => {
    const { call } = await opsSetup("pull", { branch: "feature", changed: ["Makefile"], ahead: 2 });
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([
      "The checkout is on feature, not on main.",
      "The checkout has changes to tracked files: Makefile.",
    ]);
  });
});

describe("op_execute of runner and up", () => {
  for (const action of ["runner", "up"] as const) {
    // An op that started before WT-997 can have a go-on question: its newest answer stop ends the op as before.
    it(`${action}: refuses on a newest answer ${STOP} of this run, while runs are running or not`, async () => {
      for (const runs of [running, []]) {
        const { call, fake, exec } = await opsSetup(action);
        fake.runs.list.mockResolvedValue(runs);
        fake.questions.list.mockResolvedValue([answered(STOP)]);
        const res = await call(OP_EXECUTE);
        expect(res.error).toBe(true);
        expect(res.text).toBe(`make ${action} does not run: the user answered ${STOP}. Call op_finish with status failed and the summary "Stopped by the user." Nothing ran.`);
        expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        expect(fake.questions.list).toHaveBeenCalledWith({ runId: "ops1", status: "answered" });
      }
    });

    // WT-997: no go-on question. With no answer, or the answer go-on of another run, op_execute drains.
    it(`${action}: runs with no answer while runs are running, and drains before the restart`, async () => {
      for (const answers of [[], [answered(GO_ON, "other")]]) {
        const { call, fake, exec } = await opsSetup(action);
        fake.runs.list.mockResolvedValue(running);
        fake.questions.list.mockResolvedValue(answers);
        const res = await call(OP_EXECUTE);
        expect(res.error).toBe(false);
        // The fake has no live lease, so drainRunner skips: the drain field is set all the same.
        expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, drain: { end: "skipped" } });
        expect(exec.lines().filter((l) => !isRead(l))).toEqual(commandLines(action));
      }
    });

    it(`${action}: runs on a ${GO_ON} answer of this run while runs are running`, async () => {
      const { call, fake, exec } = await opsSetup(action);
      fake.runs.list.mockResolvedValue(running);
      fake.questions.list.mockResolvedValue([answered(GO_ON)]);
      const res = await call(OP_EXECUTE);
      expect(res.error).toBe(false);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null });
      expect(exec.lines().filter((l) => !isRead(l))).toEqual(commandLines(action));
    });

    it(`${action}: runs with no question when no run is running`, async () => {
      const { call, fake, exec } = await opsSetup(action);
      // drainRunner lists the runs again just before the restart (a run can start before it), and with none writes no record.
      expect((await call(OP_EXECUTE)).json).toMatchObject({ drain: { end: "skipped" } });
      expect(fake.runner.drain).not.toHaveBeenCalled();
      expect(exec.lines()).toContain(`make ${action}`);
    });
  }
});

// The drain of op_execute (WT-818, WT-997): op_execute drains the runner just before the command that restarts it, with
// no question. The long run dev1 stays running for the first lists of the running runs, then waits at a question.
describe("the drain of op_execute", () => {
  const RUNNER = "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11";
  const answeredAt = (optionKey: string, at: string) =>
    question({ id: `q-${optionKey}`, runId: "ops1", status: "answered", options: GO_ON_OPTIONS, answer: { optionKey, text: null, answeredBy: "greg", answeredAt: at, via: null } });

  // The ops tools with a live lease of RUNNER, the answer, and dev1 running for the first `lists` lists of the team. A
  // list of each team (the check of up and release, and their list of the runs of other teams) gives the same state,
  // and does not count. log has the commands of the action, the write and the removal of the drain record, and the end
  // of dev1, in their order.
  async function drainSetup(action: OpsAction, answer: string, { lists = 3, over = {} as Partial<ExecState>, team = "WT" as const as "WT" | "NS" } = {}) {
    const s = await opsSetup(action, over, { team, drainPollMs: 1 });
    s.lease.holder = { runner: RUNNER, pid: 4242, expiresAt: "2026-10-28T11:00:00.000Z" };
    s.fake.questions.list.mockResolvedValue([answered(answer)]);
    const log: string[] = [];
    let count = 0;
    s.fake.runs.list.mockImplementation(async (params) => {
      if (params?.team === undefined) return count <= lists ? running : [{ ...running[0]!, status: "waiting" }];
      if (++count <= lists) return running;
      if (count === lists + 1) log.push("dev1 waiting");
      return [{ ...running[0]!, status: "waiting" }];
    });
    const exec = s.exec.exec.getMockImplementation()!;
    s.exec.exec.mockImplementation(async (file, args, options) => {
      const line = [file, ...args].join(" ");
      if (!isRead(line) && line !== FETCH) log.push(line);
      return exec(file, args, options);
    });
    s.fake.runner.drain.mockImplementation(async (input, options) => {
      log.push("drain");
      const since = "2026-10-28T10:00:00.000Z";
      return s.drain.record = { ...input, since, until: new Date(Date.parse(since) + DRAIN_MS).toISOString(), stopAt: null };
    });
    s.fake.runner.endDrain.mockImplementation(async () => {
      log.push("end drain");
      const gone = s.drain.record;
      s.drain.record = null;
      return gone;
    });
    return { ...s, log };
  }
  const drainTexts = (fake: Awaited<ReturnType<typeof opsSetup>>["fake"]) =>
    fake.runs.addMessage.mock.calls.filter(([runId]) => runId === "ops1").map(([, input]) => input.text).filter((t) => !t.startsWith("The supervisor runs"));

  // An op of WT-997 has no answer. An older op keeps the answer drain, with the same drain.
  for (const action of ["runner", "up", "release"] as const) {
    it(`${action}: with no answer, or the answer ${DRAIN} of an older op, the drain comes before the restart`, async () => {
      for (const answers of [[], [answered(DRAIN)]]) {
        const { call, fake, log } = await drainSetup(action, DRAIN);
        fake.questions.list.mockResolvedValue(answers);
        const res = await call(OP_EXECUTE);
        expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, drain: { end: "idle" } });
        expect(res.json).not.toHaveProperty("stopped");
        expect(log.slice(-4)).toEqual(["drain", "dev1 waiting", "end drain", "make " + (action === "runner" ? "runner" : "up")]);
        expect(fake.questions.list).toHaveBeenCalledWith({ runId: "ops1", status: "answered" });
      }
    });
  }

  it("the result gives drainNote: the drain of the team, the cut runs, and for up and release the runs of other teams", async () => {
    expect(RESUME_AFTER_CUT).toBe("A cut run resumes after the restart, unless it reached the limit of interrupts in a row (INTERRUPT_LIMIT): then it fails. A run that the restart cut before its agent started goes back to the queue.");
    const base = `The drain asks the running runs of team WT to stop at a safe point, and waits for them at most 20 minutes before the restart. A run that is still in a turn then is cut. ${RESUME_AFTER_CUT}`;
    const others = "The drain does not wait for the runs of other teams: drainWaits false in op_check. make up stops their turns. make runner does not.";
    for (const action of ["runner", "up", "release"] as const) {
      const { call } = await drainSetup(action, DRAIN);
      expect((await call(OP_EXECUTE)).json.drainNote, action).toBe(action === "runner" ? base : `${base} ${others}`);
    }
    const { call } = await drainSetup("runner", DRAIN, { team: "NS" });
    expect((await call(OP_EXECUTE)).json.drainNote).toContain("the running runs of team NS");
  });

  for (const action of ["runner", "up"] as const) {
    it(`${action}: on ${DRAIN}, the drain comes before make ${action}, which starts after the run leaves running`, async () => {
      const { call, fake, log } = await drainSetup(action, DRAIN);
      const res = await call(OP_EXECUTE);
      expect(res).toMatchObject({ error: false, json: { exitCode: 0, failedStep: null, drain: { end: "idle" } } });
      expect(log).toEqual(["drain", "dev1 waiting", "end drain", `make ${action}`]);
      expect(fake.runner.drain).toHaveBeenCalledWith({ opsRunId: "ops1", runner: RUNNER }, { team: "WT" });
    });

    it(`${action}: on ${GO_ON}, the command runs at once with no drain`, async () => {
      const { call, fake, log } = await drainSetup(action, GO_ON);
      expect((await call(OP_EXECUTE)).json).not.toHaveProperty("drain");
      expect(log).toEqual([`make ${action}`]);
      expect(fake.runner.drain).not.toHaveBeenCalled();
    });
  }

  it("runner of a project: on drain, the drain comes after watchtower install and before watchtower runner", async () => {
    const { call, fake, log } = await drainSetup("runner", DRAIN, { team: "NS" });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "idle" } });
    expect(log).toEqual([`watchtower install ${CONTRACT_VERSION}`, "drain", "dev1 waiting", "end drain", "watchtower runner"]);
    expect(fake.runner.drain).toHaveBeenCalledWith({ opsRunId: "ops1", runner: RUNNER }, { team: "NS" });
  });

  it("release with a follow-up: on drain, the drain comes after the pull and make install, and before the follow-up", async () => {
    const { call, log } = await drainSetup("release", DRAIN);
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "up", drain: { end: "idle" } });
    expect(log).toEqual(["git merge --ff-only origin/main", "make install", "drain", "dev1 waiting", "end drain", "make up"]);
  });

  it("release with no follow-up: no drain, and the summary says so", async () => {
    const PREV = "c".repeat(40);
    const { call, fake, log, tools } = await drainSetup("release", DRAIN, { over: { files: ["docs/x.md"], diffs: { [`${PREV}..${"b".repeat(40)}`]: ["packages/api/src/app.ts"] } } });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: null, drain: null });
    expect(log).toEqual(["git merge --ff-only origin/main", "make install"]);
    expect(fake.runner.drain).not.toHaveBeenCalled();
    await call(OP_HEALTH);
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    expect(tools.finished()!.summary).toContain("No step restarted the runner, so no drain ran.");
  });

  it("release: on drain, a run that starts after the check and before the follow-up gets the drain", async () => {
    const { call, fake, exec, log } = await drainSetup("release", DRAIN);
    const dev2 = run({ id: "dev2", kind: "dev", issue: "WT-8", status: "running" });
    // No run is running at the check of op_execute. dev2 starts during make install, and leaves running at the next
    // read of the drain.
    let reads = 0;
    fake.runs.list.mockImplementation(async () => {
      if (!exec.lines().includes("make install")) return [];
      if (++reads > 4) return [{ ...dev2, status: "waiting" }];
      return [dev2];
    });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "up", drain: { end: "idle" } });
    expect(log).toEqual(["git merge --ff-only origin/main", "make install", "drain", "end drain", "make up"]);
  });

  it("release: no drain when make install fails", async () => {
    const { call, fake, log } = await drainSetup("release", DRAIN, { over: { fail: { "make install": { exitCode: 1, output: "ERR\n" } } } });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 1, failedStep: "make install", drain: null });
    expect(log).toEqual(["git merge --ff-only origin/main", "make install"]);
    expect(fake.runner.drain).not.toHaveBeenCalled();
  });

  it("pull: no drain, also with an answer drain", async () => {
    const { call, fake, log } = await drainSetup("pull", DRAIN);
    expect((await call(OP_EXECUTE)).json).not.toHaveProperty("drain");
    expect(log).toEqual(["git merge --ff-only origin/main", "make install"]);
    expect(fake.runner.drain).not.toHaveBeenCalled();
  });

  it("runs make runner, make up and watchtower runner with DRAIN=0, with or without an answer", async () => {
    for (const [action, team, line] of [["runner", "WT", "make runner"], ["up", "WT", "make up"], ["release", "WT", "make up"], ["runner", "NS", "watchtower runner"]] as const) {
      for (const answer of [GO_ON, DRAIN]) {
        const { call, exec } = await drainSetup(action, answer, { team });
        await call(OP_EXECUTE);
        expect(exec.calls.find((c) => c.line === line)!.env, `${action} ${team} ${answer}`).toMatchObject({ DRAIN: "0", PATH: "/usr/bin" });
      }
    }
    // With no running run, no question: the command still runs with DRAIN=0.
    const { call, exec } = await opsSetup("up");
    await call(OP_EXECUTE);
    expect(exec.calls.find((c) => c.line === "make up")!.env).toMatchObject({ DRAIN: "0" });
    expect(exec.calls.find((c) => c.line === "make up")!.env).not.toHaveProperty("WATCHTOWER_RUN");
  });

  it("the messages of the drain go to the timeline of the ops run, and the summary names how the drain ended", async () => {
    const { call, fake, tools } = await drainSetup("up", DRAIN);
    await call(OP_EXECUTE);
    expect(drainTexts(fake)).toEqual([
      `The runner ${RUNNER} claims no run and resumes no run until 2026-10-28T10:20:00.000Z. It asks each running run to stop at a safe point. The drain waits for these running runs:`,
      "  dev1 WT-7 dev",
      "The drain ended: no run of team WT is running.",
    ]);
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The drain ended: no run of the team was running. Then the restart ran.");
  });

  it("the timeline of the ops run says a run that stopped at a safe point, with its note, before the end of the drain", async () => {
    const { call, fake } = await drainSetup("up", DRAIN);
    fake.runs.get.mockImplementation(async (id) => ({ ...running[0]!, id, status: "interrupted", error: drainedError("Step 2 of the handoff: the grill.") }));
    await call(OP_EXECUTE);
    expect(fake.runs.get).toHaveBeenCalledWith("dev1");
    expect(drainTexts(fake).slice(-2)).toEqual([
      "Stopped at a safe point: dev1 WT-7 dev. Note: Step 2 of the handoff: the grill.",
      "The drain ended: no run of team WT is running.",
    ]);
  });

  it("up: a drain that ends at its until names the runs that the restart cuts", async () => {
    const { call, clock, fake, log, tools } = await drainSetup("up", DRAIN);
    // Each list of the running runs takes 1 minute, and dev1 stays running.
    fake.runs.list.mockImplementation(async () => {
      clock.at += 60_000;
      return running;
    });
    const res = await call(OP_EXECUTE);
    expect(res.json.drain).toEqual({ end: "until", interrupted: ["dev1 WT-7 dev"], listed: true });
    expect(log).toEqual(["drain", "end drain", "make up"]);
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The drain ended at its until. The restart cut these runs in a turn: dev1 WT-7 dev.");
  });

  it("the drain posts its messages one after another, and the restart waits for them", async () => {
    const { call, fake, log } = await drainSetup("up", DRAIN);
    const first = deferred();
    const addMessage = fake.runs.addMessage.getMockImplementation()!;
    let held = false;
    fake.runs.addMessage.mockImplementation(async (runId, input) => {
      if (!held && !input.text.startsWith("The supervisor runs")) {
        held = true;
        await first.promise;
      }
      return addMessage(runId, input);
    });
    const res = call(OP_EXECUTE);
    await vi.waitFor(() => expect(drainTexts(fake)).toHaveLength(1));
    // drainRunner ends while the first message waits: the drain record is gone.
    await vi.waitFor(() => expect(log).toContain("end drain"));
    await settled();
    expect(drainTexts(fake)).toHaveLength(1);
    expect(log).not.toContain("make up");
    first.resolve();
    expect((await res).error).toBe(false);
    expect(drainTexts(fake)).toHaveLength(3);
    expect(log.at(-1)).toBe("make up");
  });

  it("Force on the drain line: the drain ends removed, the restart runs at once, and the summary says so", async () => {
    const { call, fake, drain, log, tools } = await drainSetup("runner", DRAIN, { lists: 100 });
    fake.runner.get.mockImplementation(async ({ team } = { team: "WT" }) => {
      const state = { team, report: null, lease: { runner: RUNNER, pid: 4242, expiresAt: "2026-10-28T11:00:00.000Z" }, drain: drain.record, heartbeatAt: null };
      // The read after the write of the record: Force removed it.
      if (drain.record) drain.record = null;
      return state;
    });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "removed" } });
    expect(log).toEqual(["drain", "make runner"]);
    expect(drainTexts(fake)).toContain("A person ended the drain.");
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The drain record was removed or replaced, for example by Force on the Ops page. Then the restart ran.");
  });

  // Stop on the drain line (WT-997): the api sets stopAt, the drain removes the record and ends stopped, and op_execute
  // skips the restart step and each step after it.
  const stopOnRead = (s: Awaited<ReturnType<typeof drainSetup>>) =>
    s.fake.runner.get.mockImplementation(async ({ team } = { team: "WT" }) => {
      const lease = { runner: RUNNER, pid: 4242, expiresAt: "2026-10-28T11:00:00.000Z" };
      // The read after the write of the record: a person pressed Stop.
      if (s.drain.record) s.drain.record = { ...s.drain.record, stopAt: "2026-10-28T10:01:00.000Z" };
      return { team, report: null, lease, drain: s.drain.record, heartbeatAt: null };
    });

  for (const [action, team, steps] of [
    ["runner", "WT", ["drain", "end drain"]],
    ["up", "WT", ["drain", "end drain"]],
    ["runner", "NS", [`watchtower install ${CONTRACT_VERSION}`, "drain", "end drain"]],
  ] as const) {
    it(`${action} of ${team}: Stop on the drain line skips the restart, and the op ends failed with "Stopped by the user."`, async () => {
      const s = await drainSetup(action, DRAIN, { lists: 100, team });
      stopOnRead(s);
      const { call, fake, log, tools } = s;
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, stopped: true, drain: { end: "stopped" } });
      expect(res.json.drainNote).toBe('A person stopped the drain on the Ops page, so the restart and each step after it did not run (stopped true). Call op_finish with status failed and the summary "Stopped by the user."');
      expect(log).toEqual(steps);
      expect(fake.runner.endDrain).toHaveBeenCalledWith({ team, since: "2026-10-28T10:00:00.000Z" });
      expect(drainTexts(fake).at(-1)).toBe("A person stopped the drain. The restart does not run.");
      // done needs the restart.
      const done = await call(OP_FINISH, { status: "done", summary: "Done." });
      expect(done.error).toBe(true);
      expect(done.text).toContain('Use status failed with the summary "Stopped by the user."');
      expect((await call(OP_FINISH, { status: "failed", summary: "Stopped by the user." })).error).toBe(false);
      const summary = tools.finished()!.summary;
      expect(summary.startsWith("Stopped by the user.")).toBe(true);
      expect(summary).toContain("A person stopped the drain on the Ops page, so the restart did not run.");
      expect(tools.finished()!.followUp).toBeNull();
    });
  }

  it("release: Stop on the drain line keeps the pulled checkout, and the release names the follow-up that did not run", async () => {
    const s = await drainSetup("release", DRAIN, { lists: 100 });
    stopOnRead(s);
    const { call, log, tools } = s;
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, followUp: "up", stopped: true, stoppedStep: "make up", drain: { end: "stopped" } });
    expect(res.json.outputTail).toContain("A person stopped the drain, so make up did not run.");
    expect(log).toEqual(["git merge --ff-only origin/main", "make install", "drain", "end drain"]);
    // No op_health: a stopped release fails with no health read.
    const end = await call(OP_FINISH, { status: "failed", summary: "Stopped by the user." });
    expect(end.error).toBe(false);
    expect(end.json).toMatchObject({ status: "failed", followUp: "up" });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("up");
    expect(finished.release).toMatchObject({ status: "failed", failedStep: "make up" });
    expect(finished.summary.split("\n\n")[0]).toBe("Failed at make up: a person stopped the drain. Next: start the follow-up up with its button on the Ops page.");
    expect(finished.summary).toContain("The pull and make install happened. The follow-up up did not run. Nothing was reset or rolled back. Start the follow-up with its button on the Ops page.");
    expect(finished.summary).toContain("A person stopped the drain on the Ops page, so the restart did not run.");
    expect(finished.summary).toContain("Nothing rolled back.");
  });

  it("release: Force on the drain line ends the drain removed, the follow-up runs at once, and the release ends done", async () => {
    const { call, fake, drain, log, tools } = await drainSetup("release", DRAIN, { lists: 100 });
    fake.runner.get.mockImplementation(async ({ team } = { team: "WT" }) => {
      const state = { team, report: null, lease: { runner: RUNNER, pid: 4242, expiresAt: "2026-10-28T11:00:00.000Z" }, drain: drain.record, heartbeatAt: null };
      // The read after the write of the record: Force removed it.
      if (drain.record) drain.record = null;
      return state;
    });
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, followUp: "up", drain: { end: "removed" } });
    expect(res.json).not.toHaveProperty("stopped");
    expect(log).toEqual(["git merge --ff-only origin/main", "make install", "drain", "make up"]);
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(drainTexts(fake)).toContain("A person ended the drain.");
    await call(OP_HEALTH);
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    const finished = tools.finished()!;
    expect(finished.release).toMatchObject({ status: "done" });
    expect(finished.summary).toContain("The drain record was removed or replaced, for example by Force on the Ops page. Then the restart ran.");
  });

  it("another drain replaces the drain record: the restart runs, and the summary names no single cause", async () => {
    const { call, fake, drain, log, tools } = await drainSetup("runner", DRAIN, { lists: 100 });
    fake.runner.get.mockImplementation(async ({ team } = { team: "WT" }) => {
      const lease = { runner: RUNNER, pid: 4242, expiresAt: "2026-10-28T11:00:00.000Z" };
      // The read after the write of the record: another drain wrote a record with another since.
      const record = drain.record ? { ...drain.record, since: "2026-10-28T10:05:00.000Z" } : null;
      return { team, report: null, lease, drain: record, heartbeatAt: null };
    });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "removed" } });
    expect(log).toEqual(["drain", "make runner"]);
    expect(drainTexts(fake)).toContain("Another drain replaced the drain record.");
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The drain record was removed or replaced, for example by Force on the Ops page. Then the restart ran.");
    expect(tools.finished()!.summary).not.toContain("A person ended the drain");
  });

  // make up stops the runs of each team, and the drain waits only for the runs of the team of the supervisor. The release
  // of the fake is the first release, so its follow-up is make up.
  for (const action of ["up", "release"] as const) {
    it(`${action}: on drain with only a run of another team running, the timeline and the summary name it as not drained`, async () => {
      const { call, fake, log, tools } = await drainSetup(action, DRAIN);
      const ns1 = run({ id: "ns1", kind: "dev", issue: "NS-3", status: "running" });
      fake.runs.list.mockImplementation(async (params) => (params?.team === "WT" ? [] : [ns1]));
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "skipped" } });
      expect(log.at(-1)).toBe("make up");
      expect(fake.runner.drain).not.toHaveBeenCalled();
      expect(drainTexts(fake)).toEqual([
        "The drain waits only for the runs of team WT. It does not wait for these running runs of other teams: ns1 (dev, NS-3).",
        "No drain: no run of team WT is running. The restart runs at once.",
        "The restart stops the turns of these running runs of other teams: ns1 (dev, NS-3).",
      ]);
      await call(OP_HEALTH);
      expect((await call(OP_FINISH, { status: "done", summary: "Test." })).error).toBe(false);
      const summary = tools.finished()!.summary;
      expect(summary).toContain("The drain did not wait for these running runs of other teams, and the restart stopped their turns: ns1 (dev, NS-3).");
      expect(summary).not.toMatch(/no run (is|was) running/);
    });
  }

  // make runner restarts only the runner of the team: the api does not restart, and the runner of another team goes on.
  it("release with the follow-up make runner: on drain, the timeline and the summary name no run of another team", async () => {
    const PREV = "c".repeat(40);
    const { call, fake, log, tools } = await drainSetup("release", DRAIN, { over: { diffs: { [`${PREV}..${"b".repeat(40)}`]: ["packages/runner/src/ops.ts"] } } });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
    const ns1 = run({ id: "ns1", kind: "dev", issue: "NS-3", status: "running" });
    fake.runs.list.mockImplementation(async (params) => (params?.team === "WT" ? [] : [ns1]));
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "runner", drain: { end: "skipped" } });
    expect(log.at(-1)).toBe("make runner");
    const timeline = drainTexts(fake).join("\n");
    expect(timeline).toContain("No drain: no run of team WT is running. The restart runs at once.");
    expect(timeline).not.toContain("ns1");
    expect(timeline).not.toContain("The restart stop");
    await call(OP_HEALTH);
    expect((await call(OP_FINISH, { status: "failed", summary: "Test." })).error).toBe(false);
    const summary = tools.finished()!.summary;
    expect(summary).toContain("No drain ran.");
    expect(summary).not.toContain("ns1");
    expect(summary).not.toContain("the restart stop");
  });

  it("up: a run of another team that ends during the drain is not in the summary as stopped by the restart", async () => {
    const { call, fake, tools } = await drainSetup("up", DRAIN);
    const ns1 = run({ id: "ns1", kind: "dev", issue: "NS-3", status: "running" });
    // dev1 runs for 3 lists of the team. ns1 is only in the first list of each team, the list at the start of the drain:
    // it ends during the drain.
    const list = fake.runs.list.getMockImplementation()!;
    let everyTeam = 0;
    fake.runs.list.mockImplementation(async (params) => {
      const runs = await list(params);
      return params?.team === undefined && ++everyTeam <= 1 ? [...runs, ns1] : runs;
    });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "idle" } });
    expect(drainTexts(fake)[0]).toBe("The drain waits only for the runs of team WT. It does not wait for these running runs of other teams: ns1 (dev, NS-3).");
    expect(drainTexts(fake).join("\n")).not.toContain("The restart stops the turns");
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).not.toContain("ns1");
    expect(tools.finished()!.summary).not.toContain("the restart stopped their turns");
  });

  it("up: when the list of each team after the drain fails, the timeline and the summary say so", async () => {
    const { call, fake, log, tools } = await drainSetup("up", DRAIN);
    const list = fake.runs.list.getMockImplementation()!;
    fake.runs.list.mockImplementation(async (params) => {
      if (params?.team === undefined && log.includes("end drain")) throw new Error("the api did not answer");
      return list(params);
    });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "idle" } });
    expect(log.at(-1)).toBe("make up");
    expect(drainTexts(fake).at(-1)).toBe("The supervisor cannot list the running runs of other teams, so the restart can stop runs that the drain does not name.");
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The supervisor could not list the running runs of other teams after the drain, so the restart can have stopped runs that the summary does not name.");
  });

  it("no live lease: no drain record, and the restart runs at once", async () => {
    const { call, fake, lease, log } = await drainSetup("up", DRAIN);
    lease.holder = null;
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "skipped" } });
    expect(log).toEqual(["make up"]);
    expect(fake.runner.drain).not.toHaveBeenCalled();
    expect(drainTexts(fake)).toEqual(["No drain: no runner holds a lease that has not expired. The restart runs at once."]);
  });

  it("a drain that throws does not stop the restart", async () => {
    const { call, fake, log, tools } = await drainSetup("up", DRAIN);
    vi.mocked(drainRunner).mockRejectedValueOnce(new Error("the drain broke"));
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "failed", error: "the drain broke" } });
    expect(log).toEqual(["make up"]);
    expect(drainTexts(fake)).toEqual(["The drain failed: the drain broke. The restart runs at once."]);
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("The drain failed: the drain broke. The restart ran at once.");
  });

  // The real client parses the body of the write with RunnerDrain, and throws on a body that it cannot read.
  it("a write of the drain record that gives a body the contract cannot read: no drain, no removal, and the restart runs", async () => {
    // dev1 runs for each list of the team: no drain list runs, and the lists of the team of up must not log its end.
    const { call, fake, log } = await drainSetup("up", DRAIN, { lists: 9 });
    // A body with no since and no until: the parse of the real client throws. The drain knows no since, so it sends no
    // removal: a record that the api stored ends at its until.
    fake.runner.drain.mockImplementation(async (input) => RunnerDrain.parse(input));
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "skipped" } });
    expect(log).toEqual(["make up"]);
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(drainTexts(fake).at(-1)).toMatch(/^No drain: the write of the drain record failed \(.+\)\. The restart runs at once\. A record that the api stored ends at its until\.$/s);
  });

  it(`takes the newest answer ${GO_ON} or ${DRAIN} of this run`, async () => {
    const { call, fake, log } = await drainSetup("up", DRAIN);
    // The answer of another run is the newest: only the answers of this run count.
    const other = question({ id: "q-other", runId: "other", status: "answered", answer: { optionKey: DRAIN, text: null, answeredBy: "greg", answeredAt: "2026-10-28T10:02:00.000Z", via: null } });
    fake.questions.list.mockResolvedValue([answeredAt(DRAIN, "2026-10-28T10:00:00.000Z"), answeredAt(GO_ON, "2026-10-28T10:01:00.000Z"), other]);
    await call(OP_EXECUTE);
    expect(log).toEqual(["make up"]);
  });

  // Only an answer to the go-on question counts, in its form since WT-822 or before it.
  it(`does not count the newest answer ${GO_ON} or ${STOP} to another question, and counts the go-on question with only ${GO_ON} and ${STOP}`, async () => {
    const other = (optionKey: string, keys: string[]) => ({
      ...answeredAt(optionKey, "2026-10-28T10:01:00.000Z"),
      id: `q-other-${optionKey}`,
      options: keys.map((key) => ({ key, label: key, description: null })),
    });
    for (const answer of [other(GO_ON, [GO_ON, "other"]), other(STOP, [STOP, "other"]), other(GO_ON, [GO_ON, DRAIN, STOP, "other"])]) {
      const { call, fake, log } = await drainSetup("up", DRAIN);
      fake.questions.list.mockResolvedValue([answer]);
      vi.mocked(drainRunner).mockClear();
      const res = await call(OP_EXECUTE);
      expect(res.json, answer.id).toMatchObject({ exitCode: 0, drain: { end: "idle" } });
      expect(drainRunner).toHaveBeenCalledTimes(1);
      expect(log.slice(-4)).toEqual(["drain", "dev1 waiting", "end drain", "make up"]);
    }
    for (const [answer, ran] of [[GO_ON, ["make up"]], [STOP, []]] as const) {
      const { call, fake, log } = await drainSetup("up", DRAIN);
      fake.questions.list.mockResolvedValue([answered(answer, "ops1", [GO_ON, STOP].map((key) => ({ key, label: key, description: null })))]);
      await call(OP_EXECUTE);
      expect(log, answer).toEqual(ran);
    }
  });

  it(`a newer answer ${STOP} overrides an older ${DRAIN}`, async () => {
    const { call, fake, log } = await drainSetup("up", DRAIN);
    fake.questions.list.mockResolvedValue([answeredAt(DRAIN, "2026-10-28T10:00:00.000Z"), answeredAt(STOP, "2026-10-28T10:01:00.000Z")]);
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(true);
    expect(res.text).toContain("Nothing ran.");
    expect(log).toEqual([]);
  });

  it("a write of the drain record that fails: the summary names no cause, and the timeline gives it", async () => {
    // dev1 runs for each list of the team: no drain list runs, and the lists of the team of up must not log its end.
    const { call, fake, log, tools } = await drainSetup("up", DRAIN, { lists: 9 });
    fake.runner.drain.mockRejectedValue(new ApiRequestError(400, { error: "the runner holds no lease" }));
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, drain: { end: "skipped" } });
    expect(log).toEqual(["make up"]);
    expect(fake.runner.endDrain).not.toHaveBeenCalled();
    expect(drainTexts(fake).at(-1)).toMatch(/^No drain: the write of the drain record failed \(.+\)\. The restart runs at once\. A record that the api stored ends at its until\.$/);
    await call(OP_FINISH, { status: "failed", summary: "Test." });
    expect(tools.finished()!.summary).toContain("No drain ran. The restart ran at once. The timeline of the run says why.");
    expect(tools.finished()!.summary).not.toContain("the api did not answer");
  });

  it("drainEndLine of a skipped drain names no cause", () => {
    expect(drainEndLine({ end: "skipped" })).toBe("No drain ran. The restart ran at once. The timeline of the run says why.");
  });

  it("drainEndLine of a removed drain names no single cause: a person, or another drain", () => {
    expect(drainEndLine({ end: "removed" })).toBe("The drain record was removed or replaced, for example by Force on the Ops page. Then the restart ran.");
    expect(drainEndLine({ end: "stopped" })).toBe("A person stopped the drain on the Ops page, so the restart did not run.");
  });

  it("drainEndLine names the runs that the restart cuts at until", () => {
    expect(drainEndLine({ end: "until", interrupted: ["dev1 WT-7 dev"], listed: true })).toBe("The drain ended at its until. The restart cut these runs in a turn: dev1 WT-7 dev.");
  });

  it("drainEndLine hedges the cut runs when the list of the running runs failed at until", () => {
    expect(drainEndLine({ end: "until", interrupted: ["dev1 WT-7 dev"], listed: false })).toBe(
      "The drain ended at its until, with no list of the running runs. The restart cut each of these runs of the last list that was still in a turn: dev1 WT-7 dev.",
    );
    expect(drainEndLine({ end: "until", interrupted: [], listed: false })).toBe(
      "The drain ended at its until, with no list of the running runs. No run of the last list was still in a turn.",
    );
  });
});

// The supervisor of a team other than WT (ADR 0033, Ops): its checks read only the runs and the lease of its team.
describe("the team of the supervisor", () => {
  it("op_check lists only the running runs of the team", async () => {
    const { call, fake } = await opsSetup("runner", {}, { team: "NS" });
    fake.runs.list.mockResolvedValue([run({ id: "ns1", kind: "dev", issue: "NS-3", status: "running" })]);
    expect((await call(OP_CHECK)).json.runningRuns).toEqual([{ id: "ns1", kind: "dev", issue: "NS-3", watchId: "w1" }]);
    expect(fake.runs.list.mock.calls).toEqual([[{ status: "running", team: "NS" }]]);
  });

  it("op_execute and op_health read the runner lease of the team", async () => {
    const { call, fake } = await opsSetup("runner", {}, { team: "NS" });
    expect((await call(OP_EXECUTE)).error).toBe(false);
    await call(OP_HEALTH);
    expect(fake.runner.get.mock.calls[0]).toEqual([{ team: "NS" }]);
    expect(fake.runner.get.mock.calls.slice(1).every(([o]) => (o as { team?: string }).team === "NS")).toBe(true);
    expect(fake.runner.get.mock.calls.length).toBeGreaterThan(1);
  });

  // up and release restart the api that the runner of each team uses. The drain waits only for the runs of the team
  // of the supervisor, so each run says whether the drain waits for it. The list of the team gives it.
  for (const action of ["up", "release"] as const) {
    it(`op_check of ${action} lists the running runs of each team, and marks the runs that the drain waits for`, async () => {
      const { call, fake, exec } = await opsSetup(action);
      const ns1 = run({ id: "ns1", kind: "dev", issue: "NS-3", status: "running" });
      fake.runs.list.mockImplementation(async (params) => (params?.team === "WT" ? running : [...running, ns1]));
      expect((await call(OP_CHECK)).json.runningRuns).toEqual([
        { id: "dev1", kind: "dev", issue: "WT-7", watchId: "w1", drainWaits: true },
        { id: "ns1", kind: "dev", issue: "NS-3", watchId: "w1", drainWaits: false },
      ]);
      expect(exec.lines().filter((l) => !isRead(l))).toEqual(fetches(action));
      expect(fake.runs.list.mock.calls).toEqual([[{ status: "running" }], [{ status: "running", team: "WT" }]]);
    });
  }

  it("op_check of pull lists only the running runs of the team", async () => {
    const { call, fake } = await opsSetup("pull");
    await call(OP_CHECK);
    expect(fake.runs.list.mock.calls).toEqual([[{ status: "running", team: "WT" }]]);
  });

  it("is WT by default", async () => {
    const { call, fake } = await opsSetup("runner");
    await call(OP_CHECK);
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    expect(fake.runs.list).toHaveBeenCalledWith({ status: "running", team: "WT" });
    expect(fake.runner.get.mock.calls.every(([o]) => (o as { team?: string }).team === "WT")).toBe(true);
  });
});

// The second wall after the check of op_execute: the steps take only a contract that matches CONTRACT_PATTERN.
describe("executeProjectRunner", () => {
  it("throws for a contract that is not 64 lowercase hex characters, and runs nothing", async () => {
    const exec = fakeExec();
    const ops = createOps({ exec: exec.exec, cwd: "/nowhere", env: {} });
    await expect(ops.executeProjectRunner("C".repeat(64))).rejects.toThrow("is not 64");
    await expect(ops.executeProjectInstall("C".repeat(64))).rejects.toThrow("is not 64");
    expect(exec.exec).not.toHaveBeenCalled();
  });

  // The supervisor runs the install, waits for the running runs of the team, then starts the runner.
  it("runs only watchtower install with executeProjectInstall, and only watchtower runner with executeProjectStart", async () => {
    const exec = fakeExec();
    const ops = createOps({ exec: exec.exec, cwd: "/nowhere", env: {} });
    expect(await ops.executeProjectInstall(CONTRACT_VERSION)).toMatchObject({ exitCode: 0, failedStep: null });
    expect(exec.lines()).toEqual([`watchtower install ${CONTRACT_VERSION}`]);
    expect(exec.exec.mock.calls[0]![2]).toMatchObject({ timeout: INSTALL_TIMEOUT_MS });
    expect(await ops.executeProjectStart()).toMatchObject({ exitCode: 0, failedStep: null });
    expect(exec.lines()).toEqual([`watchtower install ${CONTRACT_VERSION}`, "watchtower runner"]);
    expect(exec.exec.mock.calls[1]![2]).not.toHaveProperty("timeout");
  });
});

// The bin starts the runner with the cwd packages/runner of its package (watchtower runner).
describe("runnerPackageDigest", () => {
  it("is the DIGEST of the package of the runner of .data/runner.pid, and null with no runner or no DIGEST", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "ops-"));
    const pkg = await mkdtemp(join(tmpdir(), "package-"));
    onTestFinished(() => Promise.all([rm(checkout, { recursive: true, force: true }), rm(pkg, { recursive: true, force: true })]).then(() => {}));
    await mkdir(join(pkg, "packages", "runner"), { recursive: true });
    await mkdir(join(checkout, ".data"));
    const ops = createOps({ exec: fakeExec().exec, cwd: checkout, env: {} });
    expect(await ops.runnerPackageDigest()).toBeNull();
    const child = spawn("sleep", ["30"], { cwd: join(pkg, "packages", "runner"), stdio: "ignore" });
    onTestFinished(() => void child.kill("SIGKILL"));
    await writeFile(join(checkout, ".data", "runner.pid"), `${child.pid}\n`);
    expect(await ops.runnerPackageDigest()).toBeNull();
    const digest = "d".repeat(64);
    await writeFile(join(pkg, "DIGEST"), `${digest}\n`);
    expect(await ops.runnerPackageDigest()).toBe(digest);
    await writeFile(join(pkg, "DIGEST"), "not a digest\n");
    expect(await ops.runnerPackageDigest()).toBeNull();
  });
});

describe("op_execute of pull", () => {
  it("refuses with the reason when the state changed after op_check, and runs nothing", async () => {
    const cases = [
      [{ branch: "feature" }, "The checkout is on feature, not on main."],
      [{ changed: ["packages/api/src/app.ts"] }, "The checkout has changes to tracked files: packages/api/src/app.ts."],
    ] as const;
    for (const [change, reason] of cases) {
      const { call, exec } = await opsSetup("pull");
      expect((await call(OP_CHECK)).json.pullBlockers).toEqual([]);
      Object.assign(exec.state, change);
      const res = await call(OP_EXECUTE);
      expect(res).toMatchObject({ error: true });
      expect(res.text).toContain(reason);
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, FETCH]);
    }
  });

  it("gives the changed files and the follow-up of a fast-forward", async () => {
    const { call } = await opsSetup("pull", { files: ["packages/runner/src/runner.ts", "packages/runner/package.json"] });
    expect((await call(OP_EXECUTE)).json).toMatchObject({
      exitCode: 0,
      changedFiles: ["packages/runner/src/runner.ts", "packages/runner/package.json"],
      headMoved: true,
      followUp: "runner",
    });
  });

  // The merge fails: the result has the git output, and nothing resets, stashes or forces.
  it("stops at a merge that fails, and runs no other git command", async () => {
    const { call, exec } = await opsSetup("pull", {
      fail: { "git merge --ff-only origin/main": { exitCode: 128, output: "fatal: Not possible to fast-forward, aborting.\n" } },
    });
    const res = await call(OP_EXECUTE);
    // A refused merge leaves HEAD at its place: no fast-forward.
    expect(res.json).toMatchObject({ exitCode: 128, failedStep: "git merge --ff-only origin/main", changedFiles: [], headMoved: false });
    expect(res.json.outputTail).toContain("fatal: Not possible to fast-forward, aborting.");
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, FETCH, "git merge --ff-only origin/main"]);
    expect(exec.lines().some((l) => /reset|stash|--force|checkout|rebase/.test(l))).toBe(false);
    const finish = await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(finish.error).toBe(true);
    await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
  });

  it("reports the fast-forward when make install fails, and a new pull runs the install again", async () => {
    const fail = { "make install": { exitCode: 1, output: "ERR_PNPM_FETCH_404 left-pad\n" } };
    const first = await opsSetup("pull", { fail });
    const res = await first.call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 1, failedStep: "make install", headMoved: true });
    await first.call(OP_FINISH, { status: "failed", summary: "make install failed." });
    const { summary } = first.tools.finished()!;
    expect(summary).toContain("`make install` exited with 1.");
    expect(summary).toContain("The fast-forward to origin/main happened, and make install failed. Nothing was reset.");
    expect(summary).toContain("ERR_PNPM_FETCH_404 left-pad");
    expect(first.exec.lines().some((l) => /reset|stash|--force/.test(l))).toBe(false);

    // A new pull run on the same checkout: the fast-forward is a no-op, and the install runs again.
    delete (first.exec.state.fail as Record<string, unknown>)["make install"];
    const second = first.make();
    const again = await callTool(second, OP_EXECUTE);
    expect(again.error).toBe(false);
    expect(again.json).toMatchObject({ exitCode: 0, changedFiles: [], headMoved: false, followUp: null });
    expect(first.exec.lines().filter((l) => l === "make install")).toHaveLength(2);
  });
  // A later pull is a no-op fast-forward with no changed files, so only this run can name the follow-up.
  it("names the follow-up of the fast-forward when make install fails", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["pnpm-lock.yaml"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 1, headMoved: true, followUp: "up" });
    expect((await call(OP_FINISH, { status: "failed", summary: "make install failed." })).json).toMatchObject({ followUp: "up" });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("up");
    expect(finished.summary).toContain("After the install succeeds, run up.");
  });
});

// The timeout of each pull step (ADR 0017). make up and make runner have none.
describe("the timeouts of the pull steps", () => {
  const MERGE = "git merge --ff-only origin/main";
  const TIMEOUTS: Record<string, number | undefined> = {
    [FETCH]: 60_000,
    [MERGE]: 60_000,
    "make install": 600_000,
    "make up": undefined,
    "make runner": undefined,
  };

  it("are 60 s for the fetch and the merge, and 10 min for make install", () => {
    expect([FETCH_TIMEOUT_MS, MERGE_TIMEOUT_MS, INSTALL_TIMEOUT_MS]).toEqual([60_000, 60_000, 600_000]);
  });

  // STEP_TIMEOUTS has the line of each step as its key: a change to the line of a pull step must change its key too.
  it("have a key for each line of the pull and of the release, and none for make up and make runner", () => {
    for (const action of ["pull", "release"] as const) {
      for (const line of commandLines(action)) expect(STEP_TIMEOUTS[line], `${action}: ${line}`).toBeGreaterThan(0);
    }
    for (const action of ["up", "runner"] as const) {
      for (const line of commandLines(action)) expect(STEP_TIMEOUTS[line], `${action}: ${line}`).toBeUndefined();
    }
  });

  for (const action of OpsAction.options) {
    it(`${action}: execute passes the timeout of each step to exec`, async () => {
      const { call, exec } = await opsSetup(action);
      expect((await call(OP_EXECUTE)).error).toBe(false);
      // The steps of execute: the commands after the fetch of op_execute, without the reads.
      const steps = exec.exec.mock.calls.filter(([file, args]) => !isRead([file, ...args].join(" ")));
      const executed = steps.slice(fetches(action).length);
      expect(executed.map(([file, args]) => [file, ...args].join(" "))).toEqual(executeLines(action));
      for (const [file, args, options] of executed) {
        const line = [file, ...args].join(" ");
        expect(options.timeout, `${action}: ${line}`).toBe(TIMEOUTS[line]);
      }
    });
  }

  for (const action of ["pull", "release"] as const) {
    for (const [step, after] of [
      [MERGE, ["make install"]],
      ["make install", ["make up"]],
    ] as const) {
      it(`${action}: a ${step} that times out stops the pull with it as failedStep, and the steps after it do not run`, async () => {
        const seconds = TIMEOUTS[step]! / 1000;
        const timedOut = { [step]: { exitCode: 124, output: `${step} timed out after ${seconds} s\n` } };
        const { call, exec, tools } = await opsSetup(action, { fail: timedOut });
        const res = await call(OP_EXECUTE);
        // The fake merge that times out does not move HEAD. After a timeout of make install, the fast-forward stays.
        expect(res.json).toMatchObject({ exitCode: 124, failedStep: step, headMoved: step === "make install" });
        expect(res.json.outputTail).toContain(`$ ${step}\n${step} timed out after ${seconds} s\n`);
        const lines = exec.lines().filter((l) => !isRead(l));
        expect(lines.at(-1)).toBe(step);
        for (const later of after) expect(lines).not.toContain(later);
        await call(OP_FINISH, { status: "failed", summary: "Timed out." });
        const fastForward = "The fast-forward to origin/main happened, and make install failed. Nothing was reset.";
        if (action === "pull") expect(tools.finished()!.summary.includes(fastForward)).toBe(step === "make install");
        // The merge updates the work tree before it moves HEAD, so a timeout can leave changes with HEAD at its place.
        // The supervisor restores them: the fake merge left none.
        expect(tools.finished()!.summary.includes("The failed merge left no changes to tracked files.")).toBe(step === MERGE);
      });
    }
  }

  // runner in a project (ADR 0033): the line of the install has the contract, so STEP_TIMEOUTS has no key for it.
  const INSTALL = `watchtower install ${CONTRACT_VERSION}`;

  it("runner in a project: watchtower install gets the timeout of make install, and watchtower runner none", async () => {
    const { call, exec } = await opsSetup("runner", {}, { team: "NS" });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0 });
    expect(exec.exec.mock.calls.map(([file, args, options]) => [[file, ...args].join(" "), options.timeout])).toEqual([
      [INSTALL, INSTALL_TIMEOUT_MS],
      ["watchtower runner", undefined],
    ]);
  });

  it("runner in a project: a watchtower install that times out is the failedStep, and watchtower runner does not run", async () => {
    const timedOut = { [INSTALL]: { exitCode: 124, output: `${INSTALL} timed out after 600 s\n` } };
    const { call, exec } = await opsSetup("runner", { fail: timedOut }, { team: "NS" });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 124, failedStep: INSTALL });
    expect(exec.lines()).toEqual([INSTALL]);
  });

  // A merge that moves HEAD and then exits with exitCode: 124 for a merge that the timeout stops after it moved
  // HEAD. The facts of the pull come from HEAD (ADR 0017). fails: the read of git that fails after the merge.
  const movesAndExits = (exec: ReturnType<typeof vi.fn<Exec>>, exitCode: number, fails: "rev-parse" | "diff" | null) => {
    const fake = exec.getMockImplementation()!;
    let merged = false;
    exec.mockImplementation(async (file, args, options) => {
      const line = [file, ...args].join(" ");
      if (merged && fails === "rev-parse" && line === "git rev-parse HEAD") return { exitCode: 128, output: "fatal: cannot read HEAD\n" };
      if (merged && fails === "diff" && line.startsWith(DIFF)) return { exitCode: 128, output: "fatal: bad object\n" };
      const result = await fake(file, args, options);
      if (line !== MERGE) return result;
      merged = true;
      return exitCode === 124 ? { exitCode, output: `${result.output}${MERGE} timed out after 60 s\n` } : result;
    });
  };
  const movesAndTimesOut = (exec: ReturnType<typeof vi.fn<Exec>>, fails: "rev-parse" | "diff" | null = null) => movesAndExits(exec, 124, fails);

  it("pull: a merge that moved HEAD and timed out gives the fast-forward, its files and its follow-up", async () => {
    const files = ["packages/runner/src/ops.ts"];
    const { call, exec, tools } = await opsSetup("pull", { files });
    movesAndTimesOut(exec.exec);
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE, headMoved: true, changedFiles: files, followUp: "runner" });
    expect(exec.lines()).not.toContain("make install");
    await call(OP_FINISH, { status: "failed", summary: "The merge timed out." });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("runner");
    expect(finished.summary).toContain(
      `The fast-forward to origin/main happened before \`${MERGE}\` stopped. Nothing was reset. A new pull runs make install. When the stopped merge left changes to tracked files, the new pull refuses until a person cleans them.`,
    );
    expect(finished.summary).not.toContain("runs the install again");
    expect(finished.summary).not.toContain("make install failed");
    expect(finished.summary).toContain("After the install succeeds, run runner.");
    expect(finished.summary).toContain(NOT_INSTALLED);
    expect(finished.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // The files are not known, so the follow-up is up and the summary says that the supervisor starts again (ADR 0017).
  it("pull: a merge that timed out keeps exit 124 when git cannot read HEAD after it, and the follow-up is up", async () => {
    const { call, exec, tools } = await opsSetup("pull", { files: ["pnpm-lock.yaml"] });
    movesAndTimesOut(exec.exec, "rev-parse");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE, followUp: "up" });
    expect(res.json.headMoved).toBeUndefined();
    expect(res.json.changedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: cannot read HEAD");
    await call(OP_FINISH, { status: "failed", summary: "The merge timed out." });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("up");
    expect(finished.summary).toContain(`git cannot read HEAD after \`${MERGE}\` stopped, so the fast-forward to origin/main can have happened.`);
    expect(finished.summary).toContain("After the install succeeds, run up.");
    expect(finished.summary).toContain(NOT_INSTALLED);
    expect(finished.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  it("pull: a merge that moved HEAD and timed out keeps exit 124 when git cannot read the diff after it, and the follow-up is up", async () => {
    const { call, exec, tools } = await opsSetup("pull", { files: ["pnpm-lock.yaml"] });
    movesAndTimesOut(exec.exec, "diff");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE, headMoved: true, followUp: "up" });
    expect(res.json.changedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: bad object");
    await call(OP_FINISH, { status: "failed", summary: "The merge timed out." });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("up");
    expect(finished.summary).toContain("After the install succeeds, run up. git cannot read the files of the merge, so the follow-up is up.");
    expect(finished.summary).toContain(NOT_INSTALLED);
    expect(finished.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // The files of a release come from a merge that exited 0 only (ADR 0023).
  it("release: a merge that moved HEAD and timed out gives the fast-forward, and no files", async () => {
    const prev = "c".repeat(40);
    const { call, exec, fake, tools } = await opsSetup("release", { files: ["docs/x.md"] });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: prev }), releaseItem({ prevSha: prev })]);
    movesAndTimesOut(exec.exec);
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE, headMoved: true, prevSha: prev });
    expect(res.json.changedFiles).toBeUndefined();
    expect(exec.lines()).not.toContain(`${DIFF} ${prev} HEAD`);
    // A release reads no diff of the fast-forward: its files come from the previous SHA. It reads only the paths that
    // origin/main adds, before the merge step.
    expect(exec.lines().filter((l) => l.startsWith(`${DIFF} `))).toEqual([ADDED, CHANGED]);
    await call(OP_FINISH, { status: "failed", summary: "The merge timed out." });
    const { summary } = tools.finished()!;
    expect(summary).toContain(
      `The fast-forward to origin/main happened before \`${MERGE}\` stopped. Nothing was reset. A new release runs make install. When the stopped merge left changes to tracked files, the new release refuses until a person cleans them.`,
    );
    expect(summary).toContain(`The files since the previous release are not known. ${NOT_INSTALLED}`);
    expect(summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
    expect(summary).not.toContain("Nothing was reset, stashed or forced.");
  });

  it("release: a merge that timed out, when git cannot read HEAD after it, says that the fast-forward can have happened", async () => {
    const prev = "c".repeat(40);
    const { call, exec, fake, tools } = await opsSetup("release", { files: ["docs/x.md"] });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: prev }), releaseItem({ prevSha: prev })]);
    movesAndTimesOut(exec.exec, "rev-parse");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 124, failedStep: MERGE, prevSha: prev });
    expect(res.json.headMoved).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: cannot read HEAD");
    await call(OP_FINISH, { status: "failed", summary: "The merge timed out." });
    const { summary } = tools.finished()!;
    expect(summary).toContain(`git cannot read HEAD after \`${MERGE}\` stopped, so the fast-forward to origin/main can have happened.`);
    expect(summary).toContain(NOT_INSTALLED);
    expect(summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // A merge that exited 0 and a read of git after it that fails: the steps go on, and the exit code stays 0. The
  // files are not known, so the follow-up is up and the summary says that the supervisor starts again (ADR 0017).
  it("pull: a merge that exited 0 keeps exit 0 when git cannot read the diff after it, and the follow-up is up", async () => {
    const { call, exec, tools } = await opsSetup("pull", { files: ["docs/x.md"] });
    movesAndExits(exec.exec, 0, "diff");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, followUp: "up" });
    expect(res.json.changedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: bad object");
    expect(exec.lines()).toContain("make install");
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    const finished = tools.finished()!;
    expect(finished).toMatchObject({ status: "done", followUp: "up" });
    expect(finished.summary).toContain("Follow-up: up. git cannot read the files of the merge, so the follow-up is up.");
    expect(finished.summary).not.toContain("The checkout was at origin/main already.");
    expect(finished.summary).toContain("The supervisor starts again on the new code after this run.");
  });

  it("pull: a merge that exited 0 keeps exit 0 when git cannot read HEAD after it, and the follow-up is up", async () => {
    const { call, exec, tools } = await opsSetup("pull", { files: ["docs/x.md"] });
    movesAndExits(exec.exec, 0, "rev-parse");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, followUp: "up" });
    expect(res.json.headMoved).toBeUndefined();
    expect(res.json.changedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: cannot read HEAD");
    expect(exec.lines()).toContain("make install");
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    const finished = tools.finished()!;
    expect(finished).toMatchObject({ status: "done", followUp: "up" });
    expect(finished.summary).toContain("The supervisor starts again on the new code after this run.");
  });

  // The merge exited 0, so the fast-forward happened, also when git cannot read HEAD after it.
  it("pull: a merge that exited 0, git cannot read HEAD after it, and make install fails: the follow-up is up", async () => {
    const { call, exec, tools } = await opsSetup("pull", { files: ["docs/x.md"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    movesAndExits(exec.exec, 0, "rev-parse");
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 1, failedStep: "make install", followUp: "up" });
    expect(res.json.headMoved).toBeUndefined();
    expect(res.json.changedFiles).toBeUndefined();
    await call(OP_FINISH, { status: "failed", summary: "make install failed." });
    const finished = tools.finished()!;
    expect(finished.followUp).toBe("up");
    expect(finished.summary).toContain("The fast-forward to origin/main happened, and make install failed.");
    expect(finished.summary).not.toContain("can have happened");
    expect(finished.summary).toContain("After the install succeeds, run up. git cannot read the files of the merge, so the follow-up is up.");
    expect(finished.summary).toContain(NOT_INSTALLED);
    expect(finished.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // The files of a release come from the previous SHA, so only headMoved is not known.
  it("release: a merge that exited 0 keeps exit 0 when git cannot read HEAD after it, and a failed install names the merge", async () => {
    const prev = "c".repeat(40);
    const { call, exec, fake, tools } = await opsSetup("release", { files: ["docs/x.md"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: prev }), releaseItem({ prevSha: prev })]);
    movesAndExits(exec.exec, 0, "rev-parse");
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 1, failedStep: "make install", prevSha: prev });
    expect(res.json.headMoved).toBeUndefined();
    expect(res.json.outputTail).toContain("fatal: cannot read HEAD");
    await call(OP_FINISH, { status: "failed", summary: "make install failed." });
    const { summary } = tools.finished()!;
    expect(summary).toContain("The merge to origin/main happened, and make install failed. Nothing was reset or rolled back.");
    expect(summary).not.toContain("a no-op");
  });
});

describe("the fetch of a pull", () => {
  const failedFetch = { [FETCH]: { exitCode: 128, output: "fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com\n" } };

  it("op_check fetches origin main before it reads the checkout, and counts against the fetched origin/main", async () => {
    const { call, exec } = await opsSetup("pull", { ahead: 0, behind: 0, fetched: { behind: 4 } });
    const { json } = await call(OP_CHECK);
    expect(json.checkout).toMatchObject({ ahead: 0, behind: 4 });
    expect(json.pullBlockers).toEqual([]);
    expect(exec.lines().indexOf(FETCH)).toBeLessThan(exec.lines().indexOf("git rev-list --left-right --count HEAD...origin/main"));
  });

  it("op_check gives a blocker with the git output when the fetch fails, and reads the other facts as before", async () => {
    const { call } = await opsSetup("pull", { branch: "feature", fail: failedFetch });
    const { json } = await call(OP_CHECK);
    expect(json.pullBlockers).toEqual([
      "git cannot fetch origin main: fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com.",
      "The checkout is on feature, not on main.",
    ]);
    expect(json.checkout).toEqual({ branch: "feature", changedFiles: [], ahead: 0, behind: 2, mergeInProgress: false, indexLock: { state: "none" } });
    expect(json.services).toEqual(HEALTHY);
  });

  it("op_execute runs the command as before when the fetch exits 0 and nothing blocks", async () => {
    const { call, exec } = await opsSetup("pull");
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...commandLines("pull")]);
  });

  it("op_execute refuses when the fetch fails, and runs nothing", async () => {
    const { call, exec, fake } = await opsSetup("pull", { fail: failedFetch });
    const res = await call(OP_EXECUTE);
    expect(res).toMatchObject({
      error: true,
      text: "The pull does not run: git cannot fetch origin main: fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com. Nothing ran.",
    });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH]);
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
  });

  it("gives no ahead blocker and runs the pull when the local commit is on origin/main after the fetch", async () => {
    const { call, exec } = await opsSetup("pull", { ahead: 1, behind: 0, fetched: { ahead: 0, behind: 3 } });
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([]);
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exitCode: 0, headMoved: true });
    expect(exec.lines()).toContain("git merge --ff-only origin/main");
  });

  it("op_check gives no ahead blocker when the fetch fails, because ahead counts against an old origin/main", async () => {
    const { call, tools } = await opsSetup("pull", { ahead: 1, fail: failedFetch });
    const { json } = await call(OP_CHECK);
    expect(json.pullBlockers).toEqual(["git cannot fetch origin main: fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com."]);
    expect(json.checkout).toMatchObject({ ahead: 1 });
    await call(OP_FINISH, { status: "failed", summary: "Failed." });
    expect(tools.finished()!.summary).not.toContain("commits that origin/main does not have");
  });

  it("op_finish names the failed fetch of op_execute after a clean op_check", async () => {
    const { call, tools, exec } = await opsSetup("pull");
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([]);
    exec.state.fail = failedFetch;
    expect((await call(OP_EXECUTE)).error).toBe(true);
    await call(OP_FINISH, { status: "failed", summary: "Failed." });
    expect(tools.finished()!.summary).toBe(
      "Failed.\n\nThe pull did not run. git cannot fetch origin main: fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com.",
    );
  });

  it("op_finish names the failed checkout read of op_execute after a clean op_check", async () => {
    const { call, tools, exec } = await opsSetup("pull");
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([]);
    exec.state.fail = { "git rev-parse --abbrev-ref HEAD": { exitCode: 128, output: "fatal: not a git repository" } };
    expect((await call(OP_EXECUTE)).error).toBe(true);
    await call(OP_FINISH, { status: "failed", summary: "Failed." });
    expect(tools.finished()!.summary).toContain("The pull did not run. git cannot read the checkout: git rev-parse --abbrev-ref HEAD exited with 128: fatal: not a git repository.");
  });

  it("op_check gives a blocker when the fetch times out, and the fetch has a timeout of 60 s", async () => {
    const timedOut = { [FETCH]: { exitCode: 124, output: "git fetch origin main timed out after 60 s\n" } };
    const { call, exec } = await opsSetup("pull", { fail: timedOut });
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual(["git cannot fetch origin main: git fetch origin main timed out after 60 s."]);
    const fetchCall = exec.exec.mock.calls.find(([file, args]) => [file, ...args].join(" ") === FETCH)!;
    expect(fetchCall[2].timeout).toBe(FETCH_TIMEOUT_MS);
    expect(FETCH_TIMEOUT_MS).toBe(60_000);
  });

  it("ends each fetch and checkout reason with one period, also when the git output ends with a period and a newline", async () => {
    const sshFail = { [FETCH]: { exitCode: 128, output: "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n" } };
    const notRepo = { "git rev-parse --abbrev-ref HEAD": { exitCode: 128, output: "fatal: not a git repository\n" } };
    const { call } = await opsSetup("pull", { fail: { ...sshFail, ...notRepo } });
    const { json } = await call(OP_CHECK);
    expect(json.pullBlockers).toEqual([
      "git cannot fetch origin main: fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
      "git cannot read the checkout: git rev-parse --abbrev-ref HEAD exited with 128: fatal: not a git repository.",
    ]);
    expect((await call(OP_EXECUTE)).text).toBe(
      "The pull does not run: git cannot fetch origin main: fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists. Nothing ran.",
    );
    const { call: call2, exec } = await opsSetup("pull", { fail: notRepo });
    expect((await call2(OP_EXECUTE)).text).toBe(
      "The pull does not run: git cannot read the checkout: git rev-parse --abbrev-ref HEAD exited with 128: fatal: not a git repository. Nothing ran.",
    );
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH]);
  });

  it("names no output in a fetch and checkout reason when git fails with no output", async () => {
    const silent = { [FETCH]: { exitCode: 128, output: "" }, "git rev-parse --abbrev-ref HEAD": { exitCode: 128, output: "\n" } };
    const { call } = await opsSetup("pull", { fail: silent });
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([
      "git cannot fetch origin main: git exited with 128.",
      "git cannot read the checkout: git rev-parse --abbrev-ref HEAD exited with 128: no output.",
    ]);
  });

  it("runner and up fetch nothing", async () => {
    for (const action of ["runner", "up"] as const) {
      const { call, exec } = await opsSetup(action);
      await call(OP_CHECK);
      await call(OP_EXECUTE);
      expect(exec.lines(), action).not.toContain(FETCH);
    }
  });
});

describe("the follow-up of a pull", () => {
  it("is up for a package.json outside packages/runner, the lockfile, pnpm-workspace.yaml, a migration, drizzle/, compose.yaml or a Dockerfile", () => {
    for (const f of [
      "package.json",
      "packages/api/package.json",
      "packages/web/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "packages/api/migrations/20261028192436_ops_follow_up.sql",
      "packages/api/drizzle/20261028192436_ops_follow_up.sql",
      "compose.yaml",
      "Dockerfile",
      "docker/web/Dockerfile",
    ]) {
      expect(pullFollowUp([f, "packages/runner/src/cli.ts"]), f).toBe("up");
    }
  });

  it("is runner when packages/runner changed and no up rule matches", () => {
    expect(pullFollowUp(["packages/runner/package.json", "packages/runner/src/ops.ts"])).toBe("runner");
    expect(pullFollowUp(["packages/runner/test/ops-tools.test.ts", "docs/runner.md"])).toBe("runner");
    expect(pullFollowUp(["packages/contract/src/schemas.ts"])).toBe("runner");
  });

  // The runner settings are in the store (ADR 0036): a settings file at the root of the checkout is no runner file.
  it("is none for a YAML file at the root that no up rule names", () => {
    expect(pullFollowUp(["watchtower.yaml"])).toBeNull();
    expect(pullFollowUp(["watchtower.yaml", "docs/runner.md"])).toBeNull();
    expect(pullFollowUp(["docs/runner.md"])).toBeNull();
    expect(pullFollowUp(["settings.yaml"])).toBeNull();
    expect(pullFollowUp(["settings.yaml", "packages/api/src/app.ts", "docs/runner.md"])).toBeNull();
    expect(pullFollowUp(["settings.yaml", "compose.yaml"])).toBe("up");
  });

  it("is none for changes that the api and the web app reload", () => {
    expect(pullFollowUp(["packages/api/src/app.ts", "packages/web/src/App.tsx", "docs/stack.md"])).toBeNull();
    expect(pullFollowUp([])).toBeNull();
  });

  it("goes into op_finish done, also when the agent gives none", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["pnpm-lock.yaml", "packages/runner/src/ops.ts"] });
    await call(OP_EXECUTE);
    expect((await call(OP_FINISH, { status: "done", summary: "Pulled 2 files." })).json).toMatchObject({ followUp: "up" });
    expect(tools.finished()).toEqual({
      status: "done",
      followUp: "up",
      summary: "Pulled 2 files.\n\nThe fast-forward changed 2 files.\n\nFollow-up: up. The pull changed the dependencies or the image of the stack. They take effect after up.\n\nThe pull changed the supervisor. The supervisor starts again on the new code after this run.",
    });
  });

  it("says 1 file, not 1 files, for a fast-forward that changed one file", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["docs/x.md"] });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).toBe("Pulled.\n\nThe fast-forward changed 1 file.");
  });
});

describe("changesSupervisor", () => {
  it("is true for the files that the supervisor loads: its code, the contract, its dependencies, the tsconfig files of tsx and its loop", () => {
    for (const f of ["packages/runner/src/ops.ts", "packages/contract/src/schemas.ts", "packages/runner/package.json", "packages/runner/tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml"]) {
      expect(changesSupervisor([f]), f).toBe(true);
    }
    // The loop runs scripts/supervisor-loop again before it starts the supervisor again.
    expect(changesSupervisor(["scripts/supervisor-loop"])).toBe(true);
    // Each make command reads the Makefile again.
    for (const f of ["packages/runner/test/ops.test.ts", "packages/api/tsconfig.json", "Makefile"]) {
      expect(changesSupervisor([f]), f).toBe(false);
    }
  });
});

describe("a pull that changes the supervisor", () => {
  const fact = "The pull changed the supervisor. The supervisor starts again on the new code after this run.";

  it("says in the summary that the supervisor starts again, for each file of the code of the runner package, its dependencies and the contract", async () => {
    for (const f of [
      "packages/runner/src/supervisor.ts",
      "packages/runner/src/ops.ts",
      "packages/runner/src/ops-tools.ts",
      "packages/runner/src/prompts.ts",
      "packages/runner/src/runner.ts",
      "packages/runner/src/contract-check.ts",
      "packages/runner/src/disk.ts",
      "packages/contract/src/schemas.ts",
      "packages/runner/package.json",
      "packages/runner/tsconfig.json",
    ]) {
      const { call, tools } = await opsSetup("pull", { files: [f, "docs/stack.md"] });
      await call(OP_EXECUTE);
      await call(OP_FINISH, { status: "done", summary: "Pulled." });
      expect(tools.finished()!.summary, f).toContain(fact);
      expect(tools.finished()!.summary, f).not.toContain("make supervisor");
      expect(tools.supervisorChange(), f).toBe("installed");
      // The restart of the supervisor is not an ops action, so it is no follow-up.
      expect(tools.finished()!.followUp, f).toBe("runner");
    }
  });

  it("says it for a change to the lockfile, with the follow-up up", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["pnpm-lock.yaml"] });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()).toMatchObject({ followUp: "up", summary: expect.stringContaining(fact) });
    expect(tools.supervisorChange()).toBe("installed");
  });

  // A new start on the new code with the old node_modules can fail to import, and then the loop ends with no
  // supervisor. So the old supervisor stays until a make install succeeds.
  it("does not restart, and says that the supervisor keeps its old code, when make install fails after the fast-forward", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["packages/runner/src/x.ts", "pnpm-lock.yaml"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "make install failed." });
    const { summary } = tools.finished()!;
    expect(summary).toContain(`The pull changed the supervisor. ${NOT_INSTALLED}`);
    expect(summary).not.toContain(SUPERVISOR_RESTART);
    expect(summary).not.toContain(fact);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // The supervisor gives restartPending after a run whose make install did not succeed.
  it("restarts after a pull whose make install succeeds, with no file of the supervisor, when an earlier make install failed", async () => {
    const { call, tools } = await opsSetup("pull", { behind: 0 }, { restartPending: true });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).toContain(`An earlier pull or release changed the supervisor, and the make install of this run succeeded. ${SUPERVISOR_RESTART}`);
    expect(tools.supervisorChange()).toBe("installed");
  });

  it("does not restart on an earlier change when the make install of this pull fails too", async () => {
    const { call, tools } = await opsSetup("pull", { behind: 0, fail: { "make install": { exitCode: 1, output: "ERR\n" } } }, { restartPending: true });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "make install failed." });
    expect(tools.finished()!.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBeNull();
  });

  it("says to run make supervisor when the supervisor is not in the loop", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["packages/runner/src/ops.ts"] }, { inLoop: false });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).toContain(`The pull changed the supervisor. ${NOT_IN_LOOP}`);
    expect(tools.finished()!.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("installed");
  });

  // Each make command reads the Makefile again, so a change to it needs no new start and no make supervisor.
  it("does not say make supervisor, and restarts nothing, when the pull changes only the Makefile", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["Makefile"] });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).not.toContain("make supervisor");
    expect(tools.finished()!.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBeNull();
  });

  // The loop runs the new scripts/supervisor-loop at the new start of the supervisor.
  it("restarts, and does not say make supervisor, when the pull changes scripts/supervisor-loop", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["scripts/supervisor-loop"] });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).toContain(fact);
    expect(tools.finished()!.summary).not.toContain("make supervisor");
    expect(tools.supervisorChange()).toBe("installed");
  });

  it("does not say it when the pull changed no file that the supervisor loads", async () => {
    const { call, tools } = await opsSetup("pull", { files: ["packages/runner/test/runs.test.ts", "packages/runner/eval/extraction/run.ts", "packages/api/src/app.ts", "docs/runner.md"] });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "done", summary: "Pulled." });
    expect(tools.finished()!.summary).not.toContain("make supervisor");
    expect(tools.finished()!.summary).not.toContain("The supervisor starts again");
    expect(tools.supervisorChange()).toBeNull();
  });

  it("does not say it, and restarts nothing, when op_execute did not run", async () => {
    const { call, tools } = await opsSetup("pull", { branch: "feature", files: ["packages/runner/src/ops.ts"] });
    await call(OP_FINISH, { status: "failed", summary: "The pull cannot run." });
    expect(tools.finished()!.summary).not.toContain("The supervisor starts again");
    expect(tools.supervisorChange()).toBeNull();
  });

  // A summary before the result of the steps would have no line about the supervisor, and the run would still restart it.
  it("refuses op_finish while op_execute runs, and says it in the op_finish after the result", async () => {
    for (const action of ["pull", "release"] as const) {
      const { call, tools, exec } = await opsSetup(action, { files: ["packages/runner/src/ops.ts"] });
      const install = deferred();
      const installing = deferred();
      const real = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, o) => {
        if ([file, ...args].join(" ") === "make install") {
          installing.resolve();
          await install.promise;
        }
        return real(file, args, o);
      });
      const executing = call(OP_EXECUTE);
      await installing.promise;
      expect(await call(OP_FINISH, { status: "failed", summary: "Too soon." }), action).toEqual({
        error: true,
        text: "op_execute is in progress. Wait for its result, then call op_finish.",
        json: null,
      });
      expect(tools.finished(), action).toBeNull();
      install.resolve();
      expect((await executing).error, action).toBe(false);
      if (action === "release") await call(OP_HEALTH);
      expect((await call(OP_FINISH, { status: "done", summary: "Done." })).error, action).toBe(false);
      expect(tools.finished()!.summary, action).toContain(SUPERVISOR_RESTART);
    }
  });

  it("refuses op_execute after op_finish, and runs no step", async () => {
    const { call, tools, exec } = await opsSetup("pull", { files: ["packages/runner/src/ops.ts"] });
    await call(OP_FINISH, { status: "failed", summary: "Stopped." });
    expect(await call(OP_EXECUTE)).toMatchObject({ error: true, text: "op_finish already ran in this run, so op_execute does not run. Nothing ran." });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
    expect(tools.supervisorChange()).toBeNull();
  });

  // op_finish of a release awaits the end of the release before it sets finished. An op_execute in that time would
  // run each step after a summary that has no result of them (WT-800).
  it("refuses op_execute that starts with op_finish of a release, and runs no step", async () => {
    const PREV = "c".repeat(40);
    const { call, tools, exec, fake } = await opsSetup("release", { diffs: { [`${PREV}..${"b".repeat(40)}`]: ["packages/runner/src/ops.ts"] } });
    fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
    const [finish, execute] = await Promise.all([call(OP_FINISH, { status: "failed", summary: "Stopped by the user." }), call(OP_EXECUTE)]);
    expect(finish.error).toBe(false);
    expect(execute).toMatchObject({ error: true, text: "op_finish already ran in this run, so op_execute does not run. Nothing ran." });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
    expect(tools.supervisorChange()).toBeNull();
  });

  it("refuses a second op_finish that starts with op_finish of a release", async () => {
    const { call, tools } = await opsSetup("release");
    const [first, second] = await Promise.all([
      call(OP_FINISH, { status: "failed", summary: "First." }),
      call(OP_FINISH, { status: "failed", summary: "Second." }),
    ]);
    expect(first.error).toBe(false);
    expect(second).toMatchObject({ error: true, text: "op_finish already ran in this run." });
    expect(tools.finished()!.summary).toContain("First.");
  });

  // The supervisor gives supervisorChanged to the turn after an answer, when op_execute of an earlier turn changed it.
  it("says it in a later turn of the run with no op_execute, when an earlier turn changed the supervisor", async () => {
    const { call, tools } = await opsSetup("pull", {}, { supervisorChanged: true });
    await call(OP_FINISH, { status: "failed", summary: "The user stopped it." });
    expect(tools.finished()!.summary).toContain("The steps of this run changed the supervisor. The supervisor starts again on the new code after this run.");
    expect(tools.supervisorChange()).toBe("installed");
  });
});

describe("a release", () => {
  const PULL = ["git fetch origin main", "git merge --ff-only origin/main", "make install"];
  const HEAD = "b".repeat(40);
  const PREV = "c".repeat(40);
  // The log of the main line, git log --date-order --reverse with MAIN_LINE_FORMAT: two PR merges and a direct
  // commit.
  const [M1, C2, M3] = ["1", "2", "3"].map((c) => c.repeat(40)) as [string, string, string];
  const LOG = [
    `${M1}\x1f${PREV} ${"4".repeat(40)}\x1fMerge pull request #281 from buzdyk/buzdykgregory/wt-616-x\x1fRunner: send the replies\n\x1e`,
    `\n${C2}\x1f${M1}\x1fdocs: fix a typo\x1f\x1e`,
    `\n${M3}\x1f${C2} ${"5".repeat(40)}\x1fMerge pull request #282 from buzdyk/buzdykgregory/wt-617-y\x1f\nSend the replies from the web app\n\nMore text.\n\x1e\n`,
  ].join("");
  // The read of the main line to HEAD after the pull: origin/main has HEAD, so git merge-base gives HEAD.
  const LOG_LINE = `git log --date-order --reverse ${MAIN_LINE_FORMAT} ${PREV}..${HEAD}`;
  // The diff of the files since the previous release, as the release runs it.
  const SINCE = `${DIFF} ${PREV} HEAD`;

  // A release with the previous SHA PREV: the files of PREV..HEAD after the pull are files. The fast-forward
  // changes other files, so that a test that passes shows that the follow-up comes from the files since PREV.
  async function since(files: string[], over: Partial<ExecState> = {}) {
    const head = over.behind === 0 ? "a".repeat(40) : HEAD;
    const s = await opsSetup("release", { files: ["docs/x.md"], diffs: { [`${PREV}..${head}`]: files }, ...over });
    s.fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
    return s;
  }

  // The steps of the release, in the order that they run: always the pull, then the follow-up of the files since
  // the previous release.
  for (const [files, followUp] of [
    [["packages/api/src/app.ts"], null],
    [["pnpm-lock.yaml", "packages/runner/src/ops.ts"], "up"],
    [["packages/runner/src/ops.ts"], "runner"],
  ] as const) {
    it(`runs the pull, then ${followUp ? `make ${followUp}` : "no follow-up"} for ${files.join(", ")} since the previous release`, async () => {
      const { call, exec } = await since([...files]);
      const res = await call(OP_EXECUTE);
      expect(res.error).toBe(false);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null, headMoved: true, prevSha: PREV, changedFiles: [...files], followUp });
      expect(exec.lines()).toContain(SINCE);
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, ...(followUp ? [`make ${followUp}`] : [])]);
    });
  }

  it("runs make up in the first release (prevSha null), whatever the files", async () => {
    const { call, exec, tools } = await opsSetup("release", { files: ["packages/api/src/app.ts"] });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, prevSha: null, followUp: "up" });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make up"]);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.summary).toContain("This is the first release: there is no previous SHA, so the follow-up is up.");
    // The files since the previous release are not known, so the supervisor can have changed.
    expect(tools.finished()!.summary).toContain("The supervisor starts again on the new code after this run.");
  });

  it("runs make up when the fast-forward is a no-op and the files since the previous release change pnpm-lock.yaml", async () => {
    const { call, exec, tools } = await since(["pnpm-lock.yaml"], { behind: 0 });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, headMoved: false, followUp: "up" });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make up"]);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.summary).toContain("1 file changed since the previous release at cccccccccccc.");
    expect(tools.finished()!.summary).not.toContain("make supervisor");
  });

  for (const file of ["packages/runner/src/ops.ts", "packages/contract/src/schemas.ts"]) {
    it(`runs make runner and says that the supervisor starts again when the files since the previous release change ${file}, also after a no-op fast-forward`, async () => {
      const { call, exec, tools, lease, clock } = await since([file], { behind: 0 });
      expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, headMoved: false, followUp: "runner" });
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make runner"]);
      lease.holder = { runner: "1b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a02", pid: 11, expiresAt: new Date(clock.at + 60_000).toISOString() };
      await call(OP_HEALTH);
      await call(OP_FINISH, { status: "done", summary: "Released." });
      expect(tools.finished()!.summary).toContain("The files since the previous release change the supervisor. The supervisor starts again on the new code after this run.");
    });
  }

  it("runs make up, and says that the supervisor starts again, when git cannot read the files since the previous release", async () => {
    const { call, exec, fake, tools } = await opsSetup("release");
    fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
    const res = await call(OP_EXECUTE);
    expect(res.json).toMatchObject({ exitCode: 0, followUp: "up" });
    expect(res.json.changedFiles).toBeUndefined();
    expect(res.json.outputTail).toContain(`${DIFF} ${PREV} HEAD`);
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make up"]);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.summary).toContain("git cannot read the files since cccccccccccc, so the follow-up is up.");
    expect(tools.finished()!.summary).toContain("The files since the previous release are not known. The supervisor starts again on the new code after this run.");
  });

  it("refuses when the api has no release of the run or cannot give it, and runs nothing", async () => {
    for (const [answer, reason] of [
      [async () => [releaseItem({ runId: "other" })], "The api has no release of this run."],
      [async () => Promise.reject(new Error("400 bad")), "The supervisor cannot read the release of the run: 400 bad."],
    ] as const) {
      const { call, fake, exec, tools } = await opsSetup("release");
      fake.releases.list.mockImplementation(answer);
      const res = await call(OP_EXECUTE);
      expect(res).toMatchObject({ error: true, text: `The release does not run. ${reason} Nothing ran.` });
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH]);
      expect(fake.runs.addMessage).not.toHaveBeenCalled();
      await call(OP_FINISH, { status: "failed", summary: "The release cannot run." });
      expect(tools.finished()!.summary).toContain(`The release did not run. ${reason}`);
    }
  });

  it("runs no follow-up when make install fails", async () => {
    const { call, exec } = await opsSetup("release", { files: ["pnpm-lock.yaml"], fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 1, failedStep: "make install", followUp: null });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL]);
  });

  // An op that started before WT-997: stop refuses, go-on runs with no drain. With no answer, the release drains.
  it(`refuses on a newest answer ${STOP} of this run, runs on ${GO_ON} with no drain, and drains with no answer`, async () => {
    const { call, fake, exec } = await opsSetup("release");
    fake.runs.list.mockResolvedValue(running);
    fake.questions.list.mockResolvedValue([answered(GO_ON), { ...answered(STOP), answer: { ...answered(STOP).answer!, answeredAt: "2099-01-01T00:00:00.000Z" } }]);
    const res = await call(OP_EXECUTE);
    expect(res.error).toBe(true);
    expect(res.text).toContain(`the user answered ${STOP}.`);
    expect(res.text).toContain("Nothing ran.");
    expect(exec.lines().filter((l) => !isRead(l) && l !== FETCH)).toEqual([]);
    expect(fake.runs.addMessage).not.toHaveBeenCalled();
    fake.questions.list.mockResolvedValue([answered(GO_ON)]);
    const goOn = await call(OP_EXECUTE);
    expect(goOn.error).toBe(false);
    expect(goOn.json).not.toHaveProperty("drain");
    expect(exec.lines().filter((l) => !isRead(l) && l !== FETCH)).toEqual([...PULL.slice(1), "make up"]);
    const other = await opsSetup("release");
    other.fake.runs.list.mockResolvedValue(running);
    expect((await other.call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "up", drain: { end: "skipped" } });
  });

  it("refuses on another branch, or with changes to tracked files, and runs nothing", async () => {
    const cases: [Partial<ExecState>, string][] = [
      [{ branch: "feature" }, "The checkout is on feature, not on main."],
      [{ changed: ["Makefile"] }, "The checkout has changes to tracked files: Makefile."],
    ];
    for (const [over, reason] of cases) {
      const { call, fake, exec, tools } = await opsSetup("release", over);
      expect((await call(OP_CHECK)).json.pullBlockers).toEqual([reason]);
      const res = await call(OP_EXECUTE);
      expect(res).toMatchObject({ error: true, text: `The release does not run. ${reason} Nothing ran.` });
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, FETCH]);
      expect(fake.runs.addMessage).not.toHaveBeenCalled();
      await call(OP_FINISH, { status: "failed", summary: "The release cannot run." });
      expect(tools.finished()!.summary).toContain(`The release did not run. ${reason}`);
      expect(tools.finished()!.release).toEqual({ status: "failed", sha: "a".repeat(40), failedStep: null, prs: [], commits: [], prsError: null });
    }
  });

  it("is done when each step exits 0 and op_health is healthy, and the first release has no PRs", async () => {
    const { call, exec, tools } = await opsSetup("release", { files: ["pnpm-lock.yaml"], log: LOG });
    await call(OP_EXECUTE);
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true, problem: null });
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    const finished = tools.finished()!;
    expect(finished).toMatchObject({ status: "done", followUp: null, release: { status: "done", sha: HEAD, failedStep: null, prs: [], commits: [], prsError: null } });
    expect(finished.summary).toContain("The release ran up, the follow-up of these files.");
    expect(finished.summary).toContain(`The release is at ${HEAD} with no PRs.`);
    // prevSha is null: no git log.
    expect(exec.lines().some((l) => l.startsWith("git log"))).toBe(false);
  });

  it("lists the PR merges and the commits with no PR of the main line prevSha..HEAD, with number, title and URL", async () => {
    const { call, fake, exec, tools } = await since([], { log: LOG });
    await call(OP_EXECUTE);
    // op_finish takes prevSha from the read of op_execute.
    expect(fake.releases.list).toHaveBeenCalledTimes(1);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(exec.lines()).toContain(LOG_LINE);
    expect(tools.finished()!.release!.prs).toEqual([
      { number: 281, title: "Runner: send the replies", url: "https://github.com/buzdyk/watchtower/pull/281" },
      { number: 282, title: "Send the replies from the web app", url: "https://github.com/buzdyk/watchtower/pull/282" },
    ]);
    expect(tools.finished()!.release!.commits).toEqual([{ sha: C2, subject: "docs: fix a typo", url: `https://github.com/buzdyk/watchtower/commit/${C2}` }]);
    expect(tools.finished()!.release!.prsError).toBeNull();
    expect(tools.finished()!.summary).toContain(`The release is at ${HEAD} with 2 PRs: #281, #282, and 1 commit with no PR: ${C2.slice(0, 12)}.`);
  });

  it("counts one PR and two commits with no PR in the summary", async () => {
    const [D1, D2] = ["6", "7"].map((c) => c.repeat(40)) as [string, string];
    const log = [
      `${D1}\x1f${PREV}\x1fdocs: a\x1f\x1e\n`,
      `${M3}\x1f${D1} ${"5".repeat(40)}\x1fMerge pull request #282 from buzdyk/buzdykgregory/wt-617-y\x1fSend the replies\n\x1e\n`,
      `${D2}\x1f${M3}\x1fdocs: b\x1f\x1e\n`,
    ].join("");
    const { call, tools } = await since([], { log });
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    const shas = [D1, D2].map((x) => x.slice(0, 12)).join(", ");
    expect(tools.finished()!.summary).toContain(`The release is at ${HEAD} with 1 PR: #282, and 2 commits with no PR: ${shas}.`);
  });

  it("has no prsError when git reads the PRs since prevSha and there are none", async () => {
    const { call, tools } = await since([], { log: "" });
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.release).toMatchObject({ status: "done", prs: [], commits: [], prsError: null });
    expect(tools.finished()!.summary).not.toContain("The release has no PR list");
    expect(tools.finished()!.summary).not.toContain("commits with no PR");
  });

  it("reads the main line to the commit that git merge-base HEAD origin/main gives, not to HEAD", async () => {
    const base = "9".repeat(40);
    const { call, exec, tools } = await since([], { log: LOG, mergeBase: base });
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(exec.lines()).toContain(MERGE_BASE);
    expect(exec.lines()).toContain(`git log --date-order --reverse ${MAIN_LINE_FORMAT} ${PREV}..${base}`);
    expect(exec.lines()).not.toContain(LOG_LINE);
    expect(tools.finished()!.release!.prs).toHaveLength(2);
  });

  for (const [exitCode, output] of [
    [128, "fatal: Not a valid object name origin/main"],
    [1, ""],
  ] as const) {
    it(`has no PR list, and prsError has the output of git, when git merge-base HEAD origin/main exits with ${exitCode}`, async () => {
      const { call, exec, tools } = await since([], { log: LOG, fail: { [MERGE_BASE]: { exitCode, output: output ? `${output}\n` : "" } } });
      await call(OP_EXECUTE);
      await call(OP_HEALTH);
      await call(OP_FINISH, { status: "done", summary: "Released." });
      const error = `The release has no PR list: the supervisor cannot read the PRs since ${PREV.slice(0, 12)}: ${MERGE_BASE} exited with ${exitCode}: ${output || "no output"}.`;
      expect(tools.finished()!.release).toMatchObject({ prs: [], commits: [], prsError: error });
      expect(tools.finished()!.summary).toContain(error);
      expect(exec.lines().some((l) => l.startsWith("git log --date-order "))).toBe(false);
    });
  }

  it("masks the secrets of prsError as those of the summary", async () => {
    const { call, fake, tools } = await opsSetup("release", { branch: "feature" }, { mask: (t) => t.replaceAll("s3cret", "[redacted]") });
    fake.releases.list.mockRejectedValue(new Error("400 token s3cret"));
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "The release cannot run." });
    expect(tools.finished()!.release!.prsError).toBe("The release has no PR list: the supervisor cannot read the release of the run: 400 token [redacted].");
  });

  it("has no report, and says that the release cannot be recorded, when op_finish cannot read the sha of HEAD", async () => {
    const { call, tools } = await opsSetup("release", { branch: "feature", fail: { "git rev-parse HEAD": { exitCode: 128, output: "fatal: broken\n" } } });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "The release cannot run." });
    expect(tools.finished()!.release).toBeNull();
    expect(tools.finished()!.summary).toContain("The supervisor cannot record the release: it cannot read the sha of HEAD: git rev-parse HEAD exited with 128: fatal: broken. The api ends the release failed, with no sha and no failed step.");
  });

  it("ends failed, not done, with no report when op_finish done cannot read the sha of HEAD", async () => {
    const { call, exec, tools } = await opsSetup("release", { files: ["docs/x.md"] });
    expect((await call(OP_EXECUTE)).error).toBe(false);
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
    exec.state.fail = { "git rev-parse HEAD": { exitCode: 128, output: "fatal: broken\n" } };
    const res = await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(res.json).toMatchObject({ status: "failed" });
    const finished = tools.finished()!;
    expect(finished).toMatchObject({ status: "failed", release: null });
    expect(finished.summary).toContain("The supervisor cannot record the release: it cannot read the sha of HEAD: git rev-parse HEAD exited with 128: fatal: broken.");
    expect(finished.summary).toContain("The run ends failed, not done: a done release needs the sha of HEAD.");
    // The summary is that of a failed release: the line for a new release, and no line of a done release.
    expect(finished.summary).toContain("After the fix, start a new release.");
    expect(finished.summary).not.toMatch(/The release ran \w+, the follow-up of these files\./);
  });

  it("lists the PRs of a failed release too, and gives an empty list with the reason when git cannot read them", async () => {
    const { call, fake, tools } = await opsSetup("release", { log: LOG, fail: { [LOG_LINE]: { exitCode: 128, output: "fatal: bad revision\n" } } });
    fake.releases.list.mockResolvedValue([releaseItem({ prevSha: PREV })]);
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.release!.prs).toEqual([]);
    expect(tools.finished()!.release!.commits).toEqual([]);
    expect(tools.finished()!.summary).toContain("The release has no PR list: the supervisor cannot read the PRs since cccccccccccc");
    const prsError = tools.finished()!.release!.prsError!;
    expect(prsError).toMatch(/^The release has no PR list: the supervisor cannot read the PRs since cccccccccccc: .*fatal: bad revision\.$/);
    expect(tools.finished()!.summary.split("\n\n")).toContain(prsError);
  });

  it("gives an empty PR list with the reason when op_execute did not run and the api cannot give the release of the run", async () => {
    const { call, fake, tools } = await opsSetup("release", { branch: "feature" });
    fake.releases.list.mockRejectedValue(new Error("400 bad"));
    await call(OP_EXECUTE);
    expect((await call(OP_FINISH, { status: "failed", summary: "The release cannot run." })).error).toBe(false);
    const line = "The release has no PR list: the supervisor cannot read the release of the run: 400 bad.";
    expect(tools.finished()!.release).toMatchObject({ status: "failed", prs: [], commits: [], prsError: line });
    expect(tools.finished()!.summary).toContain(line);
  });

  it("a failed release names no follow-up and says to start a release again", async () => {
    const services = HEALTHY.map((x) => (x.name === "watchtower-api" ? { ...x, state: "exited", health: null } : x));
    for (const over of [{ fail: { "make install": { exitCode: 1, output: "ERR\n" } } }, { services }]) {
      const { call, tools } = await since(["pnpm-lock.yaml"], over);
      await call(OP_EXECUTE);
      await call(OP_HEALTH);
      await call(OP_FINISH, { status: "failed", summary: "The release failed." });
      expect(tools.finished()!.followUp).toBeNull();
      expect(tools.finished()!.summary).toContain("After the fix, start a new release. It takes its follow-up and its PRs from the newest done release.");
      expect(tools.finished()!.summary).not.toContain("Follow-up:");
      expect(tools.finished()!.summary).not.toContain("run pull");
    }
  });

  for (const [step, files] of [
    ["make install", ["pnpm-lock.yaml"]],
    ["make up", ["pnpm-lock.yaml"]],
    ["make runner", ["packages/runner/src/ops.ts"]],
  ] as const) {
    it(`fails with failedStep ${step} and the sha of HEAD, and the checkout stays as it is`, async () => {
      const { call, exec, tools } = await since([...files], { fail: { [step]: { exitCode: 2, output: `${step}: boom\n` } } });
      await call(OP_EXECUTE);
      await call(OP_HEALTH);
      expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(true);
      await call(OP_FINISH, { status: "failed", summary: `${step} failed.` });
      const finished = tools.finished()!;
      expect(finished.release).toEqual({ status: "failed", sha: HEAD, failedStep: step, prs: [], commits: [], prsError: null });
      // A release names no follow-up (ADR 0023).
      expect(finished.followUp).toBeNull();
      expect(finished.summary).toContain(`\`${step}\` exited with 2.`);
      expect(finished.summary).toContain("Nothing was reset or rolled back.");
      expect(finished.summary).toContain(`The checkout stays at ${HEAD}. Nothing rolled back.`);
      // No reset, no checkout, no stash: only the steps and the reads.
      expect(exec.lines().filter((l) => !isRead(l)).every((l) => [FETCH, ...PULL, "make up", "make runner"].includes(l))).toBe(true);
    });
  }

  it("fails with failedStep git merge when the fast-forward fails, and names no follow-up", async () => {
    const { call, tools } = await opsSetup("release", { files: ["pnpm-lock.yaml"], fail: { "git merge --ff-only origin/main": { exitCode: 128, output: "fatal: Not possible to fast-forward\n" } } });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
    expect(tools.finished()).toMatchObject({ followUp: null, release: { status: "failed", sha: "a".repeat(40), failedStep: "git merge --ff-only origin/main" } });
    expect(tools.finished()!.summary).toContain("Nothing was reset, stashed or forced.");
  });

  it("fails with failedStep op_health when the stack is not healthy after the steps", async () => {
    const services = HEALTHY.map((x) => (x.name === "watchtower-api" ? { ...x, state: "exited", health: null } : x));
    const { call, clock, tools } = await opsSetup("release", { services });
    await call(OP_EXECUTE);
    const start = clock.at;
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: false, problem: "watchtower-api is exited" });
    expect(clock.at - start).toBeGreaterThanOrEqual(3 * 60_000);
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).text).toBe("done needs a healthy op_health. watchtower-api is exited Use status failed.");
    await call(OP_FINISH, { status: "failed", summary: "The api is down." });
    expect(tools.finished()!.release).toEqual({ status: "failed", sha: HEAD, failedStep: "op_health", prs: [], commits: [], prsError: null });
  });

  it("refuses failed after each step exited 0 until op_health ran, and after a healthy op_health", async () => {
    const services = HEALTHY.map((x) => (x.name === "watchtower-api" ? { ...x, state: "exited", health: null } : x));
    const { call, exec, tools } = await opsSetup("release", { services });
    await call(OP_EXECUTE);
    expect(await call(OP_FINISH, { status: "failed", summary: "Failed." })).toMatchObject({
      error: true,
      text: "Each step exited 0. Call op_health before failed: a failed release after the steps needs a health that is not healthy.",
    });
    expect(tools.finished()).toBeNull();
    await call(OP_HEALTH);
    expect((await call(OP_FINISH, { status: "failed", summary: "The api is down." })).error).toBe(false);
    expect(tools.finished()!.release).toMatchObject({ failedStep: "op_health" });
    expect(exec.lines()).toContain("make up");
  });

  it("refuses failed after a healthy op_health, and says to finish done", async () => {
    const { call, tools } = await opsSetup("release");
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    expect(await call(OP_FINISH, { status: "failed", summary: "Failed." })).toMatchObject({
      error: true,
      text: "Each step exited 0 and op_health is healthy, so the release succeeded. Call op_finish with status done.",
    });
    expect((await call(OP_FINISH, { status: "done", summary: "Released." })).error).toBe(false);
    expect(tools.finished()!.release).toMatchObject({ status: "done", failedStep: null });
  });

  it("after the follow-up runner, is healthy only with a new runner lease", async () => {
    const { call, lease, clock, cwd } = await since(["packages/runner/src/ops.ts"]);
    await mkdir(join(cwd, ".data"));
    await writeFile(join(cwd, ".data", "runner.log"), "runner failed\n");
    lease.holder = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 10, expiresAt: new Date(clock.at + 3_600_000).toISOString() };
    await call(OP_EXECUTE);
    const res = await call(OP_HEALTH);
    expect(res.json).toMatchObject({ healthy: false, problem: "No new runner holds the runner lease." });
    expect(res.json.runnerLogTail).toContain("runner failed");
    lease.holder = { runner: "1b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a02", pid: 11, expiresAt: new Date(clock.at + 60_000).toISOString() };
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
  });

  it("says in the summary that the supervisor starts again when the steps change packages/runner/src, packages/contract or the dependencies of the runner", async () => {
    for (const [files, says] of [
      [["packages/runner/src/supervisor.ts"], true],
      [["packages/contract/src/schemas.ts"], true],
      [["packages/runner/package.json"], true],
      [["packages/runner/test/supervisor.test.ts", "packages/api/src/app.ts"], false],
    ] as const) {
      const { call, tools, lease, clock } = await since([...files]);
      await call(OP_EXECUTE);
      // The follow-up runner started a new runner.
      lease.holder = { runner: "1b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a02", pid: 11, expiresAt: new Date(clock.at + 60_000).toISOString() };
      await call(OP_HEALTH);
      await call(OP_FINISH, { status: "done", summary: "Released." });
      expect(tools.finished()!.summary.includes("The supervisor starts again on the new code after this run."), files.join(", ")).toBe(says);
      expect(tools.finished()!.summary, files.join(", ")).not.toContain("make supervisor");
      expect(tools.supervisorChange(), files.join(", ")).toBe(says ? "installed" : null);
    }
  });

  it("does not restart, and says that the supervisor keeps its old code, when make install of the release fails", async () => {
    const { call, tools } = await since(["packages/runner/src/x.ts", "pnpm-lock.yaml"], { fail: { "make install": { exitCode: 1, output: "ERR\n" } } });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 1, failedStep: "make install" });
    await call(OP_FINISH, { status: "failed", summary: "make install failed." });
    const { summary } = tools.finished()!;
    expect(summary).toContain(`The files since the previous release change the supervisor. ${NOT_INSTALLED}`);
    expect(summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBe("not-installed");
  });

  // make install ran before the follow-up, so the new start has the new dependencies.
  it("restarts when the follow-up of the release fails after make install", async () => {
    const { call, tools } = await since(["packages/runner/src/x.ts", "pnpm-lock.yaml"], { fail: { "make up": { exitCode: 2, output: "boom\n" } } });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 2, failedStep: "make up" });
    await call(OP_FINISH, { status: "failed", summary: "make up failed." });
    expect(tools.finished()!.summary).toContain(`The files since the previous release change the supervisor. ${SUPERVISOR_RESTART}`);
    expect(tools.supervisorChange()).toBe("installed");
  });

  it("does not say make supervisor, and restarts nothing, when the files since the previous release change only the Makefile", async () => {
    const { call, tools } = await since(["Makefile"]);
    await call(OP_EXECUTE);
    await call(OP_HEALTH);
    await call(OP_FINISH, { status: "done", summary: "Released." });
    expect(tools.finished()!.summary).not.toContain("make supervisor");
    expect(tools.finished()!.summary).not.toContain(SUPERVISOR_RESTART);
    expect(tools.supervisorChange()).toBeNull();
  });

  it("runs make runner when the files since the previous release change a test of the runner and no file of the up rule", async () => {
    const { call, exec } = await since(["packages/runner/test/runs.test.ts", "docs/runner.md"]);
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "runner" });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make runner"]);
  });

  it("runs make up when the files since the previous release change a test of the runner and a file of the up rule", async () => {
    const { call, exec } = await since(["packages/runner/test/runs.test.ts", "compose.yaml"]);
    expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, followUp: "up" });
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH, ...PULL, "make up"]);
  });

  it("after a restart, refuses op_execute in the new turn, and op_finish failed reports the sha of HEAD with failedStep op_execute", async () => {
    const { call, fake, exec, make } = await opsSetup("release");
    await call(OP_EXECUTE);
    const note = fake.runs.addMessage.mock.calls[0]![1].text;
    expect(note).toBe(executeNote("release"));
    // The supervisor restarts: a new toolset of the same run finds the note.
    fake.watches.messages.mockResolvedValue([message({ watchId: "wops", runId: "ops1", author: "agent", text: note })]);
    const after = make();
    const before = exec.lines().length;
    expect((await callTool(after, OP_EXECUTE)).error).toBe(true);
    expect(exec.lines().slice(before).filter((l) => !isRead(l))).toEqual([]);
    // The steps have no result in the new toolset, so done is refused.
    expect(await callTool(after, OP_FINISH, { status: "done", summary: "Released." })).toMatchObject({
      error: true,
      text: "done needs a result of op_execute in this turn. Call op_finish with status failed and the reason.",
    });
    expect(after.finished()).toBeNull();
    await callTool(after, OP_FINISH, { status: "failed", summary: "The supervisor stopped during the release." });
    // The restart lost the result of the steps: the failed step is op_execute, not null.
    expect(after.finished()!.release).toEqual({ status: "failed", sha: HEAD, failedStep: "op_execute", prs: [], commits: [], prsError: null });
  });
});

// A git repo on main with origin on GitHub, and the ops of the supervisor in it. Each commit is one minute after the
// one before, so that the order of git log --date-order is fixed. mergedPrs first sets origin/main to HEAD, as after
// a push of main, so that the main line goes to HEAD. The origin is read with readOrigin: git runs, and a fake gh repo
// view gives the name current, else the name of the origin.
async function gitRepo(current?: string) {
  const cwd = await mkdtemp(join(tmpdir(), "main-line-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  let minute = 0;
  const git = (...args: string[]) => {
    const at = `2026-11-10T10:${String(minute++).padStart(2, "0")}:00Z`;
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" }).trim();
  };
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:o/r.git");
  const commit = (subject: string) => (git("commit", "-q", "--allow-empty", "-m", subject), git("rev-parse", "HEAD"));
  // A merge of the branch into the branch of HEAD, with the subject and the body.
  const merge = (branch: string, subject: string, body = "") => (git("merge", "-q", "--no-ff", "-m", subject, ...(body ? ["-m", body] : []), branch), git("rev-parse", "HEAD"));
  const ghExec = async (cmd: string, args: string[], options: { cwd: string }) =>
    cmd === "gh" ? { stdout: `${current ?? args[2]}\n`, stderr: "" } : { stdout: execFileSync(cmd, args, { cwd: options.cwd, encoding: "utf8" }), stderr: "" };
  const base = createOps({ exec: spawnExec, cwd, env: process.env, origin: (dir) => readOrigin(dir, ghExec) });
  const ops = { ...base, mergedPrs: (prevSha: string) => (git("update-ref", "refs/remotes/origin/main", "HEAD"), base.mergedPrs(prevSha)) };
  return { git, commit, merge, ops };
}

const commitOf = (sha: string, subject: string) => ({ sha, subject, url: `https://github.com/o/r/commit/${sha}` });
const prOf = (number: number, title: string) => ({ number, title, url: `https://github.com/o/r/pull/${number}` });

// The Ops page shows the first line of the summary of a failed release: the failed step, the cause and the next step.
// The agent summary and the output come after it.
describe("the first line of the summary of a failed release", () => {
  const paragraphs = (summary: string) => summary.split("\n\n");
  const failed = async (over: Partial<ExecState>, health = false) => {
    const { call, tools } = await opsSetup("release", over);
    await call(OP_EXECUTE);
    if (health) await call(OP_HEALTH);
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    return tools.finished()!.summary;
  };

  // checkConflicts []: the check of git merge-tree finds no conflict, and the merge step has one all the same.
  it("a conflict of the merge step: names the files, and says that a person resolves the conflict", async () => {
    const summary = await failed({ ahead: 1, behind: 2, conflicts: ["packages/api/src/app.ts", "docs/x.md"], checkConflicts: [] });
    const [first, second] = paragraphs(summary);
    expect(first).toBe(
      "Failed at git merge --no-edit origin/main: the merge of origin/main has a conflict in packages/api/src/app.ts, docs/x.md. Next: a person merges origin/main into main, resolves the conflict and pushes main, then starts a new release.",
    );
    expect(second).toBe("The release failed.");
    expect(summary.indexOf("The end of the output:")).toBeGreaterThan(first!.length);
  });

  it("a failed fast-forward: gives the exit code, and the output on the watch", async () => {
    const summary = await failed({ fail: { "git merge --ff-only origin/main": { exitCode: 128, output: "fatal: Not possible to fast-forward\n" } } });
    expect(paragraphs(summary)[0]).toBe("Failed at git merge --ff-only origin/main: the step exited with 128. Next: read the output on the watch, then start a new release.");
    expect(summary).toContain("fatal: Not possible to fast-forward");
  });

  for (const [why, result, cause] of [
    ["fails", { exitCode: 1, output: " ! [rejected]        main -> main (fetch first)\n" }, "the push of main failed"],
    ["times out", { exitCode: 124, output: "git push origin main timed out after 120 s\n" }, "the push of main timed out"],
  ] as const) {
    it(`a push that ${why}: says that a new release merges and pushes again`, async () => {
      const summary = await failed({ ahead: 1, behind: 2, fail: { "git push origin main": result } });
      expect(paragraphs(summary)[0]).toBe(`Failed at git push origin main: ${cause}. Next: start a new release: it merges and pushes again.`);
    });
  }

  it("a failed health check: gives the problem of op_health", async () => {
    const services = HEALTHY.map((x) => (x.name === "watchtower-api" ? { ...x, state: "exited", health: null } : x));
    const summary = await failed({ services }, true);
    expect(paragraphs(summary)[0]).toBe("Failed at op_health: watchtower-api is exited. Next: fix the stack, then start a new release.");
  });

  it("a failed make install: gives the exit code and the next step", async () => {
    const summary = await failed({ fail: { "make install": { exitCode: 2, output: "boom\n" } } });
    expect(paragraphs(summary)[0]).toBe("Failed at make install: the step exited with 2. Next: fix the cause in the output on the watch, then start a new release.");
  });

  it("a release with no failed step: names no next step, and sends the user to the watch", async () => {
    const { call, tools } = await opsSetup("release");
    await call(OP_FINISH, { status: "failed", summary: "The checkout is not ready." });
    expect(tools.finished()!.release).toMatchObject({ failedStep: null });
    expect(paragraphs(tools.finished()!.summary)[0]).toBe("Failed: op_execute did not run. Open the watch for the cause.");
  });

  it("a later turn with no result of the steps: does not guess a restart, and sends the user to the output of op_execute", async () => {
    const { call, fake, make } = await opsSetup("release", { ahead: 1, behind: 2, conflicts: ["docs/x.md"] });
    expect((await call(OP_EXECUTE)).json).toMatchObject({ failedStep: MERGE_STEP });
    await call(ASK_QUESTION, { question: "Resolve the conflict?", options: [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }], recommendation: "yes" });
    // The next turn of the run: a new toolset finds the note of op_execute of the turn before.
    const note = fake.runs.addMessage.mock.calls[0]![1].text;
    fake.watches.messages.mockResolvedValue([message({ watchId: "wops", runId: "ops1", author: "agent", text: note })]);
    const later = make();
    await callTool(later, OP_FINISH, { status: "failed", summary: "The merge has a conflict." });
    const first = paragraphs(later.finished()!.summary)[0]!;
    expect(first).not.toContain("a restart of the supervisor lost");
    expect(first).toBe(
      "Failed at op_execute: this turn has no result of the steps: an earlier turn of the run or a supervisor before a restart ran them. Next: read the output of op_execute on the watch, then start a new release.",
    );
  });

  it("op_execute that rejects after its note in this turn: says that op_execute failed in this turn, with the reason", async () => {
    const { call, exec, fake, tools } = await opsSetup("release");
    // The read of HEAD fails once, after the note of op_execute: the first read of the steps. op_finish reads HEAD again.
    let noted = false;
    const addMessage = fake.runs.addMessage.getMockImplementation()!;
    fake.runs.addMessage.mockImplementation(async (...args) => ((noted = true), addMessage(...args)));
    const run = exec.exec.getMockImplementation()!;
    let failed = false;
    exec.exec.mockImplementation(async (file, args, options) =>
      noted && !failed && [file, ...args].join(" ") === "git rev-parse HEAD" ? ((failed = true), { exitCode: 128, output: "fatal: bad HEAD\n" }) : run(file, args, options),
    );
    await expect(call(OP_EXECUTE)).rejects.toThrow("fatal: bad HEAD");
    // The watch has the note of op_execute: the line names this turn, not an earlier turn.
    const note = fake.runs.addMessage.mock.calls[0]![1].text;
    fake.watches.messages.mockResolvedValue([message({ watchId: "wops", runId: "ops1", author: "agent", text: note })]);
    const line = "Failed at op_execute: op_execute failed in this turn: git rev-parse HEAD exited with 128: fatal: bad HEAD. Next: fix the cause, then start a new release.";
    // The turn ends with no op_finish: the supervisor gives the same line.
    expect((await tools.failedRelease()).first).toBe(line);
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    expect(tools.finished()!.release).toMatchObject({ failedStep: "op_execute" });
    expect(paragraphs(tools.finished()!.summary)[0]).toBe(line);
  });

  it("messages of the watch that cannot be read: says that the supervisor cannot tell whether op_execute ran", async () => {
    const { call, fake, tools } = await opsSetup("release");
    fake.watches.messages.mockRejectedValue(new Error("the api is down"));
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    expect(tools.finished()!.release).toMatchObject({ failedStep: null });
    expect(paragraphs(tools.finished()!.summary)[0]).toBe("Failed: the supervisor cannot tell whether op_execute ran. Open the watch for the cause.");
  });

  // Each other cause of the line. The health of a release with no problem is healthy, and op_finish refuses failed
  // after each step exited 0 and a healthy health, so these lines do not occur. A drain that a person stopped has a
  // follow-up: see "release: Stop on the drain line".
  const MERGE_HEAD = "git rev-parse -q --verify MERGE_HEAD";
  const CONFLICT = { ahead: 1, behind: 2, conflicts: ["docs/x.md"] };
  // A clean check of git merge-tree, then a merge step with a conflict.
  const MERGE_CONFLICT = { ...CONFLICT, checkConflicts: [] };
  // git merge --abort fails on a stale entry, so git reset --merge after it fails too.
  const STALE = "error: Entry 'docs/x.md' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision 'HEAD'.\n";
  // The line that the summary of op_finish and the end of a turn with no op_finish both give.
  const both = async (over: Partial<ExecState>, context: Parameters<typeof opsSetup>[2] = {}) => {
    const { call, tools } = await opsSetup("release", over, context);
    await call(OP_EXECUTE);
    const first = (await tools.failedRelease()).first;
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    expect(paragraphs(tools.finished()!.summary)[0]).toBe(first);
    return tools.finished()!.summary;
  };
  type Row = [string, () => Promise<string>, string];
  const finishOnly = async (over: Partial<ExecState>, check = false) => {
    const { call, tools } = await opsSetup("release", over);
    if (check) await call(OP_CHECK);
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    return tools.finished()!.summary;
  };
  const withExec = async (over: Partial<ExecState>, prep: (exec: Awaited<ReturnType<typeof opsSetup>>["exec"]) => void) => {
    const { call, exec, tools } = await opsSetup("release", over);
    prep(exec);
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "The release failed." });
    return tools.finished()!.summary;
  };
  it.for<Row>([
    ["no sha of HEAD", () => finishOnly({ fail: { "git rev-parse HEAD": { exitCode: 128, output: "fatal: bad HEAD\n" } } }), "Failed: the supervisor cannot read the sha of HEAD. Open the watch for the cause."],
    ["a blocker of op_check", () => finishOnly({ branch: "feature" }, true), "Failed: op_check found a blocker, so the release did not run. Open the watch for the cause."],
    [
      "a step that timed out",
      () => failed({ fail: { "make install": { exitCode: 124, output: "make install timed out after 600 s\n" } } }),
      "Failed at make install: the step timed out. Next: fix the cause in the output on the watch, then start a new release.",
    ],
    [
      "a read of MERGE_HEAD that fails before the merge",
      () =>
        withExec({ ahead: 1, behind: 2 }, (exec) => {
          const fake = exec.exec.getMockImplementation()!;
          let reads = 0;
          // The first read is the one of the checkout. The second is the read just before the merge step.
          exec.exec.mockImplementation(async (file, args, options) =>
            [file, ...args].join(" ") === MERGE_HEAD && ++reads === 2 ? { exitCode: 128, output: "fatal: index file corrupt\n" } : fake(file, args, options),
          );
        }),
      `Failed at ${MERGE_STEP}: git cannot read MERGE_HEAD, so the merge did not run. Next: start a new release.`,
    ],
    [
      "a git merge --abort that fails, and a git reset --merge after it that fails too",
      () => failed({ ...MERGE_CONFLICT, fail: { "git merge --abort": { exitCode: 128, output: STALE } } }),
      `Failed at ${MERGE_STEP}: the merge of origin/main has a conflict in docs/x.md, and git merge --abort and git reset --merge failed. Next: a person ends the merge in the checkout, then starts a new release.`,
    ],
    [
      "a conflict that the check of git merge-tree finds",
      () => both(CONFLICT),
      `Failed at ${MERGE_STEP}: git merge-tree found a conflict of origin/main and the local commits in docs/x.md, so the merge did not run. Next: a person merges origin/main into main, resolves the conflict and pushes main, then starts a new release.`,
    ],
    [
      "a conflict that the check of git merge-tree finds, with a resolver session and no op_resolve",
      () => both(CONFLICT, { resolveSession: vi.fn() }),
      `Failed at ${MERGE_STEP}: git merge-tree found a conflict of origin/main and the local commits in docs/x.md, so the merge did not run. Next: a person starts a new release, whose ${OP_RESOLVE} can resolve the conflict, or merges origin/main into main, resolves the conflict and pushes main.`,
    ],
    [
      "a check of git merge-tree that fails",
      () => both({ ahead: 1, behind: 2, fail: { [MERGE_TREE]: { exitCode: 128, output: "fatal: bad object\n" } } }),
      `Failed at ${MERGE_STEP}: git merge-tree failed, so the merge did not run. Next: start a new release.`,
    ],
    [
      "a merge in progress with an empty list of conflicts",
      () => withExec(MERGE_CONFLICT, (exec) => (exec.state.fail[CONFLICTS] = { exitCode: 0, output: "" })),
      `Failed at ${MERGE_STEP}: the merge of origin/main stopped with a merge in progress. Next: start a new release.`,
    ],
    [
      "a merge that git refused",
      () => failed({ ahead: 1, behind: 2, fail: { [MERGE_STEP]: { exitCode: 128, output: "error: Your local changes to the following files would be overwritten by merge\n" } } }),
      `Failed at ${MERGE_STEP}: git refused the merge: a local change or an untracked file blocks it. Next: a person commits, stashes or removes it, then starts a new release.`,
    ],
    [
      "a turn with no op_finish after each step exited 0",
      async () => {
        const { call, tools } = await opsSetup("release");
        await call(OP_EXECUTE);
        await call(OP_HEALTH);
        return (await tools.failedRelease()).first;
      },
      "Failed at op_finish: the ops agent ended the turn with no op_finish. Next: start a new release.",
    ],
  ])("%s: gives the cause and the next step", async ([, summary, line]) => {
    expect(paragraphs(await summary())[0]).toBe(line);
  });

  it("a conflict that the check of git merge-tree finds: the line of the stopped merge gives the same next step as the first line", async () => {
    const stopped = (summary: string) => paragraphs(summary).find((p) => p.startsWith("`git merge-tree --write-tree origin/main HEAD` found a conflict"));
    // With a resolver session, a new release with its op_resolve is a next step too.
    expect(stopped(await both(CONFLICT, { resolveSession: vi.fn() }))).toContain(
      `Nothing was pushed. A person starts a new release, whose ${OP_RESOLVE} can resolve the conflict, or merges origin/main into main, resolves the conflict and pushes main.`,
    );
    // With no resolver session, only a person resolves the conflict.
    const person = stopped(await both(CONFLICT));
    expect(person).toContain("Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main. Then the next pull or release runs as usual.");
    expect(person).not.toContain(OP_RESOLVE);
  });

  it("a conflict that the check of git merge-tree finds in a pull with a resolver session: the line of the stopped merge gives only the person step", async () => {
    // op_resolve runs only in a release, so a pull keeps the person step.
    const { call, tools } = await opsSetup("pull", CONFLICT, { resolveSession: vi.fn() });
    await call(OP_EXECUTE);
    await call(OP_FINISH, { status: "failed", summary: "The pull failed." });
    const stopped = paragraphs(tools.finished()!.summary).find((p) => p.startsWith("`git merge-tree --write-tree origin/main HEAD` found a conflict"));
    expect(stopped).toContain("Nothing was pushed. A person merges origin/main into main, resolves the conflict and pushes main. Then the next pull or release runs as usual.");
    expect(stopped).not.toContain(OP_RESOLVE);
  });

  it("a done release and a failed pull have no such line", async () => {
    const done = await opsSetup("release");
    await done.call(OP_EXECUTE);
    await done.call(OP_HEALTH);
    await done.call(OP_FINISH, { status: "done", summary: "Released." });
    expect(paragraphs(done.tools.finished()!.summary)[0]).toBe("Released.");
    const pull = await opsSetup("pull", { fail: { "make install": { exitCode: 2, output: "boom\n" } } });
    await pull.call(OP_EXECUTE);
    await pull.call(OP_FINISH, { status: "failed", summary: "The pull failed." });
    expect(paragraphs(pull.tools.finished()!.summary)[0]).toBe("The pull failed.");
  });
});

describe("mergedPrs: the main line of a release in a git repo", () => {
  it("lists a PR merge in prs with the first line of its body as the title, and not the commits of its PR branch", async () => {
    const { git, commit, merge, ops } = await gitRepo();
    const prev = commit("base");
    git("checkout", "-q", "-b", "feature");
    commit("feature work");
    git("checkout", "-q", "main");
    merge("feature", "Merge pull request #7 from o/feature", "Feature title\n\nMore text.");
    expect(await ops.mergedPrs(prev)).toEqual({ prs: [prOf(7, "Feature title")], commits: [] });
  });

  it("lists a direct commit and a squash commit in commits, oldest first", async () => {
    const { commit, ops } = await gitRepo();
    const prev = commit("base");
    const direct = commit("docs: a typo");
    const squash = commit("Fix the feed (#8)");
    expect(await ops.mergedPrs(prev)).toEqual({ prs: [], commits: [commitOf(direct, "docs: a typo"), commitOf(squash, "Fix the feed (#8)")] });
  });

  it("does not list a merge that is not a PR merge, and counts the main line of its second parent", async () => {
    const { git, commit, merge, ops } = await gitRepo();
    const prev = commit("base");
    git("checkout", "-q", "-b", "release");
    const onRelease = commit("release fix");
    git("checkout", "-q", "main");
    const local = commit("local work");
    merge("release", "Merge branch 'release'");
    expect(await ops.mergedPrs(prev)).toEqual({ prs: [], commits: [commitOf(onRelease, "release fix"), commitOf(local, "local work")] });
  });

  it("lists the PRs on the second parent of a merge of origin/main into local commits (the shape of 2026-11-10)", async () => {
    const { git, commit, merge, ops } = await gitRepo();
    const prev = commit("base");
    // origin/main: two PR merges and a direct commit after prev.
    git("checkout", "-q", "-b", "upstream");
    git("checkout", "-q", "-b", "pr-1");
    commit("pr 1 work");
    git("checkout", "-q", "upstream");
    merge("pr-1", "Merge pull request #1 from o/pr-1", "PR one");
    const direct = commit("direct on origin");
    git("checkout", "-q", "-b", "pr-2");
    commit("pr 2 work");
    git("checkout", "-q", "upstream");
    merge("pr-2", "Merge pull request #2 from o/pr-2", "PR two");
    // main: local commits, then the merge of origin/main.
    git("checkout", "-q", "main");
    const l1 = commit("local 1");
    const l2 = commit("local 2");
    merge("upstream", "Merge remote-tracking branch 'origin/main'");
    expect(await ops.mergedPrs(prev)).toEqual({
      prs: [prOf(1, "PR one"), prOf(2, "PR two")],
      commits: [commitOf(direct, "direct on origin"), commitOf(l1, "local 1"), commitOf(l2, "local 2")],
    });
    // The PRs are only on the second parent of the merge: a first-parent walk finds none.
    expect(git("log", "--first-parent", "--format=%s", `${prev}..HEAD`)).not.toContain("Merge pull request");
  });

  it("reads each commit of a log longer than EXEC_OUTPUT_MAX, also after a body that long", async () => {
    const { git, commit, ops } = await gitRepo();
    const prev = commit("base");
    git("commit", "-q", "--allow-empty", "-m", "long body", "-m", "x".repeat(EXEC_OUTPUT_MAX + 100));
    const long = git("rev-parse", "HEAD");
    const last = commit("after");
    expect(await ops.mergedPrs(prev)).toEqual({ prs: [], commits: [commitOf(long, "long body"), commitOf(last, "after")] });
  });

  it("lists nothing when HEAD is prevSha", async () => {
    const { commit, ops } = await gitRepo();
    const prev = commit("base");
    expect(await ops.mergedPrs(prev)).toEqual({ prs: [], commits: [] });
  });

  it("throws with the output of git when git cannot read the range, so that the release has prsError", async () => {
    const { commit, ops } = await gitRepo();
    commit("base");
    await expect(ops.mergedPrs("c".repeat(40))).rejects.toThrow(/^git log --date-order --reverse .* exited with 128: fatal: Invalid revision range/s);
  });

  it("throws with the reason of readOrigin when origin is not a GitHub repo, with no origin URL in it", async () => {
    const { git, commit, ops } = await gitRepo();
    const prev = commit("base");
    git("remote", "set-url", "origin", "https://user:secret@gitlab.com/o/r.git");
    const err = await ops.mergedPrs(prev).catch((e: Error) => e);
    expect(err).toEqual(new Error("the supervisor cannot read the GitHub repo of the origin of the checkout: the origin is not a GitHub URL"));
  });

  it("gives the PR URLs with the current name of the repo when the origin has an old name (WT-900)", async () => {
    const { git, commit, merge, ops } = await gitRepo("Acme/Renamed");
    const prev = commit("base");
    git("checkout", "-q", "-b", "feature");
    commit("feature work");
    git("checkout", "-q", "main");
    merge("feature", "Merge pull request #7 from o/feature", "Feature title");
    const direct = commit("direct");
    expect(await ops.mergedPrs(prev)).toEqual({
      prs: [{ number: 7, title: "Feature title", url: "https://github.com/Acme/Renamed/pull/7" }],
      commits: [{ sha: direct, subject: "direct", url: `https://github.com/Acme/Renamed/commit/${direct}` }],
    });
  });
});

// A checkout at base, with an origin one commit ahead of it. The commit adds a migration and 400 files of the web
// app with long paths, so that the list of its files is longer than EXEC_OUTPUT_MAX and the migration comes first.
// name: the file name of the migration.
async function longPull(name = "0001_x.sql") {
  const root = await mkdtemp(join(tmpdir(), "long-pull-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" }).trim();
  const origin = join(root, "origin");
  const cwd = join(root, "checkout");
  await mkdir(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  git(root, "clone", "-q", origin, cwd);
  const migration = `packages/api/migrations/${name}`;
  const files = [migration, ...Array.from({ length: 400 }, (_, i) => `packages/web/src/${"x".repeat(60)}-${i}.tsx`)];
  await mkdir(join(origin, "packages/api/migrations"), { recursive: true });
  await mkdir(join(origin, "packages/web/src"), { recursive: true });
  for (const f of files) await writeFile(join(origin, f), "a\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "many files");
  expect(files.join("\n").length).toBeGreaterThan(EXEC_OUTPUT_MAX);
  // Real git, and no make: the steps of make exit 0.
  const { exec } = stubDocker((file, args, options) => (file === "make" ? Promise.resolve({ exitCode: 0, output: "" }) : spawnExec(file, args, options)));
  return { base, cwd, files, git, migration, ops: createOps({ exec, cwd, env: process.env }) };
}

describe("the file lists of git in a checkout, longer than EXEC_OUTPUT_MAX", () => {
  it("release: the files since the previous SHA keep the migration, so the follow-up is up", async () => {
    const { base, files, migration, ops } = await longPull();
    const res = await ops.execute("release", base);
    expect(res).toMatchObject({ exitCode: 0, followUp: "up" });
    expect(res.changedFiles).toContain(migration);
    expect(res.changedFiles).toHaveLength(files.length);
  });

  it("pull: the files of the fast-forward keep the migration", async () => {
    const { files, migration, ops } = await longPull();
    const res = await ops.execute("pull");
    expect(res).toMatchObject({ exitCode: 0, headMoved: true });
    expect(res.changedFiles).toContain(migration);
    expect(res.changedFiles).toHaveLength(files.length);
  });

  it("checkout: the changed tracked files keep the first file", async () => {
    const { cwd, files, migration, ops } = await longPull();
    await ops.execute("pull");
    for (const f of files) await writeFile(join(cwd, f), "b\n");
    const facts = await ops.checkout();
    expect(facts.changedFiles).toContain(migration);
    expect(facts.changedFiles).toHaveLength(files.length);
  });
});

// git quotes a path with a character that is not ASCII, as "packages/api/migrations/0001_\303\274.sql", unless the
// read has -z or core.quotePath=false. A quoted path does not start with packages/api/migrations/.
describe("the file lists of git in a checkout, with a path that is not ASCII", () => {
  const NAME = "0001_ü.sql";

  it("release: the files since the previous SHA give the path as it is, so the follow-up is up", async () => {
    const { base, migration, ops } = await longPull(NAME);
    const res = await ops.execute("release", base);
    expect(res).toMatchObject({ exitCode: 0, followUp: "up" });
    expect(res.changedFiles).toContain(migration);
  });

  it("pull: the files of the fast-forward give the path as it is, so the follow-up is up", async () => {
    const { migration, ops } = await longPull(NAME);
    const res = await ops.execute("pull");
    expect(res).toMatchObject({ exitCode: 0, headMoved: true });
    expect(res.changedFiles).toContain(migration);
    expect(pullFollowUp(res.changedFiles!)).toBe("up");
  });

  it("checkout: the changed tracked files give the path as it is", async () => {
    const { cwd, migration, ops } = await longPull(NAME);
    await ops.execute("pull");
    await writeFile(join(cwd, migration), "b\n");
    expect((await ops.checkout()).changedFiles).toEqual([migration]);
  });

  it("checkout: a rename gives the new path only, as it is, and the next entry stays an entry", async () => {
    const { cwd, git, migration, ops } = await longPull(NAME);
    await ops.execute("pull");
    git(cwd, "mv", migration, "packages/api/migrations/0002_ö.sql");
    await writeFile(join(cwd, "packages/web/src", `${"x".repeat(60)}-0.tsx`), "b\n");
    expect((await ops.checkout()).changedFiles).toEqual(["packages/api/migrations/0002_ö.sql", `packages/web/src/${"x".repeat(60)}-0.tsx`]);
  });
});

describe("parseStatus", () => {
  it("gives the path of each entry, and skips the field of the path before a rename or a copy", () => {
    expect(parseStatus(" M a b.txt\0R  new.txt\0old.txt\0C  copy.txt\0src.txt\0MM  lead.txt\0")).toEqual(["a b.txt", "new.txt", "copy.txt", " lead.txt"]);
    expect(parseStatus("")).toEqual([]);
  });
});

describe("parseMainLine and githubRepo", () => {
  it("walks each other parent of a merge that is not a PR merge, also the third parent of an octopus merge", () => {
    const [a, b, c, d, e, f] = ["a", "b", "c", "d", "e", "f"].map((x) => x.repeat(40)) as [string, string, string, string, string, string];
    const prev = "0".repeat(40);
    const entry = (sha: string, parents: string[], subject: string) => `${sha}\x1f${parents.join(" ")}\x1f${subject}\x1f\x1e\n`;
    // Only the octopus merge f reaches e.
    const log = entry(a, [prev], "A") + entry(b, [prev], "B") + entry(e, [prev], "E") + entry(c, [a, b], "Merge x") + entry(f, [c, b, e], "Merge y");
    expect(parseMainLine(log, "o/r")).toEqual({ prs: [], commits: [commitOf(a, "A"), commitOf(b, "B"), commitOf(e, "E")] });
    expect(parseMainLine("", "o/r")).toEqual({ prs: [], commits: [] });
  });

  it("throws on a warning of git before the log, and on a parent that is not a full sha", () => {
    const [a, b] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
    const log = `${a}\x1f${"0".repeat(40)}\x1fA\x1f\x1e\n`;
    expect(parseMainLine(log, "o/r").commits).toEqual([commitOf(a, "A")]);
    expect(() => parseMainLine(`warning: x\n${log}`, "o/r")).toThrow(`git log gave an entry with no full sha: warning: x\n${a}`);
    expect(() => parseMainLine(`${b}\x1fwarning: x\x1fB\x1f\x1e\n`, "o/r")).toThrow("git log gave an entry with no full sha");
  });

  it("reads owner/name from https, ssh and scp remote URLs", () => {
    expect(githubRepo("https://github.com/o/r.git")).toBe("o/r");
    expect(githubRepo("https://x-access-token:t@github.com/o/r")).toBe("o/r");
    expect(githubRepo("ssh://git@github.com/o/r.git")).toBe("o/r");
    expect(githubRepo("git@github.com:o/r.git\n")).toBe("o/r");
    expect(githubRepo("https://gitlab.com/o/r.git")).toBeNull();
  });
});

describe("op_execute once", () => {
  it("refuses a second call in a run, and runs the command once", async () => {
    for (const action of OpsAction.options) {
      const { call, exec } = await opsSetup(action);
      expect((await call(OP_EXECUTE)).error).toBe(false);
      const second = await call(OP_EXECUTE);
      expect(second).toMatchObject({ error: true, text: "op_execute already ran in this run. It runs once. Nothing ran." });
      expect(exec.lines().filter((l) => !isRead(l))).toEqual([...fetches(action), ...executeLines(action)]);
    }
  });

  it("runs the command once for two concurrent calls", async () => {
    const { tools, exec } = await opsSetup("up");
    const answers = await Promise.all([callTool(tools, OP_EXECUTE), callTool(tools, OP_EXECUTE)]);
    expect(answers.map((a) => a.error).sort()).toEqual([false, true]);
    expect(answers.find((a) => a.error)!.text).toBe("Another op_execute call is in progress. Nothing ran.");
    expect(exec.lines().filter((l) => l === "make up")).toHaveLength(1);
  });

  // The first call refuses after the second call came: the second call does not say that the command ran.
  it("says that another call is in progress when the first call then refuses", async () => {
    const { tools, fake, exec } = await opsSetup("up");
    fake.questions.list.mockResolvedValue([answered(STOP)]);
    const answers = await Promise.all([callTool(tools, OP_EXECUTE), callTool(tools, OP_EXECUTE)]);
    expect(answers.map((a) => a.text)).toEqual([expect.stringContaining(`the user answered ${STOP}`), "Another op_execute call is in progress. Nothing ran."]);
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
  });

  it("posts the note of the command before it runs, and refuses in a later turn that finds the note", async () => {
    const { call, fake, exec, make } = await opsSetup("up");
    await call(OP_EXECUTE);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("ops1", { text: "The supervisor runs `make up`.", note: true });
    const makeUp = exec.calls.findIndex((c) => c.line === "make up");
    expect(fake.runs.addMessage.mock.invocationCallOrder[0]).toBeLessThan(exec.exec.mock.invocationCallOrder[makeUp]!);
    expect(executeNote("pull")).toBe("The supervisor runs `git fetch origin main && git merge --ff-only origin/main && make install`.");
    // A turn after a restart of the supervisor: a new toolset, and the note in the messages of the watch.
    fake.watches.messages.mockResolvedValue([message({ author: "agent", runId: "ops1", text: executeNote("up") })]);
    const res = await callTool(make(), OP_EXECUTE);
    expect(res.error).toBe(true);
    expect(exec.lines().filter((l) => l === "make up")).toHaveLength(1);
  });

  it("executing resolves at once with no op_execute, and after the command of the op_execute in progress", async () => {
    const { tools, exec } = await opsSetup("up");
    await tools.executing();
    const real = exec.exec.getMockImplementation()!;
    let finish!: () => void;
    exec.exec.mockImplementation(async (file, args, o) => {
      if ([file, ...args].join(" ") !== "make up") return real(file, args, o);
      await new Promise<void>((resolve) => (finish = resolve));
      return { exitCode: 0, output: "make up: ok\n" };
    });
    const call = callTool(tools, OP_EXECUTE);
    await vi.waitFor(() => expect(finish).toBeDefined());
    let done = false;
    const waiting = tools.executing().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    finish();
    await waiting;
    expect((await call).error).toBe(false);
    await tools.executing();
  });

  it("executing resolves when the op_execute in progress refuses", { timeout: 1_000 }, async () => {
    const { tools, fake, exec } = await opsSetup("up");
    let list!: (answers: ReturnType<typeof answered>[]) => void;
    fake.questions.list.mockReturnValue(new Promise((resolve) => (list = resolve)));
    const call = callTool(tools, OP_EXECUTE);
    await vi.waitFor(() => expect(list).toBeDefined());
    const waiting = tools.executing();
    list([answered(STOP)]);
    expect((await call).error).toBe(true);
    await waiting;
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([]);
  });

  it("runs when a text of the agent starts with the words of the note", async () => {
    const { call, fake, exec } = await opsSetup("up");
    fake.watches.messages.mockResolvedValue([message({ author: "agent", runId: "ops1", text: "The supervisor runs `make up` after the check." })]);
    expect((await call(OP_EXECUTE)).error).toBe(false);
    expect(exec.lines().filter((l) => l === "make up")).toHaveLength(1);
  });
});

describe("op_health", () => {
  it("up: fails with the service and its state when a service is not healthy within 3 minutes", async () => {
    const services = HEALTHY.map((s) => (s.name === "watchtower-api" ? { ...s, health: "unhealthy" } : s));
    const { call, clock, tools } = await opsSetup("up", { services });
    await call(OP_EXECUTE);
    const start = clock.at;
    const res = await call(OP_HEALTH);
    expect(res.json).toMatchObject({ healthy: false, problem: "watchtower-api is running (unhealthy)" });
    expect(clock.at - start).toBeGreaterThanOrEqual(3 * 60_000);
    expect(clock.at - start).toBeLessThan(3 * 60_000 + 10_000);
    expect((await call(OP_FINISH, { status: "done", summary: "Up." })).error).toBe(true);
    await call(OP_FINISH, { status: "failed", summary: "The stack is not healthy." });
    // op_execute drains before each restart (WT-997): the summary says how the drain ended.
    expect(tools.finished()!.summary).toBe("The stack is not healthy.\n\nwatchtower-api is running (unhealthy)\n\nNo drain ran. The restart ran at once. The timeline of the run says why.");
  });

  it("up: gives healthy when each service becomes healthy within the wait", async () => {
    const { call, clock, exec, fake } = await opsSetup("up", { services: HEALTHY.map((s) => ({ ...s, state: "created" })) });
    await call(OP_EXECUTE);
    const start = clock.at;
    // The services are healthy at the fourth read, 15 s after the first.
    let reads = 0;
    fake.health.mockImplementation(async () => {
      if (++reads === 3) exec.state.services = HEALTHY;
      return { ok: true as const };
    });
    const res = await call(OP_HEALTH);
    expect(res.json).toMatchObject({ healthy: true, problem: null, api: "answers" });
    expect(clock.at - start).toBe(15_000);
    expect((await call(OP_FINISH, { status: "done", summary: "Up." })).error).toBe(false);
  });

  // The restart prompt tells the agent to call op_health first. That call does not start the wait of up.
  it("up: starts the wait at the first op_health call after op_execute", async () => {
    const { call, clock, exec, fake } = await opsSetup("up", { services: HEALTHY.map((s) => ({ ...s, state: "created" })) });
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: false });
    clock.at += 4 * 60_000;
    await call(OP_EXECUTE);
    const start = clock.at;
    let reads = 0;
    fake.health.mockImplementation(async () => {
      if (++reads === 3) exec.state.services = HEALTHY;
      return { ok: true as const };
    });
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
    expect(clock.at - start).toBe(15_000);
  });

  it("up: names a missing service", async () => {
    const { call } = await opsSetup("up", { services: HEALTHY.filter((s) => s.name !== "watchtower-db") });
    await call(OP_EXECUTE);
    expect((await call(OP_HEALTH)).json.problem).toBe("watchtower-db is missing");
  });

  it("runner: fails with the tail of .data/runner.log when no new runner lease comes within 1 minute", async () => {
    const { call, clock, cwd, lease, tools } = await opsSetup("runner");
    await mkdir(join(cwd, ".data"));
    await writeFile(join(cwd, ".data", "runner.log"), "line 1\nserve needs LINEAR_TOKEN. Set it to a Linear API key.\n");
    // The old runner holds the lease before the restart, and still holds it after.
    lease.holder = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 10, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    await call(OP_EXECUTE);
    const start = clock.at;
    const res = await call(OP_HEALTH);
    expect(res.json).toMatchObject({ healthy: false, problem: "No new runner holds the runner lease." });
    expect(res.json.runnerLogTail).toContain("serve needs LINEAR_TOKEN");
    expect(clock.at - start).toBeGreaterThanOrEqual(60_000);
    expect(clock.at - start).toBeLessThan(70_000);
    await call(OP_FINISH, { status: "failed", summary: "The runner did not start." });
    expect(tools.finished()!.summary).toContain("The end of .data/runner.log:\n```\nline 1\nserve needs LINEAR_TOKEN");
  });

  it("runner: does not say that no new runner holds the lease when the read of the lease fails", async () => {
    const { call, fake, tools } = await opsSetup("runner");
    await call(OP_EXECUTE);
    fake.runner.get.mockRejectedValue(new ApiRequestError(500, null));
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: false, api: "answers", lease: null, problem: "The supervisor cannot read the runner lease: HTTP 500." });
    expect((await call(OP_FINISH, { status: "done", summary: "Done." })).error).toBe(true);
    await call(OP_FINISH, { status: "failed", summary: "No lease." });
    expect(tools.finished()!.summary).not.toContain("No new runner holds the runner lease.");
  });

  it("runner: gives healthy when a new runner takes the lease", async () => {
    const { call, lease, clock } = await opsSetup("runner");
    lease.holder = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 10, expiresAt: new Date(clock.at + 30_000).toISOString() };
    await call(OP_EXECUTE);
    lease.holder = { runner: "1b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a02", pid: 11, expiresAt: new Date(clock.at + 60_000).toISOString() };
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true, lease: { pid: 11 } });
  });

  it("gives the api as not answering when GET /health fails, and does not wait before op_execute", async () => {
    const { call, fake, clock } = await opsSetup("up");
    fake.health.mockRejectedValue(new TypeError("fetch failed"));
    const start = clock.at;
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: false, api: "does not answer", problem: "The api does not answer GET /health." });
    expect(clock.at).toBe(start);
  });
});

describe("op_finish", () => {
  it("refuses done with no op_execute, and a second call", async () => {
    const { call, tools } = await opsSetup("runner");
    expect((await call(OP_FINISH, { status: "done", summary: "Done." })).error).toBe(true);
    expect((await call(OP_FINISH, { status: "failed", summary: "Stopped by the user." })).error).toBe(false);
    expect((await call(OP_FINISH, { status: "failed", summary: "Again." })).error).toBe(true);
    expect(tools.finished()).toEqual({ status: "failed", summary: "Stopped by the user.", followUp: null });
  });

  it("runner: refuses done when the only healthy op_health came before op_execute", async () => {
    const { call, lease, clock } = await opsSetup("runner");
    // The old runner holds the lease. Before op_execute, op_health reads it as healthy.
    lease.holder = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 10, expiresAt: new Date(clock.at + 3_600_000).toISOString() };
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
    await call(OP_EXECUTE);
    expect(await call(OP_FINISH, { status: "done", summary: "Restarted." })).toMatchObject({ error: true, text: "Call op_health before done." });
  });

  it("up: refuses done when the only healthy op_health came before op_execute", async () => {
    const { call } = await opsSetup("up");
    expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
    await call(OP_EXECUTE);
    expect(await call(OP_FINISH, { status: "done", summary: "Up." })).toMatchObject({ error: true, text: "Call op_health before done." });
  });

  it("pull: names no follow-up when the pull did not move HEAD, also when the agent gives one", async () => {
    const { call, tools } = await opsSetup("pull", {
      fail: { "git merge --ff-only origin/main": { exitCode: 128, output: "fatal: Not possible to fast-forward, aborting.\n" } },
    });
    await call(OP_EXECUTE);
    expect((await call(OP_FINISH, { status: "failed", summary: "The merge failed.", followUp: "up" })).json).toMatchObject({ followUp: null });
    expect(tools.finished()).toMatchObject({ status: "failed", followUp: null });
    expect(tools.finished()!.summary).not.toContain("Follow-up");
  });

  // Only a pull names a follow-up. op_finish has no followUp input, and drops one that the agent gives.
  for (const action of ["runner", "up"] as const) {
    it(`${action}: names no follow-up, also when the agent gives one`, async () => {
      const { call, tools, lease, clock } = await opsSetup(action);
      await call(OP_EXECUTE);
      lease.holder = { runner: "1b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a02", pid: 11, expiresAt: new Date(clock.at + 60_000).toISOString() };
      expect((await call(OP_HEALTH)).json).toMatchObject({ healthy: true });
      expect((await call(OP_FINISH, { status: "done", summary: "Done.", followUp: "runner" })).json).toMatchObject({ followUp: null });
      expect(tools.finished()).toEqual({ status: "done", followUp: null, summary: "Done.\n\nNo drain ran. The restart ran at once. The timeline of the run says why." });
      const failed = await opsSetup(action);
      await failed.call(OP_FINISH, { status: "failed", summary: "Stopped.", followUp: "up" });
      expect(failed.tools.finished()).toEqual({ status: "failed", followUp: null, summary: "Stopped." });
      expect(Object.keys(tools.tools.find((t) => t.name === OP_FINISH)!.inputSchema)).toEqual(["status", "summary"]);
    });
  }

  it("pull: adds the blockers of op_check to the summary of a pull that did not run", async () => {
    const { call, tools, exec } = await opsSetup("pull", { branch: "feature" });
    await call(OP_CHECK);
    await call(OP_FINISH, { status: "failed", summary: "The checkout is not on main." });
    expect(tools.finished()!.summary).toBe("The checkout is not on main.\n\nThe pull did not run. The checkout is on feature, not on main.");
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH]);
  });

  it("masks the secrets of the summary", async () => {
    const { call, tools } = await opsSetup("runner", {}, { mask: (t) => t.replaceAll("s3cret", "[redacted]") });
    await call(OP_FINISH, { status: "failed", summary: "The token s3cret is wrong." });
    expect(tools.finished()!.summary).toBe("The token [redacted] is wrong.");
  });
});

describe("parseComposePs", () => {
  it("reads a JSON array and JSON lines", () => {
    const row = { Service: "watchtower-api", State: "running", Health: "starting" };
    expect(parseComposePs(JSON.stringify([row]))).toEqual([{ name: "watchtower-api", state: "running", health: "starting" }]);
    expect(parseComposePs(`${JSON.stringify(row)}\n${JSON.stringify({ ...row, Service: "watchtower-db", Health: "" })}\n`)).toEqual([
      { name: "watchtower-api", state: "running", health: "starting" },
      { name: "watchtower-db", state: "running", health: null },
    ]);
    expect(parseComposePs("")).toEqual([]);
  });

  const warning = "WARNING: Error parsing config file (/root/.docker/config.json): unexpected end of JSON input";
  const warn = 'WARN[0000] Error parsing config file';
  const api = { Service: "watchtower-api", State: "running", Health: "healthy" };
  const db = { Service: "watchtower-db", State: "running", Health: "" };
  const services = [
    { name: "watchtower-api", state: "running", health: "healthy" },
    { name: "watchtower-db", state: "running", health: null },
  ];

  it("reads a JSON array as with no warning, when a warning line is before or after it", () => {
    const array = JSON.stringify([api, db]);
    expect(parseComposePs(`${warning}\n${array}\n`)).toEqual(services);
    expect(parseComposePs(`${array}\n${warn}\n`)).toEqual(services);
    expect(parseComposePs(`${warning}\n  ${array}\n${warn}`)).toEqual(services);
  });

  it("reads JSON lines as with no warning, when a warning line is before, among or after them", () => {
    const a = JSON.stringify(api);
    const b = JSON.stringify(db);
    expect(parseComposePs(`${warning}\n${a}\n${b}\n`)).toEqual(services);
    expect(parseComposePs(`${a}\n${warn}\n${b}\n`)).toEqual(services);
    expect(parseComposePs(`${a}\n${b}\n${warning}\n`)).toEqual(services);
  });

  it("gives no rows for only warning lines", () => {
    expect(parseComposePs(`${warning}\n${warn}\n`)).toEqual([]);
    expect(parseComposePs("  \n")).toEqual([]);
  });

  it("throws for a JSON line that does not parse, with a warning line or not", () => {
    expect(() => parseComposePs(`${warning}\n{"Service": "cut\n`)).toThrow();
    expect(() => parseComposePs(`[{"Service": "cut\n${warn}`)).toThrow();
  });
});

describe("composeJson", () => {
  it("keeps only the lines that start with { or [ after leading whitespace", () => {
    expect(composeJson('WARNING: x\n  {"a":1}  \nWARN[0000] y\n[1]\n\nplain\n')).toBe('{"a":1}\n[1]');
    expect(composeJson("WARNING: x\n")).toBe("");
  });
});

describe("spawnExec", () => {
  // A pid of 0 or NaN would signal the process group of the test.
  const alive = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Waits for a condition on the clock of the host. The fake timers of a test do not move that clock, and the timeout of
  // the test is the only bound.
  const until = async (condition: () => boolean) => {
    while (!condition()) await sleep(20);
  };
  // The tests of the timeout move the clock of spawnExec themselves, after the command is ready: so the speed of the
  // host does not change the order of the start, the SIGTERM and the SIGKILL.
  const fakeClock = () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
  };
  // True when the promise has settled.
  const isSettled = async (promise: Promise<unknown>) => {
    let done = false;
    void promise.then(() => (done = true));
    await settled();
    return done;
  };
  // A temp dir for the test. Each command of the test writes its pid to the pids file with the code of save. After
  // the test, also after a failed assert or a timeout of the test, each process of the file gets SIGKILL and the
  // dir is removed.
  const scratch = async () => {
    const dir = await mkdtemp(join(tmpdir(), "spawn-exec-"));
    const file = join(dir, "pids");
    const pids = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : []);
    onTestFinished(async () => {
      for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    });
    return { dir, pids, save: `require("node:fs").appendFileSync(${JSON.stringify(file)}, process.pid + "\\n");` };
  };
  // A node script that starts a second node with the script, with the same stdout and stderr.
  const withChild = (script: string) =>
    `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { stdio: ["ignore", "inherit", "inherit"] });`;
  const opts = (timeout?: number) => ({ cwd: process.cwd(), env: process.env, timeout });

  it("keeps a UTF-8 character that the end of a chunk cuts, on stdout and on stderr", async () => {
    // The command writes 65535 bytes and the first byte of é, then the second byte later: two chunks.
    const script = (fd: number) =>
      `const w = (b) => require("node:fs").writeSync(${fd}, b); w(Buffer.concat([Buffer.alloc(65535, "a"), Buffer.from([0xc3])])); setTimeout(() => w(Buffer.from([0xa9, 0x0a])), 100);`;
    const expected = `${"a".repeat(65535)}é\n`;
    const out = await spawnStreams(process.execPath, ["-e", script(1)], { ...opts(), whole: true });
    expect(out.stdout).toBe(expected);
    expect(out.output).toBe(expected);
    const err = await spawnStreams(process.execPath, ["-e", script(2)], { ...opts(), whole: true });
    expect(err.stderr).toBe(expected);
    expect((await spawnExec(process.execPath, ["-e", script(1)], { ...opts(), whole: true })).output).toBe(expected);
  });

  it("kills a command that runs longer than its timeout, and gives exit 124 with a timed out line", async () => {
    fakeClock();
    const { pids, save } = await scratch();
    const res = spawnExec(process.execPath, ["-e", `${save} console.log("started"); setInterval(() => {}, 1000)`], opts(300));
    await until(() => pids().length === 1);
    vi.advanceTimersByTime(300);
    expect((await res).exitCode).toBe(124);
    expect((await res).output).toMatch(/timed out after 0\.3 s\n$/);
  });

  it("sends SIGTERM first at the timeout, so that git can remove its lock files before it exits", async () => {
    fakeClock();
    const { dir, pids, save } = await scratch();
    const cleaned = join(dir, "cleaned");
    // The command sets its SIGTERM handler before it writes its pid.
    const script = `process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(cleaned)}, ""); process.exit(143); }); ${save} setInterval(() => {}, 1000)`;
    const res = spawnExec(process.execPath, ["-e", script], opts(1_000));
    await until(() => pids().length === 1);
    vi.advanceTimersByTime(999);
    expect(await isSettled(res)).toBe(false);
    // The clock does not move past the timeout: the result comes from the exit on SIGTERM, not from a SIGKILL.
    vi.advanceTimersByTime(1);
    expect(await res).toMatchObject({ exitCode: 124, killed: false });
    expect(existsSync(cleaned)).toBe(true);
  });

  it("sends SIGKILL to a command that does not exit on SIGTERM", async () => {
    fakeClock();
    const { dir, pids, save } = await scratch();
    const termed = join(dir, "termed");
    // The command sets its SIGTERM handler before it writes its pid. The handler only writes a file.
    const script = `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(termed)}, "")); ${save} setInterval(() => {}, 1000)`;
    const res = spawnExec(process.execPath, ["-e", script], opts(1_000));
    await until(() => pids().length === 1);
    vi.advanceTimersByTime(1_000);
    await until(() => existsSync(termed));
    vi.advanceTimersByTime(KILL_GRACE_MS - 1);
    expect(await isSettled(res)).toBe(false);
    expect(alive(pids()[0]!)).toBe(true);
    vi.advanceTimersByTime(1);
    // pid: the cleanup of the index lock tells the git of the merge step from another git by it.
    expect(await res).toMatchObject({ exitCode: 124, killed: true, pid: pids()[0] });
    // The process is gone, not only the result: a git that ignores SIGTERM must not keep its lock files.
    await until(() => !alive(pids()[0]!));
  });

  // A helper of git, as git-remote-https or ssh, is a child process of git.
  it("sends the SIGTERM of the timeout to the child processes of the command too", async () => {
    fakeClock();
    const { pids, save } = await scratch();
    const script = `${save} ${withChild(`${save} setInterval(() => {}, 1000)`)} setInterval(() => {}, 1000)`;
    const res = spawnExec(process.execPath, ["-e", script], opts(1_000));
    await until(() => pids().length === 2);
    vi.advanceTimersByTime(1_000);
    expect((await res).exitCode).toBe(124);
    // The clock does not move past the timeout: no SIGKILL comes.
    await until(() => pids().every((pid) => !alive(pid)));
  });

  it("sends SIGKILL after the grace to a child process that does not exit on SIGTERM, also when the command exited", async () => {
    fakeClock();
    const { dir, pids, save } = await scratch();
    const termed = join(dir, "termed");
    // The child sets its SIGTERM handler before it writes its pid. The handler only writes a file.
    const child = `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(termed)}, "")); ${save} setInterval(() => {}, 1000)`;
    const script = `${save} ${withChild(child)} setInterval(() => {}, 1000)`;
    const res = spawnExec(process.execPath, ["-e", script], opts(1_000));
    await until(() => pids().length === 2);
    const [command, grandchild] = pids() as [number, number];
    vi.advanceTimersByTime(1_000);
    // The command exited on SIGTERM: a child process that gets SIGKILL later does not count.
    expect(await res).toMatchObject({ exitCode: 124, killed: false });
    await until(() => existsSync(termed) && !alive(command));
    vi.advanceTimersByTime(KILL_GRACE_MS - 1);
    await settled();
    expect(alive(grandchild)).toBe(true);
    vi.advanceTimersByTime(1);
    await until(() => !alive(grandchild));
  });

  // The stop of make supervisor waits for the session of the supervisor, and its SIGKILL goes to that session. A
  // command with a timeout must not leave it.
  it("starts a command in the session and the process group of the caller, also with a timeout", async () => {
    const ids = (pid: number) => execFileSync("ps", ["-o", "sid=,pgid=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
    const script = `console.log(require("node:child_process").execFileSync("ps", ["-o", "sid=,pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim())`;
    for (const timeout of [undefined, 10_000]) {
      const res = await spawnExec(process.execPath, ["-e", script], opts(timeout));
      expect(res.output.trim().split(/\s+/), `timeout ${timeout}`).toEqual(ids(process.pid));
    }
  });

  // make worktree (WT-709): an abort kills the command as a timeout does, in the session of the caller, and the result
  // settles when the command exits.
  it("with inSession, keeps a command with a signal in the session of the caller", async () => {
    const ids = (pid: number) => execFileSync("ps", ["-o", "sid=,pgid=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
    const script = `console.log(require("node:child_process").execFileSync("ps", ["-o", "sid=,pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim())`;
    const res = await spawnStreams(process.execPath, ["-e", script], { ...opts(), signal: new AbortController().signal, inSession: true });
    expect(res.output.trim().split(/\s+/)).toEqual(ids(process.pid));
  });

  it("with inSession, an abort sends SIGTERM to the command and its child processes, and the result settles after the command exits", async () => {
    const { dir, pids, save } = await scratch();
    const cleaned = join(dir, "cleaned");
    const childTermed = join(dir, "child-termed");
    // The command takes 300 ms to exit after its SIGTERM, as an undo does. The child process writes a file on SIGTERM:
    // a SIGKILL KILL_GRACE_MS later would not run that handler.
    const child = `process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(childTermed)}, ""); process.exit(143); }); ${save} setInterval(() => {}, 1000)`;
    const command = `process.on("SIGTERM", () => setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(cleaned)}, ""); process.exit(143); }, 300)); ${save} ${withChild(child)} setInterval(() => {}, 1000)`;
    const stop = new AbortController();
    const res = spawnStreams(process.execPath, ["-e", command], { ...opts(), signal: stop.signal, inSession: true });
    await until(() => pids().length === 2);
    const started = Date.now();
    stop.abort();
    expect(await isSettled(res)).toBe(false);
    const out = await res;
    expect(existsSync(cleaned)).toBe(true);
    await until(() => existsSync(childTermed));
    expect(Date.now() - started).toBeLessThan(KILL_GRACE_MS);
    expect(out.exitCode).toBe(127);
    expect(out.stderr).toMatch(/The operation was aborted\n$/);
    await until(() => pids().every((pid) => !alive(pid)));
  });

  it("with inSession, sends SIGKILL killGrace after the abort to a command that does not exit on SIGTERM", async () => {
    fakeClock();
    const { dir, pids, save } = await scratch();
    const termed = join(dir, "termed");
    const script = `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(termed)}, "")); ${save} setInterval(() => {}, 1000)`;
    const stop = new AbortController();
    const res = spawnStreams(process.execPath, ["-e", script], { ...opts(), signal: stop.signal, inSession: true, killGrace: 5_000 });
    await until(() => pids().length === 1);
    stop.abort();
    await until(() => existsSync(termed));
    vi.advanceTimersByTime(4_999);
    expect(await isSettled(res)).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await res).exitCode).toBe(127);
    await until(() => !alive(pids()[0]!));
  });

  it("with inSession, a signal that aborted before the call starts no command", async () => {
    const { pids, save } = await scratch();
    const stop = new AbortController();
    stop.abort();
    const res = await spawnStreams(process.execPath, ["-e", `${save}`], { ...opts(), signal: stop.signal, inSession: true });
    expect(res.exitCode).toBe(127);
    await sleep(200);
    expect(pids()).toEqual([]);
  });

  it("the timeout waits killGrace before the SIGKILL", async () => {
    fakeClock();
    const { dir, pids, save } = await scratch();
    const termed = join(dir, "termed");
    const script = `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(termed)}, "")); ${save} setInterval(() => {}, 1000)`;
    const res = spawnStreams(process.execPath, ["-e", script], { ...opts(1_000), killGrace: 5_000 });
    await until(() => pids().length === 1);
    vi.advanceTimersByTime(1_000);
    await until(() => existsSync(termed));
    vi.advanceTimersByTime(4_999);
    expect(await isSettled(res)).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await res).exitCode).toBe(124);
    await until(() => !alive(pids()[0]!));
  });

  it("gives the exit code and the output of a command that ends before its timeout", async () => {
    const res = await spawnExec(process.execPath, ["-e", "console.log('ok'); process.exit(3)"], { cwd: process.cwd(), env: process.env, timeout: 10_000 });
    expect(res).toEqual({ exitCode: 3, output: "ok\n", stdout: "ok\n", stderr: "" });
  });

  it("keeps only the end of a long output, and all of it with whole, so that a long JSON still parses", async () => {
    const script = `process.stdout.write(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ Name: "p" + i }))))`;
    const cut = await spawnExec(process.execPath, ["-e", script], opts(10_000));
    expect(cut.output.length).toBe(4 * OUTPUT_TAIL);
    const all = await spawnExec(process.execPath, ["-e", script], { ...opts(10_000), whole: true });
    expect(all.exitCode).toBe(0);
    expect(all.output.length).toBeGreaterThan(4 * OUTPUT_TAIL);
    expect(JSON.parse(all.output)).toHaveLength(2000);
  });
});
