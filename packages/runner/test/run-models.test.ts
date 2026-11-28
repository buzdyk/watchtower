import type { Run, TeamSettings } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { fixedSettings } from "../src/config.ts";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import {
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeProcesses,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  memoryBundleFs,
  message,
  result,
  run,
  RUNNER_ID,
  type Script,
  storeSettings,
  TEST_LEASE,
  wakeup,
} from "./fakes.ts";

// run_models of the settings (WT-954, ADR 0036): the model and the effort of each run kind go to query() for each
// turn of the run and for its search session, and the run records the settings version of its turn.

const FENCE = '<untrusted-web-data search="s1">\nfindings\n</untrusted-web-data>';

function setup({
  queue,
  settings,
  script,
  found = issue(),
}: {
  queue: Run[];
  settings: RunnerDeps["settings"];
  script?: Script;
  found?: ReturnType<typeof issue>;
}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(
    script ??
      async function* () {
        yield init("sdk-1");
        yield result();
      },
  );
  const webSearch = { ask: vi.fn(async () => FENCE) };
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(found),
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    settings,
    webSearch,
    log: () => {},
  });
  return { fake, runner, calls: q.calls, webSearch };
}

// The model and the effort of the options of a query.
const modelOf = (options: { model?: string; effort?: unknown }) => ({ model: options.model, effort: options.effort });
const runModels = (runModels: TeamSettings["runModels"]) => ({ runModels });

describe("run_models", () => {
  it("a kind with no entry: the options of query() have no model and no effort, and the run records the settings version", async () => {
    const store = await storeSettings(runModels({ scoping: { model: "claude-opus-5-5", effort: "max" } }));
    const { fake, runner, calls } = setup({ queue: [run({ kind: "dev" })], settings: store.settings });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect("model" in calls[0]!.options).toBe(false);
    expect("effort" in calls[0]!.options).toBe(false);
    expect(fake.runs.setBundle.mock.calls).toEqual([
      ["run1", { bundleVersionId: "bv1", settingsVersionId: store.settings.versionId(), runner: RUNNER_ID }, expect.anything()],
    ]);
    expect(store.settings.versionId()).not.toBeNull();
  });

  it("a kind with a model and an effort: the runner passes both to query()", async () => {
    const store = await storeSettings(runModels({ dev: { model: "claude-sonnet-5-5", effort: "xhigh" } }));
    const { runner, calls } = setup({ queue: [run({ kind: "dev" })], settings: store.settings });
    await runner.claim();
    await runner.idle();
    expect(modelOf(calls[0]!.options)).toEqual({ model: "claude-sonnet-5-5", effort: "xhigh" });
  });

  it("a null field passes no option for it: the SDK default", async () => {
    const store = await storeSettings(runModels({ dev: { model: null, effort: "low" }, chat: { model: "claude-haiku-5-5", effort: null } }));
    const dev = setup({ queue: [run({ kind: "dev" })], settings: store.settings });
    await dev.runner.claim();
    await dev.runner.idle();
    expect("model" in dev.calls[0]!.options).toBe(false);
    expect(dev.calls[0]!.options.effort).toBe("low");
    const chat = setup({ queue: [run({ issue: null, kind: "chat", prompt: "What changed?" })], settings: store.settings });
    await chat.runner.claim();
    await chat.runner.idle();
    expect(chat.calls[0]!.options.model).toBe("claude-haiku-5-5");
    expect("effort" in chat.calls[0]!.options).toBe(false);
  });

  it("the search session of a run gets the model and the effort of its kind", async () => {
    const store = await storeSettings(runModels({ scoping: { model: "claude-opus-5-5", effort: "high" } }));
    const searchOnce: Script = async function* ({ call }) {
      yield init("sdk-1");
      await call("search_web", { question: "What is the rate limit of the Linear API?" });
      yield result();
    };
    const { runner, calls, webSearch } = setup({
      queue: [run({ kind: "scoping" })],
      settings: store.settings,
      script: searchOnce,
      found: issue({ status: "Scoping" }),
    });
    await runner.claim();
    await runner.idle();
    expect(modelOf(calls[0]!.options)).toEqual({ model: "claude-opus-5-5", effort: "high" });
    expect(webSearch.ask).toHaveBeenCalledWith(
      { id: "run1", watchId: "w1", chatId: null, model: "claude-opus-5-5", effort: "high" },
      "What is the rate limit of the Linear API?",
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });

  it("a new settings version applies to the next turn of the run, with no restart, and the turn records it", async () => {
    const store = await storeSettings(runModels({ scoping: { model: "claude-sonnet-5-5", effort: "medium" } }));
    const { fake, runner, calls } = setup({ queue: [run({ kind: "scoping" })], settings: store.settings, found: issue({ status: "Scoping" }) });
    await runner.claim();
    await runner.idle();
    const first = store.settings.versionId();
    await store.write(runModels({ scoping: { model: "claude-opus-5-5", effort: "max" } }));
    const second = store.settings.versionId();
    expect(second).not.toBe(first);
    fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls.map((c) => modelOf(c.options))).toEqual([
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-opus-5-5", effort: "max" },
    ]);
    expect(fake.runs.setBundle.mock.calls.map(([, input]) => input.settingsVersionId)).toEqual([first, second]);
  });

  it("a team with no settings version: no model, no effort, and the run records no settings version", async () => {
    const { fake, runner, calls } = setup({ queue: [run({ kind: "dev" })], settings: fixedSettings("WT") });
    await runner.claim();
    await runner.idle();
    expect(modelOf(calls[0]!.options)).toEqual({ model: undefined, effort: undefined });
    expect(fake.runs.setBundle.mock.calls[0]![1]).toMatchObject({ settingsVersionId: null });
  });

  it("a model that the SDK rejects: the turn fails with the error of the SDK", async () => {
    const store = await storeSettings(runModels({ dev: { model: "claude-nope", effort: null } }));
    // The SDK ends the query with an error result that names the model.
    const rejected: Script = async function* () {
      yield init("sdk-1");
      yield result({ is_error: true, result: "API Error: 404 model claude-nope not found" });
    };
    const { fake, runner, calls } = setup({ queue: [run({ kind: "dev" })], settings: store.settings, script: rejected });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.model).toBe("claude-nope");
    expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed", error: expect.stringContaining("model claude-nope not found") }));
  });
});
