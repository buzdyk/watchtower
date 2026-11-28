import type { DigestItem, DigestRun, RunKind } from "@watchtower/contract";

// The digest of a watch in the first message of a run (WT-948): the facts of the earlier runs of the watch, under
// DIGEST_HEADING, after the steps of the kind and before the message of the user.

export const DIGEST_HEADING = "Earlier on this watch:";

// The note at the start of the section.
export const DIGEST_NOTE =
  "These items come from earlier runs of this watch, oldest first. An item whose head is not the current HEAD can be " +
  "stale: check it against the code. Do not ask again a question that has an answer here, unless the code changed it.";

// The longest section, in characters. Over it, the oldest run-end items drop first, then the oldest other items.
export const DIGEST_MAX = 8_000;

// The longest text of an item, in characters, before the cut.
export const CUT_SHORT = 300; // a question and a run end
export const CUT_LONG = 500; // an answer text, a reason, a gap and a message

// The kinds whose first message gets the digest. A handoff run gets no run-end items. Each other kind gets none.
const DIGEST_KINDS: ReadonlySet<RunKind> = new Set(["scoping", "dev", "handoff", "merge", "answer"]);

// The text on one line, with at most max characters: a longer text ends in "…".
export function cut(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

const quoted = (text: string, max: number) => `"${cut(text, max)}"`;

// UTC, to the minute: 2026-11-15 14:02.
const time = (at: string) => new Date(at).toISOString().slice(0, 16).replace("T", " ");

const runOf = (run: DigestRun) => `${run.kind ?? "unknown"} run ${run.id.slice(0, 7)}`;

// One line for the item, for example:
// - 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: question "Take unscoped?". Answer: unscoped (user, via overseer): "take unscoped".
export function digestLine(item: DigestItem): string {
  const where = [time(item.at), ...(item.run ? [runOf(item.run)] : [])].join(", ");
  const at = item.head ? ` at head ${item.head.slice(0, 7)}` : "";
  return `- ${where}${at}: ${fact(item)}`;
}

function fact(item: DigestItem): string {
  switch (item.kind) {
    case "answer": {
      const by = `${item.answeredBy}${item.via ? `, via ${item.via}` : ""}`;
      const answer = item.option !== null ? `Answer: ${cut(item.option, CUT_SHORT)} (${by})` : `Answer (${by})`;
      const text = item.text?.trim() ? `: ${quoted(item.text, CUT_LONG)}` : "";
      return `question ${quoted(item.question, CUT_SHORT)}. ${answer}${text}.`;
    }
    case "decision":
      return `decision on ${quoted(item.question, CUT_SHORT)}: ${cut(item.pick, CUT_SHORT)}. Reason: ${quoted(item.reason, CUT_LONG)}.`;
    case "message":
      return `message of the ${item.writer}: ${quoted(item.text, CUT_LONG)}.`;
    case "run-end": {
      const text = item.text?.trim() ? ` Last message: ${quoted(item.text, CUT_SHORT)}.` : "";
      return `the run ended ${item.status}.${text}`;
    }
    case "hand-back":
      return `hand back to Scoping${item.reason ? ` (${item.reason})` : ""}: ${quoted(item.gap, CUT_LONG)}.`;
  }
}

const dropLine = (count: number) =>
  `${count} older ${count === 1 ? "item" : "items"} dropped to keep this section under ${DIGEST_MAX} characters.`;

function section(lines: string[], dropped: number): string {
  return [DIGEST_HEADING, "", DIGEST_NOTE, ...(dropped ? ["", dropLine(dropped)] : []), "", ...lines].join("\n");
}

// The section of the digest for the first message of a run of the kind, or null: a kind with no digest, or no items.
// items: oldest first, as the api gives them.
export function digestSection(kind: RunKind, items: readonly DigestItem[]): string | null {
  if (!DIGEST_KINDS.has(kind)) return null;
  const kept = items
    .filter((item) => kind !== "handoff" || item.kind !== "run-end")
    .map((item) => ({ item, line: digestLine(item) }));
  if (!kept.length) return null;
  let dropped = 0;
  while (kept.length > 1 && section(kept.map((k) => k.line), dropped).length > DIGEST_MAX) {
    const runEnd = kept.findIndex((k) => k.item.kind === "run-end");
    kept.splice(runEnd >= 0 ? runEnd : 0, 1);
    dropped++;
  }
  return section(kept.map((k) => k.line), dropped);
}

// The prompt with the section of the digest at its end. A null section leaves the prompt as it is.
export function withDigest(prompt: string, digest: string | null): string {
  return digest ? [prompt, "", digest].join("\n") : prompt;
}
