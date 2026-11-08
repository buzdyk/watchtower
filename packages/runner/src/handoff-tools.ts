import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";

// The writes of a handoff run (ADR 0009). The runner keeps the GitHub and Linear tokens, so the agent
// and each subagent write to the PR and the issue only through these tools, and through save_issue_document of
// the issue tools.
export type HandoffToolContext = {
  issue: string;
  // The branch and the worktree of the run, and the PR of the branch.
  branch: string;
  worktree: string;
  prUrl: string;
  linear: LinearPort;
  github: GitHubPort;
  // The values of the runner secrets, by name. upload_proof sends no file that contains one. A context without them
  // gets no upload_proof.
  secrets?: Record<string, string>;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const PUSH_BRANCH = "push_branch";
export const UPDATE_PR = "update_pr";
export const UPLOAD_PROOF = "upload_proof";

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

// The bytes of a proof file. Throws for an env file, and for a file that contains the value of a secret.
// A file goes out unmasked, so the tool sends no such file.
export function proofData(path: string, real: string, secrets: Record<string, string>) {
  if ([basename(path), basename(real)].some((name) => name.startsWith(".env"))) {
    throw new Error(`${path} is an env file. Upload no env file.`);
  }
  const data = readFileSync(real);
  for (const [name, value] of Object.entries(secrets)) {
    if (value && data.includes(value)) throw new Error(`${path} contains the value of ${name}. Upload no file with a secret.`);
  }
  return data;
}

export function createHandoffTools(ctx: HandoffToolContext, run: Run): SdkMcpToolDefinition<any>[] {
  const { issue, branch, worktree, prUrl, linear, github, secrets } = ctx;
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
    ...(secrets ? [uploadProofTool({ issue, worktree, linear, secrets }, run)] : []),
  ];
}

// upload_proof: a file of the worktree goes to the issue of the run. A handoff run and a dev run have it (ADR 0009,
// ADR 0028).
export function uploadProofTool(
  { issue, worktree, linear, secrets }: Pick<HandoffToolContext, "issue" | "worktree" | "linear"> & { secrets: Record<string, string> },
  run: Run,
): SdkMcpToolDefinition<any> {
  return tool(
    UPLOAD_PROOF,
    `Upload a file of the worktree as an attachment on ${issue}. Returns the asset URL of the file, for a document of the issue. ` +
      "When the run ends with a document and no PR, delete the file after the upload, or write it to a path that git ignores: " +
      "a file that git does not ignore fails the run.",
    { path: z.string().min(1), title: z.string().min(1).optional() },
    ({ path, title }) =>
      run(async () => {
        const real = fileInWorktree(worktree, path);
        const data = proofData(path, real, secrets);
        const url = await linear.uploadAttachment({
          issue,
          filename: basename(real),
          contentType: contentType(real),
          data,
          title: title ?? basename(real),
        });
        return { url };
      }),
  );
}
