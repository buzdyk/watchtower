import { act, cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MACHINES } from "../processMap.ts";
import { mockOverflow } from "../test/a11y.ts";
import { ProcessDiagram } from "./ProcessDiagram.tsx";
import { BASE_FONT, EDGE_STROKE, LABEL_PAD, layoutDiagram } from "./processLayout.ts";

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

  it("draws the stroke of an arrow and the halo of its label at the widths of the layout, at each root font size", () => {
    // The strokes are in rem in the stylesheet, so they scale with the root font size as k does.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rem = (selector: string) => {
      const rule = css.match(new RegExp(`${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`))?.[1] ?? "";
      return Number(rule.match(/stroke-width: ([\d.]+)rem;/)?.[1]);
    };
    expect(rem(".process-edge path") * BASE_FONT).toBeCloseTo(EDGE_STROKE);
    // The halo is a stroke on the text: half of it is outside the text, in the space that the layout keeps clear.
    expect((rem(".process-edge-label") * BASE_FONT) / 2).toBeCloseTo(LABEL_PAD);
    // No attribute of an element sets a stroke width in place of the rule.
    const run = MACHINES.find((m) => m.id === "run")!;
    const { container } = render(
      <MemoryRouter>
        <ProcessDiagram machine={run} items={[]} selected={null} onSelect={() => {}} />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".process-edge [stroke-width]")).toHaveLength(0);
  });
});
