import type { Client, Finding, Question, Review, RunKind, RunMode, Wakeup } from "@watchtower/contract";
import type { LinearIssue } from "./linear.ts";

export function systemAppend(mode: RunMode): string {
  const decide =
    mode === "autonomous"
      ? [
          "This run is autonomous. Do not stop to ask.",
          "When you meet a decision you would ask the user about, call record_decision with the options and your pick. Then go on.",
        ]
      : [
          "When you meet a decision you cannot settle yourself, call ask_question with options and your recommendation.",
          "The run pauses after ask_question. It resumes with the answer in a new message.",
        ];
  return ["You run inside Watch Tower. Use the mcp__watchtower__ tools to reach it.", ...decide].join("\n");
}

const RECORD_STEP =
  "If you meet a decision that you would ask the user about, do not stop to ask. Call record_decision with the options and your pick, then go on.";

export function issuePrompt(kind: RunKind, issue: LinearIssue, mode: RunMode = "autonomous"): string {
  return kind === "implementation" ? implementationPrompt(issue, mode) : scopingPrompt(issue, mode);
}

// The generic prompt. A later issue gives scoping its own prompt.
function scopingPrompt(issue: LinearIssue, mode: RunMode): string {
  return [
    "Scope this issue: settle the open questions and write the spec. Do not write the code.",
    ...(mode === "autonomous" ? [RECORD_STEP] : []),
    "",
    ...issueHeader(issue),
  ].join("\n");
}

function implementationPrompt(issue: LinearIssue, mode: RunMode): string {
  const decide =
    mode === "interactive"
      ? "2. If the plan needs a decision that the spec does not cover, call hand_back. Do not guess."
      : `2. ${RECORD_STEP}`;
  return [
    "Implement this issue in this worktree. Keep to the spec.",
    "",
    ...issueHeader(issue),
    "",
    "Steps:",
    "1. Read the spec. Write a short plan.",
    decide,
    "3. Install the dependencies if they are missing. For Watch Tower work, run `pnpm install` in `watchtower/`.",
    "4. Make the change. Add tests for it.",
    "5. Run the tests. Fix what fails.",
    "6. Commit on the current branch with a clear message. Do not push. Do not change the branch.",
    "7. Call open_pr with a title and a short body: what changed, and how you tested it.",
  ].join("\n");
}

function issueHeader(issue: LinearIssue): string[] {
  return [
    `Issue: ${issue.key} ${issue.title}`,
    `Status: ${issue.status}`,
    `Branch: ${issue.branch}`,
    "",
    issue.description.trim() || "The issue has no description.",
  ];
}

export async function resumePrompt(client: Client, wakeup: Wakeup): Promise<string> {
  if (wakeup.reason === "question-answered") {
    return questionPrompt(await client.questions.get(wakeup.refId));
  }
  return reviewPrompt(await client.reviews.get(wakeup.refId));
}

function questionPrompt(q: Question): string {
  const option = q.options.find((o) => o.key === q.answer?.optionKey);
  const lines = [
    "Your question has an answer. Continue the work.",
    "",
    `Question: ${q.question}`,
    `Chosen option: ${option ? `${option.key} (${option.label})` : "none"}`,
  ];
  if (q.answer?.text) lines.push(`Answer text: ${q.answer.text}`);
  return lines.join("\n");
}

function reviewPrompt(r: Review): string {
  return [
    `Every finding of review ${r.id} on ${r.repo}#${r.pr} at ${r.headSha} has an answer. Continue the work.`,
    ...r.findings.map(findingText),
  ].join("\n\n");
}

function findingText(f: Finding): string {
  const where = f.endLine ? `${f.path}:${f.line}-${f.endLine}` : `${f.path}:${f.line}`;
  const lines = [
    `${f.label} (${f.severity}) ${where}`,
    `Scenario: ${f.scenario}`,
    `Fix: ${f.fix}`,
  ];
  for (const a of f.answers) {
    const refs = [
      a.fixedIn && `fixed in ${a.fixedIn}`,
      a.pinningTest && `pinning test ${a.pinningTest}`,
      a.linkedIssue && `filed as ${a.linkedIssue}`,
    ].filter(Boolean);
    lines.push(`Answer (${a.triage}): ${a.body}${refs.length ? ` [${refs.join(", ")}]` : ""}`);
  }
  return lines.join("\n");
}
