import { STOPPED_BY_USER } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { guarded, runStopped } from "../src/abort.ts";
import { createFetchQueue } from "../src/fetch-queue.ts";
import type { GitHubPort } from "../src/github.ts";
import { LEASE_LAPSED } from "../src/lease.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear, question, RUN_CREATED_AT, RUNNER_ID, watchWithRuns } from "./fakes.ts";

const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
const worktree = "/repo/.worktrees/wt-12";
const STOPPED_TEXT = "The run stopped: Stopped by the user.";

// A toolset of a dev run, or of a handoff run with handoff, with the signal of a turn. queued: work.github as the turn
// makes it (agent-turn.ts workFor), with its pushes in the queue of the fetches. prCheck: the PR check of
// fix_extraction.
function setup({
  handoff = false,
  signal = true,
  queued = false,
  prCheck = false,
  log,
}: { handoff?: boolean; signal?: boolean; queued?: boolean; prCheck?: boolean; log?: (message: string) => void } = {}) {
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  const linear = fakeLinear();
  const abort = new AbortController();
  const base = vi.fn(async () => "main");
  const queue = createFetchQueue(github as unknown as GitHubPort);
  const workGithub = queued ? queue.queued(github as unknown as GitHubPort, abort.signal) : github;
  const toolset = createToolset({
    client,
    runId: "run1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github: workGithub, base, samePrOfRepo: createSamePrOfRepo({ github: workGithub, cwd: "/repo" }) },
    ...(handoff ? { handoff: { prUrl } } : {}),
    ...(prCheck ? { prCheck: { watchId: "w1", github, cwd: "/repo" } } : {}),
    kind: handoff ? "handoff" : "dev",
    ...(signal ? { signal: abort.signal } : {}),
    ...(log ? { log } : {}),
  });
  const call = (name: string, args: Record<string, unknown> = {}) => toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  const stop = () => abort.abort(STOPPED_BY_USER);
  return { fake, github, linear, base, queue, toolset, call, text, stop };
}

