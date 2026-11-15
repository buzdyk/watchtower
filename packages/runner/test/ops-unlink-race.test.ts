import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TIMEOUT_MS, LEASE_TTL_MS } from "@watchtower/contract";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { OP_EXECUTE, OP_FINISH, OP_HEALTH } from "../src/ops-tools.ts";
import {
  CLEANUP_TRIES,
  createOps,
  DOCKER_MAX_MS,
  DOCKER_PS_TIMEOUT_MS,
  DOCKER_TIMEOUT_MS,
  type Exec,
  FF_MERGE_STEP,
  KILL_GRACE_MS,
  PAUSE_MAX_MS,
  PAUSE_TIMER_MS,
  RETRY_MS,
  SERVICES,
  spawnExec,
  UNPAUSE_MAX_MS,
  WATCHERS,
} from "../src/ops.ts";
import { opsPrompt } from "../src/prompts.ts";
import { ADDED, CHANGED, type ExecState, fakeExec, HEALTHY, isPause, opsSetup, RESTORE, STATUS, stubDocker } from "./ops-fakes.ts";

// The pause of the watchers around the merge of pull and release, the restore of the tracked files that a failed
// merge changed, and the summary of a merge that fails with "unable to unlink".

// rm of node:fs/promises fails with EBUSY while fails.rm is more than 0, once for each call.
const fails = vi.hoisted(() => ({ rm: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      if (fails.rm > 0) {
        fails.rm -= 1;
        throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${String(args[0])}'`), { code: "EBUSY" });
      }
      return real.rm(...args);
    },
  };
});

afterEach(() => {
  fails.rm = 0;
  vi.useRealTimers();
});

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

