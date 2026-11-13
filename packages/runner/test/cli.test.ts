import { execFile, spawn } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliCheckout } from "../src/cli-checkout.ts";
import { run } from "./fakes.ts";

const exec = promisify(execFile);
const dir = fileURLToPath(new URL("..", import.meta.url));
// The time limit of each child process that runs the cli. tsx transpiles the cli at each start, and a loaded
// host makes that slow. The limit of each test is above it, so that the limit of the child fires first.
const childMs = 45_000;

// Runs the cli against a fake API and returns the bodies of the requests to it.
async function cli(args: string[]): Promise<unknown[]> {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(data || "null"));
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
      env: { ...process.env, WATCHTOWER_API_URL: `http://127.0.0.1:${port}`, WATCHTOWER_TOKEN: "" },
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
    expect(await cli(["run", "WT-1", "--kind", "implementation"])).toEqual([
      { issue: "WT-1", prompt: "", kind: "implementation", startedBy: "user" },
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

  it("starts a chat without an issue, with or without --kind chat", async () => {
    const chat = { issue: null, prompt: "Write an ADR", kind: "chat", startedBy: "user" };
    expect(await cli(["run", "--prompt", "Write an ADR"])).toEqual([chat]);
    expect(await cli(["run", "--kind", "chat", "--prompt", "Write an ADR"])).toEqual([chat]);
  }, 120_000);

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
    env: { ...process.env, WATCHTOWER_API_URL: "http://127.0.0.1:1", ...env },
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
// the supervisor, and restarting() is RESTARTING=1. A timer holds the event loop, as a poll call in flight. The tests of
// superviseFromEnv pin the read of SUPERVISOR_LOOP and the call of superviseThenExit with fakes, and this test pins
// the exit code of a real process.
const endedServe = `
import { superviseThenExit } from "./src/supervisor.ts";
setInterval(() => {}, 1000);
void superviseThenExit({ serve: async () => {}, restarting: () => process.env.RESTARTING === "1" }, new AbortController().signal);
`;

describe("superviseThenExit", () => {
  for (const [restarting, code] of [
    ["1", 75],
    ["0", 0],
  ] as const) {
    it(`exits with ${code} when restarting() is ${restarting === "1"}, also while a timer holds the event loop`, async () => {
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
        if (code === 75) expect(stderr).toContain("supervisor: exits with 75, to start again on the new code");
      } finally {
        child.kill("SIGKILL");
      }
    }, 60_000);
  }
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

// Runs cli supervise with the env against a closed port, until it exits or writes its start line, and
// returns its exit code (null when it started), its stderr and its cwd. A started supervisor is killed with its
// process group, so that no supervisor stays up. The cwd is outside the checkout: the Makefile counts a
// "cli.ts supervise" process with the cwd RUNNER_CWD as the supervisor of the checkout.
function supervise(env: Record<string, string>): Promise<{ code: number | null; stderr: string; cwd?: string }> {
  const child = spawn(
    join(dir, "node_modules/.bin/tsx"),
    ["--tsconfig", join(dir, "tsconfig.json"), join(dir, "src/cli.ts"), "supervise"],
    {
      cwd: tmpdir(),
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, WATCHTOWER_API_URL: "http://127.0.0.1:1", ...env },
    },
  );
  const pid = child.pid!;
  groups.add(pid);
  let stderr = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroup(pid);
      reject(new Error(`cli supervise neither exited nor started in ${childMs / 1000} s: ${stderr}`));
    }, childMs);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (!stderr.includes("supervisor: pid ")) return;
      clearTimeout(timer);
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      killGroup(pid);
      resolve({ code: null, stderr, cwd });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killGroup(pid);
      resolve({ code, stderr });
    });
  });
}

describe("cliCheckout", () => {
  // serve runs make prune there on a low docker disk.
  it("is the checkout of the cli, whose Makefile has the prune target", () => {
    expect(readFileSync(join(cliCheckout(), "Makefile"), "utf8")).toMatch(/^prune:/m);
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
    expect(stderr).toContain("supervisor: pid ");
    expect(stderr).not.toContain("WATCHTOWER_RUN is set");
  }, 60_000);
});

// The handover of the Makefile runs cli wait-ops-idle before it stops a supervisor outside the loop.
describe("cli wait-ops-idle", () => {
  it("waits while an ops run is running and through an api error, then exits 0", async () => {
    const answers = [
      { status: 200, body: JSON.stringify([run({ id: "ops1", kind: "ops", status: "running" })]) },
      { status: 500, body: JSON.stringify({ error: "boom" }) },
      { status: 200, body: JSON.stringify([run({ id: "dev1", kind: "implementation", status: "running" })]) },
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