// The end of each microtask and timer that is due now.
const settle = () => new Promise((r) => setTimeout(r, 0));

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

  it("rejects a function at the top of the port after the abort, and makes no call", async () => {
    const github = fakeGitHub();
    const abort = new AbortController();
    const port = guarded(github, abort.signal);
    abort.abort(STOPPED_BY_USER);
    await expect(port.pushHead({ cwd: worktree, branch: "greg/wt-12" })).rejects.toThrow(STOPPED_TEXT);
    expect(github.pushHead).not.toHaveBeenCalled();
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

  it("push_branch and open_pr: a push that waits in the queue of the fetches at the stop makes no call", async () => {
    for (const [handoff, name, push] of [
      [true, "push_branch", "pushHead"],
      [false, "open_pr", "push"],
    ] as const) {
      const { fake, github, queue, call, text, stop } = setup({ handoff, queued: true });
      const fetch = pending();
      github.fetch.mockImplementationOnce(() => fetch.promise);
      const fetched = queue.fetchOrigin("/repo");
      const res = call(name, { title: "T", body: "B" });
      // open_pr reads the decisions of the run just before its push.
      if (!handoff) await expect.poll(() => fake.questions.list.mock.calls.length).toBe(1);
      await settle();
      stop();
      fetch.resolve();
      await fetched;
      const done = await res;
      expect(done.isError, name).toBe(true);
      expect(text(done), name).toBe(STOPPED_TEXT);
      expect(github[push], name).not.toHaveBeenCalled();
    }
  });

  // WT-1043: the fetch of close_review writes the refs of origin, which the worktrees share, so it waits in the queue.
  it("close_review: the fetch of the conflict check waits for the work before it in the queue of the fetches", async () => {
    const { fake, github, queue, call } = setup({ handoff: true, queued: true });
    const fetch = pending();
    github.fetch.mockImplementationOnce(() => fetch.promise);
    const fetched = queue.fetchOrigin("/repo");
    const res = call("close_review", { reviewId: "r1", coversSha: "b".repeat(40) });
    await expect.poll(() => github.prState.mock.calls.length).toBe(1);
    await settle();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(github.conflicts).not.toHaveBeenCalled();
    fetch.resolve();
    await fetched;
    expect((await res).isError).toBeUndefined();
    expect(github.fetch).toHaveBeenCalledTimes(2);
    expect(github.fetch).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: worktree }));
    expect(fake.reviews.close).toHaveBeenCalled();
  });

  it("close_review: a stop while the fetch of the conflict check waits in the queue gives the stop at once, and makes no fetch", async () => {
    const lines: string[] = [];
    const { fake, github, queue, call, text, stop } = setup({ handoff: true, queued: true, log: (line) => lines.push(line) });
    const fetch = pending();
    github.fetch.mockImplementationOnce(() => fetch.promise);
    const fetched = queue.fetchOrigin("/repo");
    let done: Awaited<ReturnType<typeof call>> | undefined;
    void call("close_review", { reviewId: "r1", coversSha: "b".repeat(40) }).then((r) => (done = r));
    await expect.poll(() => github.prState.mock.calls.length).toBe(1);
    await settle();
    stop();
    // The result comes before the entry that holds the queue ends.
    await expect.poll(() => done).toBeDefined();
    expect(done!.isError).toBe(true);
    expect(text(done!)).toBe(STOPPED_TEXT);
    fetch.resolve();
    await fetched;
    await settle();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(github.fetch).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo" }));
    expect(github.conflicts).not.toHaveBeenCalled();
    expect(fake.reviews.close).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("open_pr: a stop during the check of the worktree does not read the base", async () => {
    const { github, base, call, text, stop } = setup();
    github.uncommitted.mockImplementationOnce(async () => {
      stop();
      return [];
    });
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(base).not.toHaveBeenCalled();
  });

  it("comment: a stop before the call writes no comment", async () => {
    const { linear, call, text, stop } = setup();
    stop();
    const res = await call("comment", { body: "A note." });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("record_decision: a stop while the decision is recorded writes no Linear comment", async () => {
    const { fake, linear, call, text, stop } = setup();
    fake.questions.record.mockImplementationOnce(async () => {
      stop();
      return question({ id: "d1", answer: { ...question().answer!, answeredBy: "agent" } });
    });
    const res = await call("record_decision", {
      question: "SQLite or Postgres?",
      options: [
        { key: "a", label: "SQLite" },
        { key: "b", label: "Postgres" },
      ],
      pick: "a",
      reason: "The store is small.",
    });
    expect(JSON.parse(text(res))).toMatchObject({ status: "recorded, the Linear comment failed" });
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("fix_extraction: a stop while the watch is read does not read the PR on GitHub", async () => {
    const { fake, github, call, text, stop } = setup({ prCheck: true });
    fake.watches.get.mockImplementationOnce(async () => {
      stop();
      return watchWithRuns({ id: "w1", prUrl });
    });
    const res = await call("fix_extraction", { extractionId: "e1", sha: "0123456789abcdef0123456789abcdef01234567" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(STOPPED_TEXT);
    expect(github.prState).not.toHaveBeenCalled();
    expect(fake.extractions.fixed).not.toHaveBeenCalled();
  });

  it("test_post: a stop while the test watch is read does not read the test PR on GitHub", async () => {
    const { fake, client } = fakeClient();
    const github = fakeGitHub();
    const abort = new AbortController();
    const testUrl = "https://github.com/buzdyk/watchtower/pull/123";
    fake.watches.list.mockImplementationOnce(async () => {
      abort.abort(STOPPED_BY_USER);
      return [watchWithRuns({ id: "wt", prUrl: testUrl })];
    });
    const toolset = createToolset({
      client,
      runId: "cr1",
      issue: null,
      kind: "check",
      test: { pr: 123, repo: "buzdyk/watchtower", github, cwd: "/repo" },
      signal: abort.signal,
    });
    const res = await toolset.tools.find((t) => t.name === "test_post")!.handler({ pr: 123, body: "A comment." }, {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe(STOPPED_TEXT);
    expect(github.prHead).not.toHaveBeenCalled();
    expect(github.commentPr).not.toHaveBeenCalled();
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
    const { fake, github, linear, call } = setup({ signal: false });
    expect((await call("open_pr", { title: "T", body: "B" })).isError).toBeUndefined();
    expect(github.openDraftPr).toHaveBeenCalled();
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Review");
    expect((await call("record_extraction", { title: "Retry the sync", body: "It stops.", team: "WT" })).isError).toBeUndefined();
    expect(fake.extractions.record).toHaveBeenCalled();
    const handoff = setup({ handoff: true, signal: false });
    expect((await handoff.call("push_branch")).isError).toBeUndefined();
    expect((await handoff.call("update_pr", { body: "New body", ready: true })).isError).toBeUndefined();
  });
});

describe("search_web after a stop of the turn", () => {
  // A toolset of a scoping run or a chat with search_web, the signal of a turn and a search that the test controls.
  function searchSetup(kind: "scoping" | "chat" = "scoping") {
    const { client } = fakeClient();
    const abort = new AbortController();
    const search = vi.fn(async (_question: string, _signal?: AbortSignal) => "findings");
    const toolset = createToolset({ client, runId: "run1", issue: "WT-12", kind, search, signal: abort.signal });
    const call = (extra: object = {}) =>
      toolset.tools.find((t) => t.name === "search_web")!.handler({ question: "What is the cap of the API?" }, extra);
    const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
    const stop = () => abort.abort(STOPPED_BY_USER);
    return { search, call, text, stop };
  }

  it("search_web: a stop before the call starts no search", async () => {
    for (const kind of ["scoping", "chat"] as const) {
      const { search, call, text, stop } = searchSetup(kind);
      stop();
      const res = await call();
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(STOPPED_TEXT);
      expect(search).not.toHaveBeenCalled();
    }
  });

  it("search_web: a stop during the search aborts the signal of the search, and gives the stop as the tool error", async () => {
    const { search, call, text, stop } = searchSetup();
    const asked = pending();
    search.mockImplementation(async (_question, signal) => {
      asked.resolve();
      await new Promise((r) => signal!.addEventListener("abort", r, { once: true }));
      throw new Error("The search failed: The run stopped the search.");
    });
    const res = call();
    await asked.promise;
    const signal = search.mock.calls[0]![1]!;
    expect(signal.aborted).toBe(false);
    stop();
    expect(signal.aborted).toBe(true);
    const done = await res;
    expect(done.isError).toBe(true);
    expect(text(done)).toBe(STOPPED_TEXT);
  });

  it("search_web: the abort of the tool call also aborts the signal of the search", async () => {
    const { search, call } = searchSetup();
    const handler = new AbortController();
    expect((await call({ signal: handler.signal })).isError).toBeUndefined();
    const signal = search.mock.calls[0]![1]!;
    expect(signal.aborted).toBe(false);
    handler.abort();
    expect(signal.aborted).toBe(true);
  });
});
