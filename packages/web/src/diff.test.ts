import { describe, expect, it } from "vitest";
import { lineDiff } from "./diff.ts";

describe("lineDiff", () => {
  it("keeps the same lines, and marks the removed and the added ones", () => {
    expect(lineDiff("## What\nStore runs.\n## Open\nNone.", "## What\nStore the runs.\n## Open\nNone.")).toEqual([
      { kind: "same", text: "## What" },
      { kind: "del", text: "Store runs." },
      { kind: "add", text: "Store the runs." },
      { kind: "same", text: "## Open" },
      { kind: "same", text: "None." },
    ]);
  });

  it("marks every line as added when the text before is empty", () => {
    expect(lineDiff("", "a\nb")).toEqual([
      { kind: "add", text: "a" },
      { kind: "add", text: "b" },
    ]);
  });

  it("marks every line as removed when the text after is empty", () => {
    expect(lineDiff("a", "")).toEqual([{ kind: "del", text: "a" }]);
  });

  it("ignores one newline at the end of a text", () => {
    expect(lineDiff("a\n", "a")).toEqual([{ kind: "same", text: "a" }]);
    expect(lineDiff("a", "a\n")).toEqual([{ kind: "same", text: "a" }]);
  });

  it("gives no change for the same text", () => {
    expect(lineDiff("a\nb", "a\nb").every((l) => l.kind === "same")).toBe(true);
  });
});