// Runs the fake timers until promise settles, and gives its value. The steps read files of the checkout: real I/O, not a
// timer. The fake clock moves only while no read or write of a file is pending, and then to the next timer. So the fake
// times are the sums of the timers, and the load of the machine does not change them.
async function untilSettled<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    if (process.getActiveResourcesInfo().some((r) => r.startsWith("FSReq"))) continue;
    await vi.advanceTimersToNextTimerAsync();
  }
  return promise;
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

    it.each([
      ["export COMPOSE_PROJECT_NAME=watchtower-wt-5\n", "watchtower-wt-5"],
      ['COMPOSE_PROJECT_NAME="x"\n', "x"],
    ])("reads the project of .env as env_of of the Makefile does: %j", async (text, project) => {
      const { call, exec, cwd } = await opsSetup(action);
      await writeFile(join(cwd, ".env"), text);
      await call(OP_EXECUTE);
      expect(exec.lines()).toContain(`docker compose -p ${project} pause watchtower-web`);
      expect(exec.lines()).toContain(`docker compose -p ${project} unpause watchtower-web`);
    });

    it("a pause that fails: the merge runs all the same, and the unpause of the watcher that is not paused passes", async () => {
      const { call, exec } = await opsSetup(action, { fail: { "docker compose pause watchtower-api": { exitCode: 1, output: "no such container\n" } } });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.outputTail).toContain("docker compose pause exited with 1, so the state of watchtower-api is not known. The merge runs, and the supervisor unpauses watchtower-api after it.");
      expect(res.json.outputTail).toContain("watchtower-api is not paused, so it runs.");
      expect(exec.lines().filter((l) => l.includes(" unpause "))).toEqual(UNPAUSES.map((u) => `docker compose ${u}`));
      expect(res.json.stillPaused).toBeUndefined();
    });

    it("a pause that times out after docker paused the service: the service gets the unpause, and runs", async () => {
      const { call, exec, log } = await opsSetup(action);
      const inner = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        const result = await inner(file, args, options);
        return line === "docker compose pause watchtower-api" ? { exitCode: 124, output: `${line} timed out after ${DOCKER_TIMEOUT_MS / 1000} s\n` } : result;
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(exec.state.composeLog).toEqual([...PAUSES, ...UNPAUSES]);
      expect(exec.state.services.filter((s) => WATCHERS.includes(s.name)).map((s) => s.state)).toEqual(["running", "running"]);
      expect(res.json.stillPaused).toBeUndefined();
      expect(log).not.toHaveBeenCalled();
    });

    it("an unpause that times out after docker unpaused the service: the try after it says not paused, and nothing stays paused", async () => {
      const { call, exec, log } = await opsSetup(action);
      const inner = exec.exec.getMockImplementation()!;
      let timedOut = false;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        const result = await inner(file, args, options);
        if (line !== "docker compose unpause watchtower-api" || timedOut) return result;
        timedOut = true;
        return { exitCode: 124, output: `${line} timed out after ${DOCKER_TIMEOUT_MS / 1000} s\n` };
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(exec.lines().filter((l) => l === "docker compose unpause watchtower-api")).toHaveLength(2);
      expect(res.json.outputTail).toContain("watchtower-api is not paused, so it runs.");
      expect(res.json.stillPaused).toBeUndefined();
      expect(res.json.unpauseCommand).toBeUndefined();
      expect(log).not.toHaveBeenCalled();
    });

    it("an unpause that keeps failing: the result, the summary and the stderr name the service and the command with the project", async () => {
      const stuck = "docker compose -p wt unpause watchtower-web";
      const { call, exec, tools, cwd, log } = await opsSetup(action, { fail: { [stuck]: { exitCode: 1, output: "daemon error\n" } } });
      await writeFile(join(cwd, ".env"), "COMPOSE_PROJECT_NAME=wt\n");
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, stillPaused: ["watchtower-web"], unpauseCommand: stuck });
      expect(exec.lines().filter((l) => l === stuck)).toHaveLength(CLEANUP_TRIES);
      // The summary goes out through the api, which can be paused: the stderr of the supervisor has the command too.
      expect(log).toHaveBeenCalledWith(`ops: docker compose unpause failed, so watchtower-web stays paused. Run \`${stuck}\` in ${cwd}.`);
      // The paused web app is not healthy, so a release ends failed.
      if (action === "release") await call(OP_HEALTH);
      await call(OP_FINISH, { status: action === "release" ? "failed" : "done", summary: "Done." });
      expect(tools.finished()!.summary).toContain(`watchtower-web stays paused. A person runs \`${stuck}\` in the checkout.`);
    });

    it("a pause that fails because the container exited: the unpause fails with another output than not paused, and nothing stays paused", async () => {
      const { call, exec, log, tools } = await opsSetup(action, {
        fail: { "docker compose unpause watchtower-api": { exitCode: 1, output: "Error response from daemon: Container 0123abcd is not running\n" } },
      });
      const inner = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line !== "docker compose pause watchtower-api") return inner(file, args, options);
        exec.state.services = exec.state.services.map((s) => (s.name === "watchtower-api" ? { ...s, state: "exited" } : s));
        return { exitCode: 1, output: "Error response from daemon: Container 0123abcd is not running\n" };
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.stillPaused).toBeUndefined();
      expect(res.json.unpauseCommand).toBeUndefined();
      expect(res.json.outputTail).toContain("docker compose ps gives watchtower-api as exited, so it is not paused.");
      expect(log).not.toHaveBeenCalled();
      await finish(call, action);
      expect(tools.finished()!.summary).not.toContain("paused. A person runs");
    });

    it("an unpause that keeps failing, and a docker compose ps after it that fails: the service can be paused, so it stays in stillPaused", async () => {
      const stuck = "docker compose unpause watchtower-web";
      const { call, exec } = await opsSetup(action, { fail: { [stuck]: { exitCode: 1, output: "daemon error\n" } } });
      const inner = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line.startsWith("docker compose ps ") && exec.lines().includes(stuck)) return { exitCode: 1, output: "Cannot connect to the Docker daemon\n" };
        return inner(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, stillPaused: ["watchtower-web"], unpauseCommand: stuck });
      expect(res.json.outputTail).toContain("So the state of watchtower-web is not known, and the supervisor gives it as paused.");
    });

    it("an unpause that passes writes nothing to the stderr", async () => {
      const { call, log } = await opsSetup(action);
      await call(OP_EXECUTE);
      expect(log).not.toHaveBeenCalled();
    });

    it("a watcher that is paused before the merge step: gets no pause, and gets the unpause after the merge", async () => {
      const services = HEALTHY.map((s) => (s.name === "watchtower-api" ? { ...s, state: "paused" } : s));
      const { call, exec } = await opsSetup(action, { services });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.stillPaused).toBeUndefined();
      expect(res.json.outputTail).toContain("watchtower-api was paused before the merge step, so the supervisor unpauses it after it.");
      expect(exec.state.composeLog).toEqual(["pause watchtower-web", "unpause watchtower-api", "unpause watchtower-web"]);
    });

    it("docker compose ps that fails: the supervisor pauses no service, and the merge runs all the same", async () => {
      const ps = `docker compose ps --all --format json ${SERVICES.join(" ")}`;
      const { call, exec } = await opsSetup(action, { fail: { [ps]: { exitCode: 1, output: "Cannot connect to the Docker daemon\n" } } });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ exitCode: 0, failedStep: null });
      expect(res.json.outputTail).toContain("So the supervisor paused no service for the merge.");
      expect(exec.lines()).toContain(FF_MERGE_STEP);
      expect(exec.state.composeLog).toEqual([]);
    });

    it("gives each docker command of the pause a timeout", async () => {
      const { call, exec } = await opsSetup(action);
      await call(OP_EXECUTE);
      const docker = exec.exec.mock.calls.filter(([file, args]) => file === "docker" && ["pause", "unpause"].some((a) => args.includes(a)));
      expect(docker).toHaveLength(4);
      for (const [, , options] of docker) expect(options.timeout).toBe(DOCKER_TIMEOUT_MS);
      const ps = exec.exec.mock.calls.filter(([file, args]) => file === "docker" && args.includes("ps"));
      expect(ps.some(([, , options]) => options.timeout === DOCKER_PS_TIMEOUT_MS)).toBe(true);
    });

    it("a docker compose ps that takes longer than DOCKER_TIMEOUT_MS, as on a cold Docker Desktop: the watchers pause all the same", async () => {
      const { call, exec } = await opsSetup(action);
      const inner = exec.exec.getMockImplementation()!;
      // A ps that takes 5 s: it times out with a timeout below 5 s.
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line.startsWith("docker compose ps ") && (options.timeout ?? Infinity) < 5_000) return { exitCode: 124, output: `${line} timed out after ${options.timeout! / 1000} s\n` };
        return inner(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(res.json.exitCode).toBe(0);
      expect(res.json.outputTail).not.toContain("So the supervisor paused no service for the merge.");
      expect(exec.state.composeLog).toEqual([...PAUSES, ...UNPAUSES]);
    });

    it("a merge step that runs longer than PAUSE_TIMER_MS: the timer unpauses the watchers before the merge ends, once", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { call, exec, tools } = await opsSetup(action);
      const inner = exec.exec.getMockImplementation()!;
      const events: string[] = [];
      let started!: () => void;
      const merging = new Promise<void>((resolve) => (started = resolve));
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (isPause(line)) events.push(line);
        if (line !== FF_MERGE_STEP) return inner(file, args, options);
        started();
        await new Promise((resolve) => setTimeout(resolve, PAUSE_TIMER_MS + 1));
        events.push("the merge ended");
        return inner(file, args, options);
      });
      const pending = call(OP_EXECUTE);
      await merging;
      await vi.advanceTimersByTimeAsync(PAUSE_TIMER_MS);
      // The unpause reads .env of the checkout: real I/O, not a timer. So the test waits up to 5 s of real time for it.
      const until = performance.now() + 5_000;
      while (events.filter((e) => e.includes(" unpause ")).length < 2 && performance.now() < until) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(events).toEqual([...PAUSES.map((p) => `docker compose ${p}`), ...UNPAUSES.map((p) => `docker compose ${p}`), "the merge ended"]);
      expect(exec.state.composeLog).toEqual([...PAUSES, ...UNPAUSES]);
      expect(res.json).toMatchObject({ exitCode: 0, unpausedEarly: true });
      expect(res.json.outputTail).toContain(`ran longer than ${PAUSE_TIMER_MS / 1000} s, so the supervisor unpauses watchtower-api and watchtower-web now.`);
      if (action === "release") await call(OP_HEALTH);
      await call(OP_FINISH, { status: "done", summary: "Done." });
      expect(tools.finished()!.summary).toContain(`The merge step and its cleanup ran longer than ${PAUSE_TIMER_MS / 1000} s, so the supervisor unpaused the api and the web app before they ended.`);
    });

    it("an unpause of the api that times out twice, then passes, after a long merge: the api stays paused at most PAUSE_MAX_MS", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { call, exec } = await opsSetup(action, {}, {}, RETRY_MS);
      const inner = exec.exec.getMockImplementation()!;
      let pausedAt: number | null = null;
      let runningAt: number | null = null;
      let unpauses = 0;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line === "docker compose pause watchtower-api") pausedAt = Date.now();
        // A merge that runs longer than each bound: the timer unpauses the watchers.
        if (line === FF_MERGE_STEP) await new Promise((resolve) => setTimeout(resolve, 60_000));
        if (line !== "docker compose unpause watchtower-api") return inner(file, args, options);
        unpauses += 1;
        if (unpauses <= 2) {
          // A timeout: SIGTERM at DOCKER_TIMEOUT_MS, then SIGKILL after KILL_GRACE_MS.
          await new Promise((resolve) => setTimeout(resolve, DOCKER_MAX_MS));
          return { exitCode: 124, output: `${line} timed out after ${DOCKER_TIMEOUT_MS / 1000} s\n` };
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const result = await inner(file, args, options);
        runningAt = Date.now();
        return result;
      });
      const res = await untilSettled(call(OP_EXECUTE));
      expect(res.json).toMatchObject({ exitCode: 0, unpausedEarly: true });
      expect(res.json.stillPaused).toBeUndefined();
      expect(unpauses).toBe(3);
      // The fake clock moves only by the timers: the timer of the pause, two tries that time out, the wait before each
      // try after the first, and the 1 s of the last try.
      const pausedFor = runningAt! - pausedAt!;
      expect(pausedFor).toBe(PAUSE_TIMER_MS + 2 * DOCKER_MAX_MS + 2 * RETRY_MS + 1_000);
      expect(pausedFor).toBeGreaterThan(PAUSE_TIMER_MS);
      expect(pausedFor).toBeLessThanOrEqual(PAUSE_MAX_MS);
      expect(pausedFor).toBeLessThan(DEFAULT_TIMEOUT_MS);
    });

    it("an unpause of the api that hangs to its timeout at each try: the web app runs again within one try, as the unpauses run at the same time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { call, exec } = await opsSetup(action, {}, {}, RETRY_MS);
      const inner = exec.exec.getMockImplementation()!;
      let unpauseAt: number | null = null;
      let webRunningAt: number | null = null;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line.startsWith("docker compose unpause ")) unpauseAt ??= Date.now();
        if (line === "docker compose unpause watchtower-api") {
          // A timeout: SIGTERM at DOCKER_TIMEOUT_MS, then SIGKILL after KILL_GRACE_MS.
          await new Promise((resolve) => setTimeout(resolve, DOCKER_MAX_MS));
          return { exitCode: 124, output: `${line} timed out after ${DOCKER_TIMEOUT_MS / 1000} s\n` };
        }
        const result = await inner(file, args, options);
        if (line === "docker compose unpause watchtower-web") webRunningAt = Date.now();
        return result;
      });
      const res = await untilSettled(call(OP_EXECUTE));
      expect(res.json.stillPaused).toEqual(["watchtower-api"]);
      expect(exec.state.services.find((s) => s.name === "watchtower-web")!.state).toBe("running");
      expect(webRunningAt! - unpauseAt!).toBeLessThan(DOCKER_MAX_MS);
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
        `git cannot restore these files: ${CHANGES.join(", ")}. The new ${action} refuses until a person runs \`git --literal-pathspecs restore --source=HEAD --staged --worktree -- ${CHANGES.join(" ")}\` in the checkout.`,
      );
    });

    it("a restore that puts back only some files: the summary names both lists", async () => {
      const { call, tools } = await failing(action, { restoreStuck: [CHANGES[1]!] });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ restoredFiles: [CHANGES[0]], changesLeft: [CHANGES[1]] });
      await finish(call, action);
      expect(tools.finished()!.summary).toContain(
        `The failed merge changed 2 tracked files. The supervisor put 1 of 2 back to HEAD: ${CHANGES[0]}. git cannot restore this file: ${CHANGES[1]}.`,
      );
    });

    it("a read of the paths of the merge that fails: runs no restore, and the summary says that changes can block the next run", async () => {
      const { call, exec, tools } = await failing(action, { fail: { [FF_MERGE_STEP]: UNLINK, [CHANGED]: { exitCode: 128, output: "fatal: bad object\n" } } });
      const res = await call(OP_EXECUTE);
      expect(res.json.restoredFiles).toBeUndefined();
      expect(res.json.changesLeft).toBeUndefined();
      expect(res.json.outputTail).toContain("so no restore of tracked files runs after a failed merge.");
      expect(exec.lines().some((l) => l.startsWith(`${RESTORE} `))).toBe(false);
      await finish(call, action);
      expect(tools.finished()!.summary).toContain(`When the stopped merge left changes to tracked files, the new ${action} refuses until a person cleans them.`);
    });

    it("a read of the changed files that fails after a restore: gives no restoredFiles, changesLeft null, and the summary says that changes can block the next run", async () => {
      const { call, exec, tools } = await failing(action);
      const inner = exec.exec.getMockImplementation()!;
      let restored = false;
      exec.exec.mockImplementation(async (file, args, options) => {
        const line = [file, ...args].join(" ");
        if (line.startsWith(`${RESTORE} `)) restored = true;
        else if (restored && line === STATUS) return { exitCode: 128, output: "fatal: index file corrupt\n" };
        return inner(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(restored).toBe(true);
      expect(res.json.changesLeft).toBeNull();
      expect(res.json.restoredFiles).toBeUndefined();
      await finish(call, action);
      const { summary } = tools.finished()!;
      expect(summary).toContain(`When the stopped merge left changes to tracked files, the new ${action} refuses until a person cleans them.`);
      expect(summary).not.toContain("back to HEAD");
    });

    it("a change of a person while docker compose ps runs, before the merge: stays, as the reads come after the pause", async () => {
      const { call, exec } = await failing(action);
      const inner = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (file, args, options) => {
        if (file === "docker" && args.includes("ps")) exec.state.changed = [...exec.state.changed, CHANGES[0]!];
        return inner(file, args, options);
      });
      const res = await call(OP_EXECUTE);
      expect(res.json).toMatchObject({ restoredFiles: [CHANGES[1]], changesLeft: [] });
      expect(exec.state.changed).toEqual([CHANGES[0]]);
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
      expect(summary).toContain(
        "git could not unlink a file of the checkout. The most likely cause is a process that had the file open: on the virtiofs mount of the Mac host, git cannot unlink such a file.",
      );
      expect(summary).toContain(`Change the file permissions only when \`ls -l\` shows that root owns the file. A new ${action} runs the merge again.`);
    });

    it("a merge that fails with Permission denied on a file that git cannot create has no line about the race", async () => {
      const { call, tools } = await opsSetup(action, { fail: { [FF_MERGE_STEP]: { exitCode: 128, output: "error: unable to create file x: Permission denied\n" } } });
      await call(OP_EXECUTE);
      await finish(call, action);
      expect(tools.finished()!.summary).not.toContain("git could not unlink");
    });

    it("a merge that fails for another reason has no line about the race", async () => {
      const { call, tools } = await opsSetup(action, { fail: { [FF_MERGE_STEP]: { exitCode: 128, output: "fatal: Not possible to fast-forward, aborting.\n" } } });
      await call(OP_EXECUTE);
      await finish(call, action);
      expect(tools.finished()!.summary).not.toContain("git could not unlink");
    });

    it("the prompt tells the agent not to blame the file permissions unless root owns the file", () => {
      expect(opsPrompt(action)).toContain("do not tell the user to fix the file permissions unless root owns the file");
    });
  });
}

