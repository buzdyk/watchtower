import type { Machine, MachineId } from "../processMap.ts";

// The geometry of a diagram of the Process page: the boxes of the nodes, the curves of the arrows and the places of
// their labels. ProcessDiagram draws it, and the geometry test checks that no label sits on a node, on another label
// or on an arrow that is not its own, and that no two arrows cross.

// The cell of each state in a grid: [column, row]. The initial state of the spec has no cell: its moves are stubs at
// the left edge of the grid. A state of the spec that is not here goes to a row below the grid, so the diagram still
// shows each state of the spec. The cells of the Run machine keep each arrow clear of the others: Running is the hub,
// Done is above it, Waiting and Interrupted are above and below the arrow from Running to Failed, and Failed is at
// the right. Waiting and Interrupted sit a quarter of a column to the right, so the labels of the arrows from Running
// to them clear Done.
const LAYOUT: Record<MachineId, Record<string, [number, number]>> = {
  run: { Queued: [0, 1], Running: [1, 1], Done: [1, 0], Waiting: [2.25, 0], Interrupted: [2.25, 2], Failed: [3, 1] },
  issue: {
    Backlog: [0, 0],
    Todo: [0, 1],
    InScoping: [0, 2],
    InProgress: [1, 1],
    InReview: [2, 0],
    IssueDone: [3, 1],
    IssueCanceled: [3, 2],
  },
  sighting: { SightingOpen: [0, 1], Watched: [1, 0], Dismissed: [1, 2] },
  pr: { PrOpen: [0, 1], PrMerged: [1, 0], PrClosed: [1, 2] },
};
// The cell of the live entities whose state is not in the spec: a cell with no state.
const UNMAPPED_CELL: Record<MachineId, [number, number]> = { run: [0, 2], issue: [1, 2], sighting: [0, 2], pr: [0, 2] };

// The lengths of the layout are in px at a root font size of 16px. The diagram multiplies them by the root font size
// divided by 16, so the boxes grow with the text in rem when the font size of the browser is larger.
export const BASE_FONT = 16;
// The pitch of a row and of a column. A machine with fewer columns gets wider ones: its arrows are longer, so their
// labels do not overlap. The Run rows are higher, so its diagonal arrows are steep enough for their labels. Each
// fits a page of 1280 px next to the panel.
const GRID: Record<MachineId, { row: number; col: number }> = {
  run: { row: 116, col: 172 },
  issue: { row: 84, col: 172 },
  sighting: { row: 84, col: 220 },
  pr: { row: 84, col: 220 },
};
const NODE_W = 120;
const NODE_H = 46;
// The length of a stub: a move from or to the initial state of the spec, at the left edge of the grid.
const STUB = 84;
// The space between two stubs at the same node.
const STUB_GAP = 10;
// The bend of a curve: the distance of its control point from the middle of the line between its ends.
const BEND = 14;
// The margin around the diagram.
const MARGIN = 6;

// The label font size (--text-xs, 12px at 16px) and the estimate of its box: a width per character in em, and a line
// height. A measure of the labels in Chromium with Inter gives 0.45 to 0.61 em per character: the widest label is
// less than 1px wider than its estimate, inside the halo of 2px.
const LABEL_FONT = 12;
const LABEL_EM = 0.6;
const LABEL_LINE = 1.25;
// The space between a label and its arrow, and the space that a label keeps clear around it: the halo of the label
// (a stroke of 4px) covers 2px around the text.
const LABEL_GAP = 3;
export const LABEL_PAD = 2;
// The space that a label keeps from a node, so that it reads as the label of an arrow, not of the node.
export const NODE_CLEAR = 6;
// The arrowhead as it is drawn: a marker of 7 units of 10 at a stroke of 1.5, so 1.05px a unit. Its tip is 1 unit
// past the end of the line, its back is 9 units before the end, and it is 5 units wide on each side of the line. The
// stroke is in px of the view, so the arrowhead does not grow with the root font size.
const HEAD_UNIT = (7 / 10) * 1.5;
const HEAD_TIP = 1 * HEAD_UNIT;
export const HEAD_BACK = 9 * HEAD_UNIT;
const HEAD_HALF = 5 * HEAD_UNIT;
// The points of the curve where a label can sit, in the order of the search: the middle first, then nearer the ends.
const LABEL_AT = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74];

