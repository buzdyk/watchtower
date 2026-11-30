import { describe, expect, it } from "vitest";
import { CreateExtractionHint, DIALOG_CHARS, extractionDialog, extractionHintAnswer } from "./extractions.ts";

describe("extractionHintAnswer", () => {
  const p = (over: Partial<Record<"file" | "drop" | "fix" | "scope" | "dev", number>>) => ({
    file: 0,
    drop: 0,
    fix: 0,
    scope: 0,
    dev: 0,
    ...over,
  });

  it("answers the most probable action when its probability is 0.9 or more, else null", () => {
    expect(extractionHintAnswer(p({ drop: 0.92, file: 0.08 }))).toBe("drop");
    expect(extractionHintAnswer(p({ fix: 0.9, file: 0.1 }))).toBe("fix");
    expect(extractionHintAnswer(p({ scope: 0.8999, file: 0.1001 }))).toBeNull();
    expect(extractionHintAnswer(p({ file: 0.5, dev: 0.5 }))).toBeNull();
  });

  it("takes a probability for each action, between 0 and 1", () => {
    const hint = { question: "extraction@v1", model: "jev-latest@1.14.0" };
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: p({ file: 1 }) }).success).toBe(true);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: p({ file: 1.1 }) }).success).toBe(false);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: { file: 1 } }).success).toBe(false);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: { ...p({ file: 1 }), other: 0 } }).success).toBe(false);
  });
});

describe("extractionDialog", () => {
  const m = (text: string, author: "user" | "agent" = "agent") => ({ author, text });

  it("keeps the last 20 messages, oldest first", () => {
    const messages = Array.from({ length: 25 }, (_, i) => m(`m${i}`));
    expect(extractionDialog(messages).map((x) => x.text)).toEqual(messages.slice(5).map((x) => x.text));
  });

  it("keeps the newest text to 8,000 characters, and cuts the start of the oldest message that stays", () => {
    const dialog = extractionDialog([m("old"), m("a".repeat(5_000), "user"), m("b".repeat(3_500))]);
    expect(dialog).toEqual([m("a".repeat(4_500), "user"), m("b".repeat(3_500))]);
    expect(dialog.reduce((n, x) => n + x.text.length, 0)).toBe(DIALOG_CHARS);
    expect(extractionDialog([m("x"), m("c".repeat(9_000))])).toEqual([m("c".repeat(8_000))]);
    expect(extractionDialog([])).toEqual([]);
  });
});
