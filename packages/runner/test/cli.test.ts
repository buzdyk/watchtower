import { execFile, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DRAIN_MS, drainedError, makeTeamToken, NO_SETTINGS_VERSION_ERROR } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliCheckout } from "../src/cli-checkout.ts";
import { PRUNE_SCRIPT } from "../src/disk.ts";
import { run } from "./fakes.ts";

// A git checkout of the project whose origin is buzdyk/nest-scout on GitHub: the WATCHTOWER_CHECKOUT of a team token.
function projectCheckout(): string {
  const dir = mkdtempSync(join(tmpdir(), "wt-checkout-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/buzdyk/nest-scout.git"]);
  return dir;
}

const exec = promisify(execFile);
const dir = fileURLToPath(new URL("..", import.meta.url));
// The time limit of each child process that runs the cli. tsx transpiles the cli at each start, and a loaded
// host makes that slow. The limit of each test is above it, so that the limit of the child fires first.
const childMs = 45_000;

// The paths of the requests of the last cli call.
let paths: string[] = [];

// Runs the cli against a fake API and returns the bodies of the requests to it. WATCHTOWER_TEAM of the shell is not
// set unless env sets it.
async function cli(args: string[], env: Record<string, string> = {}): Promise<unknown[]> {
  const bodies: unknown[] = [];
  paths = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(data || "null"));
      paths.push(`${req.method} ${req.url}`);
      if (req.url === "/chats") {
        const chat = { id: "c1", team: "WT", startedBy: "user", createdAt: "2026-01-01T00:00:00.000Z", closedAt: null, extractionId: null, askId: null };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ chat, run: run({ watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued" }) }));
        return;
      }
      const watch = { id: "w1", issue: "WT-1", createdAt: "2026-01-01T00:00:00.000Z", doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, fullHandoff: false };
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ watch, run: run({ watchId: "w1", issue: "WT-1", kind: "scoping", status: "queued" }) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await exec("node_modules/.bin/tsx", ["src/cli.ts", ...args], {
      cwd: dir,
      timeout: childMs,
      env: { ...process.env, WATCHTOWER_API_URL: `http://127.0.0.1:${port}`, WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "", ...env },
    });
  } finally {
    server.close();
  }
  return bodies;
}

describe("cli run", () => {
  it("starts a scoping run without --kind", async () => {
    expect(await cli(["run", "WT-1"])).toEqual([{ issue: "WT-1", prompt: "", kind: "scoping", startedBy: "user" }]);
  }, 60_000);

  it("starts the kind of --kind", async () => {
    expect(await cli(["run", "WT-1", "--kind", "dev"])).toEqual([
      { issue: "WT-1", prompt: "", kind: "dev", startedBy: "user" },
    ]);
  }, 60_000);

  it("starts a handoff run with --kind handoff", async () => {
    expect(await cli(["run", "WT-1", "--kind", "handoff"])).toEqual([{ issue: "WT-1", prompt: "", kind: "handoff", startedBy: "user" }]);
  }, 60_000);

  it("starts a merge run with --kind merge", async () => {
    expect(await cli(["run", "WT-1", "--kind", "merge"])).toEqual([{ issue: "WT-1", prompt: "", kind: "merge", startedBy: "user" }]);
  }, 60_000);

  it("starts an answer run with --kind answer", async () => {
    expect(await cli(["run", "WT-1", "--kind", "answer"])).toEqual([{ issue: "WT-1", prompt: "", kind: "answer", startedBy: "user" }]);
  }, 60_000);

  // A chat is its own entity (ADR 0038).
  it("starts a chat without an issue at POST /chats, with or without --kind chat", async () => {
    const chat = { prompt: "Write an ADR", startedBy: "user" };
    expect(await cli(["run", "--prompt", "Write an ADR"])).toEqual([chat]);
    expect(paths).toEqual(["POST /chats"]);
    expect(await cli(["run", "--kind", "chat", "--prompt", "Write an ADR"])).toEqual([chat]);
    expect(paths).toEqual(["POST /chats"]);
  }, 120_000);

  // ADR 0033: a chat goes to the team of the runner of the devcontainer. A run on an issue takes the team of the row of
  // the issue. With no row, the api takes the team of the request: the team of the runner.
  it("starts a chat in the team of WATCHTOWER_TEAM, and sends that team with a run on an issue", async () => {
    expect(await cli(["run", "--prompt", "Write an ADR"], { WATCHTOWER_TEAM: "NS" })).toEqual([
      { prompt: "Write an ADR", startedBy: "user", team: "NS" },
    ]);
    expect(await cli(["run", "DEV-1"], { WATCHTOWER_TEAM: "NS" })).toEqual([{ issue: "DEV-1", prompt: "", kind: "scoping", startedBy: "user" }]);
    expect(paths).toEqual(["POST /watches?team=NS"]);
    // With no WATCHTOWER_TEAM, no team.
    await cli(["run", "DEV-1"]);
    expect(paths).toEqual(["POST /watches"]);
  }, 120_000);

  it("starts no chat with a WATCHTOWER_TEAM that is not a team key", async () => {
    await expect(cli(["run", "--prompt", "Write an ADR"], { WATCHTOWER_TEAM: "wt" })).rejects.toMatchObject({
      code: 1,
      killed: false,
      stderr: 'WATCHTOWER_TEAM must be the key of a Linear team, such as WT, not "wt".\n',
    });
  }, 60_000);

  // No alias for the old kind implementation (WT-117).
  it("starts no run with the old kind implementation, and prints the usage with dev", async () => {
    await expect(cli(["run", "WT-1", "--kind", "implementation"])).rejects.toMatchObject({
      code: 1,
      killed: false,
      stderr: expect.stringMatching(/^Usage:\n[\s\S]*--kind scoping\|dev\|handoff\|merge\|answer\|chat/),
    });
  }, 60_000);

  it("starts no chat with an issue", async () => {
    // The exit of the cli, not the kill at childMs: a killed child has no code, and killed is true.
    await expect(cli(["run", "WT-1", "--kind", "chat"])).rejects.toMatchObject({
      code: 1,
      killed: false,
      stderr: expect.stringMatching(/^Usage:\n/),
    });
  }, 60_000);
});

