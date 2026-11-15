import { STOPPED_BY_USER } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { guarded, runStopped } from "../src/abort.ts";
import { LEASE_LAPSED } from "../src/lease.ts";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear, RUN_CREATED_AT, RUNNER_ID } from "./fakes.ts";

const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
const worktree = "/repo/.worktrees/wt-12";
const STOPPED_TEXT = "The run stopped: Stopped by the user.";

// A toolset of a dev run, or of a handoff run with handoff, with the signal of a turn.
function setup({ handoff = false, signal = true }: { handoff?: boolean; signal?: boolean } = {}) {
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  const linear = fakeLinear();
  const abort = new AbortController();
  const toolset = createToolset({
    client,
    runId: "run1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github, base: async () => "main" },
    ...(handoff ? { handoff: { prUrl } } : {}),
    kind: handoff ? "handoff" : "dev",
    ...(signal ? { signal: abort.signal } : {}),
  });
  const call = (name: string, args: Record<string, unknown> = {}) => toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  const stop = () => abort.abort(STOPPED_BY_USER);
  return { fake, github, linear, toolset, call, text, stop };
}

// A promise that the test settles: a call that is in flight until then.
function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("runStopped", () => {
  it("names the reason of the stop, and a stop of the runner with no reason", () => {
    const abort = (reason?: unknown) => {
      const c = new AbortController();
      c.abort(reason);
      return c.signal;
    };
    expect(runStopped(abort(STOPPED_BY_USER))).toBe(STOPPED_TEXT);
    expect(runStopped(abort(LEASE_LAPSED))).toBe(`The run stopped: ${LEASE_LAPSED.replace(/\.$/, "")}.`);
    expect(runStopped(abort())).toBe("The run stopped: The runner stopped before the turn ended.");
  });
});

describe("guarded", () => {
  it("gives the port as it is without a signal", () => {
    const port = { a: async () => 1 };
    expect(guarded(port, undefined)).toBe(port);
  });

  it("rejects each function of the port and of its groups after the abort, and makes no call", async () => {
    const { fake, client } = fakeClient();
    const abort = new AbortController();
    const port = guarded(client, abort.signal);
    await port.extractions.get("e1");
    expect(fake.extractions.get).toHaveBeenCalledTimes(1);
    abort.abort(STOPPED_BY_USER);
    await expect(port.extractions.get("e1")).rejects.toThrow(STOPPED_TEXT);
    expect(fake.extractions.get).toHaveBeenCalledTimes(1);
  });
});

describe("a stop of the turn during a tool call", () => {
  it("open_pr: a stop while the push is in flight lets the push end, and opens no PR and writes nothing after it", async () => {
    const { fake, github, linear, toolset, call, text, stop } = setup();
    const push = pending();
    github.push.mockImplementationOnce(() => push.promise);
    const res = call("open_pr", { title: "T", body: "B" });
    await expect.poll(() => github.push.mock.calls.length).toBe(1);
    stop();
    push.resolve();
    const done = await res;
    expect(done.isError).toBe(true);
    expect(text(done)).toBe(STOPPED_TEXT);
    expect(github.openDraftPr).not.toHaveBeenCalled();
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(toolset.pr()).toEqual({ error: STOPPED_TEXT, pushed: true });
  });

  it("open_pr: a stop before the call pushes nothing", async () => {
    const { github, linear, call, text, stop } = setup();
    stop();
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(github.push).not.toHaveBeenCalled();
    expect(github.openDraftPr).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("open_pr: a stop after the PR opened writes nothing more, and the error names the PR", async () => {
    const { fake, github, linear, toolset, call, text, stop } = setup();
    github.openDraftPr.mockImplementationOnce(async () => {
      stop();
      return { url: prUrl, createdAt: null };
    });
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(`The PR ${prUrl} is open. ${STOPPED_TEXT}`);
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(toolset.pr()).toEqual({ error: `The PR ${prUrl} is open. ${STOPPED_TEXT}`, pushed: true, opened: prUrl });
  });

  it("push_branch: a stop before the call pushes nothing", async () => {
    const { github, call, text, stop } = setup({ handoff: true });
    stop();
    const res = await call("push_branch");
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(github.pushHead).not.toHaveBeenCalled();
  });

  it("push_branch: a push in flight at the stop runs to its end", async () => {
    const { github, call, stop } = setup({ handoff: true });
    const push = pending();
    github.pushHead.mockImplementationOnce(() => push.promise);
    const res = call("push_branch");
    await expect.poll(() => github.pushHead.mock.calls.length).toBe(1);
    stop();
    push.resolve();
    expect((await res).isError).toBeUndefined();
  });

  it("update_pr: a stop before the call changes nothing", async () => {
    const { github, call, text, stop } = setup({ handoff: true });
    stop();
    const res = await call("update_pr", { body: "New body", ready: true });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(github.setPrBody).not.toHaveBeenCalled();
    expect(github.markPrReady).not.toHaveBeenCalled();
  });

  it("update_pr: a stop while the body is in flight sets the body, and does not mark the PR ready", async () => {
    const { github, call, text, stop } = setup({ handoff: true });
    const body = pending();
    github.setPrBody.mockImplementationOnce(() => body.promise);
    const res = call("update_pr", { body: "New body", ready: true });
    await expect.poll(() => github.setPrBody.mock.calls.length).toBe(1);
    stop();
    body.resolve();
    const done = await res;
    expect(done.isError).toBe(true);
    expect(text(done)).toBe(STOPPED_TEXT);
    expect(github.markPrReady).not.toHaveBeenCalled();
  });

  it("record_extraction: a stop before the call records nothing", async () => {
    const { fake, call, text, stop } = setup();
    stop();
    const res = await call("record_extraction", { title: "Retry the sync", body: "It stops.", team: "WT" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(fake.extractions.record).not.toHaveBeenCalled();
  });

  it("with no stop, the tools write as before", async () => {
    const { fake, github, linear, call } = setup();
    expect((await call("open_pr", { title: "T", body: "B" })).isError).toBeUndefined();
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Review");
    expect((await call("record_extraction", { title: "Retry the sync", body: "It stops.", team: "WT" })).isError).toBeUndefined();
    expect(fake.extractions.record).toHaveBeenCalled();
    const handoff = setup({ handoff: true });
    expect((await handoff.call("push_branch")).isError).toBeUndefined();
    expect((await handoff.call("update_pr", { body: "New body", ready: true })).isError).toBeUndefined();
    expect(handoff.github.markPrReady).toHaveBeenCalled();
    expect(github.push).toHaveBeenCalled();
  });

  it("a toolset with no signal writes as before", async () => {
    const { github, linear, call } = setup({ signal: false });
    expect((await call("open_pr", { title: "T", body: "B" })).isError).toBeUndefined();
    expect(github.openDraftPr).toHaveBeenCalled();
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Review");
    const handoff = setup({ handoff: true, signal: false });
    expect((await handoff.call("push_branch")).isError).toBeUndefined();
    expect((await handoff.call("update_pr", { body: "New body", ready: true })).isError).toBeUndefined();
  });
});
