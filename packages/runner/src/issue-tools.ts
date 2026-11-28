import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { GitHubPrUrl, HandBackReason, type Client, type Finding, type HandBack, type Question } from "@watchtower/contract";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import { LinearLastingError, type LinearPort } from "./linear.ts";
import { describeError } from "./post.ts";
import { prOf } from "./pr-url.ts";
import type { SamePrOfRepo } from "./same-pr.ts";

// The run of the agent. The runner supplies it. The model never sees it.
export type RunContext = {
  id: string;
  // The watch of the run. It holds the PR.
  watchId: string;
  branch: string;
  worktree: string;
  // When the api created the run (ISO time). Each turn and each restart of the run gets the same time.
  createdAt: string;
  // The ID of this runner process: a write of the run in the turn carries it, as the end of the turn does.
  runner: string;
};

export type IssueToolContext = {
  client: Client;
  issue: string;
  run: RunContext;
  linear: LinearPort;
  github: GitHubPort;
  // The branch that the PR goes into, read at each open_pr.
  base: () => Promise<string>;
  // True when a PR URL that the watch gives is the PR that open_pr opened, also after a move of the repo.
  samePrOfRepo: SamePrOfRepo;
  // The documents that the run created. The runner keeps the set for the run, so a save with the id in a later
  // turn, after a record that failed, still records "created". Without it, the set lives for this toolset.
  created?: Set<string>;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const HAND_BACK = "hand_back";
export const SAVE_ISSUE_DOCUMENT = "save_issue_document";
export const HAND_BACK_PREFIX = "Handed back by Watch Tower: ";
// The text of the comment when each finding of the round is accepted.
export const NO_OPEN_FINDINGS = "No open findings.";
// The text of the comment when the run opened no review round of the PR.
export const NO_ROUND_OF_RUN = "This run opened no review round.";

// The lines after the first line of a scenario go under its list item, so that a multi-line scenario does not end the
// Markdown list.
const indent = (text: string) => text.split(/\r?\n/).join("\n  ");

// The comment of the hand back of a handoff run: the reason, the gap, and each finding of the newest round of the run
// that is not accepted, with its status. An answered finding is not done: its verdict is still to come. Null findings:
// the run opened no round.
export function handoffHandBackComment(reason: HandBackReason, gap: string, findings: Finding[] | null): string {
  const open = findings?.filter((f) => f.status !== "accepted") ?? [];
  const list =
    findings === null
      ? NO_ROUND_OF_RUN
      : open.length
        ? [
            "Findings of the newest review round of this run that are not accepted:",
            ...open.map((f) => `- ${f.label} (${f.severity}, ${f.status}): ${indent(f.scenario)}`),
          ].join("\n")
        : NO_OPEN_FINDINGS;
  return `Handed back by Watch Tower (${reason}): ${gap}\n\n${list}`;
}

// title: required with no append, and ignored with append. append: needs the id.
const documentShape = {
  title: z.string().trim().min(1).optional(),
  content: z.string().min(1),
  id: z.string().min(1).optional(),
  append: z.boolean().optional(),
};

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

// The tools of a dev run: open the draft PR, comment, save a document of the issue, and hand back.
// With `inReview`, the PR is open and the issue stays In Review, so the tools leave out open_pr and hand_back. With
// `handBackPr` too, a handoff run hands back its PR (ADR 0039): hand_back puts the PR back to draft first. Without
// `documents`, the tools leave out save_issue_document: only a dev and a handoff run write a document.
export function createIssueTools(
  ctx: IssueToolContext,
  run: Run,
  { inReview = false, documents = true, handBackPr }: { inReview?: boolean; documents?: boolean; handBackPr?: string } = {},
) {
  const { client, issue, run: r, linear, github } = ctx;
  // The reason and the gap of the hand_back of this turn (Run.handBack), or null before a hand_back.
  let handBack: HandBack | null = null;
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
          // The watch holds the PR, and the run keeps the record that it opened it. The watch comes first: a failed
          // write to the watch must not give the run a new PR. A new URL of the PR of the watch (a moved repo) keeps
          // the URL and time of the watch. The write sends the URL that it read as expectedPrUrl (WT-934), but not a
          // stored URL that is not a GitHub PR URL. samePrOfRepo checks the PR of the read and the PR of the write.
          const current = (await client.watches.get(r.watchId)).prUrl;
          if (!current || !(await ctx.samePrOfRepo(prUrl, current))) {
            const set = await client.watches.setPr(r.watchId, {
              prUrl,
              ...(createdAt && { openedAt: createdAt }),
              ...((current === null || GitHubPrUrl.safeParse(current).success) && { expectedPrUrl: current }),
            });
            const stop = "Do not call open_pr again: tell the user which PR the watch must hold.";
            const watchPr = set.prUrl;
            // A failed read of the repo of the watch URL gets the same instruction: a second open_pr gives the same PR.
            const same =
              watchPr !== null &&
              (await ctx.samePrOfRepo(prUrl, watchPr).catch((err: unknown) => {
                throw new Error(
                  `The watch holds the PR ${watchPr}, and the runner cannot check that it is the PR ${prUrl} that open_pr opened: ${describeError(err)}. ${stop}`,
                );
              }));
            if (!same) {
              throw new Error(
                `The watch holds the PR ${watchPr ?? "none"}, not the PR ${prUrl} that open_pr opened: another writer set the PR of the watch. ${stop}`,
              );
            }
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
      `Create a document on ${issue}, or update the document of ${issue} with the id: the title and the content replace the old ones. With append true and the id, content is only a new section: the runner adds it at the end of the stored content of the document, after an empty line, and the document keeps its title (a title is ignored). Do not read the document to send its content again. When the runner cannot read the stored content, the call fails and writes nothing. When the stored content already ends with the section, the call writes nothing. Returns its id and URL.`,
      documentShape,
      (args) =>
        run(async () => {
          // The title as the api reads it: the api trims it, so a blank title fails here, before the save in Linear.
          const parsed = z.object(documentShape).safeParse(args);
          if (!parsed.success) {
            throw new Error(`Invalid input. ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
          }
          const { title, content, id, append } = parsed.data;
          if (append && !id) throw new Error("Invalid input. id: append needs the id of the document");
          if (!append && !title) throw new Error("Invalid input. title: Required");
          const saved = await linear.saveDocument(
            append && id ? { issue, content, id, append: true } : { issue, title: title!, content, ...(id ? { id } : {}) },
          );
          if (!id) created.add(saved.id);
          // The api records the save, so the runner knows at the end of a dev run that the run saved a document.
          // Linear has the document: the error names it, so the agent saves it again with the id.
          try {
            const action = created.has(saved.id) ? "created" : "updated";
            await client.runs.putDocument(r.id, saved.id, { issue, url: saved.url, title: saved.title, action });
          } catch (err) {
            throw new Error(
              `Linear saved the document ${saved.id} (${saved.url}), and Watch Tower could not record it: ${describeError(err)}. Call ${SAVE_ISSUE_DOCUMENT} again with id "${saved.id}".`,
            );
          }
          documented = true;
          return { id: saved.id, url: saved.url };
        }),
    ),
  ];

  // A comment of this run with the same first line stops a second comment, also from a call in a later turn. The
  // check compares the first line, which Linear does not rewrite. A comment from before the run does not count: an
  // earlier run can have the same first line.
  const firstLine = (text: string) => text.split("\n", 1)[0];
  const since = Date.parse(r.createdAt);
  const commentOnce = async (body: string) => {
    const comments = await linear.comments(issue);
    if (comments.some((c) => Date.parse(c.createdAt) >= since && firstLine(c.body) === firstLine(body))) return;
    await linear.comment(issue, body);
  };

  if (inReview && handBackPr) {
    tools.push(
      tool(
        HAND_BACK,
        "Hand the issue back to Scoping: reason underscoped when the spec does not cover the work of the PR, too-big when the fixes of the grill are too much for one PR. Say what is missing in gap. The PR goes back to draft, the findings of the newest review round of this run that are not accepted go into the comment, and the round stays open. The run ends after this call.",
        { reason: HandBackReason, gap: z.string().min(1) },
        ({ reason, gap }) =>
          run(async () => {
            // The draft comes first: when the undo fails, the issue keeps its status and gets no comment.
            await github.markPrDraft({ cwd: r.worktree, url: handBackPr });
            // After the draft, an error says so: the agent must not end the run with a draft PR on an issue In Review.
            try {
              const { repo, pr } = prOf(handBackPr);
              // Only a round of this run: a round of an earlier run is not the grill of this handoff. The list comes
              // newest first.
              const own = (await client.reviews.list({ repo, pr })).find((round) => round.reviewerRunId === r.id);
              await commentOnce(handoffHandBackComment(reason, gap, own?.findings ?? null));
              await linear.setStatus(issue, "Scoping");
            } catch (err) {
              const next =
                err instanceof LinearLastingError
                  ? "A second call fails the same way: ask the user with ask_question."
                  : `Call ${HAND_BACK} again, or ask the user with ask_question.`;
              throw new Error(`${describeError(err)} The PR is a draft now, but the issue can still be In Review. ${next}`);
            }
            handBack = { reason, gap };
            // The run stores the hand back now, so that a failed end of the turn, a stop of the runner or a question
            // after the call does not lose it. The end of the turn sends it again. A failed write does not fail the
            // call: the issue is in Scoping, and the call stops the turn.
            const stored = await client.runs.update(r.id, { handedBack: true, handBack, runner: r.runner }).then(
              () => true,
              () => false,
            );
            return { status: "handed back to Scoping", pr: "draft", ...(stored ? {} : { run: "the end of the run records the hand back" }) };
          }),
      ),
    );
  } else if (!inReview) {
    tools.push(
      tool(
        HAND_BACK,
        "Hand the issue back to Scoping when the spec does not cover the work. Say what is missing. The run ends after this call.",
        { gap: z.string().min(1) },
        ({ gap }) =>
          run(async () => {
            await commentOnce(`${HAND_BACK_PREFIX}${gap}`).catch((err: unknown) => {
              if (err instanceof LinearLastingError || !(err instanceof Error)) throw err;
              throw new Error(`${err.message} Call ${HAND_BACK} again: it adds no second comment.`);
            });
            await linear.setStatus(issue, "Scoping");
            // A dev run has no reason. The run stores the hand back now, as in the hand_back of a handoff run, and the
            // end of the turn sends it again with the status. A failed write does not fail the call.
            handBack = { reason: null, gap };
            const stored = await client.runs.update(r.id, { handBack, runner: r.runner }).then(
              () => true,
              () => false,
            );
            return { status: "handed back to Scoping", ...(stored ? {} : { run: "the end of the run records the hand back" }) };
          }),
      ),
    );
  }

  const dropped = new Set([...(inReview ? ["open_pr"] : []), ...(documents ? [] : [SAVE_ISSUE_DOCUMENT])]);
  const kept = tools.filter((t) => !dropped.has(t.name));
  return { tools: kept, handedBack: () => handBack !== null, handBack: () => handBack, pr: () => pr, documented: () => documented };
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