// Runs cli serve with the env and returns the error of the exit. A closed port and a timeout: without
// the guard, no runner reaches an api or stays up.
function serve(env: Record<string, string>, args: string[] = []): Promise<unknown> {
  return exec("node_modules/.bin/tsx", ["src/cli.ts", "serve", ...args], {
    cwd: dir,
    timeout: childMs,
    env: { ...process.env, WATCHTOWER_API_URL: "http://127.0.0.1:1", WATCHTOWER_TEAM: "WT", WATCHTOWER_TOKEN: "", ...env },
  }).catch((e: { code?: number; stderr?: string }) => e);
}

const guard = "serve: WATCHTOWER_RUN is set: a run of the runner never starts a runner.\n";

describe("cli serve", () => {
  it("fails in a run of the runner with a token", async () => {
    expect(await serve({ WATCHTOWER_RUN: "1", LINEAR_TOKEN: "x" })).toMatchObject({ code: 1, stderr: guard });
  }, 60_000);

  it("fails in a run of the runner without a token, before the token check", async () => {
    expect(await serve({ WATCHTOWER_RUN: "1", LINEAR_TOKEN: "" })).toMatchObject({ code: 1, stderr: guard });
  }, 60_000);

  it("reads an empty WATCHTOWER_RUN as unset", async () => {
    expect(await serve({ WATCHTOWER_RUN: "", LINEAR_TOKEN: "" })).toMatchObject({
      code: 1,
      stderr: "serve needs LINEAR_TOKEN. Set it to a Linear API key.\n",
    });
  }, 60_000);

  // ADR 0033: a runner with no team, or a bad one, takes no lease. The api is a fake that counts the requests.
  it.each([
    ["", "WATCHTOWER_TEAM is not set, and WATCHTOWER_TOKEN is not a team token. Set WATCHTOWER_TEAM to the key of the Linear team of the runner, for example WT.\n"],
    ["wt", 'WATCHTOWER_TEAM must be the key of a Linear team, such as WT, not "wt".\n'],
    ["W-T", 'WATCHTOWER_TEAM must be the key of a Linear team, such as WT, not "W-T".\n'],
  ])("fails with WATCHTOWER_TEAM %j, says why and sends no request to the api", async (team, stderr) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(await serve({ WATCHTOWER_RUN: "", LINEAR_TOKEN: "x", WATCHTOWER_TEAM: team, WATCHTOWER_API_URL: `http://127.0.0.1:${port}` })).toMatchObject({
        code: 1,
        stderr,
      });
    } finally {
      server.close();
    }
    expect(requests).toBe(0);
  }, 60_000);

  // ADR 0036: a failed read of the settings of the team stops the start, before the lease.
  it("fails when the read of the settings of the team fails, says why and does not ask for the lease", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(req.url === "/teams/WT/settings" ? 500 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/teams/WT/settings" ? { error: "db down" } : {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const failed = await serve({ WATCHTOWER_RUN: "", LINEAR_TOKEN: "x", WATCHTOWER_API_URL: `http://127.0.0.1:${port}` });
      expect(failed).toMatchObject({ code: 1 });
      expect((failed as { stderr: string }).stderr).toContain("settings: the read of the settings of WT failed: db down");
    } finally {
      server.close();
    }
    expect(requests).toContain("GET /teams/WT/settings");
    expect(requests.filter((r) => r.includes("/runner/lease"))).toEqual([]);
  }, 60_000);

  // With a team token, the start checks GET /token before the settings and the lease.
  it("fails on a 401 of GET /token with a team token, says why in one line and asks for no settings and no lease", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(req.url === "/token" ? 401 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/token" ? { error: "unauthorized" } : {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(
        await serve({
          WATCHTOWER_RUN: "",
          LINEAR_TOKEN: "x",
          WATCHTOWER_TEAM: "",
          WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }),
          WATCHTOWER_API_URL: `http://127.0.0.1:${port}`,
        }),
      ).toMatchObject({ code: 1, stderr: "the api refuses WATCHTOWER_TOKEN.\n" });
    } finally {
      server.close();
    }
    expect(requests).toEqual(["GET /token"]);
  }, 60_000);

  it("fails with a WATCHTOWER_TEAM that is not the team of the team token, names both teams and sends no request", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(
        await serve({
          WATCHTOWER_RUN: "",
          LINEAR_TOKEN: "x",
          WATCHTOWER_TEAM: "WT",
          WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }),
          WATCHTOWER_API_URL: `http://127.0.0.1:${port}`,
        }),
      ).toMatchObject({ code: 1, stderr: "WATCHTOWER_TEAM is WT, but WATCHTOWER_TOKEN is a team token of team NS.\n" });
    } finally {
      server.close();
    }
    expect(requests).toBe(0);
  }, 60_000);

  // With a team token and no WATCHTOWER_REPO, the start clones the repo of the token. A failed clone stops the start
  // before the lease. The stub gh exits 1.
  it("fails when the clone of the repo of the team token fails, says why in one line and does not ask for the lease", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      const [status, body] =
        req.url === "/token"
          ? [200, { team: "NS" }]
          : req.url === "/teams/NS/settings"
            ? [404, { error: NO_SETTINGS_VERSION_ERROR }]
            : [200, {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const home = mkdtempSync(join(tmpdir(), "wt-home-"));
    const checkout = projectCheckout();
    const bin = mkdtempSync(join(tmpdir(), "wt-gh-"));
    writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "gh: no access to the repo" >&2\nexit 1\n', { mode: 0o755 });
    try {
      const failed = await serve({
        WATCHTOWER_RUN: "",
        LINEAR_TOKEN: "x",
        WATCHTOWER_TEAM: "",
        WATCHTOWER_REPO: "",
        WATCHTOWER_HOME: home,
        WATCHTOWER_CHECKOUT: checkout,
        WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }),
        WATCHTOWER_API_URL: `http://127.0.0.1:${port}`,
        PATH: `${bin}:${process.env.PATH}`,
      });
      expect(failed).toMatchObject({ code: 1 });
      const stderr = (failed as { stderr: string }).stderr;
      expect(stderr).toContain(`clone: gh repo clone buzdyk/nest-scout ${home}/repos/nest-scout failed: gh: no access to the repo\n`);
      expect(stderr.trimEnd().split("\n").at(-1)).toMatch(/^clone: gh repo clone /);
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
    expect(requests).toContain("GET /token");
    expect(requests.filter((r) => r.includes("/runner/lease"))).toEqual([]);
  }, 60_000);

  it("fails in one line with a team token, no WATCHTOWER_REPO, no WATCHTOWER_HOME and an empty HOME", async () => {
    const server = createServer((req, res) => {
      const [status, body] =
        req.url === "/token"
          ? [200, { team: "NS" }]
          : req.url === "/teams/NS/settings"
            ? [404, { error: NO_SETTINGS_VERSION_ERROR }]
            : [200, {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const checkout = projectCheckout();
    try {
      const failed = await serve({
        WATCHTOWER_RUN: "",
        LINEAR_TOKEN: "x",
        WATCHTOWER_TEAM: "",
        WATCHTOWER_REPO: "",
        WATCHTOWER_HOME: "",
        HOME: "",
        WATCHTOWER_CHECKOUT: checkout,
        WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }),
        WATCHTOWER_API_URL: `http://127.0.0.1:${port}`,
      });
      expect(failed).toMatchObject({ code: 1 });
      expect((failed as { stderr: string }).stderr).toMatch(/\nWATCHTOWER_HOME is not set and HOME is not an absolute path\.\n$/);
    } finally {
      server.close();
      rmSync(checkout, { recursive: true, force: true });
    }
  }, 60_000);

  it("fails on --max-runs 0", async () => {
    expect(await serve({ WATCHTOWER_RUN: "", LINEAR_TOKEN: "x" }, ["--max-runs", "0"])).toMatchObject({
      code: 1,
      stderr: "--max-runs must be a whole number of 1 or more.\n",
    });
  }, 60_000);
});

