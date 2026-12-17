import { describe, expect, it, vi } from "vitest";
import { createGitHub, HeadMovedError, MergePendingError, MergeRetryError } from "../src/github.ts";
import { MERGE_POLL_INTERVAL_MS, MERGE_POLL_LIMIT_MS } from "../src/merge-async.ts";
import type { ExecFn } from "../src/worktree.ts";

const env = { GH_TOKEN: "gh-secret", PATH: "/bin" };
const url = "https://github.com/o/r/pull/9";
const head = "c".repeat(40);
const moved = "d".repeat(40);
const uuid = "0b9c2a2e-5a4f-4c57-9d0e-3d1f4a1c7e11";

// The reads, as gh gave them for buzdyk/asgn-01-pixelforge#9: position 2 of the stack 11, above #8. For a PR with no
// stack key, gh prints "null" for the filter .stack | tojson, and an empty line for the filter .stack.
const STACK_FILTER = ".stack | tojson";
const STACK_PRS_FILTER = '[.pull_requests[] | {number} + (if has("merged_at") then {merged_at} else {} end)]';
const STACK = '{"base":{"ref":"main","sha":null},"id":4384901,"number":11,"position":2,"size":2}\n';
const below = (mergedAt: string | null) => `[{"number":8,"merged_at":${JSON.stringify(mergedAt)}},{"number":9,"merged_at":null}]\n`;
const MERGED_BELOW = below("2026-12-01T08:16:00Z");
// The responses of the merge. Only their structure (status, details.uuid, details.expected_head_sha, details.message
// and details.sha) is from the REST docs of GitHub: the message texts are examples.
const result = (status: string, details: Record<string, unknown>) => JSON.stringify({ status, details });
const PENDING = result("pending", { message: "Merge request is pending.", uuid, merge_method: "merge", merge_action: "direct_merge", expected_head_sha: head });
const MERGED = result("merged", { message: "Pull Request successfully merged", sha: "e".repeat(40) });
const ENQUEUED = result("enqueued", { message: "Pull Request added to the merge queue" });
const FAILED = result("failed", { message: "Repository rule violations found: 2 of 2 required status checks are expected." });

// A response of gh that is not 2xx: gh prints the body on stdout and the HTTP status on stderr, and exits with 1. With
// a top-level message in the body, gh prints "gh: <message> (HTTP <status>)". With none, also for a body that is not
// JSON, it prints "gh: HTTP <status>" with no parentheses.
const http = (status: number, body = "") => {
  let message: unknown;
  try {
    message = (JSON.parse(body) as { message?: unknown } | null)?.message;
  } catch {
    message = undefined;
  }
  const stderr = typeof message === "string" && message ? `gh: ${message} (HTTP ${status})` : `gh: HTTP ${status}`;
  return Object.assign(new Error("exit 1"), { stdout: body, stderr });
};
const NOT_FOUND = '{"message":"Not Found","status":"404"}';
const BAD_GATEWAY = "<html><body><h1>502 Bad Gateway</h1></body></html>";

