import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpsAction, RunStackService } from "@watchtower/contract";
import { vi } from "vitest";
import { createOpsTools, type OpsToolContext, type OpsToolset } from "../src/ops-tools.ts";
import { createOps, type Exec, type ExecResult, SERVICES } from "../src/ops.ts";
import { fakeClient, run } from "./fakes.ts";

export const HEALTHY: RunStackService[] = SERVICES.map((name) => ({
  name,
  state: "running",
  health: name === "watchtower-browser" ? null : "healthy",
}));

// The checkout and the stack as a fake exec gives them. merge moves head to origin/main when the checkout is behind.
export type ExecState = {
  branch: string;
  changed: string[];
  ahead: number;
  behind: number;
  head: string;
  // The files of the diff of the fast-forward: git diff --name-only <head before the merge> <head after it>.
  files: string[];
  // The files of each other diff, by its range "<from>..<to>", with HEAD as the sha of head. A range that is in
  // neither fails as an unknown revision.
  diffs: Record<string, string[]>;
  services: RunStackService[];
  // The result of a command line that fails, by its line.
  fail: Record<string, ExecResult>;
  // The URL of origin, and the output of git log --first-parent of a release.
  origin: string;
  log: string;
  // The state that git fetch origin main gives, as origin/main moves: for example ahead 0 after the fetch.
  fetched: Partial<Omit<ExecState, "fetched" | "fail">>;
};

// A stand-in for the commands. It records each command line with its cwd and env.
export function fakeExec(over: Partial<ExecState> = {}) {
  const state: ExecState = {
    branch: "main",
    changed: [],
    ahead: 0,
    behind: 2,
    head: "a".repeat(40),
    files: ["packages/api/src/app.ts"],
    diffs: {},
    services: HEALTHY,
    fail: {},
    origin: "git@github.com:buzdyk/watchtower.git",
    log: "",
    fetched: {},
    ...over,
  };
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  // The range of the fast-forward, after a merge that moved head.
  let fastForward: string | null = null;
  const out = (output: string): ExecResult => ({ exitCode: 0, output });
  const exec = vi.fn<Exec>(async (file, args, { cwd, env }) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd, env });
    const failed = state.fail[line];
    if (failed) return failed;
    if (line === "git rev-parse --abbrev-ref HEAD") return out(`${state.branch}\n`);
    if (line === "git status --porcelain --untracked-files=no") return out(state.changed.map((f) => ` M ${f}\n`).join(""));
    if (line === "git rev-list --left-right --count HEAD...origin/main") return out(`${state.ahead}\t${state.behind}\n`);
    if (line === "git rev-parse HEAD") return out(`${state.head}\n`);
    if (line === "git fetch origin main") {
      Object.assign(state, state.fetched);
      return out("");
    }
    if (line === "git merge --ff-only origin/main") {
      if (state.behind === 0) return out("Already up to date.\n");
      fastForward = `${state.head}..${"b".repeat(40)}`;
      state.head = "b".repeat(40);
      state.behind = 0;
      return out("Fast-forward\n");
    }
    if (line === "git remote get-url origin") return out(`${state.origin}\n`);
    if (line.startsWith("git log --first-parent ")) return out(state.log);
    if (line.startsWith("git diff --name-only ")) {
      const [from, to] = args.slice(2);
      const range = `${from}..${to === "HEAD" ? state.head : to}`;
      const files = state.diffs[range] ?? (range === fastForward ? state.files : null);
      return files ? out(files.map((f) => `${f}\n`).join("")) : { exitCode: 128, output: `fatal: bad revision '${range}'\n` };
    }
    if (line.startsWith("docker compose ")) {
      return out(state.services.map((s) => JSON.stringify({ Service: s.name, State: s.state, Health: s.health ?? "" })).join("\n"));
    }
    if (line === "make install" || line === "make runner" || line === "make up") return out(`${line}: ok\n`);
    // The bin of the runner package: the steps of runner in a project.
    if (line.startsWith("watchtower install ") || line === "watchtower runner") return out(`${line}: ok\n`);
    return { exitCode: 127, output: `fake exec: no command ${line}\n` };
  });
  return { exec, calls, state, lines: () => calls.map((c) => c.line) };
}

// The read commands of op_check and op_health. Each other command line is a command of an action.
export const READS = [
  "git rev-parse --abbrev-ref HEAD",
  "git status --porcelain --untracked-files=no",
  "git rev-list --left-right --count HEAD...origin/main",
  "git rev-parse HEAD",
  "git remote get-url origin",
];
export const isRead = (line: string) =>
  READS.includes(line) || line.startsWith("git diff --name-only ") || line.startsWith("git log --first-parent ") || line.startsWith("docker compose ps ");

export async function tempCheckout(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ops-"));
}

// The ops tools of an ops run of the action, on a fake client and a fake exec, with a clock that sleep moves.
export async function opsSetup(action: OpsAction, over: Partial<ExecState> = {}, context: Partial<OpsToolContext> = {}) {
  const { fake, client, lease } = fakeClient();
  const exec = fakeExec(over);
  const cwd = await tempCheckout();
  const ops = createOps({ exec: exec.exec, cwd, env: { PATH: "/usr/bin", WATCHTOWER_RUN: "1", HOME: "/home/x" } });
  const clock = { at: Date.parse("2026-10-28T10:00:00.000Z") };
  const r = run({ id: "ops1", watchId: "wops", issue: null, kind: "ops", opsAction: action });
  const make = () =>
    createOpsTools({
      client,
      probe: client,
      run: { ...r, opsAction: action },
      ops,
      now: () => clock.at,
      sleep: async (ms) => {
        clock.at += ms;
      },
      ...context,
    });
  const tools = make();
  return { fake, client, lease, exec, cwd, clock, run: r, tools, make, call: (name: string, args = {}) => callTool(tools, name, args) };
}

export type ToolAnswer = { error: boolean; text: string; json: any };

export async function callTool(tools: OpsToolset, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const t = tools.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  const res = await t.handler(args, {});
  const text = (res.content[0] as { text: string }).text;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { error: res.isError === true, text, json };
}