export type Box = { x: number; y: number; w: number; h: number };
export type Point = { x: number; y: number };
// A label: its text and the center of its box.
export type Label = { text: string; x: number; y: number };
// An arrow between two states: a quadratic curve from p0 to p2 with the control point c.
export type Arrow = { key: string; from: string; to: string; names: string[]; p0: Point; c: Point; p2: Point; label: Label };
// A move from or to the initial state: a line at the left of its node, from x0 to x1 at y.
export type Stub = { key: string; state: string; out: boolean; names: string[]; x0: number; x1: number; y: number; label: Label };
export type Layout = {
  k: number;
  view: Box;
  nodes: { state: string; box: Box }[];
  unmapped: Box;
  arrows: Arrow[];
  stubs: Stub[];
};

const center = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

// The point where the line from the center of the box to p leaves the box.
function edgePoint(box: Box, p: Point): Point {
  const { x: cx, y: cy } = center(box);
  const dx = p.x - cx;
  const dy = p.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx === 0 ? Infinity : box.w / 2 / Math.abs(dx), dy === 0 ? Infinity : box.h / 2 / Math.abs(dy));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

// The box of a label, from the count of its characters.
export function labelBox(label: Label, k: number): Box {
  const w = label.text.length * LABEL_EM * LABEL_FONT * k;
  const h = LABEL_LINE * LABEL_FONT * k;
  return { x: label.x - w / 2, y: label.y - h / 2, w, h };
}

export const grow = (b: Box, d: number): Box => ({ x: b.x - d, y: b.y - d, w: b.w + 2 * d, h: b.h + 2 * d });

export const boxesMeet = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const inBox = (p: Point, b: Box) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;

const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

// True when the segments ab and cd cross at a point inside both.
export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

// True when the segment ab meets the inside of the box.
export function segmentMeetsBox(a: Point, b: Point, box: Box): boolean {
  if (inBox(a, box) || inBox(b, box)) return true;
  const corners = [
    { x: box.x, y: box.y },
    { x: box.x + box.w, y: box.y },
    { x: box.x + box.w, y: box.y + box.h },
    { x: box.x, y: box.y + box.h },
  ];
  return corners.some((p, i) => segmentsCross(a, b, p, corners[(i + 1) % 4]!));
}

// The point of a quadratic curve at t.
const curveAt = (p0: Point, c: Point, p2: Point, t: number): Point => ({
  x: (1 - t) ** 2 * p0.x + 2 * t * (1 - t) * c.x + t ** 2 * p2.x,
  y: (1 - t) ** 2 * p0.y + 2 * t * (1 - t) * c.y + t ** 2 * p2.y,
});

// The line of an arrow or a stub as points, with the curve in short straight segments.
export function arrowLine(arrow: Pick<Arrow, "p0" | "c" | "p2">, steps = 32): Point[] {
  return Array.from({ length: steps + 1 }, (_, i) => curveAt(arrow.p0, arrow.c, arrow.p2, i / steps));
}

export const stubLine = (s: Stub): Point[] => [
  { x: s.x0, y: s.y },
  { x: s.x1, y: s.y },
];

export const lineMeetsBox = (line: Point[], box: Box): boolean => line.slice(1).some((p, i) => segmentMeetsBox(line[i]!, p, box));

// The triangle of the arrowhead at the end of a line, along the direction of its last segment.
export const headTriangle = (line: Point[]): Point[] => {
  const end = line[line.length - 1]!;
  const prev = line[line.length - 2]!;
  const len = Math.hypot(end.x - prev.x, end.y - prev.y) || 1;
  const ux = (end.x - prev.x) / len;
  const uy = (end.y - prev.y) / len;
  const back = { x: end.x - ux * HEAD_BACK, y: end.y - uy * HEAD_BACK };
  return [
    { x: end.x + ux * HEAD_TIP, y: end.y + uy * HEAD_TIP },
    { x: back.x - uy * HEAD_HALF, y: back.y + ux * HEAD_HALF },
    { x: back.x + uy * HEAD_HALF, y: back.y - ux * HEAD_HALF },
  ];
};

