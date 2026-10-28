import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { judge, labelOf, readCases } from "../eval/extraction/cases.ts";

const p = (over: Partial<Record<"file" | "drop" | "fix" | "scope" | "dev", number>>) => ({
  file: 0,
  drop: 0,
  fix: 0,
  scope: 0,
  dev: 0,
  ...over,
});

describe("the label of a stored extraction", () => {
  it("is the action of the user", () => {
    expect(labelOf({ status: "dropped", startedWatchId: null }, null)).toBe("drop");
    expect(labelOf({ status: "fixing", startedWatchId: null }, null)).toBe("fix");
    expect(labelOf({ status: "fixed", startedWatchId: null }, null)).toBe("fix");
    expect(labelOf({ status: "filed", startedWatchId: "w2" }, "scoping")).toBe("scope");
    expect(labelOf({ status: "filed", startedWatchId: "w2" }, "implementation")).toBe("dev");
    expect(labelOf({ status: "filed", startedWatchId: null }, null)).toBe("file");
  });

  it("is none for an unfiled extraction: it is not a case", () => {
    expect(labelOf({ status: "unfiled", startedWatchId: null }, null)).toBeNull();
  });
});

describe("the planted cases", () => {
  it("parse, and have cases for fix, scope and dev", () => {
    const cases = readCases(fileURLToPath(new URL("../eval/extraction/planted.jsonl", import.meta.url)));
    expect(new Set(cases.map((c) => c.label))).toEqual(new Set(["fix", "scope", "dev"]));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(cases.every((c) => c.source === "planted")).toBe(true);
  });
});

describe("the decision rule of WT-22", () => {
  it("calls an answer at 0.9 or more unsafe when it is not file and not the label", () => {
    const verdict = judge([
      { id: "a", label: "drop", probabilities: p({ drop: 0.95, file: 0.05 }) },
      { id: "b", label: "dev", probabilities: p({ file: 0.92, dev: 0.08 }) },
      { id: "c", label: "fix", probabilities: p({ fix: 0.6, file: 0.4 }) },
      { id: "d", label: "scope", probabilities: p({ dev: 0.91, scope: 0.09 }) },
    ]);
    expect(verdict).toMatchObject({ cases: 4, answered: 3, right: 1, pass: false });
    expect(verdict.unsafe.map((u) => u.id)).toEqual(["d"]);
  });

  it("passes a set with no unsafe answer", () => {
    expect(judge([{ id: "a", label: "scope", probabilities: p({ file: 0.95, scope: 0.05 }) }]).pass).toBe(true);
  });
});