// A process that serves with serveThenExit. Its serve starts a GET /wakeups/pending that the fake api does not
// answer, as a poll call that hangs, and returns at the signal. Its release posts to the api. cli serve calls
// serveThenExit (src/cli.ts), and no test runs that call: cli serve needs LINEAR_TOKEN, and a run of the runner
// does not start it.
const hungServe = `
import { serveThenExit } from "./src/runner.ts";
const api = process.env.FAKE_API;
const shutdown = new AbortController();
process.once("SIGTERM", () => shutdown.abort());
const serve = async (signal) => {
  void fetch(api + "/wakeups/pending").catch(() => {});
  await new Promise((resolve) => signal.addEventListener("abort", resolve));
  return "stopped";
};
const release = async () => void (await fetch(api + "/runner/release", { method: "POST" }));
void serveThenExit({ serve, stop: async () => {}, release }, shutdown.signal);
`;

describe("serveThenExit at the stop", () => {
  // make runner sends SIGKILL STOP_TIMEOUT (10 s) after its SIGTERM.
  const stopTimeoutMs = 10_000;

  it("exits 0 after the release while a poll call does not answer", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      // The api does not answer the poll call.
      if (req.url === "/runner/release") res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const child = spawn(join(dir, "node_modules/.bin/tsx"), ["-e", hungServe], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, FAKE_API: `http://127.0.0.1:${port}` },
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    try {
      await vi.waitFor(() => expect(requests, stderr).toContain("GET /wakeups/pending"), { timeout: childMs, interval: 50 });
      child.kill("SIGTERM");
      const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("no exit"), stopTimeoutMs))]);
      expect(code, stderr).toBe(0);
      expect(requests).toContain("POST /runner/release");
    } finally {
      child.kill("SIGKILL");
      server.closeAllConnections();
      server.close();
    }
  }, 60_000);
});