type Reply = string | Error;
// A fake gh. Each key gives the reply of one call, or the replies of its calls in order: the last reply repeats.
function setup(replies: { stack?: Reply; stacks?: Reply; head?: Reply; put?: Reply; poll?: Reply | Reply[]; merge?: Reply }) {
  let polls = 0;
  const exec = vi.fn<ExecFn>(async (_file, args) => {
    const path = args[0] === "api" ? args.find((a) => a.startsWith("repos/"))! : "";
    let reply: Reply | undefined;
    if (args[0] === "pr" && args[1] === "merge") reply = replies.merge ?? "";
    else if (args.includes("PUT")) reply = replies.put;
    else if (path === "repos/o/r/pulls/9" && args.at(-1) === ".stack") reply = "\n";
    else if (path === "repos/o/r/pulls/9" && args.at(-1) === STACK_FILTER) reply = replies.stack ?? STACK;
    else if (path === "repos/o/r") reply = '["o/r","main"]\n';
    else if (path === "repos/o/r/pulls/9" && args.at(-1) === ".head.sha") reply = replies.head ?? `${head}\n`;
    else if (path === "repos/o/r/stacks/11") reply = replies.stacks ?? MERGED_BELOW;
    else if (path === `repos/o/r/pulls/9/merge-async/${uuid}`) {
      const list = Array.isArray(replies.poll) ? replies.poll : [replies.poll];
      reply = list[Math.min(polls++, list.length - 1)];
    }
    if (reply === undefined) throw new Error(`no reply for gh ${args.join(" ")}`);
    if (reply instanceof Error) throw reply;
    return { stdout: reply, stderr: "" };
  });
  const delay = vi.fn(async (_ms: number) => {});
  const github = createGitHub({ env, exec, delay });
  const calls = () => exec.mock.calls.map(([, args]) => args.join(" "));
  const sent = (text: string) => calls().filter((c) => c.includes(text)).length;
  return { exec, delay, calls, sent, github, merge: () => github.mergePr({ cwd: "/repo", url, headSha: head }).then(() => "merged", (e: unknown) => e as Error) };
}

const PUT = `api -X PUT repos/o/r/pulls/9/merge-async -f merge_method=merge -f merge_action=direct_merge -f sha=${head}`;

describe("mergePr of a PR in no stack", () => {
  it("merges with a merge commit at the head that the rule read, and calls no async merge", async () => {
    const { exec, calls, merge } = setup({ stack: "null\n" });
    expect(await merge()).toBe("merged");
    expect(calls()).toEqual([`api repos/o/r/pulls/9 --jq ${STACK_FILTER}`, `pr merge ${url} --merge --match-head-commit ${head}`]);
    expect(exec).toHaveBeenLastCalledWith("gh", ["pr", "merge", url, "--merge", "--match-head-commit", head], { cwd: "/repo", env });
  });

  it("throws HeadMovedError when GitHub refuses a moved head, and a plain error for another failure", async () => {
    const text = "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)";
    const err = await setup({ stack: "null\n", merge: Object.assign(new Error("exit 1"), { stderr: text }) }).merge();
    expect(err).toBeInstanceOf(HeadMovedError);
    expect((err as Error).message).toBe(`the head of ${url} is not ${head}: ${text}`);
    const refused = "Pull request is not mergeable: the base branch policy prohibits the merge.";
    const other = await setup({ stack: "null\n", merge: Object.assign(new Error("exit 1"), { stderr: refused }) }).merge();
    expect(other).not.toBeInstanceOf(HeadMovedError);
    expect((other as Error).message).toBe(`gh pr merge failed: ${refused}`);
  });
});

