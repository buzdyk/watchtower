import axe from "axe-core";
import { getAllByRole } from "@testing-library/react";

// The axe violations in the element, one line each: the rule and the selectors of the nodes.
// jsdom has no layout and no canvas, so the check of the color contrast is off. The proof checks it in a browser.
export async function axeViolations(element: Element): Promise<string[]> {
  const result = await axe.run(element, { resultTypes: ["violations"], rules: { "color-contrast": { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`);
}

// The faults of the headings in the element that a screen reader reads: not one h1, or a level that goes
// down by more than one step, for example an h2 then an h4.
export function headingFaults(element: HTMLElement): string[] {
  const levels = getAllByRole(element, "heading").map((h) => Number(h.tagName.slice(1)) || Number(h.getAttribute("aria-level")));
  const faults: string[] = [];
  const ones = levels.filter((level) => level === 1).length;
  if (ones !== 1) faults.push(`${ones} h1`);
  levels.forEach((level, at) => {
    const before = at === 0 ? 0 : levels[at - 1]!;
    if (level > before + 1) faults.push(`h${before} then h${level}`);
  });
  return faults;
}

// The number of changes in the element since the call, for example in a live region. A screen reader reads
// a live region when it changes, so no change means that it reads nothing.
export function watchChanges(element: Node): () => number {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((list) => records.push(...list));
  observer.observe(element, { childList: true, subtree: true, characterData: true, attributes: true });
  return () => {
    records.push(...observer.takeRecords());
    return records.length;
  };
}

// The number of changes since the call that add a node or change a text in the element. A screen reader reads
// these changes in a live region. It does not read a removal.
export function watchAdditions(element: Node): () => number {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((list) => records.push(...list));
  observer.observe(element, { childList: true, subtree: true, characterData: true });
  return () => {
    records.push(...observer.takeRecords());
    return records.filter((r) => r.type === "characterData" || r.addedNodes.length > 0).length;
  };
}
