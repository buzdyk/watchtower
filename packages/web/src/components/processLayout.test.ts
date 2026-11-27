import { describe, expect, it } from "vitest";
import { MACHINES } from "../processMap.ts";
import {
  arrowLine,
  boxesMeet,
  grow,
  headTriangle,
  LABEL_PAD,
  NODE_CLEAR,
  labelBox,
  layoutDiagram,
  lineMeetsBox,
  segmentsCross,
  stubLine,
  triangleMeetsBox,
  type Box,
  type Layout,
  type Point,
} from "./processLayout.ts";

type Line = { key: string; points: Point[]; ends: string[] };
type Thing = { name: string; box: Box };

// The lines of the arrows and the stubs, with the states at their ends.
const linesOf = (l: Layout): Line[] => [
  ...l.arrows.map((a) => ({ key: a.key, points: arrowLine(a), ends: [a.from, a.to] })),
  ...l.stubs.map((s) => ({ key: s.key, points: stubLine(s), ends: [s.state] })),
];

const labelsOf = (l: Layout): (Thing & { key: string })[] =>
  [...l.arrows, ...l.stubs].map((a) => ({ key: a.key, name: `label "${a.label.text}" of ${a.key}`, box: grow(labelBox(a.label, l.k), LABEL_PAD * l.k) }));

// The faults of a layout: a label on a node, an arrowhead, another label or an arrow that is not its own, an arrow
// through a node that is not one of its ends, and two arrows that cross.
function faults(l: Layout): string[] {
  const out: string[] = [];
  const lines = linesOf(l);
  const labels = labelsOf(l);
  const nodes: Thing[] = [...l.nodes.map((n) => ({ name: n.state, box: n.box })), { name: "the node of the states not in the spec", box: l.unmapped }];
  for (const [i, label] of labels.entries()) {
    for (const node of nodes) if (boxesMeet(label.box, grow(node.box, NODE_CLEAR * l.k))) out.push(`${label.name} meets ${node.name}`);
    for (const other of labels.slice(i + 1)) if (boxesMeet(label.box, other.box)) out.push(`${label.name} meets ${other.name}`);
    for (const line of lines) {
      if (line.key !== label.key && lineMeetsBox(line.points, label.box)) out.push(`${label.name} meets the arrow ${line.key}`);
      if (triangleMeetsBox(headTriangle(line.points, l.k), label.box)) out.push(`${label.name} meets the arrowhead of ${line.key}`);
    }
    const { view } = l;
    if (label.box.x < view.x || label.box.y < view.y || label.box.x + label.box.w > view.x + view.w || label.box.y + label.box.h > view.y + view.h)
      out.push(`${label.name} is out of the view`);
  }
  for (const [i, line] of lines.entries()) {
    for (const node of nodes)
      if (!line.ends.includes(node.name) && lineMeetsBox(line.points, node.box)) out.push(`the arrow ${line.key} meets ${node.name}`);
    for (const other of lines.slice(i + 1)) {
      const crosses = line.points.slice(1).some((p, a) => other.points.slice(1).some((q, b) => segmentsCross(line.points[a]!, p, other.points[b]!, q)));
      if (crosses) out.push(`the arrows ${line.key} and ${other.key} cross`);
    }
  }
  return out;
}

describe("the layout of the Process diagrams", () => {
  for (const machine of MACHINES) {
    it(`places the labels of ${machine.title} clear of the nodes, the other labels and the other arrows, with no crossing arrows`, () => {
      expect(faults(layoutDiagram(machine))).toEqual([]);
    });

    for (const k of [0.75, 0.875, 1.25]) {
      it(`keeps the ${machine.title} layout clear at a root font size of ${16 * k}px`, () => {
        expect(faults(layoutDiagram(machine, k))).toEqual([]);
      });
    }
  }

  it("puts the labels of a pair of arrows on the outer side of their curves", () => {
    for (const machine of MACHINES) {
      const l = layoutDiagram(machine);
      for (const a of l.arrows) {
        if (!l.arrows.some((b) => b.from === a.to && b.to === a.from)) continue;
        // The label is on the side of the control point of the curve, away from the straight line between its ends.
        const side = (p: Point) => (a.p2.x - a.p0.x) * (p.y - a.p0.y) - (a.p2.y - a.p0.y) * (p.x - a.p0.x);
        expect(Math.sign(side(a.label)), `${machine.id} ${a.key}`).toBe(Math.sign(side(a.c)));
      }
    }
  });

  it("finds a label near a node, a label on another arrow and two crossing arrows", () => {
    const run = MACHINES.find((m) => m.id === "run")!;
    const l = layoutDiagram(run);
    const running = l.nodes.find((n) => n.state === "Running")!.box;
    const failed = l.arrows.find((a) => a.key === "Running>Failed")!;
    const done = l.arrows.find((a) => a.key === "Running>Done")!;
    // The halo of the label is 5px right of the top corner of Running: inside the space that a label keeps from a node.
    const w = labelBox(failed.label, l.k).w;
    const bad: Layout = {
      ...l,
      arrows: l.arrows.map((a) =>
        a.key === "Running>Failed"
          ? { ...a, label: { ...a.label, x: running.x + running.w + 5 + LABEL_PAD + w / 2, y: running.y } }
          : a.key === "Done>Running"
            ? { ...a, label: { ...a.label, x: (done.p0.x + done.p2.x) / 2, y: (done.p0.y + done.p2.y) / 2 } }
            : a.key === "Waiting>Failed"
              ? { ...a, p0: { x: failed.p0.x, y: failed.p0.y - 20 }, c: { x: failed.p2.x, y: failed.p2.y + 40 } }
              : a,
      ),
    };
    const found = faults(bad);
    expect(found).toContain('label "endTurn, stop" of Running>Failed meets Running');
    expect(found).toContain('label "resume" of Done>Running meets the arrow Running>Done');
    expect(found.some((f) => /^the arrows .* cross$/.test(f))).toBe(true);
  });

  it("finds a label on an arrowhead, an arrow through a node and a label out of the view", () => {
    const run = MACHINES.find((m) => m.id === "run")!;
    const l = layoutDiagram(run);
    const done = l.nodes.find((n) => n.state === "Done")!.box;
    const head = headTriangle(arrowLine(l.arrows.find((a) => a.key === "Running>Failed")!), l.k);
    // The middle of the curve is at the center of Done when the control point is the center of Done mirrored over
    // the middle of the ends.
    const through = (a: Layout["arrows"][number]) => ({ x: 2 * (done.x + done.w / 2) - (a.p0.x + a.p2.x) / 2, y: 2 * (done.y + done.h / 2) - (a.p0.y + a.p2.y) / 2 });
    const bad: Layout = {
      ...l,
      arrows: l.arrows.map((a) =>
        a.key === "Done>Running"
          ? { ...a, label: { ...a.label, x: (head[0]!.x + head[1]!.x + head[2]!.x) / 3, y: (head[0]!.y + head[1]!.y + head[2]!.y) / 3 } }
          : a.key === "Queued>Running"
            ? { ...a, c: through(a) }
            : a.key === "Waiting>Running"
              ? { ...a, label: { ...a.label, x: l.view.x - 50 } }
              : a,
      ),
    };
    const found = faults(bad);
    expect(found).toContain('label "resume" of Done>Running meets the arrowhead of Running>Failed');
    expect(found).toContain("the arrow Queued>Running meets Done");
    expect(found.some((f) => /of Waiting>Running is out of the view$/.test(f))).toBe(true);
  });
});
