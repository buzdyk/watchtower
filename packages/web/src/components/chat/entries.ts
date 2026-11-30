import type { Message, Question, Run, Suggestion } from "@watchtower/contract";

// The prompt of a run is the first user message of the run.
export type Entry =
  | { kind: "prompt"; run: Run }
  | { kind: "message"; message: Message }
  | { kind: "question"; question: Question }
  | { kind: "suggestion"; suggestion: Suggestion };

export function entryAt(e: Entry): string {
  if (e.kind === "prompt") return e.run.createdAt;
  if (e.kind === "suggestion") return e.suggestion.createdAt;
  return e.kind === "message" ? e.message.createdAt : e.question.createdAt;
}

export function entryKey(e: Entry): string {
  if (e.kind === "prompt") return `prompt-${e.run.id}`;
  if (e.kind === "suggestion") return `suggestion-${e.suggestion.id}`;
  return e.kind === "message" ? e.message.id : e.question.id;
}

// The first line of a Markdown text that has words, without the marks of a heading, a list item or a quote.
export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.replace(/^\s*(#+|[-*+]|\d+\.|>)\s+/, "").trim();
}