// A process that supervises with superviseThenExit. Its serve resolves at once, as after the end of a run that changed
// the supervisor, and gives "restart" when RESTARTING=1. A timer holds the event loop, as a poll call in flight. The
// tests of superviseFromEnv pin the read of SUPERVISOR_LOOP and the call of superviseThenExit with fakes, and this test
// pins the exit code of a real process.
const endedServe = `
import { superviseThenExit } from "./src/supervisor.ts";
setInterval(() => {}, 1000);
void superviseThenExit({ serve: async () => (process.env.RESTARTING === "1" ? "restart" : "stopped") }, new AbortController().signal);
`;

describe("superviseThenExit in a process", () => {
  for (const [restarting, code] of [
    ["1", 75],
    ["0", 0],
  ] as const) {
    it(`exits with ${code} when serve gives ${restarting === "1" ? "restart" : "stopped"}, also while a timer holds the event loop`, async () => {
      const child = spawn(join(dir, "node_modules/.bin/tsx"), ["-e", endedServe], {
        cwd: dir,
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, RESTARTING: restarting },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      try {
        const exited = await Promise.race([
          new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c))),
          new Promise<string>((resolve) => setTimeout(() => resolve("no exit"), childMs)),
        ]);
        expect(exited, stderr).toBe(code);
      } finally {
        child.kill("SIGKILL");
      }
    }, 60_000);
  }
});

// A process with the supervisor of NS on a stub api and a stub query that serves with superviseThenExit. The stub
// api gives one runner run to the claim. The turn of the agent ends with no op_finish, so the run ends failed. Each
// call of the stub api goes to stderr, as "call <path>". cli supervise calls superviseThenExit through superviseFromEnv (src/cli.ts), and no
// test runs that call: a run of the runner does not start a supervisor.
const projectSupervise = `
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { createOps } from "./src/ops.ts";
import { createSupervisor, superviseThenExit } from "./src/supervisor.ts";
const at = new Date().toISOString();
const run = {
  id: "ops1", watchId: "wops", issue: null, kind: "ops", status: "running", opsAction: "runner", prompt: "", error: null,
  summary: null, sdkSessionId: null, claimedAt: at, lastHeartbeatAt: at, createdAt: at, startedAt: at, endedAt: null,
};
let claims = 0;
const answers = {
  health: () => ({ ok: true, contract: CONTRACT_VERSION }),
  "runs.claim": () => (claims++ === 0 ? run : null),
  "runs.listReadable": () => ({ runs: [], unreadable: [] }),
  "wakeups.pending": () => [],
  "runs.update": () => run,
};
const stub = (path) =>
  new Proxy(async () => {}, {
    get: (_t, key) => stub(path ? path + "." + String(key) : String(key)),
    apply: async () => {
      console.error("call " + path);
      return answers[path]?.() ?? null;
    },
  });
const query = () => (async function* () {
  yield { type: "result", subtype: "success", is_error: false, result: "" };
})();
const supervisor = createSupervisor({
  client: stub(""), query, team: "NS", cwd: process.cwd(), pollMs: 50, log: (line) => console.error(line),
  ops: createOps({ exec: async () => ({ exitCode: 127, output: "" }), cwd: process.cwd() }),
});
void superviseThenExit(supervisor, new AbortController().signal);
`;

describe("superviseThenExit in a process of a project supervisor", () => {
  it("exits 75 after the end of a runner run", async () => {
    const child = spawn(join(dir, "node_modules/.bin/tsx"), ["-e", projectSupervise], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    try {
      const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("no exit"), childMs))]);
      expect(code, stderr).toBe(75);
      // The supervisor posts the end of the run before it exits.
      expect(stderr).toContain("call runs.update");
      expect(stderr).toContain("supervisor: the runner action ended. The supervisor stops and exits with 75");
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});

// The process groups of the started supervisors. afterEach and the exit of the worker kill each one that
// is still up. A SIGKILL of the worker can still leave a group.
const groups = new Set<number>();
const killGroup = (pid: number) => {
  groups.delete(pid);
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
};
afterEach(() => groups.forEach(killGroup));
process.on("exit", () => groups.forEach(killGroup));

