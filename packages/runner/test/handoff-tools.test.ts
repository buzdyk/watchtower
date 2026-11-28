import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { contentType } from "../src/handoff-tools.ts";
import { LinearLastingError } from "../src/linear.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { createToolset } from "../src/tools.ts";
import { BEFORE_RUN, fakeClient, fakeGitHub, fakeLinear, linearComment, review, RUN_CREATED_AT, RUNNER_ID } from "./fakes.ts";

const root = mkdtempSync(join(tmpdir(), "handoff-"));
const worktree = join(root, "wt");
mkdirSync(join(worktree, ".walkthrough"), { recursive: true });
writeFileSync(join(worktree, ".walkthrough", "01-chat.png"), Buffer.from([137, 80, 78, 71]));
writeFileSync(join(root, "secret.txt"), "outside");
symlinkSync(join(root, "secret.txt"), join(worktree, "escape.txt"));
writeFileSync(join(worktree, "out.log"), "curl -H 'Authorization: token gh-secret-123' ...");
writeFileSync(join(worktree, ".env.local"), "PORT=3000");
symlinkSync(join(worktree, ".env.local"), join(worktree, "proof.txt"));

const prUrl = "https://github.com/buzdyk/watchtower/pull/9";

function setup({
  handoff = true,
  merge = false,
  answer = false,
  secrets = { GH_TOKEN: "gh-secret-123" },
  kind,
  linear = fakeLinear(),
  log = () => {},
  signal,
  mask,
}: {
  handoff?: boolean;
  merge?: boolean;
  answer?: boolean;
  secrets?: Record<string, string>;
  kind?: RunKind;
  linear?: ReturnType<typeof fakeLinear>;
  log?: (message: string) => void;
  signal?: AbortSignal;
  mask?: (text: string) => string;
} = {}) {
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  const toolset = createToolset({
    client,
    runId: "run1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github, base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github, cwd: "/repo" }) },
    ...(handoff || merge || answer ? { handoff: { prUrl, merge, answer } } : {}),
    secrets,
    kind: kind ?? (merge ? "merge" : answer ? "answer" : handoff ? "handoff" : "dev"),
    log,
    ...(signal ? { signal } : {}),
    ...(mask ? { mask } : {}),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  return { toolset, client: fake, linear, github, call, text, names: toolset.tools.map((t) => t.name) };
}

describe("handoff tools", () => {
  // The api opens and closes a round only for a handoff run, so only a handoff run sees the reviewer tools.
  it("give open_review, post_finding, resolve_finding and close_review only to a handoff run, and get_review, list_reviews and answer_finding to each", () => {
    const reviewer = ["open_review", "post_finding", "resolve_finding", "close_review"];
    const each = ["get_review", "list_reviews", "answer_finding"];
    expect(setup().names).toEqual(expect.arrayContaining([...reviewer, ...each]));
    const others = {
      dev: setup({ handoff: false }),
      scoping: setup({ handoff: false, kind: "scoping" }),
      merge: setup({ merge: true }),
      answer: setup({ answer: true }),
      "handoff with merge": setup({ merge: true, kind: "handoff" }),
      "handoff with answer": setup({ answer: true, kind: "handoff" }),
    };
    for (const [kind, { names }] of Object.entries(others)) {
      expect(names.filter((n) => reviewer.includes(n)), kind).toEqual([]);
      expect(names, kind).toEqual(expect.arrayContaining(each));
    }
  });

  it("are only in a handoff toolset, which has no open_pr and its own hand_back", () => {
    const tools = ["push_branch", "update_pr", "upload_proof"];
    expect(setup().names).toEqual(
      expect.arrayContaining([...tools, "comment", "save_issue_document", "ask_question", "record_extraction", "link_adr"]),
    );
    expect(setup().names).not.toContain("open_pr");
    expect(setup().names.filter((n) => n === "hand_back")).toHaveLength(1);
    expect(setup().toolset.tools.find((t) => t.name === "hand_back")!.inputSchema).toHaveProperty("reason");
    expect(setup({ merge: true }).names).not.toContain("hand_back");
    expect(setup({ handoff: false }).names).toContain("hand_back");
    expect(setup({ handoff: false }).names).not.toContain("push_branch");
    expect(setup({ handoff: false }).names).not.toContain("update_pr");
    expect(setup({ handoff: false }).names).toContain("open_pr");
  });

  it("push_branch pushes HEAD to the branch of the run", async () => {
    const { github, call } = setup();
    const res = await call("push_branch", { branch: "main" });
    expect(res.isError).toBeUndefined();
    expect(github.pushHead).toHaveBeenCalledWith({ cwd: worktree, branch: "greg/wt-12" });
  });

  it("push_branch returns a non-fast-forward as a tool error", async () => {
    const { github, call, text } = setup();
    github.pushHead.mockRejectedValueOnce(new Error("git push failed: ! [rejected] HEAD -> greg/wt-12 (non-fast-forward)"));
    const res = await call("push_branch", {});
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("non-fast-forward");
  });

  it("update_pr sets the body first, then marks the PR ready", async () => {
    const { github, call } = setup();
    const res = await call("update_pr", { body: "## What\nNew body", ready: true });
    expect(res.isError).toBeUndefined();
    expect(github.setPrBody).toHaveBeenCalledWith({ cwd: worktree, url: prUrl, body: "## What\nNew body" });
    expect(github.markPrReady).toHaveBeenCalledWith({ cwd: worktree, url: prUrl });
    expect(github.setPrBody.mock.invocationCallOrder[0]!).toBeLessThan(github.markPrReady.mock.invocationCallOrder[0]!);
  });

  it("update_pr with only ready leaves the body", async () => {
    const { github, call } = setup();
    await call("update_pr", { ready: true });
    expect(github.setPrBody).not.toHaveBeenCalled();
    expect(github.markPrReady).toHaveBeenCalled();
  });

  it("update_pr with nothing to change is a tool error", async () => {
    const { github, call } = setup();
    expect((await call("update_pr", {})).isError).toBe(true);
    expect((await call("update_pr", { ready: false })).isError).toBe(true);
    expect(github.setPrBody).not.toHaveBeenCalled();
  });

  it.each([
    ["a handoff run", true],
    ["a dev run", false],
  ])("upload_proof in %s uploads a file of the worktree to the issue of the run and returns its URL", async (_run, handoff) => {
    const { linear, call, text } = setup({ handoff });
    const res = await call("upload_proof", { path: ".walkthrough/01-chat.png", title: "Chat, 1280x720" });
    expect(res.isError).toBeUndefined();
    expect(linear.uploadAttachment).toHaveBeenCalledWith({
      issue: "WT-12",
      filename: "01-chat.png",
      contentType: "image/png",
      data: expect.any(Buffer),
      title: "Chat, 1280x720",
    });
    expect(JSON.parse(text(res))).toEqual({ url: "https://uploads.linear.app/01-chat.png" });
  });

  it.each([
    ["an absolute path outside", join(root, "secret.txt")],
    ["a relative path outside", "../secret.txt"],
    ["a symlink out of the worktree", "escape.txt"],
    ["a missing file", "nope.png"],
    ["a directory", ".walkthrough", ".walkthrough is not a file."],
    ["an env file", ".env.local", ".env.local is an env file."],
    ["a link to an env file", "proof.txt", "proof.txt is an env file."],
    ["a file with the value of a secret", "out.log", "out.log contains the value of GH_TOKEN."],
  ])("upload_proof refuses %s", async (_case, path, reason = "") => {
    for (const handoff of [true, false]) {
      const { linear, call, text } = setup({ handoff });
      const res = await call("upload_proof", { path });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain(reason);
      expect(text(res)).not.toContain("gh-secret-123");
      expect(linear.uploadAttachment).not.toHaveBeenCalled();
    }
  });

  it("upload_proof is in a handoff and a dev run, and not in a merge, an answer, a scoping run or a chat", () => {
    expect(setup().names).toContain("upload_proof");
    expect(setup({ handoff: false }).names).toContain("upload_proof");
    expect(setup({ merge: true }).names).not.toContain("upload_proof");
    expect(setup({ answer: true }).names).not.toContain("upload_proof");
    expect(setup({ handoff: false, kind: "scoping" }).names).not.toContain("upload_proof");
    expect(setup({ handoff: false, kind: "chat" }).names).not.toContain("upload_proof");
  });

  it("upload_proof of a dev run says to delete the file, or to write it to a path that git ignores, for each run", () => {
    const { description } = setup({ handoff: false }).toolset.tools.find((t) => t.name === "upload_proof")!;
    expect(description).toContain("for a document of the issue.");
    expect(description).toContain("Delete the file after the upload, or write it to a path that git ignores");
    expect(description).toContain("a proof file goes into no commit.");
    expect(description).not.toContain("and no PR");
  });

  it("upload_proof skips an empty secret", async () => {
    const { linear, call } = setup({ secrets: { GH_TOKEN: "" } });
    expect((await call("upload_proof", { path: "out.log" })).isError).toBeUndefined();
    expect(linear.uploadAttachment).toHaveBeenCalled();
  });

  it.each([
    ["a handoff run", "handoff", true],
    ["a dev run", "dev", false],
  ] as const)("upload_proof is not in %s without the secrets, so no file goes out unchecked", (_run, kind, handoff) => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const toolset = createToolset({
      client,
      runId: "run1",
      issue: "WT-12",
      linear,
      work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree, createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github: fakeGitHub(), base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github: fakeGitHub(), cwd: "/repo" }) },
      ...(handoff ? { handoff: { prUrl } } : {}),
      kind,
    });
    const names = toolset.tools.map((t) => t.name);
    expect(names).not.toContain("upload_proof");
    expect(names).toContain("save_issue_document");
    if (handoff) expect(names).toEqual(expect.arrayContaining(["push_branch", "update_pr"]));
  });
});

