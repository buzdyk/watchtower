import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { samePr, type Client, type Question } from "@watchtower/contract";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import { LinearLastingError, type LinearPort } from "./linear.ts";
import { describeError } from "./post.ts";

// The run of the agent. The runner supplies it. The model never sees it.
export type RunContext = {
  id: string;
  // The watch of the run. It holds the PR.
  watchId: string;
  branch: string;
  worktree: string;
};

export type IssueToolContext = {
  client: Client;
  issue: string;
  run: RunContext;
  linear: LinearPort;
  github: GitHubPort;
  // The branch that the PR goes into, read at each open_pr.
  base: () => Promise<string>;
  // The documents that the run created. The runner keeps the set for the run, so a save with the id in a later
  // turn, after a record that failed, still records "created". Without it, the set lives for this toolset.
  created?: Set<string>;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const HAND_BACK = "hand_back";
export const SAVE_ISSUE_DOCUMENT = "save_issue_document";
export const HAND_BACK_PREFIX = "Handed back by Watch Tower: ";

const documentShape = { title: z.string().trim().min(1), content: z.string().min(1), id: z.string().min(1).optional() };

export function issueUrl(key: string): string {
  return `https://linear.app/vibegarage/issue/${key}`;
}

// A PR title starts with the issue key, so the Linear GitHub integration links the PR.
export function prTitle(key: string, title: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rest = title
    .trim()
    .replace(new RegExp(`^${escaped}\\b[:\\s-]*`, "i"), "")
    .replace(new RegExp(`\\s*[\\[(]${escaped}[\\])]$`, "i"), "")
    .trim();
  return `${key}: ${rest}`;
}

// The tools of an implementation run: open the draft PR, comment, save a document of the issue, and hand back.
// With `inReview`, the PR is open and the issue stays In Review, so the tools leave out open_pr and hand_back.
// WT-193 tracks a hand-back for a handoff run. Without `documents`, the tools leave out save_issue_document: only a
// dev and a handoff run write a document.
export function createIssueTools(
  ctx: IssueToolContext,
  run: Run,
  { inReview = false, documents = true }: { inReview?: boolean; documents?: boolean } = {},
) {
  const { client, issue, run: r, linear, github } = ctx;
  let handedBack = false;
  // The result of the last open_pr call of this turn: the PR URL, or the error of the tool. An error after the
  // push has `pushed`, and the PR that gh gave before the error.
  let pr: { url: string } | { error: string; pushed?: true; opened?: string } | null = null;
  // The documents that the run created. A save with the id of one of them, after a record that failed, still
  // records "created".
  const created = ctx.created ?? new Set<string>();
  // True after a save_issue_document call of this turn that Linear saved and the api recorded.
  let documented = false;

  const tools: SdkMcpToolDefinition<any>[] = [
    tool(
      "open_pr",
      "Push the branch of this worktree and open a draft PR for the issue. Commit all changes first. The issue moves to In Review.",
      { title: z.string().min(1), body: z.string() },
      async ({ title, body }) => {
        // Whether the push went through, the PR that gh opened, and whether the watch holds it.
        let pushed = false;
        let opened: string | undefined;
        let held = false;
        const result = await run(async () => {
          const dirty = await github.uncommitted({ cwd: r.worktree });
          if (dirty.length) {
            throw new Error(
              `The worktree has uncommitted changes: ${dirty.join(", ")}. Commit them on the current branch, then call open_pr again.`,
            );
          }
          const base = await ctx.base();
          if ((await github.ahead({ cwd: r.worktree, base })) < 1) {
            throw new Error(
              `The branch has no commits ahead of origin/${base}. Commit the change, then call open_pr again.`,
            );
          }
          const decisions = await recordedDecisions(client, r.id, issue);
          await github.push({ cwd: r.worktree, branch: r.branch });
          pushed = true;
          const { url: prUrl, createdAt } = await github.openDraftPr({
            cwd: r.worktree,
            branch: r.branch,
            base,
            title: prTitle(issue, title),
            body: [body.trim(), decisionsSection(decisions), `Linear: [${issue}](${issueUrl(issue)})`]
              .filter(Boolean)
              .join("\n\n"),
          });
          opened = prUrl;
          // The watch holds the PR. The run keeps the record that it opened the PR. The watch comes first: a failed
          // write to the watch must not give the run a new PR. For a PR that the watch has, with a new URL after a
          // move of the repo, the watch keeps its URL and time. A PR that the user opened gives its open time on
          // GitHub. A new PR gives none, and the API writes the time of the call.
          const current = (await client.watches.get(r.watchId)).prUrl;
          if (!current || !samePr(current, prUrl)) {
            await client.watches.setPr(r.watchId, createdAt ? { prUrl, openedAt: createdAt } : { prUrl });
          }
          held = true;
          await client.runs.update(r.id, { prUrl });
          await linear.setStatus(issue, "In Review");
          return { prUrl };
        });
        // An error after the open names the PR, so the agent knows that the PR is open.
        const named: CallToolResult =
          opened && result.isError
            ? { ...result, content: [{ type: "text", text: `The PR ${opened} is open. ${errorText(result)}` }] }
            : result;
        // A PR that the watch holds counts, also when a write after it failed.
        pr =
          held && opened
            ? { url: opened }
            : { error: errorText(named), ...(pushed ? { pushed: true as const } : {}), ...(opened ? { opened } : {}) };
        return named;
      },
    ),
    tool("comment", "Add a comment to the Linear issue.", { body: z.string().min(1) }, ({ body }) =>
      run(async () => {
        await linear.comment(issue, body);
        return { status: "commented" };
      }),
    ),
    tool(
      SAVE_ISSUE_DOCUMENT,
      `Create a document on ${issue}, or update the document of ${issue} with the id: the title and the content replace the old ones. Returns its id and URL.`,
      documentShape,
      (args) =>
        run(async () => {
          // The title as the api reads it: the api trims it, so a blank title fails here, before the save in Linear.
          const parsed = z.object(documentShape).safeParse(args);
          if (!parsed.success) {
            throw new Error(`Invalid input. ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
          }
          const { title, content, id } = parsed.data;
          const saved = await linear.saveDocument({ issue, title, content, ...(id ? { id } : {}) });
          if (!id) created.add(saved.id);
          // The api records the save, so the runner knows at the end of a dev run that the run saved a document.
          // Linear has the document: the error names it, so the agent saves it again with the id.
          try {
            const action = created.has(saved.id) ? "created" : "updated";
            await client.runs.putDocument(r.id, saved.id, { issue, url: saved.url, title, action });
          } catch (err) {
            throw new Error(
              `Linear saved the document ${saved.id} (${saved.url}), and Watch Tower could not record it: ${describeError(err)}. Call ${SAVE_ISSUE_DOCUMENT} again with id "${saved.id}".`,
            );
          }
          documented = true;
          return saved;
        }),
    ),
  ];

  tools.push(
    tool(
      HAND_BACK,
      "Hand the issue back to Scoping when the spec does not cover the work. Say what is missing. The run ends after this call.",
      { gap: z.string().min(1) },
      ({ gap }) =>
        run(async () => {
          // A comment can time out after Linear saved it. A second call then adds no second comment.
          const body = `${HAND_BACK_PREFIX}${gap}`;
          // After an error that is not lasting, a second call is safe, so the error tells the agent to call again.
          if (!(await linear.comments(issue)).includes(body)) {
            await linear.comment(issue, body).catch((err: unknown) => {
              if (err instanceof LinearLastingError || !(err instanceof Error)) throw err;
              throw new Error(`${err.message} Call ${HAND_BACK} again: it adds no second comment.`);
            });
          }
          await linear.setStatus(issue, "Scoping");
          handedBack = true;
          return { status: "handed back to Scoping" };
        }),
    ),
  );

  const dropped = new Set([...(inReview ? ["open_pr", HAND_BACK] : []), ...(documents ? [] : [SAVE_ISSUE_DOCUMENT])]);
  const kept = tools.filter((t) => !dropped.has(t.name));
  return { tools: kept, handedBack: () => handedBack, pr: () => pr, documented: () => documented };
}

function errorText(result: CallToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join(" ").trim();
}

// The decisions this run took without asking, oldest first. The store keeps them across a resume.
async function recordedDecisions(client: Client, runId: string, issue: string): Promise<Question[]> {
  const answered = await client.questions.list({ status: "answered", issue });
  return answered.filter((q) => q.runId === runId && q.answer?.answeredBy === "agent").reverse();
}

function decisionsSection(decisions: Question[]): string {
  if (!decisions.length) return "";
  const items = decisions.map((q) => {
    const pick = q.options.find((o) => o.key === q.answer?.optionKey);
    return `- **${q.question}**: ${pick?.label ?? q.answer?.optionKey}. ${q.answer?.text ?? ""}`.trimEnd();
  });
  return ["## Decisions made without asking", "", ...items].join("\n");
}