it("the worst pause, the timer and then each try of the unpause, stays below the timeout of the api client and the lease of the runner", () => {
  expect(DOCKER_MAX_MS).toBe(DOCKER_TIMEOUT_MS + KILL_GRACE_MS);
  expect(UNPAUSE_MAX_MS).toBe(CLEANUP_TRIES * DOCKER_MAX_MS + (CLEANUP_TRIES - 1) * RETRY_MS);
  // The pauses run at the same time and end before the timer: the timer starts the unpause at PAUSE_TIMER_MS.
  expect(PAUSE_TIMER_MS).toBeGreaterThanOrEqual(DOCKER_MAX_MS);
  // The timer starts at the first pause, after the docker compose ps: the ps is not in the bound, and has its own
  // longer timeout.
  expect(DOCKER_PS_TIMEOUT_MS).toBeGreaterThan(DOCKER_TIMEOUT_MS);
  const worst = PAUSE_TIMER_MS + UNPAUSE_MAX_MS;
  expect(worst).toBe(PAUSE_MAX_MS);
  expect(worst).toBeLessThan(DEFAULT_TIMEOUT_MS);
  expect(worst).toBeLessThan(LEASE_TTL_MS);
});

it("execute tries the remove of an untracked file again after it fails", async () => {
  const exec = fakeExec({ fail: { [FF_MERGE_STEP]: UNLINK }, added: ["new.ts"], failWrites: ["new.ts"] });
  const cwd = await mkdtemp(join(tmpdir(), "ops-"));
  const ops = createOps({ exec: exec.exec, cwd, env: {}, retryMs: 0, log: () => {} });
  fails.rm = CLEANUP_TRIES - 1;
  const res = await ops.execute("pull", null, 0);
  expect(res).toMatchObject({ removedFiles: ["new.ts"], keptFiles: [] });
  expect(fails.rm).toBe(0);
  await expect(readFile(join(cwd, "new.ts"))).rejects.toThrow();
  expect(exec.lines()).toContain(ADDED);
});

