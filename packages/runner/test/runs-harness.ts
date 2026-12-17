// The setup of the tests of the runs in test/runs/: a runner on fakes, and the values that they share.
import { type HandoffAfterDev, type MergeMain, Run } from "@watchtower/contract";
import { vi } from "vitest";
import type { LinearIssue } from "../src/linear.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import { handoffPrompt } from "../src/prompts.ts";
import type { ChangeStream } from "../src/events.ts";
import {
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  result,
  run,
  TEST_LEASE,
  type Script,
  memoryBundleFs,
  fakeProcesses,
  HANDOFF_CONFIG,
} from "./fakes.ts";

// The first message of a handoff run that starts with no Jev: the blocks of the safe shape (ADR 0031), from the handoff
// files of the test fixture.
export const SAFE_PROMPT = handoffPrompt(9, { proof: "shots", review: "full", maxRounds: 2 }, HANDOFF_CONFIG);

// The error of a dev run that ends with no PR, and the tool calls of a plan and of a PR.
export const NO_PR = "The agent ended without a PR.";
export const FAILED = { status: "failed" as const, error: NO_PR };
export const SAVE_PLAN: [string, Record<string, unknown>] = ["save_issue_document", { title: "WT-12 plan", content: "# Plan" }];
export const OPEN_PR: [string, Record<string, unknown>] = ["open_pr", { title: "Store the runs", body: "Adds a table." }];

// A dev run ends done only with a PR, so it opens one. A scoping run has no open_pr.
const done: Script = async function* ({ tools, call }) {
  yield init("sdk-1");
  if (tools.tools.some((t) => t.name === "open_pr")) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
  yield result();
};

export function setup({
  script = done,
  found = issue(),
  queue = [run()],
  maxRuns,
  env,
  linearToken,
  linearMcp,
  checkout,
  checkoutMs,
  maxMergeRuns,
  mergeMain,
  handoffAfterDev,
  prBase,
  now,
  heartbeatMs,
  log = () => {},
  shared,
  repos,
  identity,
  releaseCheckWrites,
  webSearch,
  pollMs,
  changes,
  team = "WT",
  worktreePort,
  jev,
  settings,
}: {
  script?: Script;
  found?: LinearIssue;
  queue?: Run[];
  maxRuns?: number;
  env?: NodeJS.ProcessEnv;
  linearToken?: string;
  linearMcp?: RunnerDeps["linearMcp"];
  checkout?: RunnerDeps["checkout"];
  checkoutMs?: number;
  maxMergeRuns?: number;
  mergeMain?: MergeMain;
  handoffAfterDev?: HandoffAfterDev;
  prBase?: string;
  now?: () => number;
  heartbeatMs?: number;
  log?: (message: string) => void;
  // The fake api of another setup, for a second runner on the same api.
  shared?: Pick<ReturnType<typeof fakeClient>, "fake" | "client">;
  repos?: RunnerDeps["repos"];
  identity?: RunnerDeps["identity"];
  releaseCheckWrites?: boolean;
  webSearch?: RunnerDeps["webSearch"];
  pollMs?: number;
  changes?: ChangeStream;
  team?: string;
  // A real worktree port, in place of the fake one.
  worktreePort?: RunnerDeps["worktrees"];
  jev?: RunnerDeps["jev"];
  settings?: RunnerDeps["settings"];
} = {}) {
  const { fake, client } = shared ?? fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(script);
  const linear = fakeLinear(found);
  const worktrees = fakeWorktrees();
  const github = fakeGitHub();
  const processes = fakeProcesses();
  const runner = createRunner({
    processes,
    team,
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees: worktreePort ?? worktrees,
    env,
    linearToken,
    linearMcp,
    checkout,
    checkoutMs,
    maxMergeRuns,
    // The settings of the team: the given values over the defaults, or a holder that a test gives.
    settings: settings ?? fixedSettings(team, { maxRuns, mergeMain, handoffAfterDev, releaseCheckWrites }),
    prBase,
    now,
    heartbeatMs,
    log,
    repos,
    identity,
    webSearch,
    pollMs,
    changes,
    jev,
  });
  const runUpdates = () => fake.runs.update.mock.calls;
  // A stored run that the runner resumes, as the API gives it back.
  const stored = (over: Partial<Run> = {}) => run({ status: "waiting", sdkSessionId: "sdk-1", lastHeartbeatAt: run().createdAt, ...over });
  return {
    stored, fake, client, runner, calls: q.calls, linear, worktrees, github, runUpdates, processes };
}

// The spec of an issue, in the sections of a spec.
export const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";

const remoteTools = ["get_issue", "list_comments", "save_issue"].map((name) => ({
  name,
  inputSchema: { type: "object" as const },
}));
// A fake Linear MCP server. It records the tokens that the runner gives it.
export function fakeLinearMcp(listTools = vi.fn(async () => remoteTools)) {
  const tokens: string[] = [];
  const linearMcp = vi.fn((token: string) => {
    tokens.push(token);
    return { listTools, instructions: vi.fn(async () => undefined), callTool: vi.fn(async () => ({ content: [] })) };
  });
  return { linearMcp, tokens, listTools };
}
