import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { contentType } from "../src/handoff-tools.ts";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear } from "./fakes.ts";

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
  runner,
}: { handoff?: boolean; merge?: boolean; answer?: boolean; secrets?: Record<string, string>; kind?: RunKind; runner?: string } = {}) {
  const { fake, client } = fakeClient();
  const linear = fakeLinear();
  const github = fakeGitHub();
  const toolset = createToolset({
    client,
    runId: "run1",
    watchId: "w1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree }, linear, github, base: async () => "main" },
    ...(handoff || merge || answer ? { handoff: { prUrl, merge, answer } } : {}),
    secrets,
    kind: kind ?? (merge ? "merge" : answer ? "answer" : handoff ? "handoff" : "implementation"),
    ...(runner ? { runner } : {}),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  return { toolset, client: fake, linear, github, call, text, names: toolset.tools.map((t) => t.name) };
}

describe("handoff tools", () => {
  it("are only in a handoff toolset, which has no open_pr and no hand_back", () => {
    const tools = ["push_branch", "update_pr", "upload_proof"];
    expect(setup().names).toEqual(
      expect.arrayContaining([...tools, "comment", "save_issue_document", "ask_question", "record_extraction", "link_adr"]),
    );
    expect(setup().names).not.toContain("open_pr");
    expect(setup().names).not.toContain("hand_back");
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
    ["a dev run", "implementation", false],
  ] as const)("upload_proof is not in %s without the secrets, so no file goes out unchecked", (_run, kind, handoff) => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const toolset = createToolset({
      client,
      runId: "run1",
      watchId: "w1",
      issue: "WT-12",
      linear,
      work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree }, linear, github: fakeGitHub(), base: async () => "main" },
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
    linear.saveDocument.mockResolvedValueOnce({ id: "doc1", url: "https://linear.app/vibegarage/document/t-0a1b2c" });
    await call("save_issue_document", { title: "T2", content: "C2", id: "t-0a1b2c" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "T2", content: "C2", id: "t-0a1b2c" });
    expect(client.runs.putDocument).toHaveBeenLastCalledWith("run1", "doc1", {
      issue: "WT-12",
      url: "https://linear.app/vibegarage/document/t-0a1b2c",
      title: "T2",
      action: "created",
    });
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
    linear.saveDocument.mockResolvedValueOnce({ id: "doc1", url: "not a URL" });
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
      watchId: "w1",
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
  const outcome = { sliceBlocking: 1, sliceNonBlocking: 2, regrillBlocking: 0, proofDefects: 1, shotOnlyDefects: null };

  it("is only in a handoff toolset: not in a merge, an answer or a dev run", () => {
    expect(setup().names).toContain("record_handoff_outcome");
    expect(setup({ merge: true }).names).not.toContain("record_handoff_outcome");
    expect(setup({ answer: true }).names).not.toContain("record_handoff_outcome");
    expect(setup({ handoff: false }).names).not.toContain("record_handoff_outcome");
  });

  it("sends the outcome on the run, with the runner of the turn", async () => {
    const runner = "00000000-0000-4000-8000-00000000000a";
    const { client, call } = setup({ runner });
    const res = await call("record_handoff_outcome", outcome);
    expect(res.isError).toBeUndefined();
    expect(client.runs.update).toHaveBeenCalledWith("run1", { handoffOutcome: outcome, runner });
  });

  it("refuses shot-only defects above the defects, and sends nothing", async () => {
    const { client, call } = setup();
    const res = await call("record_handoff_outcome", { ...outcome, proofDefects: 0, shotOnlyDefects: 1 });
    expect(res.isError).toBe(true);
    expect(client.runs.update).not.toHaveBeenCalled();
  });

  it("returns a 409 of the api as a tool error", async () => {
    const { client, call, text } = setup();
    client.runs.update.mockRejectedValueOnce(new Error("409: the run has no handoff shape"));
    const res = await call("record_handoff_outcome", outcome);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("the run has no handoff shape");
  });
});