it("execute does not restore a tracked file that was changed before the merge step", async () => {
  const exec = fakeExec({ fail: { [FF_MERGE_STEP]: UNLINK }, changed: [CHANGES[0]!], failChanges: CHANGES });
  const ops = createOps({ exec: exec.exec, cwd: await mkdtemp(join(tmpdir(), "ops-")), env: {}, retryMs: 0 });
  const res = await ops.execute("pull", null, 0);
  expect(res).toMatchObject({ restoredFiles: [CHANGES[1]], changesLeft: [] });
  expect(exec.state.changed).toEqual([CHANGES[0]]);
});

// A clone on main of a bare origin, and a second clone whose commits go to origin. base: the files of the first
// commit, and update: the files of the commit of origin after it, by path. The checkout has fetched origin/main.
async function gitOrigin(base: Record<string, string>, update: Record<string, string | null>) {
  const root = await mkdtemp(join(tmpdir(), "ops-race-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false" };
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const other = join(root, "other");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, other], { env, stdio: "ignore" });
  for (const [f, text] of Object.entries({ Makefile: "install:\n\t@echo installed\n", ...base })) await writeFile(join(other, f), text);
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "base");
  git(other, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, checkout], { env });
  for (const [f, text] of Object.entries(update)) {
    if (text === null) git(other, "rm", "-q", f);
    else await writeFile(join(other, f), text);
  }
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "update");
  git(other, "push", "-q", "origin", "main");
  git(checkout, "fetch", "-q", "origin", "main");
  return { env, checkout, git };
}

