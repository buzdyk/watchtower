import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { Client, RunMode } from "@watchtower/contract";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";

// The run of the session. The runner supplies it. The model never sees it.
export type RunContext = {
  id: string;
  branch: string;
  worktree: string;
  mode: RunMode;
};

export type IssueToolContext = {
  client: Client;
  issue: string;
  run: RunContext;
  linear: LinearPort;
  github: GitHubPort;
  // The branch that the PR goes into.
  base: string;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const HAND_BACK = "hand_back";
export const HAND_BACK_PREFIX = "Handed back by Watch Tower: ";

export function issueUrl(key: string): string {
  return `https://linear.app/vibegarage/issue/${key}`;
}

// The tools of an implementation session: open the draft PR, comment, and hand back.
export function createIssueTools(ctx: IssueToolContext, run: Run) {
  const { client, issue, run: r, linear, github, base } = ctx;
  let handedBack = false;

  const tools: SdkMcpToolDefinition<any>[] = [
    tool(
      "open_pr",
      "Push the branch of this worktree and open a draft PR for the issue. Commit all changes first. The issue moves to In Review.",
      { title: z.string().min(1), body: z.string() },
      ({ title, body }) =>
        run(async () => {
          const dirty = await github.uncommitted({ cwd: r.worktree });
          if (dirty.length) {
            throw new Error(
              `The worktree has uncommitted changes: ${dirty.join(", ")}. Commit them on the current branch, then call open_pr again.`,
            );
          }
          if ((await github.ahead({ cwd: r.worktree, base })) < 1) {
            throw new Error(
              `The branch has no commits ahead of origin/${base}. Commit the change, then call open_pr again.`,
            );
          }
          await github.push({ cwd: r.worktree, branch: r.branch });
          const prUrl = await github.openDraftPr({
            cwd: r.worktree,
            branch: r.branch,
            base,
            title,
            body: `${body.trim()}\n\nLinear: [${issue}](${issueUrl(issue)})`,
          });
          await client.runs.update(r.id, { prUrl });
          await linear.setStatus(issue, "In Review");
          return { prUrl };
        }),
    ),
    tool("comment", "Add a comment to the Linear issue.", { body: z.string().min(1) }, ({ body }) =>
      run(async () => {
        await linear.comment(issue, body);
        return { status: "commented" };
      }),
    ),
  ];

  if (r.mode === "interactive") {
    tools.push(
      tool(
        HAND_BACK,
        "Hand the issue back to Scoping when the spec does not cover a decision. Say what is missing. The session ends after this call.",
        { gap: z.string().min(1) },
        ({ gap }) =>
          run(async () => {
            await linear.comment(issue, `${HAND_BACK_PREFIX}${gap}`);
            await linear.setStatus(issue, "Scoping");
            handedBack = true;
            return { status: "handed back to Scoping" };
          }),
      ),
    );
  }

  return { tools, handedBack: () => handedBack };
}
