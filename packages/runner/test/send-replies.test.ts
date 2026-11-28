import { describe, expect, it } from "vitest";
import { ApiRequestError, type ReplyRound } from "@watchtower/contract";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import {
  deferred,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  MAIN_SHA,
  PUSH_SHA,
  replyRound,
  result,
  run,
  TEST_LEASE,
  wakeup,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

const WORKTREE = "/repo/.worktrees/wt-12";
const BRANCH = "greg/wt-12";
const PR_URL = "https://github.com/buzdyk/watchtower/pull/9";
const send = wakeup({ id: "wk1", reason: "send-replies", refId: "rr1" });

// The answer run run1 has a round rr1 in sending. The PR head is the pinned head of the round, and the worktree
// HEAD is its push sha.
// The API stores the postedAt of each reply that the runner tells is posted.
function setup(
  round: ReplyRound = replyRound(),
  shared?: ReturnType<typeof fakeClient> & { github: ReturnType<typeof fakeGitHub> },
  over: Partial<RunnerDeps> = {},
) {
  const { fake, client, stored } = shared ?? fakeClient();
  const github = shared?.github ?? fakeGitHub();
  github.prHead.mockResolvedValue({ head: round.headSha, state: "OPEN" });
  github.head.mockImplementation(async ({ ref }) => (ref === "HEAD" ? round.pushSha : MAIN_SHA));
  fake.runs.get.mockResolvedValue(run({ kind: "answer", status: "done", worktree: WORKTREE, branch: BRANCH }));
  fake.watches.replyRounds.mockImplementation(async () => [stored(round)]);
  const q = fakeQuery(async function* () {
    yield result();
  });
  const logs: string[] = [];
  const worktrees = fakeWorktrees(WORKTREE);
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(),
    github,
    worktrees,
    log: (line) => logs.push(line),
    ...over,
  });
  async function poll(): Promise<void> {
    fake.wakeups.pending.mockResolvedValueOnce([send]);
    await runner.poll();
    await runner.idle();
  }
  return { fake, client, stored, github, worktrees, runner, logs, calls: q.calls, poll };
}

