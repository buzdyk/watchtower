import { useId, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { apiGap, apiNames, isLiveOnly, notesOf, type Machine, type MachineId, type ProcessItem } from "../processMap.ts";

// The cell of each state in a grid: [column, row]. A state of the spec that is not here goes to a row below the
// grid, so the diagram still shows each state of the spec.
const LAYOUT: Record<MachineId, Record<string, [number, number]>> = {
  run: { NoRun: [0, 1], Queued: [1, 1], Running: [2, 1], Waiting: [2, 0], Interrupted: [2, 2], Done: [3, 0], Failed: [3, 2] },
  issue: {
    NoIssue: [0, 1],
    Backlog: [0, 0],
    InScoping: [0, 2],
    Todo: [1, 1],
    InProgress: [2, 1],
    InReview: [3, 1],
    IssueDone: [3, 0],
    IssueCanceled: [3, 2],
  },
  sighting: { NoSighting: [0, 1], SightingOpen: [1, 1], Watched: [2, 0], Dismissed: [2, 2] },
  pr: { NoPr: [0, 1], PrOpen: [1, 1], PrMerged: [2, 0], PrClosed: [2, 2] },
};
// The cell of the notes of each state: the steps that keep the state. Notes of a state that is not here go to a
// row below the grid.
const NOTE_LAYOUT: Record<MachineId, Record<string, [number, number]>> = {
  run: {},
  issue: {},
  sighting: {},
  pr: { NoPr: [0, 0], PrOpen: [1, 2], PrMerged: [1, 0], PrClosed: [2, 1] },
};
// The arrows whose curve bends to the other side, so that their label does not overlap the label of an arrow
// next to them.
const FLIP: Record<MachineId, readonly string[]> = { run: [], issue: ["NoIssue>InScoping"], sighting: [], pr: [] };
// The cell of the live entities whose state is not in the spec: a cell with no state.
const UNMAPPED_CELL: Record<MachineId, [number, number]> = { run: [0, 2], issue: [2, 0], sighting: [0, 2], pr: [0, 2] };

// The lengths of the layout are in px at a root font size of 16px. The diagram multiplies them by the root font size
// divided by 16, so the boxes grow with the text in rem when the font size of the browser is larger.
const BASE_FONT = 16;
const ROW = 200;
// The width of a column and of a node. The chips of a PR also give the kind and the status of a run, so its nodes
// are wider.
const WIDTH: Record<MachineId, { col: number; node: number }> = {
  run: { col: 235, node: 165 },
  issue: { col: 235, node: 165 },
  sighting: { col: 235, node: 165 },
  pr: { col: 300, node: 220 },
};
const NODE_H = 130;
const INITIAL_W = 110;
const INITIAL_H = 40;
// The head of a node: the name of the spec state, then the names of the api and the count.
const HEAD = 46;
const PAD = 8;
// The chips that a node shows. A node with more shows the count of the others.
const MAX_CHIPS = 6;
// The lines of a box of notes: the head, then one line for each step.
const NOTE_LINE = 18;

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

// The state machine of the spec as an SVG, with the live entities in each state. A click on a state selects it.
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
  const row = ROW * k;
  const col = WIDTH[machine.id].col * k;
  const nodeW = WIDTH[machine.id].node * k;
  const nodeH = NODE_H * k;
  const initialW = INITIAL_W * k;
  const initialH = INITIAL_H * k;
  const head = HEAD * k;
  const pad = PAD * k;
  const noteLine = NOTE_LINE * k;
  const noteLayout = NOTE_LAYOUT[machine.id];
  const cells = Object.values(layout);
  const rows = Math.max(...cells.map(([, r]) => r), ...Object.values(noteLayout).map(([, r]) => r), UNMAPPED_CELL[machine.id][1]) + 1;
  const extra = machine.states.filter((s) => !layout[s]);
  const cellOf = (state: string): [number, number] => layout[state] ?? [extra.indexOf(state), rows];
  const noted = machine.states.filter((s) => notesOf(machine, s).length > 0);
  const extraNotes = noted.filter((s) => !noteLayout[s]);
  const noteRow = rows + (extra.length > 0 ? 1 : 0);
  const noteCellOf = (state: string): [number, number] => noteLayout[state] ?? [extraNotes.indexOf(state), noteRow];
  // The box of the notes of a state: it fits its lines, in the middle of its cell.
  const noteBoxOf = (state: string): Box => {
    const [c, r] = noteCellOf(state);
    const h = pad * 2 + noteLine * (notesOf(machine, state).length + 1);
    return { x: c * col, y: r * row + Math.max(0, (nodeH - h) / 2), w: nodeW, h };
  };
  const boxOf = (state: string): Box => {
    const [c, r] = cellOf(state);
    const initial = state === machine.initial;
    const w = initial ? initialW : nodeW;
    const h = initial ? initialH : nodeH;
    return { x: c * col + (nodeW - w) / 2, y: r * row + (nodeH - h) / 2, w, h };
  };
  const unmapped = items.filter((i) => i.state === null);
  const noteCells = noted.map(noteCellOf);
  const cols = Math.max(...cells.map(([c]) => c), ...noteCells.map(([c]) => c), extra.length - 1, extraNotes.length - 1) + 1;
  const width = (cols - 1) * col + nodeW;
  // A box of notes with more lines than a node is taller than its cell.
  const notesBottom = Math.max(0, ...noted.map((s) => noteBoxOf(s)).map((b) => b.y + b.h));
  const height = Math.max((noteRow + (extraNotes.length > 0 ? 1 : 0) - 1) * row + nodeH, notesBottom);

  // The moves with the same from and to are one arrow, with each name on it.
  const edges = new Map<string, { from: string; to: string; names: string[] }>();
  for (const m of machine.moves) {
    const key = `${m.from}>${m.to}`;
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

  // The button is the box and the head of the node. The chips are not in it: a link in a button is not a link.
  const node = (state: string | null, box: Box, list: ProcessItem[]) => {
    const initial = state === machine.initial;
    const name = state ?? "Not in the spec";
    const gap = state !== null && apiGap(machine, state) !== null;
    const sub =
      state === null ? "" : [apiNames(machine, state).join(", "), gap && "not in the api", isLiveOnly(machine, state) && "live only"].filter(Boolean).join(" · ");
    const shown = list.slice(0, MAX_CHIPS);
    const classes = ["process-node", initial && "process-node-initial", state === null && "process-node-unmapped", isSelected(state) && "process-node-selected"];
    return (
      <g key={name} className={classes.filter(Boolean).join(" ")}>
        <g
          className="process-node-button"
          role="button"
          tabIndex={0}
          aria-pressed={isSelected(state)}
          // The name has the visible text of the node, in its order, after the machine: voice control finds the
          // node by the words on it. The initial node shows only its name.
          aria-label={(initial ? [machine.title, name] : [machine.title, name, sub, list.length]).filter((part) => part !== "").join(" ")}
          onClick={() => onSelect({ machine: machine.id, state })}
          onKeyDown={keyDown(state)}
        >
          <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={initial ? box.h / 2 : 10 * k} />
          {initial ? (
            <text x={box.x + box.w / 2} y={box.y + box.h / 2} className="process-node-name" textAnchor="middle" dominantBaseline="central">
              {name}
            </text>
          ) : (
            <>
              <text x={box.x + 12 * k} y={box.y + 16 * k} className="process-node-name" dominantBaseline="central">
                {name}
              </text>
              {/* SVG does not draw the spaces. They keep the words of the texts apart for a tool that joins the texts. */}
              {" "}
              <text x={box.x + 12 * k} y={box.y + 34 * k} className="process-node-api" dominantBaseline="central">
                {sub}
              </text>
              {" "}
              <text x={box.x + box.w - 12 * k} y={box.y + 34 * k} className="process-node-count" textAnchor="end" dominantBaseline="central">
                {list.length}
              </text>
            </>
          )}
        </g>
        {!initial && (
          <foreignObject
            className="process-node-chips"
            x={box.x + pad}
            y={box.y + head}
            width={box.w - 2 * pad}
            height={box.h - head - pad}
          >
            <ul className="process-chips" aria-label={`${machine.title} ${name} entities`}>
              {shown.map((item) => (
                <li key={item.id}>
                  <ItemChip item={item} />
                </li>
              ))}
              {list.length > shown.length && <li className="process-more">+{list.length - shown.length} more</li>}
            </ul>
          </foreignObject>
        )}
      </g>
    );
  };

  // The steps that keep a state, in a box next to it. The panel of the state gives the sentence of each step.
  const notesBox = (state: string) => {
    const notes = notesOf(machine, state);
    const box = noteBoxOf(state);
    const p0 = edgePoint(box, center(boxOf(state)));
    const p2 = edgePoint(boxOf(state), center(box));
    return (
      <g key={`notes-${state}`} className="process-notes">
        <path d={`M${p0.x},${p0.y} L${p2.x},${p2.y}`} className="process-notes-link" />
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={6 * k} />
        {/* The head is not in the list: a list has only items. The name of the list says what the head says. */}
        <text x={box.x + 12 * k} y={box.y + pad + noteLine / 2} className="process-notes-head" dominantBaseline="central" aria-hidden="true">
          Keeps {state}
        </text>
        <g role="list" aria-label={`${machine.title} ${state}: steps that keep the state`}>
          {notes.map((n, i) => (
            <text
              key={n.name}
              role="listitem"
              x={box.x + 12 * k}
              y={box.y + pad + noteLine * (i + 1.5)}
              className="process-notes-name"
              dominantBaseline="central"
            >
              {n.name}
            </text>
          ))}
        </g>
      </g>
    );
  };

  return (
    // The natural width in px, so that each machine has the same scale. A narrow page scales it down.
    <svg
      className="process-svg"
      viewBox={`${-10 * k} ${-10 * k} ${width + 20 * k} ${height + 20 * k}`}
      width={width + 20 * k}
      role="group"
      aria-label={`${machine.title} states`}
    >
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" className="process-arrowhead" />
        </marker>
      </defs>
      {[...edges.values()].map(({ from, to, names }) => {
        const a = boxOf(from);
        const b = boxOf(to);
        const p0 = edgePoint(a, center(b));
        const p2 = edgePoint(b, center(a));
        // The curve bends to the left of its direction, so the arrows of a pair of states in both directions part.
        const dx = p2.x - p0.x;
        const dy = p2.y - p0.y;
        const len = Math.hypot(dx, dy) || 1;
        const bend = FLIP[machine.id].includes(`${from}>${to}`) ? -22 * k : 22 * k;
        const c = { x: (p0.x + p2.x) / 2 + (dy / len) * bend, y: (p0.y + p2.y) / 2 - (dx / len) * bend };
        // The label goes on the outer side of the curve, so the labels of a pair of arrows do not overlap.
        const nx = (Math.sign(bend) * dy) / len;
        const ny = (Math.sign(bend) * -dx) / len;
        const mid = { x: 0.25 * p0.x + 0.5 * c.x + 0.25 * p2.x + nx * 4 * k, y: 0.25 * p0.y + 0.5 * c.y + 0.25 * p2.y + ny * 4 * k };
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
      {noted.map(notesBox)}
      {machine.states.map((state) =>
        node(
          state,
          boxOf(state),
          items.filter((i) => i.state === state),
        ),
      )}
      {unmapped.length > 0 &&
        node(null, { x: UNMAPPED_CELL[machine.id][0] * col, y: UNMAPPED_CELL[machine.id][1] * row, w: nodeW, h: nodeH }, unmapped)}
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
