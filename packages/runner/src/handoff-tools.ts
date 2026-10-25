import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";

// The writes of a handoff run (ADR 0009). The runner keeps the GitHub and Linear tokens, so the agent
// and each subagent write to the PR and the issue only through these tools.
export type HandoffToolContext = {
  issue: string;
  // The branch and the worktree of the run, and the PR of the branch.
  branch: string;
  worktree: string;
  prUrl: string;
  linear: LinearPort;
  github: GitHubPort;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const PUSH_BRANCH = "push_branch";
export const UPDATE_PR = "update_pr";
export const UPLOAD_PROOF = "upload_proof";
export const SAVE_PROOF_DOCUMENT = "save_proof_document";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".html": "text/html",
};

export function contentType(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

// The real path of a file in the worktree. Throws when the file is missing, is not a file, or is
// outside the worktree after the symlinks resolve.
export function fileInWorktree(worktree: string, path: string): string {
  let real: string;
  try {
    real = realpathSync(resolve(worktree, path));
  } catch {
    throw new Error(`No file ${path} in the worktree ${worktree}.`);
  }
  const rel = relative(realpathSync(worktree), real);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${path} is outside the worktree ${worktree}. Upload only files in the worktree.`);
  }
  if (!statSync(real).isFile()) throw new Error(`${path} is not a file.`);
  return real;
}

export function createHandoffTools(ctx: HandoffToolContext, run: Run): SdkMcpToolDefinition<any>[] {
  const { issue, branch, worktree, prUrl, linear, github } = ctx;
  return [
    tool(
      PUSH_BRANCH,
      `Push HEAD to the branch ${branch} of this worktree, the branch of the PR. No force: a push that is not a fast-forward fails, and nothing is pushed.`,
      {},
      () =>
        run(async () => {
          await github.pushHead({ cwd: worktree, branch });
          return { status: "pushed", branch };
        }),
    ),
    tool(
      UPDATE_PR,
      "Change the PR of the branch: body replaces the whole PR body, and ready: true marks a draft PR ready for review. The body changes first.",
      { body: z.string().min(1).optional(), ready: z.boolean().optional() },
      ({ body, ready }) =>
        run(async () => {
          if (body === undefined && !ready) throw new Error("Give a body, or ready: true.");
          if (body !== undefined) await github.setPrBody({ cwd: worktree, url: prUrl, body });
          if (ready) await github.markPrReady({ cwd: worktree, url: prUrl });
          return { prUrl, body: body !== undefined ? "set" : "unchanged", ready: Boolean(ready) };
        }),
    ),
    tool(
      UPLOAD_PROOF,
      `Upload a file of the worktree as an attachment on ${issue}. Returns the asset URL of the file, for the proof document.`,
      { path: z.string().min(1), title: z.string().min(1).optional() },
      ({ path, title }) =>
        run(async () => {
          const real = fileInWorktree(worktree, path);
          const url = await linear.uploadAttachment({
            issue,
            filename: basename(real),
            contentType: contentType(real),
            data: readFileSync(real),
            title: title ?? basename(real),
          });
          return { url };
        }),
    ),
    tool(
      SAVE_PROOF_DOCUMENT,
      `Create a document on ${issue}, or update the document of ${issue} with the id. Returns its id and URL.`,
      { title: z.string().min(1), content: z.string().min(1), id: z.string().min(1).optional() },
      ({ title, content, id }) => run(() => linear.saveDocument({ issue, title, content, ...(id ? { id } : {}) })),
    ),
  ];
}