describe("send-replies", () => {
  it("checks the heads, pushes the push sha, posts each reply, resolves the threads with resolve and ends the round sent", async () => {
    const { fake, github, runner, calls, poll } = setup();
    await poll();
    expect(calls).toHaveLength(0);
    expect(github.prHead).toHaveBeenCalledWith({ cwd: WORKTREE, url: PR_URL });
    expect(github.pushHead).toHaveBeenCalledWith({ cwd: WORKTREE, branch: BRANCH, sha: PUSH_SHA });
    expect(github.replyToThread.mock.calls).toEqual([
      [{ cwd: WORKTREE, threadId: "PRRT_1", body: "Fixed in 1." }],
      [{ cwd: WORKTREE, threadId: "PRRT_2", body: "It is on purpose." }],
    ]);
    expect(github.resolveThread.mock.calls).toEqual([[{ cwd: WORKTREE, threadId: "PRRT_1" }]]);
    expect(github.pushHead.mock.invocationCallOrder[0]).toBeLessThan(github.replyToThread.mock.invocationCallOrder[0]!);
    // The API gets each post before the resolve of its thread and before the next post.
    expect(fake.replyRounds.posted.mock.calls).toEqual([
      ["rr1", { wakeupId: "wk1", replyId: "reply1" }],
      ["rr1", { wakeupId: "wk1", replyId: "reply2" }],
    ]);
    const order = (fn: { mock: { invocationCallOrder: number[] } }, i: number) => fn.mock.invocationCallOrder[i]!;
    expect(order(github.replyToThread, 0)).toBeLessThan(order(fake.replyRounds.posted, 0));
    expect(order(fake.replyRounds.posted, 0)).toBeLessThan(order(github.resolveThread, 0));
    expect(order(github.resolveThread, 0)).toBeLessThan(order(github.replyToThread, 1));
    expect(order(github.replyToThread, 1)).toBeLessThan(order(fake.replyRounds.posted, 1));
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "sent",
      posted: ["reply1", "reply2"],
    });
    await runner.stop();
  });

  it("does not push when the push sha is the pinned head", async () => {
    const { fake, github, runner, poll } = setup(replyRound({ pushSha: MAIN_SHA }));
    await poll();
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.replyToThread).toHaveBeenCalledTimes(2);
    expect(fake.replyRounds.finish).toHaveBeenCalledWith("rr1", expect.objectContaining({ status: "sent" }));
    await runner.stop();
  });

  it("resolves a reply with no body and does not post it", async () => {
    const round = replyRound();
    round.replies[0] = { ...round.replies[0]!, body: "", triage: "answer" };
    const { fake, github, runner, poll } = setup(round);
    await poll();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_2"]);
    expect(github.resolveThread).toHaveBeenCalledWith({ cwd: WORKTREE, threadId: "PRRT_1" });
    expect(fake.replyRounds.finish).toHaveBeenCalledWith("rr1", expect.objectContaining({ posted: ["reply1", "reply2"] }));
    await runner.stop();
  });

  it("pushes and posts nothing when the PR moved since the pinned head", async () => {
    const { fake, github, runner, poll } = setup();
    github.prHead.mockResolvedValue({ head: "c".repeat(40), state: "OPEN" });
    await poll();
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.replyToThread).not.toHaveBeenCalled();
    expect(github.resolveThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The PR moved since aaaaaaa. Start a new answer round.",
      posted: [],
    });
    await runner.stop();
  });

  it.each([
    ["MERGED", "merged"],
    ["CLOSED", "closed"],
  ] as const)("pushes and posts nothing when the PR is %s, and fails the round", async (state, told) => {
    const { fake, github, runner, poll } = setup();
    github.prHead.mockResolvedValue({ head: MAIN_SHA, state });
    await poll();
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.replyToThread).not.toHaveBeenCalled();
    expect(github.resolveThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: `The PR is ${told}. The send posts and resolves nothing more.`,
      posted: [],
    });
    await runner.stop();
  });

  it("pushes and posts nothing when the worktree moved since the drafts were saved", async () => {
    const { fake, github, runner, poll } = setup();
    github.head.mockResolvedValue("d".repeat(40));
    await poll();
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.replyToThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The worktree moved since the drafts were saved.",
      posted: [],
    });
    await runner.stop();
  });

  it("posts nothing when the push fails, and fails the round with the error", async () => {
    const { fake, github, runner, poll } = setup();
    github.pushHead.mockRejectedValueOnce(new Error("git push failed: rejected: non-fast-forward"));
    await poll();
    expect(github.replyToThread).not.toHaveBeenCalled();
    expect(github.resolveThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "git push failed: rejected: non-fast-forward",
      posted: [],
    });
    await runner.stop();
  });

  it("stops at a failed post, fails the round with the error and keeps the replies that went out", async () => {
    const round = replyRound();
    round.replies.push({ ...round.replies[1]!, id: "reply3", threadId: "PRRT_3", body: "Third." });
    const { fake, github, runner, poll } = setup(round);
    github.replyToThread.mockResolvedValueOnce().mockRejectedValueOnce(new Error("gh api failed: HTTP 502"));
    await poll();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1", "PRRT_2"]);
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "gh api failed: HTTP 502",
      posted: ["reply1"],
    });
    await runner.stop();
  });

  it("sends a failed round again after its push: the PR head is the push sha, and only the unposted replies go out", async () => {
    const round = replyRound();
    round.replies[0] = { ...round.replies[0]!, postedAt: round.createdAt };
    const { fake, github, runner, poll } = setup(round);
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    await poll();
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_2"]);
    // The resolve of the posted reply goes again: a resolve of a resolved thread changes nothing.
    expect(github.resolveThread.mock.calls).toEqual([[{ cwd: WORKTREE, threadId: "PRRT_1" }]]);
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "sent",
      posted: ["reply2"],
    });
    await runner.stop();
  });

  it("does not post a dropped reply, and does not resolve its thread", async () => {
    const round = replyRound();
    round.replies[0] = { ...round.replies[0]!, dropped: true };
    const { fake, github, runner, poll } = setup(round);
    await poll();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_2"]);
    expect(github.resolveThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledWith("rr1", expect.objectContaining({ status: "sent", posted: ["reply2"] }));
    await runner.stop();
  });

  it("fails the round when a failed resolve leaves no reply to post, and the next send resolves the thread", async () => {
    const round = replyRound();
    round.replies = [round.replies[0]!];
    const { fake, github, runner, logs, poll } = setup(round);
    github.resolveThread.mockRejectedValueOnce(new Error("gh api failed: Resource not accessible"));
    await poll();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "gh api failed: Resource not accessible",
      posted: ["reply1"],
    });
    expect(logs).toEqual([]);
    // The API keeps the posted reply, and the user sends the failed round again.
    const again = replyRound();
    again.replies = [{ ...again.replies[0]!, postedAt: again.createdAt }];
    fake.watches.replyRounds.mockResolvedValue([again]);
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    fake.wakeups.pending.mockResolvedValueOnce([{ ...send, id: "wk2" }]);
    await runner.poll();
    await runner.idle();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1"]);
    expect(github.resolveThread.mock.calls).toEqual([
      [{ cwd: WORKTREE, threadId: "PRRT_1" }],
      [{ cwd: WORKTREE, threadId: "PRRT_1" }],
    ]);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk2", status: "sent", posted: [] });
    await runner.stop();
  });

  it("fails the round when a check fails on a send whose only work left is a resolve", async () => {
    const round = replyRound();
    round.replies = [{ ...round.replies[0]!, postedAt: round.createdAt }];
    const { fake, github, runner, poll } = setup(round);
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    github.head.mockResolvedValue("e".repeat(40));
    await poll();
    expect(github.resolveThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The worktree moved since the drafts were saved.",
      posted: [],
    });
    await runner.stop();
  });

  it("fails the round when a reply posted and its resolve failed while another reply is left", async () => {
    const { fake, github, runner, poll } = setup();
    github.resolveThread.mockRejectedValueOnce(new Error("gh api failed: HTTP 502"));
    await poll();
    expect(github.replyToThread).toHaveBeenCalledTimes(1);
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "gh api failed: HTTP 502",
      posted: ["reply1"],
    });
    await runner.stop();
  });

  it("resolves the thread of a posted reply on the next send when its resolve failed", async () => {
    const { fake, github, runner, poll } = setup();
    github.resolveThread.mockRejectedValueOnce(new Error("gh api failed: HTTP 502"));
    await poll();
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", expect.objectContaining({ status: "failed", posted: ["reply1"] }));
    // The API keeps the posted reply, and the user sends the failed round again.
    const again = replyRound();
    again.replies[0] = { ...again.replies[0]!, postedAt: again.createdAt };
    fake.watches.replyRounds.mockResolvedValue([again]);
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    fake.wakeups.pending.mockResolvedValueOnce([{ ...send, id: "wk2" }]);
    await runner.poll();
    await runner.idle();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1", "PRRT_2"]);
    expect(github.resolveThread.mock.calls).toEqual([
      [{ cwd: WORKTREE, threadId: "PRRT_1" }],
      [{ cwd: WORKTREE, threadId: "PRRT_1" }],
    ]);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk2", status: "sent", posted: ["reply2"] });
    await runner.stop();
  });

  it("pushes the checked push sha, not HEAD, when another run of the watch commits after the check", async () => {
    const round = replyRound();
    const { github, runner, poll } = setup(round);
    github.head.mockResolvedValueOnce(round.pushSha).mockResolvedValue("e".repeat(40));
    await poll();
    expect(github.pushHead).toHaveBeenCalledExactlyOnceWith({ cwd: WORKTREE, branch: BRANCH, sha: round.pushSha });
    await runner.stop();
  });

  it("waits for the slot of the sweep that runs before it checks the worktree, and then sends in the worktree that make worktree makes", async () => {
    // A slot of the sweep runs: it removes the worktree, and ends at endSlot.
    let endSlot!: () => void;
    let slot: Promise<void> | undefined = new Promise<void>((r) => (endSlot = r));
    const { fake, github, worktrees, runner } = setup(replyRound(), undefined, {
      stacks: { sweep: async () => {}, stop: () => {}, slot: () => slot },
    });
    worktrees.present.mockResolvedValue(false);
    fake.wakeups.pending.mockResolvedValueOnce([send]);
    await runner.poll();
    await new Promise((r) => setTimeout(r, 20));
    expect(worktrees.present).not.toHaveBeenCalled();
    expect(github.prHead).not.toHaveBeenCalled();
    endSlot();
    slot = undefined;
    await runner.idle();
    expect(worktrees.present).toHaveBeenCalledWith(WORKTREE);
    expect(worktrees.ensureWorktree).toHaveBeenCalledExactlyOnceWith({ key: "WT-12", runId: expect.any(String), branch: BRANCH, fetched: true });
    expect(github.prHead).toHaveBeenCalledWith({ cwd: WORKTREE, url: PR_URL });
    await runner.stop();
  });

  it("makes the worktree again with make worktree before the send when the sweep removed it, and sends there", async () => {
    const { fake, github, worktrees, runner, poll } = setup();
    // The sweep removed the worktree of the done watch, and make worktree makes it at another path.
    const made = "/repo/.worktrees/wt-12-again";
    worktrees.present.mockResolvedValue(false);
    worktrees.ensureWorktree.mockResolvedValue(made);
    await poll();
    expect(worktrees.present).toHaveBeenCalledWith(WORKTREE);
    // A send of replies gives make worktree and the fetch no signal (WT-709).
    expect(worktrees.ensureWorktree).toHaveBeenCalledExactlyOnceWith({ key: "WT-12", runId: expect.any(String), branch: BRANCH, fetched: true });
    expect(github.fetch.mock.calls.map(([input]) => input)).toContainEqual({ cwd: "/repo" });
    expect(github.fetch.mock.calls.every(([input]) => !("signal" in input))).toBe(true);
    expect(worktrees.ensureWorktree.mock.invocationCallOrder[0]).toBeLessThan(github.prHead.mock.invocationCallOrder[0]!);
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { worktree: made });
    expect(github.prHead).toHaveBeenCalledWith({ cwd: made, url: PR_URL });
    expect(github.pushHead).toHaveBeenCalledWith({ cwd: made, branch: BRANCH, sha: PUSH_SHA });
    expect(github.replyToThread).toHaveBeenCalledWith({ cwd: made, threadId: "PRRT_1", body: "Fixed in 1." });
    await runner.stop();
  });

  it("fails the round and posts nothing when make worktree fails for a worktree that the sweep removed", async () => {
    const { fake, github, worktrees, runner, poll } = setup();
    worktrees.present.mockResolvedValue(false);
    worktrees.ensureWorktree.mockRejectedValue(new Error("make worktree NAME=wt-12 failed: boom"));
    await poll();
    expect(github.prHead).not.toHaveBeenCalled();
    expect(github.replyToThread).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "make worktree NAME=wt-12 failed: boom",
      posted: [],
    });
    await runner.stop();
  });

  it("fails the round and runs no make worktree when the missing worktree is outside the .worktrees/ of the repo", async () => {
    const { fake, github, worktrees, runner, poll } = setup();
    fake.runs.get.mockResolvedValue(run({ kind: "answer", status: "done", worktree: "/old/.worktrees/wt-12", branch: BRANCH }));
    worktrees.present.mockResolvedValue(false);
    await poll();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(github.prHead).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The worktree /old/.worktrees/wt-12 of the run is gone, and it is not in /repo/.worktrees/: make worktree does not make it again.",
      posted: [],
    });
    await runner.stop();
  });

  it("does not run make worktree before the send when the worktree is there", async () => {
    const { worktrees, runner, poll } = setup();
    await poll();
    expect(worktrees.present).toHaveBeenCalledWith(WORKTREE);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("fails the round and reads no PR head when the run of the round has no worktree", async () => {
    const { fake, github, runner, poll } = setup();
    fake.runs.get.mockResolvedValue(run({ kind: "answer", status: "done", worktree: null, branch: BRANCH }));
    await poll();
    expect(github.prHead).not.toHaveBeenCalled();
    expect(fake.replyRounds.finish).toHaveBeenCalledExactlyOnceWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The run of the round has no worktree.",
      posted: [],
    });
    await runner.stop();
  });

  it("ends the round sent when the end of a full send fails and the PR merges before the next pass", async () => {
    const { fake, github, runner, poll } = setup();
    fake.replyRounds.finish.mockRejectedValueOnce(new Error("fetch failed"));
    await poll();
    expect(github.resolveThread).toHaveBeenCalledTimes(1);
    // Each reply went out and each resolve went: the check of the next pass fails, but no work is left.
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "MERGED" });
    await poll();
    expect(github.resolveThread).toHaveBeenCalledTimes(1);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk1", status: "sent", posted: ["reply1", "reply2"] });
    await runner.stop();
  });

  it("does not post a reply two times when the end of the send fails and the next poll tries again", async () => {
    const { fake, github, runner, logs, poll } = setup();
    fake.replyRounds.finish.mockRejectedValueOnce(new Error("fetch failed"));
    await poll();
    expect(logs.some((l) => l.startsWith("send the replies of round rr1: Error: fetch failed"))).toBe(true);
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    await poll();
    expect(github.pushHead).toHaveBeenCalledTimes(1);
    expect(github.replyToThread).toHaveBeenCalledTimes(2);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", {
      wakeupId: "wk1",
      status: "sent",
      posted: ["reply1", "reply2"],
    });
    await runner.stop();
  });

  it("does not post a reply two times when the runner restarts after the posts and before the end of the send", async () => {
    const shared = { ...fakeClient(), github: fakeGitHub() };
    const first = setup(replyRound(), shared);
    shared.fake.replyRounds.finish.mockRejectedValueOnce(new Error("fetch failed"));
    await first.poll();
    await first.runner.stop();
    // A new runner process: the wakeup is pending, and the API has the postedAt of each posted reply.
    const second = setup(replyRound(), shared);
    shared.github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    await second.poll();
    expect(shared.github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1", "PRRT_2"]);
    expect(shared.fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk1", status: "sent", posted: [] });
    await second.runner.stop();
  });

  it("does not post a reply two times when the pass stops after one post and a new runner sends the round", async () => {
    const shared = { ...fakeClient(), github: fakeGitHub() };
    const first = setup(replyRound(), shared);
    // The pass stops after the first post: the second post fails, and the end of the send fails too.
    shared.github.replyToThread.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("killed"));
    shared.fake.replyRounds.finish.mockRejectedValueOnce(new Error("fetch failed"));
    await first.poll();
    await first.runner.stop();
    expect(shared.fake.replyRounds.posted).toHaveBeenCalledExactlyOnceWith("rr1", { wakeupId: "wk1", replyId: "reply1" });
    // A new runner process: the wakeup is pending, and only the API knows that reply1 is posted.
    const second = setup(replyRound(), shared);
    shared.github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    await second.poll();
    expect(shared.github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1", "PRRT_2", "PRRT_2"]);
    expect(shared.fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk1", status: "sent", posted: ["reply2"] });
    await second.runner.stop();
  });

  it("stops the send and fails the round when the API does not record a post, and does not post the reply again", async () => {
    const { fake, github, runner, poll } = setup();
    fake.replyRounds.posted.mockRejectedValueOnce(new Error("fetch failed"));
    fake.replyRounds.finish.mockRejectedValueOnce(new Error("fetch failed"));
    await poll();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1"]);
    // The resolve of the posted reply goes: it posts nothing.
    expect(github.resolveThread.mock.calls).toEqual([[{ cwd: WORKTREE, threadId: "PRRT_1" }]]);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", {
      wakeupId: "wk1",
      status: "failed",
      error: "The API did not record the reply to PRRT_1: fetch failed",
      posted: ["reply1"],
    });
    // The end of the send failed too, so the wakeup is pending. The runner keeps the post, and does not post again.
    github.prHead.mockResolvedValue({ head: PUSH_SHA, state: "OPEN" });
    await poll();
    expect(github.replyToThread.mock.calls.map(([c]) => c.threadId)).toEqual(["PRRT_1", "PRRT_2"]);
    expect(fake.replyRounds.finish).toHaveBeenLastCalledWith("rr1", { wakeupId: "wk1", status: "sent", posted: ["reply1", "reply2"] });
    await runner.stop();
  });

  it("is done when the API already ended the send: a lost response gives 409", async () => {
    const { fake, runner, logs, poll } = setup();
    fake.replyRounds.finish.mockRejectedValueOnce(new ApiRequestError(409, { error: "the send of the wakeup already ended" }));
    await poll();
    expect(logs).toEqual([]);
    await runner.stop();
  });

  it("runs one send of the run at a time: a poll during a send starts no second send", async () => {
    const { fake, github, runner } = setup();
    const gate = deferred();
    github.prHead.mockImplementationOnce(async () => {
      await gate.promise;
      return { head: MAIN_SHA, state: "OPEN" };
    });
    fake.wakeups.pending.mockResolvedValueOnce([send]);
    await runner.poll();
    fake.wakeups.pending.mockResolvedValueOnce([send]);
    await runner.poll();
    gate.resolve();
    await runner.idle();
    expect(github.prHead).toHaveBeenCalledTimes(1);
    expect(fake.replyRounds.finish).toHaveBeenCalledTimes(1);
    await runner.stop();
  });
});
