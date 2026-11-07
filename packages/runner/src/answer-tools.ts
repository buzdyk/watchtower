import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { CreateReplyRound, type Client } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";

// The tool of an answer run (ADR 0025). The run pushes and posts nothing: it saves its draft replies as a reply
// round of the watch, and the user sends them from the watch.
export type AnswerToolContext = {
  client: Client;
  runId: string;
  worktree: string;
  // The PR that the run works on. The round takes its repo and its number.
  prUrl: string;
  github: GitHubPort;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const SAVE_REPLIES = "save_replies";

// The repo (owner/name) and the number of a GitHub PR URL.
export function prOf(url: string): { repo: string; pr: number } {
  const found = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(url);
  if (!found) throw new Error(`${url} is not the URL of a GitHub PR.`);
  return { repo: found[1]!, pr: Number(found[2]) };
}

// The model gives the pinned head and the replies. The runner adds the repo, the PR and the HEAD of the worktree.
const { headSha, replies } = CreateReplyRound.shape;

// The result of the last save_replies call of this turn: the round, or the error of the tool.
export type SavedReplies = { roundId: string } | { error: string };

export function createAnswerTools(
  ctx: AnswerToolContext,
  run: Run,
): { tools: SdkMcpToolDefinition<any>[]; replies: () => SavedReplies | null } {
  const { client, runId, worktree, prUrl, github } = ctx;
  let saved: SavedReplies | null = null;
  const tools = [
    tool(
      SAVE_REPLIES,
      "Save the draft replies of this round as a reply round of the watch: headSha is the full sha of the pinned PR head of /answer-pr §1, and each reply is for one thread. The runner adds the HEAD of the worktree, which needs no uncommitted changes. A new call replaces the earlier draft round. The user sends the replies from the watch. Only the main agent can call it.",
      { headSha, replies },
      async (args) => {
        let roundId: string | null = null;
        const result = await run(async () => {
          // The send pushes the push sha, so a fix that is not in a commit does not go to the PR.
          const dirty = await github.uncommitted({ cwd: worktree });
          if (dirty.length) {
            throw new Error(
              `The worktree has uncommitted changes: ${dirty.join(", ")}. Commit them on the current branch, then call ${SAVE_REPLIES} again.`,
            );
          }
          const pushSha = await github.head({ cwd: worktree, ref: "HEAD" });
          if (!pushSha) throw new Error(`The worktree ${worktree} has no HEAD commit.`);
          const input = CreateReplyRound.parse({ ...prOf(prUrl), pushSha, ...args });
          const round = await client.runs.saveReplyRound(runId, input);
          roundId = round.id;
          return { roundId };
        });
        saved = roundId ? { roundId } : { error: result.content.map((c) => (c.type === "text" ? c.text : "")).join(" ").trim() };
        return result;
      },
    ),
  ];
  return { tools, replies: () => saved };
}
