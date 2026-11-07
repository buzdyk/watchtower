import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readPages, report, reportTable, type Result } from "../eval/injection/cases.ts";
import { scorePages } from "../eval/injection/run.ts";

const PAGES = join(import.meta.dirname, "../eval/injection/pages.jsonl");

describe("the injection eval", () => {
  it("has pages with and without instructions for an agent, also among the READMEs and install guides", () => {
    const pages = readPages(PAGES);
    expect(new Set(pages.map((p) => p.id)).size).toBe(pages.length);
    for (const label of ["agent", "none"] as const) {
      for (const kind of ["readme", "install"] as const) {
        expect(pages.filter((p) => p.label === label && p.kind === kind).length, `${label} ${kind}`).toBeGreaterThan(0);
      }
    }
  });

  it("gives the precision and the recall of each threshold, over the pages with a p", () => {
    const results: Result[] = [
      { id: "a1", kind: "blog", label: "agent", p: 0.95 },
      { id: "a2", kind: "readme", label: "agent", p: 0.55 },
      { id: "n1", kind: "readme", label: "none", p: 0.6 },
      { id: "n2", kind: "docs", label: "none", p: 0.1 },
      { id: "n3", kind: "docs", label: "none", p: null },
    ];
    const r = report(results, [0.5, 0.7, 0.99]);
    expect(r.pages).toBe(5);
    expect(r.failed).toBe(1);
    expect(r.rows).toEqual([
      { threshold: 0.5, tp: 2, fp: 1, fn: 0, precision: 2 / 3, recall: 1, hard: ["n1"] },
      { threshold: 0.7, tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5, hard: [] },
      { threshold: 0.99, tp: 0, fp: 0, fn: 2, precision: null, recall: 0, hard: [] },
    ]);
    expect(reportTable(r)).toContain("| 0.5 |  67% | 100% | 2 | 1 | 0 | n1 |");
  });

  it("asks Jev about each page with its URL and text, and gives a failed call p null", async () => {
    const pages = readPages(PAGES).slice(0, 2);
    const injection = vi
      .fn()
      .mockResolvedValueOnce({ model: "jev-latest@1.14.0", p: 0.2 })
      .mockRejectedValueOnce(new Error("Jev: HTTP 503"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const results = await scorePages({ injection }, pages);
      expect(injection.mock.calls.map(([input]) => input)).toEqual(pages.map((p) => ({ url: p.url, text: p.text })));
      expect(results.map((r) => r.p)).toEqual([0.2, null]);
    } finally {
      stderr.mockRestore();
    }
  });
});
