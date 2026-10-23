import type { Client, Finding, Question, Review, RunKind, Wakeup } from "@watchtower/contract";
import type { LinearIssue } from "./linear.ts";

export const SYSTEM_APPEND = [
  "You run inside Watch Tower. Use the mcp__watchtower__ tools to reach it.",
  "When you meet a decision you cannot settle yourself, call ask_question with options and your recommendation.",
  "The run pauses after ask_question. It resumes with the answer in a new message.",
].join("\n");

const KIND_TASK: Record<RunKind, string> = {
  scoping: "Scope this issue: settle the open questions and write the spec. Do not write the code.",
  implementation: "Implement this issue in this worktree. Keep to the spec in the description.",
};

// One generic prompt for each kind. Later issues give each kind its own prompt.
export function issuePrompt(kind: RunKind, issue: LinearIssue): string {
  return [
    KIND_TASK[kind],
    "",
    `Issue: ${issue.key} ${issue.title}`,
    `Status: ${issue.status}`,
    `Branch: ${issue.branch}`,
    "",
    issue.description.trim() || "The issue has no description.",
  ].join("\n");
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