// True when the triangle meets the inside of the box: an edge of the triangle meets the box, or the box is inside
// the triangle.
export function triangleMeetsBox(tri: Point[], box: Box): boolean {
  if (tri.some((p, i) => segmentMeetsBox(p, tri[(i + 1) % 3]!, box))) return true;
  const mid = center(box);
  const sides = tri.map((p, i) => Math.sign(cross(p, tri[(i + 1) % 3]!, mid)));
  return sides.every((s) => s > 0) || sides.every((s) => s < 0);
}

// The layout of a machine at the scale k: the root font size divided by 16.
export function layoutDiagram(machine: Machine, k = 1): Layout {
  const layout = LAYOUT[machine.id];
  const row = GRID[machine.id].row * k;
  const col = GRID[machine.id].col * k;
  const stub = STUB * k;
  const states = machine.states.filter((s) => s !== machine.initial);
  const cells = Object.values(layout);
  const rows = Math.max(...cells.map(([, r]) => r), UNMAPPED_CELL[machine.id][1]) + 1;
  const extra = states.filter((s) => !layout[s]);
  const cellOf = (state: string): [number, number] => layout[state] ?? [extra.indexOf(state), rows];
  const boxAt = ([c, r]: [number, number]): Box => ({ x: stub + c * col, y: r * row, w: NODE_W * k, h: NODE_H * k });
  const boxOf = (state: string) => boxAt(cellOf(state));
  const nodes = states.map((state) => ({ state, box: boxOf(state) }));
  const unmapped = boxAt(UNMAPPED_CELL[machine.id]);

  // The moves with the same from and to are one arrow, with each name on it. A move from or to the initial state
  // is a stub.
  const edges = new Map<string, { from: string; to: string; names: string[] }>();
  const stubMoves = new Map<string, { state: string; out: boolean; names: string[] }>();
  for (const m of machine.moves) {
    const key = `${m.from}>${m.to}`;
    if (m.from === machine.initial || m.to === machine.initial) {
      const out = m.to === machine.initial;
      const stubOf = stubMoves.get(key) ?? { state: out ? m.from : m.to, out, names: [] };
      if (!stubOf.names.includes(m.name)) stubOf.names.push(m.name);
      stubMoves.set(key, stubOf);
      continue;
    }
    const edge = edges.get(key) ?? { from: m.from, to: m.to, names: [] };
    if (!edge.names.includes(m.name)) edge.names.push(m.name);
    edges.set(key, edge);
  }

  // The stubs of a node share its left edge: with two, one is above the other, and the label of the lower one is
  // below it. A stub from the initial state points into the node, and a stub to the initial state points away
  // from it.
  const stubList = [...stubMoves.entries()];
  const stubs: Stub[] = stubList.map(([key, s]) => {
    const at = stubList.filter(([, t]) => t.state === s.state);
    const i = at.findIndex(([other]) => other === key);
    const box = boxOf(s.state);
    const y = box.y + box.h / 2 + (i - (at.length - 1) / 2) * STUB_GAP * k;
    const below = at.length > 1 && i === at.length - 1;
    const [x0, x1] = s.out ? [box.x, box.x - stub + 4 * k] : [box.x - stub + 4 * k, box.x];
    // The label is at the middle of the stub, or further left when it is long, so it does not hide the arrowhead
    // and keeps clear of the node.
    const text = s.names.join(", ");
    const size = labelBox({ text, x: 0, y: 0 }, k);
    const x = Math.min(box.x - stub / 2, box.x - Math.max(HEAD_BACK, NODE_CLEAR * k) - LABEL_PAD * k - size.w / 2);
    const dy = LABEL_GAP * k + size.h / 2;
    return { key, ...s, x0, x1, y, label: { text, x, y: below ? y + dy : y - dy } };
  });

  // The curve of each arrow bends to the left of its direction, so the arrows of a pair of states in both directions
  // part.
  const curves = [...edges.entries()].map(([key, { from, to, names }]) => {
    const a = boxOf(from);
    const b = boxOf(to);
    const p0 = edgePoint(a, center(b));
    const p2 = edgePoint(b, center(a));
    const dx = p2.x - p0.x;
    const dy = p2.y - p0.y;
    const len = Math.hypot(dx, dy) || 1;
    const bend = BEND * k;
    const c = { x: (p0.x + p2.x) / 2 + (dy / len) * bend, y: (p0.y + p2.y) / 2 - (dx / len) * bend };
    return { key, from, to, names, p0, c, p2, pair: edges.has(`${to}>${from}`), line: arrowLine({ p0, c, p2 }) };
  });

  // Each label goes at the first place of the search that clears the nodes, the arrowheads, the other lines and the
  // labels placed before it. The label of an arrow of a pair stays on the outer side of its curve, so the labels of
  // the pair do not sit between the two curves. The other labels try the outer side first.
  const pad = LABEL_PAD * k;
  const lines = [...curves.map((c) => ({ key: c.key, line: c.line })), ...stubs.map((s) => ({ key: s.key, line: stubLine(s) }))];
  const heads = lines.map((l) => headTriangle(l.line));
  const placed = stubs.map((s) => labelBox(s.label, k));
  const clear = (key: string, box: Box, own: boolean) => {
    const halo = grow(box, pad);
    return (
      ![...nodes.map((n) => n.box), unmapped].some((b) => boxesMeet(halo, grow(b, NODE_CLEAR * k))) &&
      !heads.some((t) => triangleMeetsBox(t, halo)) &&
      !placed.some((b) => boxesMeet(halo, b)) &&
      !lines.some((l) => (own || l.key !== key) && lineMeetsBox(l.line, halo))
    );
  };
  // The labels of the short arrows go first: they have the least room.
  const length = (a: { p0: Point; p2: Point }) => Math.hypot(a.p2.x - a.p0.x, a.p2.y - a.p0.y);
  const labels = new Map<string, Label>();
  for (const { key, names, p0, c, p2, pair } of [...curves].sort((a, b) => length(a) - length(b))) {
    const text = names.join(", ");
    const candidates = LABEL_AT.flatMap((t) =>
      (pair ? [1] : [1, -1]).map((side) => {
        // The normal of the curve at t, on the side of the bend or the other side.
        const tx = 2 * (1 - t) * (c.x - p0.x) + 2 * t * (p2.x - c.x);
        const ty = 2 * (1 - t) * (c.y - p0.y) + 2 * t * (p2.y - c.y);
        const len = Math.hypot(tx, ty) || 1;
        const nx = (side * ty) / len;
        const ny = (side * -tx) / len;
        const on = curveAt(p0, c, p2, t);
        const size = labelBox({ text, x: 0, y: 0 }, k);
        // The distance from the curve to the center of the box: the gap and the half size of the box on the normal.
        const d = LABEL_GAP * k + pad + Math.abs(nx) * (size.w / 2) + Math.abs(ny) * (size.h / 2);
        return { text, x: on.x + nx * d, y: on.y + ny * d };
      }),
    );
    const label =
      candidates.find((l) => clear(key, labelBox(l, k), true)) ?? candidates.find((l) => clear(key, labelBox(l, k), false)) ?? candidates[0]!;
    placed.push(labelBox(label, k));
    labels.set(key, label);
  }
  const arrows: Arrow[] = curves.map(({ key, from, to, names, p0, c, p2 }) => ({ key, from, to, names, p0, c, p2, label: labels.get(key)! }));

  // The view holds each node, line and label, with a margin.
  const all = [
    ...nodes.map((n) => n.box),
    unmapped,
    ...placed,
    ...stubs.map((s) => ({ x: Math.min(s.x0, s.x1) - 3 * k, y: s.y, w: Math.abs(s.x1 - s.x0) + 3 * k, h: 0 })),
  ];
  const x0 = Math.min(...all.map((b) => b.x)) - MARGIN * k;
  const y0 = Math.min(...all.map((b) => b.y)) - MARGIN * k;
  const x1 = Math.max(...all.map((b) => b.x + b.w)) + MARGIN * k;
  const y1 = Math.max(...all.map((b) => b.y + b.h)) + MARGIN * k;
  return { k, view: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, nodes, unmapped, arrows, stubs };
}
