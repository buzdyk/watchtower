import type { Question, RecordDecision } from "@watchtower/contract";

// Linear comments log activity that does not go stale: answers and decisions.
// A spec change goes in the description. Linear keeps the history of the description.

export function answerComment(q: Question): string {
  const option = q.options.find((o) => o.key === q.answer?.optionKey);
  const lines = [`**Answered:** ${q.question}`, `Chosen: ${option ? optionText(option) : "no option"}`];
  if (q.answer?.text) lines.push(`Answer: ${q.answer.text}`);
  if (q.answer) lines.push(`By ${q.answer.answeredBy}.`);
  return lines.join("\n");
}

export function decisionComment(d: RecordDecision): string {
  const option = d.options.find((o) => o.key === d.pick);
  return [
    `**Decided without asking:** ${d.question}`,
    `Pick: ${option ? optionText(option) : d.pick}`,
    `Reason: ${d.reason}`,
  ].join("\n");
}

function optionText(o: { key: string; label: string }): string {
  return `${o.label} (${o.key})`;
}
