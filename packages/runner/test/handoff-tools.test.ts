import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function setup({ handoff = true, secrets = { GH_TOKEN: "gh-secret-123" } } = {}) {
  const { client } = fakeClient();
  const linear = fakeLinear();
  const github = fakeGitHub();
  const toolset = createToolset({
    client,
    runId: "run1",
    watchId: "w1",
    issue: "WT-12",
    linear,
    work: { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree }, linear, github, base: async () => "main" },
    ...(handoff ? { handoff: { prUrl, secrets } } : {}),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const text = (res: Awaited<ReturnType<typeof call>>) => (res.content[0] as { text: string }).text;
  return { toolset, linear, github, call, text, names: toolset.tools.map((t) => t.name) };
}

describe("handoff tools", () => {
  it("are only in a handoff toolset, which has no open_pr and no hand_back", () => {
    const tools = ["push_branch", "update_pr", "upload_proof", "save_proof_document"];
    expect(setup().names).toEqual(expect.arrayContaining([...tools, "comment", "ask_question", "record_extraction", "link_adr"]));
    expect(setup().names).not.toContain("open_pr");
    expect(setup().names).not.toContain("hand_back");
    expect(setup({ handoff: false }).names).toContain("hand_back");
    expect(setup({ handoff: false }).names).not.toEqual(expect.arrayContaining(["push_branch"]));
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

  it("upload_proof uploads a file of the worktree to the issue of the run and returns its URL", async () => {
    const { linear, call, text } = setup();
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
    const { linear, call, text } = setup();
    const res = await call("upload_proof", { path });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain(reason);
    expect(text(res)).not.toContain("gh-secret-123");
    expect(linear.uploadAttachment).not.toHaveBeenCalled();
  });

  it("upload_proof skips an empty secret", async () => {
    const { linear, call } = setup({ secrets: { GH_TOKEN: "" } });
    expect((await call("upload_proof", { path: "out.log" })).isError).toBeUndefined();
    expect(linear.uploadAttachment).toHaveBeenCalled();
  });

  it("save_proof_document creates, or updates by id, a document on the issue of the run", async () => {
    const { linear, call, text } = setup();
    const created = await call("save_proof_document", { title: "WT-12 proof: Store the runs", content: "# Proof" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "WT-12 proof: Store the runs", content: "# Proof" });
    expect(JSON.parse(text(created))).toEqual({ id: "doc1", url: "https://linear.app/vibegarage/document/doc1" });
    await call("save_proof_document", { title: "T", content: "C", id: "doc7", issue: "WT-1" });
    expect(linear.saveDocument).toHaveBeenLastCalledWith({ issue: "WT-12", title: "T", content: "C", id: "doc7" });
  });

  it("save_proof_document returns a Linear error as a tool error", async () => {
    const { linear, call } = setup();
    linear.saveDocument.mockRejectedValueOnce(new Error("The document doc9 is not a document of WT-12."));
    expect((await call("save_proof_document", { title: "T", content: "C", id: "doc9" })).isError).toBe(true);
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
