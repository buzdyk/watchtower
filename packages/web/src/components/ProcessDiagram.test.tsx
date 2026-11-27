import { act, cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MACHINES } from "../processMap.ts";
import { mockOverflow } from "../test/a11y.ts";
import { ProcessDiagram } from "./ProcessDiagram.tsx";
import { LABEL_PAD, layoutDiagram } from "./processLayout.ts";

afterEach(() => {
  cleanup();
  document.documentElement.style.fontSize = "";
});

describe("ProcessDiagram", () => {
  it("lays the diagram out again when the root font size changes with the page open", () => {
    const layout = mockOverflow({ scrollWidth: 0, clientWidth: 0 });
    try {
      const run = MACHINES.find((m) => m.id === "run")!;
      const { container } = render(
        <MemoryRouter>
          <ProcessDiagram machine={run} items={[]} selected={null} onSelect={() => {}} />
        </MemoryRouter>,
      );
      const svg = container.querySelector("svg")!;
      expect(Number(svg.getAttribute("width"))).toBeCloseTo(layoutDiagram(run, 1).view.w);

      act(() => {
        document.documentElement.style.fontSize = "20px";
        layout.resize({ scrollWidth: 0, clientWidth: 0 });
      });
      expect(Number(svg.getAttribute("width"))).toBeCloseTo(layoutDiagram(run, 1.25).view.w);

      cleanup();
      expect(layout.live()).toBe(0);
      expect(document.body.querySelector("span[aria-hidden]")).toBeNull();
    } finally {
      layout.restore();
    }
  });

  it("draws the halo of an arrow label as wide as the space that the layout keeps around the label, at each root font size", () => {
    // A rule of the stylesheet comes before the attribute of the element, so no rule sets the stroke of a label.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/\.process-edge-label \{[^}]*stroke-width/);

    const run = MACHINES.find((m) => m.id === "run")!;
    for (const size of [12, 14, 16, 20]) {
      document.documentElement.style.fontSize = `${size}px`;
      const { container } = render(
        <MemoryRouter>
          <ProcessDiagram machine={run} items={[]} selected={null} onSelect={() => {}} />
        </MemoryRouter>,
      );
      const labels = [...container.querySelectorAll(".process-edge-label")];
      expect(labels.length).toBeGreaterThan(0);
      // The halo is a stroke on the text: half of it is outside the text.
      for (const label of labels) expect(Number(label.getAttribute("stroke-width")) / 2).toBeCloseTo(LABEL_PAD * (size / 16));
      cleanup();
    }
  });
});