// The cwd of a process, or undefined when the process has exited: /proc/<pid> is then gone.
function procCwd(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

// The stderr data handler of supervise. It adds each chunk to the stderr. At the first chunk after which the stderr has
// the start line, it reads the cwd of the process once and calls start. A later chunk only adds to the stderr: a second
// read of the cwd can find no /proc/<pid>, and a second kill or resolve does nothing useful.
function watchStartLine(
  out: EventEmitter,
  pid: number,
  readCwd: (pid: number) => string | undefined,
  start: (stderr: string, cwd: string | undefined) => void,
): () => string {
  let stderr = "";
  let started = false;
  out.on("data", (chunk) => {
    stderr += chunk;
    if (started || !stderr.includes("supervisor: team ")) return;
    started = true;
    start(stderr, readCwd(pid));
  });
  return () => stderr;
}

// Runs cli supervise with the env against a closed port, until it exits or writes its start line, and
// returns its exit code (null when it started), its stderr and its cwd (undefined when it exited before the read). A
// started supervisor is killed with its process group, so that no supervisor stays up. The cwd is outside the
// checkout: the Makefile counts a "cli.ts supervise" process with the cwd RUNNER_CWD as the supervisor of the checkout.
// The team is WT unless the env of the test sets WATCHTOWER_TEAM. An undefined value removes the name from the env.
function supervise(env: Record<string, string | undefined>): Promise<{ code: number | null; stderr: string; cwd?: string }> {
  const child = spawn(
    join(dir, "node_modules/.bin/tsx"),
    ["--tsconfig", join(dir, "tsconfig.json"), join(dir, "src/cli.ts"), "supervise"],
    {
      cwd: tmpdir(),
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, WATCHTOWER_API_URL: "http://127.0.0.1:1", WATCHTOWER_TEAM: "WT", WATCHTOWER_TOKEN: "", ...env },
    },
  );
  const pid = child.pid!;
  groups.add(pid);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroup(pid);
      reject(new Error(`cli supervise neither exited nor started in ${childMs / 1000} s: ${stderr()}`));
    }, childMs);
    const stderr = watchStartLine(child.stderr, pid, procCwd, (text, cwd) => {
      clearTimeout(timer);
      killGroup(pid);
      resolve({ code: null, stderr: text, cwd });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killGroup(pid);
      resolve({ code, stderr: stderr() });
    });
  });
}

describe("cliCheckout", () => {
  it("is the checkout of the cli, whose make prune calls the prune script of the runner package", () => {
    expect(readFileSync(join(cliCheckout(), "Makefile"), "utf8")).toMatch(/^prune:\n\t.* packages\/runner\/bin\/prune$/m);
    expect(join(cliCheckout(), "packages/runner/bin/prune")).toBe(PRUNE_SCRIPT);
  });

  // A cli of the runner package keeps .data/ in the /workspace of the devcontainer.
  it("is WATCHTOWER_WORKSPACE when the env has it", () => {
    expect(cliCheckout({ WATCHTOWER_WORKSPACE: "/workspace" })).toBe("/workspace");
    expect(cliCheckout({ WATCHTOWER_WORKSPACE: "/workspace/" })).toBe("/workspace");
    expect(cliCheckout({ WATCHTOWER_WORKSPACE: "" })).toBe(cliCheckout({}));
  });
});

describe("procCwd", () => {
  it("is the cwd of a process, and undefined after the process exits", async () => {
    const child = spawn("sleep", ["30"], { cwd: tmpdir(), stdio: "ignore" });
    const pid = child.pid!;
    expect(procCwd(pid)).toBe(tmpdir());
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.kill();
    await closed;
    expect(procCwd(pid)).toBeUndefined();
  });
});

describe("watchStartLine", () => {
  it("watchStartLine reads the cwd once when the start line comes in two chunks", () => {
    const out = new EventEmitter();
    const readCwd = vi.fn((_pid: number) => "/tmp");
    const start = vi.fn();
    const stderr = watchStartLine(out, 42, readCwd, start);
    out.emit("data", "supervisor: team WT\n");
    out.emit("data", "supervisor: team WT again\n");
    expect(readCwd).toHaveBeenCalledTimes(1);
    expect(readCwd).toHaveBeenCalledWith(42);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith("supervisor: team WT\n", "/tmp");
    expect(stderr()).toBe("supervisor: team WT\nsupervisor: team WT again\n");
  });
});

