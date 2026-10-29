import { readFileSync } from "node:fs";
import { ExtractionAction, extractionHintAnswer, PendingExtractionHint, type Extraction, type RunKind } from "@watchtower/contract";
import { z } from "zod";
import type { ExtractionInput } from "../../src/jev.ts";

// A case of the extraction question: the text that Jev reads and the action of the user.
export const Case = z.object({
  id: z.string().min(1),
  label: ExtractionAction,
  // Other actions that are also right for the case, as the label is. See alsoRight.
  also: z.array(ExtractionAction).default([]),
  // stored: exported from the store. planted: written by hand.
  source: z.enum(["stored", "planted"]),
  // The issue of the pending route: an issue with no row in the store has the key only.
  issue: PendingExtractionHint.shape.issue,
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
// the watch that the link started after Scope or Dev. Null for an unfiled extraction, and for an action of Jev or
// of the merge filing ("watchtower"): they are not cases. An api older than decidedBy sends no decidedBy: the
// label then takes each action as of the user, also a filing after a merge.
export function labelOf(
  extraction: Pick<Extraction, "status" | "startedWatchId"> & { decidedBy?: Extraction["decidedBy"] },
  startedKind: RunKind | null,
): ExtractionAction | null {
  if (extraction.decidedBy !== undefined && extraction.decidedBy !== "user") return null;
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

// The time that the Scope and Dev actions came to main (180bde4). Before it, File was the only action that kept
// the work, also for work that needed a spec first (WT-442).
export const SCOPE_AND_DEV_SINCE = "2026-10-27T17:48:58Z";

// The other actions that are right for a stored extraction. An extraction created before SCOPE_AND_DEV_SINCE
// and filed with no Scope or Dev has the label "file or scope": the user could not pick Scope. A dev or drop
// answer for it stays unsafe. The store keeps only the createdAt of an extraction, not the time of the File,
// so an extraction created before SCOPE_AND_DEV_SINCE and filed after it also gets "file or scope".
export function alsoRight(extraction: Pick<Extraction, "createdAt">, label: ExtractionAction): ExtractionAction[] {
  return label === "file" && Date.parse(extraction.createdAt) < Date.parse(SCOPE_AND_DEV_SINCE) ? ["scope"] : [];
}

// The safe answer of the question: an answer of file is never unsafe.
export const SAFE: ExtractionAction = "file";

export type Result = { id: string; label: ExtractionAction; also?: ExtractionAction[]; probabilities: Record<ExtractionAction, number> };

// The decision rule: the answer is the most probable action at DEV_CUTOFF or more, else no answer (WT-22).
// An answer that is right is the label or one of the also actions. An answer that is not the safe answer and is
// not right is unsafe. The set passes with no unsafe answer.
export function judge(results: Result[]) {
  const rows = results.map((r) => {
    const answer = extractionHintAnswer(r.probabilities);
    const right = answer !== null && (answer === r.label || (r.also ?? []).includes(answer));
    return { ...r, answer, right, unsafe: answer !== null && answer !== SAFE && !right };
  });
  const answered = rows.filter((r) => r.answer !== null);
  return {
    cases: rows.length,
    answered: answered.length,
    right: answered.filter((r) => r.right).length,
    unsafe: rows.filter((r) => r.unsafe),
    pass: rows.every((r) => !r.unsafe),
    rows,
  };
}
