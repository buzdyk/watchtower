import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { MACHINES } from "../processMap.ts";
import { mockOverflow } from "../test/a11y.ts";
import { ProcessDiagram } from "./ProcessDiagram.tsx";
import { layoutDiagram } from "./processLayout.ts";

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
      expect(layout.observed()).toHaveLength(1);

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
});
