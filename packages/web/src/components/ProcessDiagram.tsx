import { useId, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { apiGap, apiNames, type Machine, type MachineId, type ProcessItem } from "../processMap.ts";

// The cell of each state in a grid: [column, row]. The initial state of the spec has no cell: its moves are stubs at
// the left edge of the grid. A state of the spec that is not here goes to a row below the grid, so the diagram still
// shows each state of the spec.
const LAYOUT: Record<MachineId, Record<string, [number, number]>> = {
  run: { Queued: [0, 1], Running: [1, 1], Waiting: [1, 0], Interrupted: [1, 2], Done: [2, 0], Failed: [2, 2] },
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
// The arrows whose curve bends to the other side, so that their label does not overlap the label of an arrow
// next to them.
const FLIP: Record<MachineId, readonly string[]> = { run: ["Interrupted>Failed"], issue: [], sighting: [], pr: [] };
// The arrows whose label sits at a third of the curve, not at its middle: a label longer than the arrow hides the
// arrowhead at the middle.
const EARLY_LABEL: Record<MachineId, readonly string[]> = { run: [], issue: [], sighting: ["SightingOpen>Watched"], pr: [] };
// The cell of the live entities whose state is not in the spec: a cell with no state.
const UNMAPPED_CELL: Record<MachineId, [number, number]> = { run: [0, 2], issue: [1, 2], sighting: [0, 2], pr: [0, 2] };

// The lengths of the layout are in px at a root font size of 16px. The diagram multiplies them by the root font size
// divided by 16, so the boxes grow with the text in rem when the font size of the browser is larger.
const BASE_FONT = 16;
// The pitch of a row and of a column. A machine with fewer columns gets wider ones: its arrows are longer, so their
// labels do not overlap. Each fits a page of 1280 px next to the panel.
const GRID: Record<MachineId, { row: number; col: number }> = {
  run: { row: 92, col: 220 },
  issue: { row: 84, col: 172 },
  sighting: { row: 84, col: 220 },
  pr: { row: 84, col: 220 },
};
const NODE_W = 120;
const NODE_H = 46;
// The length of a stub: a move from or to the initial state of the spec, at the left edge of the grid.
const STUB = 72;
// The space between two stubs at the same node.
const STUB_GAP = 10;

// The root font size in px. jsdom gives an empty string: then the default of the browser.
function rootFontSize(): number {
  const size = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : BASE_FONT;
}

type Box = { x: number; y: number; w: number; h: number };
type Point = { x: number; y: number };

// The key of the selected node: a state of the spec, or null for the entities that are not in the spec.
export type Selection = { machine: MachineId; state: string | null };

// The point where the line from the center of the box to p leaves the box.
function edgePoint(box: Box, p: Point): Point {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = p.x - cx;
  const dy = p.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx === 0 ? Infinity : box.w / 2 / Math.abs(dx), dy === 0 ? Infinity : box.h / 2 / Math.abs(dy));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

const center = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

// The state machine of the spec as a compact SVG: each state with the count of the live entities in it. A click on
// a state selects it, and the panel of the page lists its entities.
export function ProcessDiagram({
  machine,
  items,
  selected,
  onSelect,
}: {
  machine: Machine;
  items: ProcessItem[];
  selected: Selection | null;
  onSelect: (selection: Selection) => void;
}) {
  const markerId = `${useId()}-arrow`;
  const layout = LAYOUT[machine.id];
  // The scale of the lengths of the layout. The viewBox stays in px, so the text in rem does not scale two times.
  const k = rootFontSize() / BASE_FONT;
  const row = GRID[machine.id].row * k;
  const col = GRID[machine.id].col * k;
  const nodeW = NODE_W * k;
  const nodeH = NODE_H * k;
  const stub = STUB * k;
  const states = machine.states.filter((s) => s !== machine.initial);
  const cells = Object.values(layout);
  const rows = Math.max(...cells.map(([, r]) => r), UNMAPPED_CELL[machine.id][1]) + 1;
  const extra = states.filter((s) => !layout[s]);
  const cellOf = (state: string): [number, number] => layout[state] ?? [extra.indexOf(state), rows];
  const boxOf = (state: string): Box => {
    const [c, r] = cellOf(state);
    return { x: stub + c * col, y: r * row, w: nodeW, h: nodeH };
  };
  const unmapped = items.filter((i) => i.state === null);
  const cols = Math.max(...cells.map(([c]) => c), extra.length - 1, UNMAPPED_CELL[machine.id][0]) + 1;
  const width = stub + (cols - 1) * col + nodeW;
  const height = (rows + (extra.length > 0 ? 1 : 0) - 1) * row + nodeH;

  // The moves with the same from and to are one arrow, with each name on it. A move from or to the initial state
  // is a stub.
  const edges = new Map<string, { from: string; to: string; names: string[] }>();
  const stubs = new Map<string, { state: string; out: boolean; names: string[] }>();
  for (const m of machine.moves) {
    const key = `${m.from}>${m.to}`;
    if (m.from === machine.initial || m.to === machine.initial) {
      const out = m.to === machine.initial;
      const stubOf = stubs.get(key) ?? { state: out ? m.from : m.to, out, names: [] };
      if (!stubOf.names.includes(m.name)) stubOf.names.push(m.name);
      stubs.set(key, stubOf);
      continue;
    }
    const edge = edges.get(key) ?? { from: m.from, to: m.to, names: [] };
    if (!edge.names.includes(m.name)) edge.names.push(m.name);
    edges.set(key, edge);
  }

  const isSelected = (state: string | null) => selected?.machine === machine.id && selected.state === state;
  const keyDown = (state: string | null) => (e: KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    onSelect({ machine: machine.id, state });
  };

  // A node is a button: the name of the state, its names in the api and the count. The panel lists the entities.
  const node = (state: string | null, box: Box, count: number) => {
    const name = state ?? "Not in the spec";
    const sub = state === null ? "" : [apiNames(machine, state).join(", "), apiGap(machine, state) !== null && "not in the api"].filter(Boolean).join(" · ");
    const classes = ["process-node", state === null && "process-node-unmapped", isSelected(state) && "process-node-selected"];
    return (
      <g
        key={name}
        className={classes.filter(Boolean).join(" ")}
        role="button"
        tabIndex={0}
        aria-pressed={isSelected(state)}
        // The name has the visible text of the node, in its order, after the machine: voice control finds the node by
        // the words on it.
        aria-label={[machine.title, name, sub, count].filter((part) => part !== "").join(" ")}
        onClick={() => onSelect({ machine: machine.id, state })}
        onKeyDown={keyDown(state)}
      >
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={8 * k} />
        <text x={box.x + 10 * k} y={box.y + 15 * k} className="process-node-name" dominantBaseline="central">
          {name}
        </text>
        {/* SVG does not draw the spaces. They keep the words of the texts apart for a tool that joins the texts. */}
        {" "}
        <text x={box.x + 10 * k} y={box.y + 33 * k} className="process-node-api" dominantBaseline="central">
          {sub}
        </text>
        {" "}
        <text x={box.x + box.w - 10 * k} y={box.y + 33 * k} className="process-node-count" textAnchor="end" dominantBaseline="central">
          {count}
        </text>
      </g>
    );
  };

  // The stubs of a node share its left edge: with two, one is above the other, and the label of the lower one is
  // below it.
  const stubList = [...stubs.values()];
  const stubAt = (s: (typeof stubList)[number]) => {
    const at = stubList.filter((t) => t.state === s.state);
    const box = boxOf(s.state);
    const i = at.indexOf(s);
    return { y: box.y + box.h / 2 + (i - (at.length - 1) / 2) * STUB_GAP * k, below: at.length > 1 && i === at.length - 1 };
  };

  return (
    // The natural width in px, so that each machine has the same scale. A narrow page scales it down.
    <svg
      className="process-svg"
      viewBox={`${-6 * k} ${-6 * k} ${width + 12 * k} ${height + 12 * k}`}
      width={width + 12 * k}
      role="group"
      aria-label={`${machine.title} states`}
    >
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" className="process-arrowhead" />
        </marker>
      </defs>
      {stubList.map((s) => {
        // A stub sits at the left of its node: a move from the initial state points into the node, and a move to the
        // initial state points away from it.
        const box = boxOf(s.state);
        const { y, below } = stubAt(s);
        const [x0, x1] = s.out ? [box.x, box.x - stub + 4 * k] : [box.x - stub + 4 * k, box.x];
        return (
          <g key={`${s.out ? "out" : "in"}-${s.state}`} className="process-edge process-stub">
            <circle cx={s.out ? x1 : x0} cy={y} r={2.5 * k} className="process-arrowhead" />
            <path d={`M${x0},${y} L${x1},${y}`} markerEnd={`url(#${markerId})`} />
            <text
              x={box.x - stub / 2}
              y={below ? y + 3 * k : y - 3 * k}
              textAnchor="middle"
              dominantBaseline={below ? "hanging" : "text-after-edge"}
              className="process-edge-label"
            >
              {s.names.join(", ")}
            </text>
          </g>
        );
      })}
      {[...edges.values()].map(({ from, to, names }) => {
        const a = boxOf(from);
        const b = boxOf(to);
        const p0 = edgePoint(a, center(b));
        const p2 = edgePoint(b, center(a));
        // The curve bends to the left of its direction, so the arrows of a pair of states in both directions part.
        const dx = p2.x - p0.x;
        const dy = p2.y - p0.y;
        const len = Math.hypot(dx, dy) || 1;
        const bend = FLIP[machine.id].includes(`${from}>${to}`) ? -14 * k : 14 * k;
        const c = { x: (p0.x + p2.x) / 2 + (dy / len) * bend, y: (p0.y + p2.y) / 2 - (dx / len) * bend };
        // The label goes on the outer side of the curve, so the labels of a pair of arrows do not overlap.
        const nx = (Math.sign(bend) * dy) / len;
        const ny = (Math.sign(bend) * -dx) / len;
        // The point of the curve at t, a half or a third.
        const t = EARLY_LABEL[machine.id].includes(`${from}>${to}`) ? 1 / 3 : 1 / 2;
        const at = (a: number, b: number, d: number) => (1 - t) ** 2 * a + 2 * t * (1 - t) * b + t ** 2 * d;
        const mid = { x: at(p0.x, c.x, p2.x) + nx * 3 * k, y: at(p0.y, c.y, p2.y) + ny * 3 * k };
        const anchor = nx > 0.5 ? "start" : nx < -0.5 ? "end" : "middle";
        const baseline = anchor !== "middle" ? "central" : ny > 0 ? "hanging" : "text-after-edge";
        return (
          <g key={`${from}>${to}`} className="process-edge">
            <path d={`M${p0.x},${p0.y} Q${c.x},${c.y} ${p2.x},${p2.y}`} markerEnd={`url(#${markerId})`} />
            <text x={mid.x} y={mid.y} textAnchor={anchor} dominantBaseline={baseline} className="process-edge-label">
              {names.join(", ")}
            </text>
          </g>
        );
      })}
      {states.map((state) => node(state, boxOf(state), items.filter((i) => i.state === state).length))}
      {unmapped.length > 0 &&
        node(null, { x: stub + UNMAPPED_CELL[machine.id][0] * col, y: UNMAPPED_CELL[machine.id][1] * row, w: nodeW, h: nodeH }, unmapped.length)}
    </svg>
  );
}

// The key of a live entity, with a link to its page. An entity whose state is not in the spec shows its api state.
export function ItemChip({ item }: { item: ProcessItem }) {
  return (
    <Link className={`process-chip${item.state === null ? " process-chip-unmapped" : ""}`} to={item.to} title={item.title}>
      {item.label}
      {item.detail && (
        <>
          {" "}
          <span className="process-chip-detail">· {item.detail}</span>
        </>
      )}
      {item.state === null && <span className="process-chip-state">: {item.apiState}</span>}
      {item.note && <span className="visually-hidden">, {item.note}</span>}
    </Link>
  );
}