// A real git repo: the fake merge step changes, deletes and stages files as a merge that stopped part way, then
// fails on "unable to unlink". The restore of the supervisor puts each one back to HEAD.
describe("a pull whose fast-forward stops part way, in a git repo", () => {
  it("restores the changed, the deleted and the staged files of the merge, and keeps a change from before", async () => {
    const { env, checkout, git } = await gitOrigin(
      { "a.ts": "a.ts one\n", "b.ts": "b.ts one\n", "mine.ts": "mine.ts one\n" },
      { "a.ts": "a.ts two\n", "mine.ts": "mine.ts two\n", "b.ts": null, "c.ts": "c.ts new\n" },
    );
    // docker goes to the stub: the stack of the host never pauses.
    const { exec, docker } = stubDocker(async (file, args, options) => {
      if ([file, ...args].join(" ") !== FF_MERGE_STEP) return spawnExec(file, args, options);
      await writeFile(join(checkout, "a.ts"), "a.ts two\n");
      await unlink(join(checkout, "b.ts"));
      await writeFile(join(checkout, "c.ts"), "c.ts new\n");
      git(checkout, "add", "c.ts");
      return UNLINK;
    });
    const ops = createOps({ exec, cwd: checkout, env, retryMs: 0 });
    const head = git(checkout, "rev-parse", "HEAD");
    await writeFile(join(checkout, "mine.ts"), "mine.ts edited\n");
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ failedStep: FF_MERGE_STEP, headMoved: false, changesLeft: [] });
    expect([...res.restoredFiles!].sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("M mine.ts");
    expect(await readFile(join(checkout, "b.ts"), "utf8")).toBe("b.ts one\n");
    expect(docker).toEqual([expect.stringMatching(/^docker compose ps --all /)]);
  });

  it("restores a path with the characters of a pattern as a literal path: a change to a path that the pattern matches stays", async () => {
    const { env, checkout, git } = await gitOrigin({ "a[b].ts": "one\n", "ab.ts": "one\n" }, { "a[b].ts": "two\n" });
    const { exec } = stubDocker(async (file, args, options) => {
      if ([file, ...args].join(" ") !== FF_MERGE_STEP) return spawnExec(file, args, options);
      await writeFile(join(checkout, "a[b].ts"), "two\n");
      return UNLINK;
    });
    const ops = createOps({ exec, cwd: checkout, env, retryMs: 0 });
    await writeFile(join(checkout, "ab.ts"), "mine\n");
    const res = await ops.execute("pull", null, 0);
    expect(res).toMatchObject({ restoredFiles: ["a[b].ts"], changesLeft: [] });
    expect(await readFile(join(checkout, "a[b].ts"), "utf8")).toBe("one\n");
    expect(await readFile(join(checkout, "ab.ts"), "utf8")).toBe("mine\n");
  });
});