describe("mergePr of a PR of a stack", () => {
  it.each<[string, Parameters<typeof setup>[0], string]>([
    ["the read of the stack of the PR fails", { stack: http(502, BAD_GATEWAY) }, "the runner cannot read the stack of PR #9: gh: HTTP 502"],
    ["the stack of the PR is not JSON", { stack: "<html>" }, 'GitHub gave the stack "<html>" for PR #9: the runner does not know this shape'],
    // An empty line is not "no stack": gh prints null for a PR in no stack.
    ["the read of the stack of the PR prints an empty line", { stack: "\n" }, 'GitHub gave the stack "" for PR #9: the runner does not know this shape'],
    ["the stack of the PR has no number", { stack: '{"id":4384901,"position":2}' }, 'GitHub gave the stack {"id":4384901,"position":2} for PR #9: the runner does not know this shape'],
    ["the read of the stack fails", { stacks: http(404, NOT_FOUND) }, "the runner cannot read the stack 11 of PR #9: gh: Not Found (HTTP 404)"],
    ["the PR is not at its position in the stack", { stacks: '[{"number":9,"merged_at":null}]' }, "with PR #9 at position 2: the runner does not know this shape"],
    // What gh prints with the filter for {"pull_requests":[{"number":8,"state":"closed"},{"number":9,"state":"open","merged_at":null}]}.
    ["a PR of the stack has no merged_at", { stacks: '[{"number":8},{"number":9,"merged_at":null}]\n' }, "the runner does not know this shape"],
    // The trap: the async merge also merges each open PR below. A closed PR below is not merged too.
    ["a PR below is not merged", { stacks: below(null) }, "PR #9 is in a stack above PR #8, which is not merged: the async merge also merges each open PR below"],
  ])("refuses with no merge call when %s", async (_name, replies, reason) => {
    const { sent, merge } = setup(replies);
    const err = await merge();
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(HeadMovedError);
    expect(err).not.toBeInstanceOf(MergePendingError);
    expect((err as Error).message).toContain(reason);
    // A PR below that is not merged and a failed read can pass on a later check. An unknown shape cannot.
    expect(err instanceof MergeRetryError).toBe(!reason.includes("does not know this shape"));
    expect(sent("PUT")).toBe(0);
    expect(sent("pr merge")).toBe(0);
  });

  it.each<[string, Parameters<typeof setup>[0], number]>([
    ["PUT gives 202, and the second read of the result gives merged", { put: PENDING, poll: [PENDING, MERGED] }, 2],
    ["PUT gives 409 with the uuid of the pending merge", { put: http(409, PENDING), poll: MERGED }, 1],
    ["PUT gives 409 with the uuid and no status", { put: http(409, JSON.stringify({ details: { uuid, expected_head_sha: head } })), poll: MERGED }, 1],
    ["PUT gives 200 with merged", { put: MERGED }, 0],
  ])("merges through the async merge with the head as sha when %s", async (_name, replies, polls) => {
    const { calls, delay, sent, merge } = setup(replies);
    expect(await merge()).toBe("merged");
    expect(calls().slice(0, 3)).toEqual([`api repos/o/r/pulls/9 --jq ${STACK_FILTER}`, `api repos/o/r/stacks/11 --jq ${STACK_PRS_FILTER}`, PUT]);
    expect(sent(`merge-async/${uuid}`)).toBe(polls);
    expect(delay.mock.calls).toEqual(Array.from({ length: polls }, () => [MERGE_POLL_INTERVAL_MS]));
    expect(sent("pr merge")).toBe(0);
  });

  const rule = "Repository rule violations found: 2 of 2 required status checks are expected.";
  it.each<[string, Parameters<typeof setup>[0], string]>([
    ["the poll gives failed", { put: PENDING, poll: FAILED }, rule],
    ["PUT gives 400 with failed", { put: http(400, FAILED) }, rule],
    // The status failed of the body wins over a stderr with no HTTP status.
    ["PUT gives failed, and gh prints no HTTP status", { put: Object.assign(new Error("exit 1"), { stdout: FAILED, stderr: "gh: exit" }) }, rule],
    // The reason of a failed read after a 409 is not the stderr of the PUT.
    ["the poll after a 409 gives failed with no message", { put: http(409, PENDING), poll: result("failed", {}) }, 'GitHub gave the status "failed"'],
    // gh prints "gh: HTTP 409" for this body: the 409 has no uuid, so the runner cannot read a pending merge.
    ["PUT gives 409 with no uuid", { put: http(409, JSON.stringify({ details: {} })) }, "gh: HTTP 409"],
    ["PUT gives 403 with no result", { put: http(403, '{"message":"Resource not accessible by personal access token"}') }, "gh: Resource not accessible by personal access token (HTTP 403)"],
    // A response with an HTTP status is not "no response": the reason is what gh printed.
    ["PUT gives 502 with an HTML body", { put: http(502, BAD_GATEWAY) }, "gh: HTTP 502"],
    ["PUT gives a status that the runner does not know", { put: result("paused", {}) }, 'GitHub gave the status "paused"'],
    ["the pending merge of a 409 is for another head", { put: http(409, PENDING.replace(head, moved)) }, `a pending async merge (${uuid}) is for the head ${moved}`],
  ])("refuses with the reason of GitHub, or throws HeadMovedError when the head moved: %s", async (_name, replies, reason) => {
    const same = await setup(replies).merge();
    expect(same).not.toBeInstanceOf(HeadMovedError);
    expect((same as Error).message).toBe(`the async merge of PR #9 failed: ${reason}`);
    // A failed read of the head is not a moved head.
    expect((await setup({ ...replies, head: http(502) }).merge()) as Error).not.toBeInstanceOf(HeadMovedError);
    const other = await setup({ ...replies, head: `${moved}\n` }).merge();
    expect(other).toBeInstanceOf(HeadMovedError);
    expect((other as Error).message).toBe(`the head of PR #9 is not ${head}: ${reason}`);
  });

  it("refuses a PR that the async merge put in a merge queue", async () => {
    const err = await setup({ put: PENDING, poll: ENQUEUED }).merge();
    expect(err).not.toBeInstanceOf(MergePendingError);
    expect((err as Error).message).toBe("the async merge put the PR in a merge queue: PR #9 is not merged");
  });

  it("throws MergePendingError when the merge is still pending at the time limit, or the read of the result fails", async () => {
    const { delay, sent, merge } = setup({ put: PENDING, poll: PENDING });
    const err = await merge();
    expect(err).toBeInstanceOf(MergePendingError);
    expect((err as Error).message).toBe(`the async merge ${uuid} of PR #9 is still pending after 60 s`);
    expect(delay).toHaveBeenCalledTimes(MERGE_POLL_LIMIT_MS / MERGE_POLL_INTERVAL_MS);
    expect(sent(`merge-async/${uuid}`)).toBe(MERGE_POLL_LIMIT_MS / MERGE_POLL_INTERVAL_MS);
    const unread = await setup({ put: PENDING, poll: http(502, BAD_GATEWAY) }).merge();
    expect(unread).toBeInstanceOf(MergePendingError);
    expect((unread as Error).message).toBe(`the runner cannot read the async merge ${uuid} of PR #9: gh: HTTP 502`);
  });

  // GitHub can have the merge: the result is not known, so this is no hold.
  it.each<[string, Parameters<typeof setup>[0], string]>([
    ["PUT gets no HTTP response", { put: Object.assign(new Error("exit 1"), { stderr: "timed out" }) }, "timed out"],
    ["PUT gives 202 with pending and no uuid", { put: result("pending", {}) }, "GitHub gave the status pending with no uuid"],
  ])("throws MergePendingError, and does not read the head, when %s", async (_name, replies, reason) => {
    const { sent, merge } = setup(replies);
    const err = await merge();
    expect(err).toBeInstanceOf(MergePendingError);
    expect((err as Error).message).toBe(`the runner does not know the result of the async merge of PR #9: ${reason}`);
    expect(sent(".head.sha")).toBe(0);
  });

  // Only a failed merge clears the entry of the repo. A pending merge and a merge that the runner did not send do not.
  it.each<[string, Parameters<typeof setup>[0], number]>([
    ["a failed async merge", { put: http(400, FAILED) }, 2],
    ["an async merge that is still pending", { put: PENDING, poll: PENDING }, 1],
    ["a PR below that is not merged", { stacks: below(null) }, 1],
  ])("reads the repo again only after a failed merge: %s", async (_name, replies, reads) => {
    const { github, calls, merge } = setup(replies);
    await github.repoInfo({ cwd: "/repo", repo: "o/r" });
    expect(await merge()).toBeInstanceOf(Error);
    await github.repoInfo({ cwd: "/repo", repo: "o/r" });
    expect(calls().filter((c) => c.startsWith("api repos/o/r ")).length).toBe(reads);
  });
});