describe("save_issue_document", () => {
  it("creates a document on the issue of the run, and records it as created", async () => {
    const { client, linear, call, text } = setup({ handoff: false });
    const created = await call("save_issue_document", { title: "WT-12 proof: Store the runs", content: "# Proof" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "WT-12 proof: Store the runs", content: "# Proof" });
    expect(JSON.parse(text(created))).toEqual({ id: "doc1", url: "https://linear.app/vibegarage/document/doc1" });
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc1", {
      issue: "WT-12",
      url: "https://linear.app/vibegarage/document/doc1",
      title: "WT-12 proof: Store the runs",
      action: "created",
    });
  });

  it("updates the document of the issue with the id, and records it as updated", async () => {
    const { client, linear, call, text } = setup({ handoff: false });
    const updated = await call("save_issue_document", { title: "T", content: "C", id: "doc7", issue: "WT-1" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "T", content: "C", id: "doc7" });
    expect(JSON.parse(text(updated))).toEqual({ id: "doc7", url: "https://linear.app/vibegarage/document/doc7" });
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc7", {
      issue: "WT-12",
      url: "https://linear.app/vibegarage/document/doc7",
      title: "T",
      action: "updated",
    });
  });

  it("records the save under the id that Linear returns, also when the agent gives a slug", async () => {
    const { client, linear, call } = setup({ handoff: false });
    await call("save_issue_document", { title: "T", content: "C" });
    linear.saveDocument.mockResolvedValueOnce({ id: "doc1", url: "https://linear.app/vibegarage/document/t-0a1b2c", title: "T2" });
    await call("save_issue_document", { title: "T2", content: "C2", id: "t-0a1b2c" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "T2", content: "C2", id: "t-0a1b2c" });
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc1", {
      issue: "WT-12",
      url: "https://linear.app/vibegarage/document/t-0a1b2c",
      title: "T2",
      action: "created",
    });
  });

  it("sends only the section with append and the id, and records the stored title of the document (WT-1022)", async () => {
    const { client, linear, call, text } = setup();
    const res = await call("save_issue_document", { content: "## Output after abc1234", id: "doc7", append: true, title: "ignored" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", content: "## Output after abc1234", id: "doc7", append: true });
    expect(JSON.parse(text(res))).toEqual({ id: "doc7", url: "https://linear.app/vibegarage/document/doc7" });
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc7", expect.objectContaining({ title: "WT-12 proof", action: "updated" }));
  });

  it("refuses append with no id, and a save with no title and no append, before the save in Linear (WT-1022)", async () => {
    const { linear, call, text } = setup();
    const noId = await call("save_issue_document", { content: "## Output after abc1234", append: true });
    expect([noId.isError, text(noId)]).toEqual([true, expect.stringContaining("append needs the id")]);
    const noTitle = await call("save_issue_document", { content: "C", id: "doc7" });
    expect([noTitle.isError, text(noTitle)]).toEqual([true, expect.stringContaining("title")]);
    expect(linear.saveDocument).not.toHaveBeenCalled();
  });

  it.each([
    ["a document of another issue", "The document doc9 is not a document of WT-12."],
    ["an unknown document", "Linear has no document doc9."],
  ])("returns a tool error for %s, and records nothing", async (_case, error) => {
    const { client, linear, call, text } = setup({ handoff: false });
    linear.saveDocument.mockRejectedValueOnce(new Error(error));
    const res = await call("save_issue_document", { title: "T", content: "C", id: "doc9" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain(error);
    expect(client.runs.putDocument).not.toHaveBeenCalled();
  });

  it("names the id and the URL when Linear saved and the record failed", async () => {
    const { client, call, text } = setup({ handoff: false });
    client.runs.putDocument.mockRejectedValueOnce(new Error("HTTP 503"));
    const res = await call("save_issue_document", { title: "T", content: "C" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("doc1");
    expect(text(res)).toContain("https://linear.app/vibegarage/document/doc1");
    expect(text(res)).toContain('id "doc1"');
  });

  it("refuses a blank title before the save in Linear", async () => {
    const { client, linear, call, text } = setup({ handoff: false });
    const res = await call("save_issue_document", { title: "   ", content: "C" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("title");
    expect(linear.saveDocument).not.toHaveBeenCalled();
    expect(client.runs.putDocument).not.toHaveBeenCalled();
  });

  it("names the reason of the api when the api refuses the record", async () => {
    const { linear, call, text } = setup({ handoff: false });
    linear.saveDocument.mockResolvedValueOnce({ id: "doc1", url: "not a URL", title: "T" });
    const res = await call("save_issue_document", { title: "T", content: "C" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Watch Tower API error 400: validation failed; url: \S/);
    expect(text(res)).toContain('id "doc1"');
  });

  it("records a document as created when the record of the create failed and the save with the id records it", async () => {
    const { client, call } = setup({ handoff: false });
    client.runs.putDocument.mockRejectedValueOnce(new Error("HTTP 503"));
    expect((await call("save_issue_document", { title: "T", content: "C" })).isError).toBe(true);
    const res = await call("save_issue_document", { title: "T", content: "C", id: "doc1" });
    expect(res.isError).toBeUndefined();
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc1", expect.objectContaining({ action: "created" }));
    expect(await client.runs.documents("run1")).toEqual([expect.objectContaining({ documentId: "doc1", action: "created" })]);
  });

  it("is a tool of a dev and a handoff run, and not of a merge or an answer run", () => {
    expect(setup({ handoff: false }).names).toContain("save_issue_document");
    expect(setup().names).toContain("save_issue_document");
    expect(setup({ merge: true }).names).not.toContain("save_issue_document");
    expect(setup({ answer: true }).names).not.toContain("save_issue_document");
  });

  it.each(["scoping", "check", "chat"] as const)("is not a tool of a %s run", (kind) => {
    const { client } = fakeClient();
    const toolset = createToolset({
      client,
      runId: "run1",
      issue: "WT-12",
      linear: fakeLinear(),
      kind,
      ...(kind === "scoping" ? { scoping: { turn: "t1" } } : {}),
    });
    expect(toolset.tools.map((t) => t.name)).not.toContain("save_issue_document");
  });
});

describe("contentType", () => {
  it.each([
    ["a.png", "image/png"],
    ["b.JPG", "image/jpeg"],
    ["c.webm", "video/webm"],
    ["output.md", "text/markdown"],
    ["blob", "application/octet-stream"],
  ])("%s is %s", (path, type) => {
    expect(contentType(path)).toBe(type);
  });
});

describe("record_handoff_outcome (ADR 0031)", () => {
  const outcome = { sliceBlocking: 1, sliceNonBlocking: 2, regrillBlocking: 0, proofDefects: 1, shotOnlyDefects: null, rounds: 1 };

  it("is only in a handoff toolset: not in a merge, an answer or a dev run", () => {
    expect(setup().names).toContain("record_handoff_outcome");
    expect(setup({ merge: true }).names).not.toContain("record_handoff_outcome");
    expect(setup({ answer: true }).names).not.toContain("record_handoff_outcome");
    expect(setup({ handoff: false }).names).not.toContain("record_handoff_outcome");
  });

  it("says that the slice counts are null in a light or a skim review (WT-825)", () => {
    const { description } = setup().toolset.tools.find((t) => t.name === "record_handoff_outcome")!;
    expect(description).toContain("null in a light or a skim review.");
  });

  it("sends the outcome on the run, with the runner of the turn", async () => {
    const { client, call } = setup();
    const res = await call("record_handoff_outcome", outcome);
    expect(res.isError).toBeUndefined();
    expect(client.runs.update).toHaveBeenCalledWith("run1", { handoffOutcome: outcome, runner: RUNNER_ID });
  });

  it("refuses shot-only defects above the defects, and sends nothing", async () => {
    const { client, call } = setup();
    const res = await call("record_handoff_outcome", { ...outcome, proofDefects: 0, shotOnlyDefects: 1 });
    expect(res.isError).toBe(true);
    expect(client.runs.update).not.toHaveBeenCalled();
  });

  // WT-921: the rounds of the run, for the compare of WT-877.
  it("needs the rounds of the run, and sends nothing without them", async () => {
    const { client, call } = setup();
    const { rounds: _r, ...noRounds } = outcome;
    expect((await call("record_handoff_outcome", noRounds)).isError).toBe(true);
    expect((await call("record_handoff_outcome", { ...outcome, rounds: -1 })).isError).toBe(true);
    expect(client.runs.update).not.toHaveBeenCalled();
    const { description } = setup().toolset.tools.find((t) => t.name === "record_handoff_outcome")!;
    expect(description).toContain("rounds: the review rounds after the first review that the run did");
  });

  it("returns a 409 of the api as a tool error", async () => {
    const { client, call, text } = setup();
    client.runs.update.mockRejectedValueOnce(new Error("409: the run has no handoff shape"));
    const res = await call("record_handoff_outcome", outcome);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("the run has no handoff shape");
  });
});

describe("hand_back of a handoff run (WT-193)", () => {
  const gap = "The spec does not say which store.";
  // The newest round of the run has an open blocking finding, an answered one and an open non-blocking one.
  const round = () => {
    const r = { ...review(), reviewerRunId: "run1" };
    const answered = { ...r.findings[0]!, label: "B2" };
    const open = { ...answered, status: "open" as const };
    return {
      ...r,
      findings: [
        { ...open, id: "f0", label: "B1", scenario: "The PR has no store." },
        answered,
        { ...open, id: "f2", label: "N1", severity: "non-blocking" as const, scenario: "A name is long." },
      ],
    };
  };

  it("puts the PR back to draft, comments the reason, the gap and the findings that are not accepted, and moves the issue to Scoping", async () => {
    const { toolset, client, linear, github, call } = setup();
    client.reviews.list.mockResolvedValueOnce([round(), { ...review(), id: "old" }]);
    const res = await call("hand_back", { reason: "too-big", gap });
    expect(res.isError).toBeUndefined();
    expect(github.markPrDraft).toHaveBeenCalledWith({ cwd: worktree, url: prUrl });
    expect(client.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/watchtower", pr: 9 });
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      [
        `Handed back by Watch Tower (too-big): ${gap}`,
        "",
        "Findings of the newest review round of this run that are not accepted:",
        "- B1 (blocking, open): The PR has no store.",
        "- B2 (blocking, answered): Null input crashes.",
        "- N1 (non-blocking, open): A name is long.",
      ].join("\n"),
    );
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "Scoping");
    expect(github.markPrDraft.mock.invocationCallOrder[0]!).toBeLessThan(linear.comment.mock.invocationCallOrder[0]!);
    expect(toolset.handedBack()).toBe(true);
  });

  it("hand_back stores handedBack and handBack on the run before it returns (WT-1083)", async () => {
    const { toolset, client, linear, call } = setup();
    const res = await call("hand_back", { reason: "too-big", gap });
    expect(res.isError).toBeUndefined();
    expect(client.runs.update).toHaveBeenCalledWith("run1", { handedBack: true, handBack: { reason: "too-big", gap }, runner: RUNNER_ID });
    expect(toolset.handBack()).toEqual({ reason: "too-big", gap });
    expect(linear.setStatus.mock.invocationCallOrder[0]!).toBeLessThan(client.runs.update.mock.invocationCallOrder[0]!);
    expect(toolset.handedBack()).toBe(true);
  });

  it("hand_back ends without an error when the write of handedBack fails, and the end of the run sends it again", async () => {
    const { toolset, client, call, text } = setup();
    client.runs.update.mockRejectedValueOnce(new Error("HTTP 502"));
    const res = await call("hand_back", { reason: "too-big", gap });
    expect(res.isError).toBeUndefined();
    expect(text(res)).toContain("the end of the run records the hand back");
    expect(toolset.handedBack()).toBe(true);
  });

  it("hand_back does not store handedBack when a step before it fails", async () => {
    const { client, linear, call } = setup();
    linear.setStatus.mockRejectedValueOnce(new Error("Linear timed out."));
    expect((await call("hand_back", { reason: "too-big", gap })).isError).toBe(true);
    expect(client.runs.update).not.toHaveBeenCalled();
  });

  it("names an answered blocking finding, and does not say No open findings", async () => {
    const { client, linear, call } = setup();
    client.reviews.list.mockResolvedValueOnce([{ ...review(), reviewerRunId: "run1" }]);
    await call("hand_back", { reason: "underscoped", gap });
    const body = linear.comment.mock.calls[0]![1];
    expect(body).toContain("- B1 (blocking, answered): Null input crashes.");
    expect(body).not.toContain("No open findings.");
  });

  it("lists no round of another run, and says that the run opened no round", async () => {
    const { client, linear, call } = setup();
    // A round of an earlier run, with an open blocking finding.
    client.reviews.list.mockResolvedValueOnce([{ ...round(), reviewerRunId: "run0" }]);
    await call("hand_back", { reason: "underscoped", gap });
    expect(linear.comment).toHaveBeenCalledWith("WT-12", `Handed back by Watch Tower (underscoped): ${gap}\n\nThis run opened no review round.`);
  });

  it("reads the newest round of the run, also when a round of another run is newer", async () => {
    const { client, linear, call } = setup();
    const own = round();
    client.reviews.list.mockResolvedValueOnce([
      { ...review(), id: "other", reviewerRunId: "run0" },
      { ...own, findings: [own.findings[0]!] },
      { ...own, id: "older", findings: [own.findings[2]!] },
    ]);
    await call("hand_back", { reason: "underscoped", gap });
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      [
        `Handed back by Watch Tower (underscoped): ${gap}`,
        "",
        "Findings of the newest review round of this run that are not accepted:",
        "- B1 (blocking, open): The PR has no store.",
      ].join("\n"),
    );
  });

  it("indents the lines after the first line of a scenario under its list item, and adds no second comment on a second call", async () => {
    const { client, linear, call } = setup();
    const stored: ReturnType<typeof linearComment>[] = [];
    linear.comment.mockImplementation(async (_key: string, body: string) => {
      stored.push(linearComment(body));
    });
    linear.comments.mockImplementation(async () => stored);
    const r = round();
    const findings = [{ ...r.findings[0]!, scenario: "The PR has no store:\r\n* the runs stay in memory.\nA restart loses them." }, r.findings[2]!];
    client.reviews.list.mockResolvedValue([{ ...r, findings }]);
    linear.setStatus.mockRejectedValueOnce(new Error("Linear timed out."));
    expect((await call("hand_back", { reason: "underscoped", gap })).isError).toBe(true);
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      [
        `Handed back by Watch Tower (underscoped): ${gap}`,
        "",
        "Findings of the newest review round of this run that are not accepted:",
        "- B1 (blocking, open): The PR has no store:",
        "  * the runs stay in memory.",
        "  A restart loses them.",
        "- N1 (non-blocking, open): A name is long.",
      ].join("\n"),
    );
    expect((await call("hand_back", { reason: "underscoped", gap })).isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
  });

  it("says No open findings when each finding of the newest round of the run is accepted", async () => {
    const closed = setup();
    const accepted = { ...review(), reviewerRunId: "run1" };
    closed.client.reviews.list.mockResolvedValueOnce([
      { ...accepted, findings: accepted.findings.map((f) => ({ ...f, status: "accepted" as const })) },
      round(),
    ]);
    await closed.call("hand_back", { reason: "underscoped", gap });
    expect(closed.linear.comment).toHaveBeenCalledWith("WT-12", `Handed back by Watch Tower (underscoped): ${gap}\n\nNo open findings.`);
  });

  it("adds no second comment on a second call after a failed step, and sets the draft and the status again", async () => {
    const { toolset, linear, github, call } = setup();
    linear.setStatus.mockRejectedValueOnce(new Error("Linear timed out."));
    const first = await call("hand_back", { reason: "underscoped", gap });
    expect(first.isError).toBe(true);
    expect(toolset.handedBack()).toBe(false);
    linear.comments.mockResolvedValueOnce([linearComment(`Handed back by Watch Tower (underscoped): ${gap}\n\nThis run opened no review round.`)]);
    const second = await call("hand_back", { reason: "underscoped", gap });
    expect(second.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(github.markPrDraft).toHaveBeenCalledTimes(2);
    expect(linear.setStatus).toHaveBeenCalledTimes(2);
    expect(toolset.handedBack()).toBe(true);
  });

  it("adds no second comment on a second call when Linear stored the comment with a * item as a - item", async () => {
    const { client, linear, call } = setup();
    const stored: ReturnType<typeof linearComment>[] = [];
    linear.comment.mockImplementation(async (_key: string, body: string) => {
      stored.push(linearComment(body.replace(/^\* /gm, "- ")));
    });
    linear.comments.mockImplementation(async () => stored);
    const r = round();
    const findings = [{ ...r.findings[0]!, scenario: "The PR has no store:\n* the runs stay in memory." }];
    client.reviews.list.mockResolvedValue([{ ...r, findings }]);
    linear.setStatus.mockRejectedValueOnce(new Error("Linear timed out."));
    const first = await call("hand_back", { reason: "underscoped", gap });
    expect(first.isError).toBe(true);
    const second = await call("hand_back", { reason: "underscoped", gap });
    expect(second.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
  });

  it("comments when only a comment from before the run has the same first line", async () => {
    const { toolset, linear, call } = setup();
    linear.comments.mockResolvedValue([linearComment(`Handed back by Watch Tower (underscoped): ${gap}\n\nThis run opened no review round.`, BEFORE_RUN)]);
    const res = await call("hand_back", { reason: "underscoped", gap });
    expect(res.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(toolset.handedBack()).toBe(true);
  });

  it("adds no second comment in a later turn of the run after a comment that Linear saved and that timed out", async () => {
    const linear = fakeLinear();
    const stored: ReturnType<typeof linearComment>[] = [];
    linear.comment.mockImplementationOnce(async (_key: string, body: string) => {
      stored.push(linearComment(body));
      throw new Error("Linear timed out.");
    });
    linear.comments.mockImplementation(async () => stored);
    // Each turn of the run gets a new toolset.
    const turn1 = setup({ linear });
    expect((await turn1.call("hand_back", { reason: "underscoped", gap })).isError).toBe(true);
    const turn2 = setup({ linear });
    const res = await turn2.call("hand_back", { reason: "underscoped", gap });
    expect(res.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(turn2.toolset.handedBack()).toBe(true);
  });

  it("says that the PR is a draft now and to call hand_back again when a step after the draft fails", async () => {
    for (const fail of ["list", "comment", "status"] as const) {
      const { toolset, client, linear, github, call, text } = setup();
      if (fail === "list") client.reviews.list.mockRejectedValueOnce(new Error("HTTP 502"));
      if (fail === "comment") linear.comment.mockRejectedValueOnce(new Error("Linear timed out."));
      if (fail === "status") linear.setStatus.mockRejectedValueOnce(new Error("Linear timed out."));
      const res = await call("hand_back", { reason: "too-big", gap });
      expect(res.isError).toBe(true);
      expect(github.markPrDraft).toHaveBeenCalledTimes(1);
      expect(text(res)).toContain("The PR is a draft now, but the issue can still be In Review. Call hand_back again, or ask the user with ask_question.");
      expect(toolset.handedBack()).toBe(false);
    }
  });

  it("says once to call hand_back again after a timeout, and says to ask the user after a lasting error", async () => {
    const timeout = setup();
    timeout.linear.comment.mockRejectedValueOnce(new Error("Linear timed out."));
    const again = timeout.text(await timeout.call("hand_back", { reason: "too-big", gap }));
    expect(again.split(`Call hand_back again`).length - 1).toBe(1);
    const lasting = setup();
    lasting.linear.comment.mockRejectedValueOnce(new LinearLastingError("Linear refused the token."));
    const ask = lasting.text(await lasting.call("hand_back", { reason: "too-big", gap }));
    expect(ask).toContain("The PR is a draft now, but the issue can still be In Review.");
    expect(ask).toContain("ask the user with ask_question");
    expect(ask).not.toContain("again");
  });

  it("gives a tool error when the undo of ready fails: no comment and no change of status", async () => {
    const { toolset, linear, github, call, text } = setup();
    github.markPrDraft.mockRejectedValueOnce(new Error("gh pr ready --undo failed"));
    const res = await call("hand_back", { reason: "too-big", gap });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("gh pr ready --undo failed");
    expect(text(res)).not.toContain("draft now");
    expect(linear.comment).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(toolset.handedBack()).toBe(false);
  });

  it("refuses a reason that is not underscoped or too-big", async () => {
    const { toolset } = setup();
    const schema = toolset.tools.find((t) => t.name === "hand_back")!.inputSchema as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
    expect(schema.reason!.safeParse("underscoped").success).toBe(true);
    expect(schema.reason!.safeParse("too-big").success).toBe(true);
    expect(schema.reason!.safeParse("blocked").success).toBe(false);
  });

  // WT-1043: close_review of a handoff run checks the head of the close against origin/<base> before the api call.
  describe("the conflict check of close_review", () => {
    const sha = "b".repeat(40);

    it("fetches origin in the worktree, checks the head against the base, and closes the round with no conflict", async () => {
      const t = setup();
      const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
      expect(res.isError).toBeUndefined();
      expect(t.github.fetch).toHaveBeenCalledWith(expect.objectContaining({ cwd: worktree }));
      expect(t.github.conflicts).toHaveBeenCalledWith({ cwd: worktree, branch: "greg/wt-12", base: "main", head: sha });
      expect(t.github.fetch.mock.invocationCallOrder[0]).toBeLessThan(t.github.conflicts.mock.invocationCallOrder[0]!);
      expect(t.client.reviews.close).toHaveBeenCalledWith("r1", { coversSha: sha, authorRunId: "run1" });
      expect(JSON.parse(t.text(res))).toEqual({ reviewId: "r1", coversSha: sha });
    });

    it("does not close on a conflict, and the error names the base and its sha and says to merge it again", async () => {
      const t = setup();
      t.github.conflicts.mockResolvedValueOnce(true);
      t.github.head.mockResolvedValueOnce("d".repeat(40));
      const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
      expect(res.isError).toBe(true);
      expect(t.client.reviews.close).not.toHaveBeenCalled();
      expect(t.github.head).toHaveBeenCalledWith({ cwd: worktree, ref: "origin/main" });
      const error = t.text(res);
      expect(error).toContain(`a merge of origin/main at ${"d".repeat(40)} into ${sha} has conflicts`);
      expect(error).toContain("Merge origin/main again as in step 0, resolve the conflicts, push_branch(), re-grill the merge commits, then call close_review at the new head.");
    });

    it("gives the stop of the run, closes nothing and logs nothing when the turn aborts during the fetch", async () => {
      const lines: string[] = [];
      const abort = new AbortController();
      const t = setup({ log: (line) => lines.push(line), signal: abort.signal });
      let reject!: (err: Error) => void;
      t.github.fetch.mockImplementationOnce(() => new Promise<void>((_, r) => (reject = r)));
      const res = t.call("close_review", { reviewId: "r1", coversSha: sha });
      await expect.poll(() => t.github.fetch.mock.calls.length).toBe(1);
      abort.abort("Stopped by the user.");
      reject(new Error("git fetch exited with SIGTERM"));
      const done = await res;
      expect(done.isError).toBe(true);
      expect(t.text(done)).toBe("The run stopped: Stopped by the user.");
      expect(t.client.reviews.close).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("gives the stop of the run, not the conflict, when the turn aborts before the read of the sha of the base", async () => {
      const abort = new AbortController();
      const t = setup({ signal: abort.signal });
      t.github.conflicts.mockImplementationOnce(async () => {
        abort.abort("Stopped by the user.");
        return true;
      });
      const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
      expect(res.isError).toBe(true);
      expect(t.text(res)).toBe("The run stopped: Stopped by the user.");
      expect(t.github.head).not.toHaveBeenCalled();
      expect(t.client.reviews.close).not.toHaveBeenCalled();
    });

    it("masks the error in the log line of a failed fetch", async () => {
      const lines: string[] = [];
      const t = setup({ log: (line) => lines.push(line), mask: (text) => text.replaceAll("gh-secret-123", "***") });
      t.github.fetch.mockRejectedValueOnce(new Error("could not read https://x:gh-secret-123@github.com/buzdyk/watchtower"));
      expect((await t.call("close_review", { reviewId: "r1", coversSha: sha })).isError).toBeUndefined();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("could not read https://x:***@github.com/buzdyk/watchtower");
      expect(lines[0]).not.toContain("gh-secret-123");
    });

    // A stacked PR goes into the branch of another PR: the close checks against the base of the PR, not against work.base.
    it("checks against the base of the PR, not against the base of the run, and the error names that base", async () => {
      const t = setup();
      t.github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      t.github.conflicts.mockResolvedValueOnce(true);
      t.github.head.mockResolvedValueOnce("d".repeat(40));
      const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
      expect(t.github.prState).toHaveBeenCalledWith({ cwd: worktree, url: prUrl });
      expect(t.github.conflicts).toHaveBeenCalledWith({ cwd: worktree, branch: "greg/wt-12", base: "greg/wt-11", head: sha });
      expect(t.github.head).toHaveBeenCalledWith({ cwd: worktree, ref: "origin/greg/wt-11" });
      expect(res.isError).toBe(true);
      expect(t.text(res)).toContain(`a merge of origin/greg/wt-11 at ${"d".repeat(40)} into ${sha} has conflicts`);
      expect(t.text(res)).toContain("Merge origin/greg/wt-11 again");
      expect(t.client.reviews.close).not.toHaveBeenCalled();
    });

    it("does not close on a conflict when the read of the sha of the base fails, and the error has no sha", async () => {
      const t = setup();
      t.github.conflicts.mockResolvedValueOnce(true);
      t.github.head.mockRejectedValueOnce(new Error("git rev-parse failed"));
      const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
      expect(res.isError).toBe(true);
      expect(t.client.reviews.close).not.toHaveBeenCalled();
      const error = t.text(res);
      expect(error).toContain(`a merge of origin/main into ${sha} has conflicts`);
      expect(error).not.toContain("origin/main at ");
    });

    for (const [name, failure, fail] of [
      ["fetch", "could not read from remote", (g: ReturnType<typeof fakeGitHub>, e: Error) => g.fetch.mockRejectedValueOnce(e)],
      ["git check", "git merge-tree failed: bad ref", (g: ReturnType<typeof fakeGitHub>, e: Error) => g.conflicts.mockRejectedValueOnce(e)],
      ["read of the PR", 'gh pr view gave the base "" for the PR', (g: ReturnType<typeof fakeGitHub>, e: Error) => g.prState.mockRejectedValueOnce(e)],
    ] as const) {
      it(`closes the round and logs one line when the ${name} fails`, async () => {
        const lines: string[] = [];
        const t = setup({ log: (line) => lines.push(line) });
        fail(t.github, new Error(failure));
        const res = await t.call("close_review", { reviewId: "r1", coversSha: sha });
        expect(res.isError).toBeUndefined();
        expect(t.client.reviews.close).toHaveBeenCalledWith("r1", { coversSha: sha, authorRunId: "run1" });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`run run1: close_review closes the round with no conflict check of ${sha}`);
        expect(lines[0]).toContain(failure);
      });
    }
  });
});