// git refuses a merge that would overwrite a local change or an untracked file, and changes no file. A person can
// make such a change after the reads of the supervisor and before the merge.
describe("a pull whose fast-forward git refuses, in a git repo", () => {
  for (const when of ["just before the merge", "while docker compose ps runs"] as const) {
    it(`keeps a change and an untracked file of a person, made ${when}`, async () => {
      const { env, checkout, git } = await gitOrigin({ "a.ts": "one\n" }, { "a.ts": "two\n", "c.ts": "theirs\n" });
      const person = async () => {
        await writeFile(join(checkout, "a.ts"), "mine\n");
        await writeFile(join(checkout, "c.ts"), "mine\n");
      };
      const { exec } = stubDocker(async (file, args, options) => {
        if (when === "just before the merge" && [file, ...args].join(" ") === FF_MERGE_STEP) await person();
        return spawnExec(file, args, options);
      });
      const ops = createOps({
        exec: async (file, args, options) => {
          if (when === "while docker compose ps runs" && file === "docker" && args.includes("ps")) await person();
          return exec(file, args, options);
        },
        cwd: checkout,
        env,
        retryMs: 0,
      });
      const { call, tools } = await opsSetup("pull", {}, { ops });
      const res = (await call(OP_EXECUTE)).json;
      expect(res).toMatchObject({ failedStep: FF_MERGE_STEP, headMoved: false });
      expect(res.outputTail).toContain("would be overwritten by merge");
      expect(res.restoredFiles ?? []).toEqual([]);
      expect(res.removedFiles ?? []).toEqual([]);
      expect(await readFile(join(checkout, "a.ts"), "utf8")).toBe("mine\n");
      expect(await readFile(join(checkout, "c.ts"), "utf8")).toBe("mine\n");
      expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("M a.ts\n?? c.ts");
      await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
      expect(tools.finished()!.summary).not.toMatch(/put .* back to HEAD/);
      expect(tools.finished()!.summary).not.toContain("The supervisor removed");
      expect(res.mergeRefused).toBe(true);
      expect(tools.finished()!.summary).toContain(
        "git refused the merge, so it changed no file. A local change or an untracked file of a person blocks the merge. A person commits, stashes or removes it, then starts a new pull.",
      );
      expect(tools.finished()!.summary).not.toContain("When the stopped merge left changes to tracked files");
    });
  }
});