describe("cli supervise", () => {
  it("fails in a run of the runner", async () => {
    expect(await supervise({ WATCHTOWER_RUN: "1" })).toEqual({
      code: 1,
      stderr: "supervise: WATCHTOWER_RUN is set: a run of the runner never starts a supervisor.\n",
    });
  }, 60_000);

  it("reads an empty WATCHTOWER_RUN as unset", async () => {
    const { code, stderr, cwd } = await supervise({ WATCHTOWER_RUN: "" });
    expect(code).toBeNull();
    expect(cwd).toBe(tmpdir());
    expect(stderr).toContain("supervisor: team WT, pid ");
    expect(stderr).not.toContain("WATCHTOWER_RUN is set");
  }, 60_000);

  // The checkout has no DIGEST: the supervisor gets packageDigest null, and installs no runner package.
  it("says runner package none in the start line in a checkout with no DIGEST", async () => {
    const { code, stderr } = await supervise({ WATCHTOWER_RUN: "" });
    expect(code).toBeNull();
    expect(stderr).toMatch(/, runner package none\n/);
  }, 60_000);

  // A supervisor of another team (ADR 0033).
  it("has the team of WATCHTOWER_TEAM in the start line", async () => {
    const { code, stderr } = await supervise({ WATCHTOWER_RUN: "", WATCHTOWER_TEAM: "NS" });
    expect(code).toBeNull();
    expect(stderr).toContain("supervisor: team NS, pid ");
  }, 60_000);

  it("exits 1 with the reason for a WATCHTOWER_TEAM that is not the key of a team", async () => {
    for (const team of ["ns", "1N", "N-1"]) {
      expect(await supervise({ WATCHTOWER_RUN: "", WATCHTOWER_TEAM: team })).toEqual({
        code: 1,
        stderr: `supervise: WATCHTOWER_TEAM must be the key of a Linear team, such as WT, not ${JSON.stringify(team)}.\n`,
      });
    }
  }, 120_000);

  // The supervisor reads the team of a team token, as serve does.
  it("has the team of the team token in the start line when WATCHTOWER_TEAM is not set", async () => {
    const { code, stderr } = await supervise({ WATCHTOWER_RUN: "", WATCHTOWER_TEAM: "", WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }) });
    expect(code).toBeNull();
    expect(stderr).toContain("supervisor: team NS, pid ");
  }, 60_000);

  it("exits 1 and names both teams when WATCHTOWER_TEAM is not the team of the team token", async () => {
    expect(await supervise({ WATCHTOWER_RUN: "", WATCHTOWER_TEAM: "WT", WATCHTOWER_TOKEN: makeTeamToken({ team: "NS" }) })).toEqual({
      code: 1,
      stderr: "supervise: WATCHTOWER_TEAM is WT, but WATCHTOWER_TOKEN is a team token of team NS.\n",
    });
  }, 60_000);

  // As serve, the supervisor has no default team (teamFromEnv). An empty value is not set.
  it("exits 1 with the reason when WATCHTOWER_TEAM is not set or empty", async () => {
    for (const team of [undefined, ""]) {
      expect(await supervise({ WATCHTOWER_RUN: "", WATCHTOWER_TEAM: team })).toEqual({
        code: 1,
        stderr: "supervise: WATCHTOWER_TEAM is not set, and WATCHTOWER_TOKEN is not a team token. Set WATCHTOWER_TEAM to the key of the Linear team of the runner, for example WT.\n",
      });
    }
  }, 120_000);
});

// The handover of the Makefile runs cli wait-ops-idle before it stops a supervisor outside the loop.
describe("cli wait-ops-idle", () => {
  it("waits while an ops run is running and through an api error, then exits 0", async () => {
    const answers = [
      { status: 200, body: JSON.stringify([run({ id: "ops1", kind: "ops", status: "running" })]) },
      { status: 500, body: JSON.stringify({ error: "boom" }) },
      { status: 200, body: JSON.stringify([run({ id: "dev1", kind: "dev", status: "running" })]) },
    ];
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      const answer = answers[Math.min(requests.length, answers.length) - 1]!;
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const { stderr } = await exec("node_modules/.bin/tsx", ["src/cli.ts", "wait-ops-idle", "--poll-ms", "100"], {
        cwd: dir,
        timeout: childMs,
        env: { ...process.env, WATCHTOWER_API_URL: `http://127.0.0.1:${port}`, WATCHTOWER_TOKEN: "" },
      });
      expect(requests).toEqual(Array(3).fill("GET /runs?status=running"));
      expect(stderr).toContain("wait-ops-idle: the ops run ops1 is running.");
      expect(stderr).toContain("wait-ops-idle: no list of the running runs");
      expect(stderr).toContain("wait-ops-idle: no ops run is running.");
    } finally {
      server.close();
    }
  }, 60_000);

  it("waits while the api does not answer", async () => {
    // A port with no listener first: the api is down. Then the api answers with no running run.
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const child = spawn(join(dir, "node_modules/.bin/tsx"), ["src/cli.ts", "wait-ops-idle", "--poll-ms", "100"], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, WATCHTOWER_API_URL: `http://127.0.0.1:${port}`, WATCHTOWER_TOKEN: "" },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    try {
      await vi.waitFor(() => expect(stderr).toContain("wait-ops-idle: no list of the running runs"), { timeout: childMs, interval: 50 });
      expect(child.exitCode).toBeNull();
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      expect(await exited, stderr).toBe(0);
    } finally {
      child.kill("SIGKILL");
      server.close();
    }
  }, 60_000);
});

