// The setup of the tests of the runner in test/runner/: a runner on fakes, and the values that they share.
import { randomUUID } from "node:crypto";
import {
  ApiRequestError,
  type Client,
  RUN_IS_NOT_RUNNING,
  RUN_IS_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import {
  draft,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeWorktrees,
  fakeQuery,
  question,
  result,
  run,
  TEST_LEASE,
  wakeup,
  type Script,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

// A claimed scoping run, and how the runner starts its agent.
export const claimed = run({ kind: "scoping" });
export const start = { kind: "scoping" as const, prompt: "Scope it.", cwd: "/repo", branch: null, worktree: null };
// A turn that ends at once.
export const ends: Script = async function* () {
  yield result();
};
// The default pollMs of createRunner.
export const POLL_MS = 5_000;

// A poll skips a wakeup whose resume started no turn or threw: the next poll, and each poll less than pollMs after
// the end of the resume. Runs the poll that skips the wakeup, then moves the clock of the runner by pollMs, so that
// the next poll tries the wakeup again.
export async function skipPoll(runner: { poll(): Promise<void>; idle(): Promise<void> }, pass: () => void): Promise<void> {
  await runner.poll();
  await runner.idle();
  pass();
}

// A run that the API gives back on a resume. By default it waits for the answer to its question.
export const stored = (over: Parameters<typeof run>[0] = {}) =>
  run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1", worktree: "/repo", lastHeartbeatAt: claimed.createdAt, ...over });

// The run run1 has an open question.
export function openQuestion(fake: ReturnType<typeof fakeClient>["fake"]) {
  fake.questions.list.mockImplementation(async (params) =>
    params?.status === "open" && params.runId === "run1" ? [question({ status: "open", answer: null })] : [],
  );
}

export function setup(script: Script, heartbeatMs = 60_000, env: NodeJS.ProcessEnv = {}, over: Partial<RunnerDeps> = {}) {
  const { fake, client } = fakeClient();
  // The draft of WT-12 is published, so a turn of the scoping run ends it done. The tests of the draft
  // publish give a draft that is not published.
  fake.drafts.get.mockResolvedValue(draft({ completedAt: claimed.createdAt }));
  const q = fakeQuery(script);
  const linear = fakeLinear();
  const worktrees = fakeWorktrees();
  const github = fakeGitHub();
  const logs: string[] = [];
  // The time for the runner. A test moves it.
  const clock = { now: 0 };
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    linear,
    github,
    worktrees,
    toolset: q.toolset,
    heartbeatMs,
    env,
    log: (line) => logs.push(line),
    now: () => clock.now,
    ...over,
  });
  fake.runs.get.mockImplementation(async (id: string) => stored({ id }));
  return { fake, runner, calls: q.calls, linear, worktrees, github, logs, clock };
}

// The query of a script that waits until stop() aborts it.
export const untilAborted = (options: { abortController?: AbortController }) =>
  new Promise((_, reject) =>
    options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
  );

export const STOPPED = "The runner stopped before the turn ended.";

// One store for the runners: the run and the wakeups that the API keeps. The change to running is a
// compare-and-set on the wakeup and the runner of the turn, and sets the heartbeat, as in the API. The change
// to waiting needs a running run, and leaves a waiting run as it is, as in the API.
export function store(initial: ReturnType<typeof stored>, wakeups: ReturnType<typeof wakeup>[]) {
  const { fake, client, drain } = fakeClient();
  let current = initial;
  let turn: { wakeupId: string; runner?: string } | null = null;
  const pending = [...wakeups];
  fake.drafts.get.mockResolvedValue(draft({ completedAt: claimed.createdAt }));
  fake.runs.get.mockImplementation(async () => current);
  fake.runs.list.mockImplementation(async (params) => (params?.status === current.status ? [current] : []));
  fake.watches.get.mockImplementation(async (id: string) => ({
    ...(await fakeClient().client.watches.get(id)),
    runs: [current],
  }));
  fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
    const { wakeupId, runner, ...change } = input as Partial<ReturnType<typeof stored>> & { wakeupId?: string; runner?: string };
    if (wakeupId !== undefined && !pending.some((w) => w.id === wakeupId)) {
      throw new ApiRequestError(409, { error: WAKEUP_NOT_PENDING });
    }
    const beat = change.status === "running" ? { lastHeartbeatAt: new Date().toISOString() } : {};
    if (change.status === "running" && current.status === "running") {
      const retry = wakeupId !== undefined && runner !== undefined && turn?.wakeupId === wakeupId && turn.runner === runner;
      if (retry) return (current = { ...current, ...beat });
      throw new ApiRequestError(409, { error: RUN_IS_RUNNING });
    }
    // As the api: an end of a turn with a runner on an interrupted run gets 409 (WT-589).
    const end = change.status === "waiting" || change.status === "done" || change.status === "failed";
    if (end && runner !== undefined && current.status === "interrupted") {
      throw new ApiRequestError(409, { error: RUN_TURN_OF_OTHER_RUNNER });
    }
    if (change.status === "waiting" && current.status === "waiting") return current;
    if (change.status === "waiting" && current.status !== "running") {
      throw new ApiRequestError(409, { error: RUN_IS_NOT_RUNNING });
    }
    if (change.status) turn = change.status === "running" && wakeupId ? { wakeupId, runner } : null;
    return (current = { ...current, ...change, ...beat });
  });
  fake.runs.heartbeat.mockImplementation(async () => (current = { ...current, lastHeartbeatAt: new Date().toISOString() }));
  fake.runs.interrupt.mockImplementation(async (id: string, reason: string, more?: { drained?: true }) => {
    pending.push(wakeup({ id: "wr", reason: more?.drained ? "drained" : "runner-restarted", refId: id }));
    return (current = { ...current, status: "interrupted", error: reason });
  });
  fake.wakeups.pending.mockImplementation(async () => [...pending]);
  fake.wakeups.ack.mockImplementation(async (id: string) => {
    const i = pending.findIndex((w) => w.id === id);
    return pending.splice(i, 1)[0]!;
  });
  return { fake, client, pending, drain, run: () => current };
}

// A runner process with its own lease. id: the runner of its lease.
export function runner(client: Client, script: Script, over: Partial<RunnerDeps> = {}) {
  const q = fakeQuery(script);
  const logs: string[] = [];
  const lease = over.lease ?? { runner: randomUUID(), pid: 4243 };
  // The time that nextPoll adds to the clock of the runner.
  let shift = 0;
  const r = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease,
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(),
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    log: (line) => logs.push(line),
    now: () => Date.now() + shift,
    ...over,
  });
  const nextPoll = () =>
    skipPoll(r, () => {
      shift += POLL_MS;
    });
  return { runner: r, calls: q.calls, logs, id: lease.runner, nextPoll };
}
