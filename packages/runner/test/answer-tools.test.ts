import { describe, expect, it } from "vitest";
import { prOf } from "../src/pr-url.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear, RUN_CREATED_AT, RUNNER_ID } from "./fakes.ts";

const worktree = "/repo/.worktrees/wt-12";
const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
const headSha = "b".repeat(40);
const pushSha = "c".repeat(40);

function setup() {
  const { client, fake } = fakeClient();
  const linear = fakeLinear();
  const github = fakeGitHub();
  github.head.mockResolvedValue(pushSha);
  const toolset = createToolset({
    client,
    runId: "run1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github, base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github, cwd: "/repo" }) },
    handoff: { prUrl, answer: true },
    kind: "answer",
  });
  const call = (name: string, args: Record<string, unknown>) => toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  return { client: fake, linear, github, call, text, names: toolset.tools.map((t) => t.name) };
}

describe("the description of save_replies", () => {
  it("names the pinned head of /wt:answer-pr, the skill of the bundle", () => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const toolset = createToolset({
      client,
      runId: "run1",
      issue: "WT-12",
      linear,
      work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github: fakeGitHub(), base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github: fakeGitHub(), cwd: "/repo" }) },
      handoff: { prUrl, answer: true },
      kind: "answer",
    });
    const save = toolset.tools.find((t) => t.name === "save_replies")!;
    expect(save.description).toContain("the pinned PR head of /wt:answer-pr §1");
    expect(save.description).not.toMatch(/(^|\s)\/answer-pr/);
  });
});

const reply = (over: Record<string, unknown> = {}) => ({
  threadId: "PRRT_1",
  pr: 9,
  path: "packages/runner/src/gate.ts",
  label: "B1",
  triage: "fix",
  body: "B1 — Fixed in c0ffee1. The gate denies the push.\n\nTest: `gate.test.ts`.",
  resolve: true,
  ...over,
});

describe("answer tools", () => {
  it("give save_replies, and no push_branch, update_pr, open_pr or hand_back", () => {
    const { names } = setup();
    expect(names).toEqual(expect.arrayContaining(["save_replies", "comment", "ask_question", "record_extraction", "record_decision"]));
    for (const name of ["push_branch", "update_pr", "upload_proof", "save_issue_document", "open_pr", "hand_back"]) {
      expect(names).not.toContain(name);
    }
  });

  it("save_replies saves a round with the repo and the PR of the run, and the HEAD of the worktree", async () => {
    const { client, github, call, text } = setup();
    const replies = [reply(), reply({ threadId: "PRRT_2", pr: 8, path: null, label: null, triage: "file", body: "Filed as the extraction “Gate the curl writes”. The user files it from the watch.", resolve: false })];
    const res = await call("save_replies", { headSha, replies });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(text(res))).toEqual({ roundId: "round1" });
    expect(github.head).toHaveBeenCalledWith({ cwd: worktree, ref: "HEAD" });
    expect(client.runs.saveReplyRound).toHaveBeenCalledWith("run1", {
      repo: "buzdyk/watchtower",
      pr: 9,
      headSha,
      pushSha,
      replies,
    });
  });

  it("save_replies gives a tool error and saves nothing when the worktree has no HEAD", async () => {
    const { client, github, call, text } = setup();
    github.head.mockResolvedValueOnce(null);
    const res = await call("save_replies", { headSha, replies: [reply()] });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("has no HEAD commit");
    expect(client.runs.saveReplyRound).not.toHaveBeenCalled();
  });

  it("save_replies gives a tool error and saves nothing when the worktree has uncommitted changes", async () => {
    const { client, github, call, text } = setup();
    github.uncommitted.mockResolvedValueOnce([" M packages/runner/src/gate.ts"]);
    const res = await call("save_replies", { headSha, replies: [reply()] });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("uncommitted changes:  M packages/runner/src/gate.ts. Commit them on the current branch");
    expect(github.uncommitted).toHaveBeenCalledWith({ cwd: worktree });
    expect(client.runs.saveReplyRound).not.toHaveBeenCalled();
  });

  it("save_replies gives the error of the API as a tool error", async () => {
    const { client, call, text } = setup();
    client.runs.saveReplyRound.mockRejectedValueOnce(new Error("a newer run of the watch has a reply round"));
    const res = await call("save_replies", { headSha, replies: [reply()] });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("a newer run of the watch has a reply round");
  });

  it("save_replies refuses a short head sha, and saves nothing: the send compares the full sha", async () => {
    const { client, call, text } = setup();
    const res = await call("save_replies", { headSha: "abc1234", replies: [reply()] });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("a full git commit hash");
    expect(client.runs.saveReplyRound).not.toHaveBeenCalled();
  });

  it("save_replies refuses a reply with no body that does not resolve, and saves nothing", async () => {
    const { client, call } = setup();
    const res = await call("save_replies", { headSha, replies: [reply({ body: "", resolve: false })] });
    expect(res.isError).toBe(true);
    expect(client.runs.saveReplyRound).not.toHaveBeenCalled();
  });
});

describe("prOf", () => {
  it("gives the repo and the number of a GitHub PR URL", () => {
    expect(prOf("https://github.com/buzdyk/watchtower/pull/276")).toEqual({ repo: "buzdyk/watchtower", pr: 276 });
    expect(() => prOf("https://github.com/buzdyk/watchtower")).toThrow("is not the URL of a GitHub PR");
  });
});
