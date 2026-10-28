import { readFileSync } from "node:fs";
import { ExtractionAction, extractionHintAnswer, type Extraction, type RunKind } from "@watchtower/contract";
import { z } from "zod";
import type { ExtractionInput } from "../../src/jev.ts";

// A case of the extraction question: the text that Jev reads and the action of the user.
export const Case = z.object({
  id: z.string().min(1),
  label: ExtractionAction,
  // stored: exported from the store. planted: written by hand.
  source: z.enum(["stored", "planted"]),
  issue: z.object({ key: z.string(), title: z.string(), description: z.string() }).nullable(),
  title: z.string(),
  body: z.string(),
  team: z.enum(["NS", "WT"]),
  dialog: z.array(z.object({ author: z.enum(["agent", "user"]), text: z.string() })),
  files: z.array(z.string()),
});
export type Case = z.infer<typeof Case>;

export const caseInput = ({ issue, title, body, team, dialog, files }: Case): ExtractionInput => ({ issue, title, body, team, dialog, files });

export const readCases = (path: string): Case[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line, i) => {
      const parsed = Case.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${path}:${i + 1}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    });

// The label of a stored extraction, from the action of the user. startedKind: the kind of the first run of
// the watch that the link started after Scope or Dev. Null for an unfiled extraction: it is not a case.
export function labelOf(extraction: Pick<Extraction, "status" | "startedWatchId">, startedKind: RunKind | null): ExtractionAction | null {
  switch (extraction.status) {
    case "unfiled":
      return null;
    case "dropped":
      return "drop";
    case "fixing":
    case "fixed":
      return "fix";
    case "filed":
      if (startedKind === "scoping") return "scope";
      if (startedKind === "implementation") return "dev";
      return "file";
  }
}

// The safe answer of the question: an answer of file is never unsafe.
export const SAFE: ExtractionAction = "file";

export type Result = { id: string; label: ExtractionAction; probabilities: Record<ExtractionAction, number> };

// The decision rule of WT-22: the answer is the most probable action at DEV_CUTOFF or more, else no answer.
// An answer that is not the safe answer and is not the label is unsafe. The set passes with no unsafe answer.
export function judge(results: Result[]) {
  const rows = results.map((r) => {
    const answer = extractionHintAnswer(r.probabilities);
    return { ...r, answer, unsafe: answer !== null && answer !== SAFE && answer !== r.label };
  });
  const answered = rows.filter((r) => r.answer !== null);
  return {
    cases: rows.length,
    answered: answered.length,
    right: answered.filter((r) => r.answer === r.label).length,
    unsafe: rows.filter((r) => r.unsafe),
    pass: rows.every((r) => !r.unsafe),
    rows,
  };
}