// make runner and make up run cli drain before they stop the runner (WT-818).
describe("cli drain", () => {
  const RUNNER = "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11";
  // A fake api of one team: a lease, the drain record, and the running runs. Each GET /runs takes the next entry of
  // lists, and the last entry stays. deleteMs delays the answer to DELETE /runner/drain. As the route, DELETE with since
  // removes only the record with that since, and DELETE with no since removes each record. The answer is 200 with the
  // record that went, or 204 when none went. bodies holds the body of
  // each PUT.
  async function drainApi(lists: unknown[][], { deleteMs = 0 } = {}) {
    const requests: string[] = [];
    const bodies: unknown[] = [];
    let drain: { since: string } | null = null;
    // The since of each record that a PUT wrote.
    const sinces: string[] = [];
    const server = createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        const json = (body: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        const path = req.url!.split("?")[0];
        if (req.method === "GET" && path === "/runner") {
          const lease = { runner: RUNNER, pid: 4242, expiresAt: new Date(Date.now() + 60_000).toISOString() };
          return json({ team: "NS", report: null, lease, drain, heartbeatAt: null });
        }
        if (req.method === "PUT" && path === "/runner/drain") {
          bodies.push(JSON.parse(data));
          const since = new Date();
          drain = { ...JSON.parse(data), since: since.toISOString(), until: new Date(since.getTime() + DRAIN_MS).toISOString() };
          sinces.push(since.toISOString());
          return json(drain);
        }
        if (req.method === "DELETE" && path === "/runner/drain") {
          const since = new URL(req.url!, "http://x").searchParams.get("since");
          setTimeout(() => {
            const gone = drain && (since === null || drain.since === since) ? drain : null;
            if (gone) drain = null;
            if (gone) return json(gone);
            res.writeHead(204);
            res.end();
          }, deleteMs);
          return;
        }
        if (path === "/runs") return json(lists.length > 1 ? lists.shift() : lists[0]);
        // A run that left the list: the agent stopped it at a safe point with drain_stop (WT-847).
        if (req.method === "GET" && path?.startsWith("/runs/")) {
          const id = path.slice("/runs/".length);
          return json(run({ id, issue: "NS-1", kind: "dev", status: "interrupted", error: drainedError("Step 3 of the handoff, the review.") }));
        }
        res.writeHead(404);
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    // The request line of the removal of the last record that a PUT wrote: with its since.
    const removal = (team: string) => `DELETE /runner/drain?${new URLSearchParams({ team, since: sinces.at(-1)! })}`;
    return { server, requests, bodies, url: `http://127.0.0.1:${port}`, drain: () => drain, removal };
  }

  it("drains the runner of the team until no run is running, removes the record and exits 0", async () => {
    const running = run({ id: "r1", issue: "NS-1", kind: "dev", status: "running" });
    const api = await drainApi([[running], [running], []]);
    try {
      const { stdout } = await exec("node_modules/.bin/tsx", ["src/cli.ts", "drain", "--poll-ms", "100"], {
        cwd: dir,
        timeout: childMs,
        env: { ...process.env, WATCHTOWER_API_URL: api.url, WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "NS" },
      });
      expect(api.requests).toEqual([
        "GET /runner?team=NS",
        "GET /runs?status=running&team=NS",
        "PUT /runner/drain?team=NS",
        "GET /runner?team=NS",
        "GET /runs?status=running&team=NS",
        "GET /runner?team=NS",
        "GET /runs?status=running&team=NS",
        "GET /runs/r1",
        api.removal("NS"),
      ]);
      expect(stdout).toContain(`drain: The runner ${RUNNER} claims no run and resumes no run until`);
      expect(stdout).toContain("drain:   r1 NS-1 dev");
      expect(stdout).toContain("drain: Stopped at a safe point: r1 NS-1 dev. Note: Step 3 of the handoff, the review.\ndrain: The drain ended: no run is running.");
    } finally {
      api.server.close();
    }
  }, 60_000);

  it("exits 0 with no record when the api does not answer", async () => {
    const api = await drainApi([[]]);
    await new Promise<void>((resolve) => api.server.close(() => resolve()));
    const { stdout } = await exec("node_modules/.bin/tsx", ["src/cli.ts", "drain"], {
      cwd: dir,
      timeout: childMs,
      env: { ...process.env, WATCHTOWER_API_URL: api.url, WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "WT" },
    });
    expect(stdout).toMatch(/^drain: No drain: the read of the lease failed \(.*\)\. The restart runs at once\.\n$/);
  }, 60_000);

  it("removes the record on Ctrl-C and exits 130", async () => {
    const api = await drainApi([[run({ id: "r1", status: "running" })]]);
    const child = spawn(join(dir, "node_modules/.bin/tsx"), ["src/cli.ts", "drain", "--poll-ms", "100"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WATCHTOWER_API_URL: api.url, WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "WT" },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    try {
      await vi.waitFor(() => expect(api.drain()).not.toBeNull(), { timeout: childMs, interval: 50 });
      child.kill("SIGINT");
      expect(await exited, stdout).toBe(130);
      expect(api.drain()).toBeNull();
      expect(api.requests.at(-1)).toBe(api.removal("WT"));
      expect(stdout).toContain("drain: The drain stopped before its end. The drain record is removed.\ndrain: no restart.\n");
    } finally {
      child.kill("SIGKILL");
      api.server.close();
    }
  }, 60_000);

  // Runs cli drain against the api, and waits until the drain record is up. tsx: through the tsx binary, as make does,
  // which relays SIGINT and SIGTERM to the cli. Else node with the tsx loader, so that a signal goes to the cli
  // process itself and the test sees its exit code: tsx does not relay SIGHUP, and the terminal sends SIGHUP to each
  // process of the job.
  async function startDrain(api: Awaited<ReturnType<typeof drainApi>>, { tsx = true } = {}) {
    const [command, args] = tsx
      ? [join(dir, "node_modules/.bin/tsx"), ["src/cli.ts", "drain", "--poll-ms", "100"]]
      : [process.execPath, ["--import", "tsx", "src/cli.ts", "drain", "--poll-ms", "100"]];
    const child = spawn(command, args, {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WATCHTOWER_API_URL: api.url, WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "WT" },
    });
    const out = { stdout: "" };
    child.stdout.on("data", (chunk) => (out.stdout += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await vi.waitFor(() => expect(api.drain()).not.toBeNull(), { timeout: childMs, interval: 50 });
    return { child, out, exited };
  }

  it("removes the record on SIGTERM and exits 143", async () => {
    const api = await drainApi([[run({ id: "r1", status: "running" })]]);
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const started = await startDrain(api);
      child = started.child;
      child.kill("SIGTERM");
      expect(await started.exited, started.out.stdout).toBe(143);
      expect(api.bodies).toEqual([{ opsRunId: null, runner: RUNNER }]);
      expect(api.drain()).toBeNull();
      expect(api.requests.at(-1)).toBe(api.removal("WT"));
      expect(started.out.stdout).toContain("drain: The drain stopped before its end. The drain record is removed.\ndrain: no restart.\n");
    } finally {
      child?.kill("SIGKILL");
      api.server.close();
    }
  }, 60_000);

  it("removes the record on SIGHUP and exits 129", async () => {
    const api = await drainApi([[run({ id: "r1", status: "running" })]]);
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const started = await startDrain(api, { tsx: false });
      child = started.child;
      child.kill("SIGHUP");
      expect(await started.exited, started.out.stdout).toBe(129);
      expect(api.drain()).toBeNull();
      expect(api.requests.at(-1)).toBe(api.removal("WT"));
      expect(started.out.stdout).toContain("drain: The drain stopped before its end. The drain record is removed.\ndrain: no restart.\n");
    } finally {
      child?.kill("SIGKILL");
      api.server.close();
    }
  }, 60_000);

  // A Ctrl-C in a terminal goes to tsx and to the cli, and tsx relays it: the cli can get two SIGINTs.
  it("goes on with the removal after a second SIGINT, and exits 130", async () => {
    const api = await drainApi([[run({ id: "r1", status: "running" })]], { deleteMs: 300 });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const started = await startDrain(api, { tsx: false });
      child = started.child;
      child.kill("SIGINT");
      await vi.waitFor(() => expect(api.requests).toContain(api.removal("WT")), { timeout: childMs, interval: 10 });
      child.kill("SIGINT");
      expect(await started.exited, started.out.stdout).toBe(130);
      expect(api.drain()).toBeNull();
      expect(started.out.stdout).toContain("drain: The drain stopped before its end. The drain record is removed.\ndrain: no restart.\n");
    } finally {
      child?.kill("SIGKILL");
      api.server.close();
    }
  }, 60_000);

  // A signal while the drain removes the record after the idle end: make must not restart, as after an abort.
  it("exits 143 with no restart when SIGTERM comes during the removal after the idle end", async () => {
    const running = run({ id: "r1", status: "running" });
    const api = await drainApi([[running], [running], []], { deleteMs: 300 });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const started = await startDrain(api);
      child = started.child;
      await vi.waitFor(() => expect(api.requests.some((r) => r.startsWith("DELETE "))).toBe(true), { timeout: childMs, interval: 10 });
      child.kill("SIGTERM");
      expect(await started.exited, started.out.stdout).toBe(143);
      expect(api.requests.at(-1)).toBe(api.removal("WT"));
      expect(started.out.stdout).toContain("drain: The drain ended: no run is running.\ndrain: no restart.\n");
    } finally {
      child?.kill("SIGKILL");
      api.server.close();
    }
  }, 60_000);

  it("exits 1 with no team", async () => {
    await expect(
      exec("node_modules/.bin/tsx", ["src/cli.ts", "drain"], {
        cwd: dir,
        timeout: childMs,
        env: { ...process.env, WATCHTOWER_API_URL: "http://127.0.0.1:1", WATCHTOWER_TOKEN: "", WATCHTOWER_TEAM: "" },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: "drain: WATCHTOWER_TEAM is not set, and WATCHTOWER_TOKEN is not a team token. Set WATCHTOWER_TEAM to the key of the Linear team of the runner, for example WT.\n",
    });
  }, 60_000);
});
