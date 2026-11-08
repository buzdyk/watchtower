import axe from "axe-core";
import { getAllByRole } from "@testing-library/react";

// The axe violations in the element, one line each: the rule and the selectors of the nodes.
// jsdom has no layout and no canvas, so the check of the color contrast is off.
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

// The layout of the boxes that scroll, for useScrollBox. jsdom has no layout and no ResizeObserver, so each
// box gets the scrollWidth and the clientWidth that the test sets, and resize() calls each ResizeObserver.
// observed() gives the elements of the ResizeObservers that are not disconnected, and live() gives their number.
// Call restore() at the end of the test.
export function mockOverflow(widths: { scrollWidth: number; clientWidth: number }) {
  const proto = HTMLElement.prototype;
  const scrollWidth = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
  const clientWidth = Object.getOwnPropertyDescriptor(proto, "clientWidth");
  const resizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  // The elements of each ResizeObserver that is not disconnected, by its callback.
  const callbacks = new Map<() => void, Element[]>();
  Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => widths.scrollWidth });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => widths.clientWidth });
  class FakeResizeObserver {
    #callback: () => void;
    constructor(callback: () => void) {
      this.#callback = callback;
    }
    observe(element: Element) {
      callbacks.set(this.#callback, [...(callbacks.get(this.#callback) ?? []), element]);
    }
    unobserve() {}
    disconnect() {
      callbacks.delete(this.#callback);
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: FakeResizeObserver });
  return {
    resize(next: { scrollWidth: number; clientWidth: number }) {
      Object.assign(widths, next);
      callbacks.forEach((_, callback) => callback());
    },
    observed: () => [...callbacks.values()].flat(),
    live: () => callbacks.size,
    restore() {
      for (const [name, descriptor] of [["scrollWidth", scrollWidth], ["clientWidth", clientWidth]] as const) {
        if (descriptor) Object.defineProperty(proto, name, descriptor);
        else delete (proto as unknown as Record<string, unknown>)[name];
      }
      if (resizeObserver) Object.defineProperty(globalThis, "ResizeObserver", resizeObserver);
      else delete (globalThis as Record<string, unknown>).ResizeObserver;
    },
  };
}
