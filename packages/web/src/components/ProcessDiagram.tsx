import { useId, useLayoutEffect, useState, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { apiGap, apiNames, type Machine, type MachineId, type ProcessItem } from "../processMap.ts";
import { BASE_FONT, EDGE_STROKE, LABEL_PAD, layoutDiagram, type Box } from "./processLayout.ts";

// The root font size in px. jsdom gives an empty string: then the default of the browser.
function rootFontSize(): number {
  const size = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : BASE_FONT;
}

// The root font size, again after each change: a hidden probe of 1rem changes size with it, and its ResizeObserver
// renders the diagram again. Without it, a change of the font size with the page open grows the text in rem but not
// the boxes of the layout.
function useRootFontSize(): number {
  const [size, setSize] = useState(rootFontSize);
  useLayoutEffect(() => {
    // jsdom has no ResizeObserver.
    if (typeof ResizeObserver === "undefined") return;
    const probe = document.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;width:1rem;height:1rem;top:0;left:0";
    document.body.append(probe);
    const observer = new ResizeObserver(() => setSize(rootFontSize()));
    observer.observe(probe);
    return () => {
      observer.disconnect();
      probe.remove();
    };
  }, []);
  return size;
}

// The key of the selected node: a state of the spec, or null for the entities that are not in the spec.
export type Selection = { machine: MachineId; state: string | null };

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
  // The scale of the lengths of the layout. The viewBox stays in px, so the text in rem does not scale two times.
  const k = useRootFontSize() / BASE_FONT;
  const { view, nodes, unmapped: unmappedBox, arrows, stubs } = layoutDiagram(machine, k);
  // The stroke of an arrow grows with k, and so does its arrowhead: the marker is in units of the stroke.
  const edgeStroke = EDGE_STROKE * k;
  // The halo of a label covers the space that the layout keeps around the label at each k.
  const labelHalo = 2 * LABEL_PAD * k;
  const unmapped = items.filter((i) => i.state === null);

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

  return (
    // The natural width in px, so that each machine has the same scale. A narrow page scales it down.
    <svg
      className="process-svg"
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
      width={view.w}
      role="group"
      aria-label={`${machine.title} states`}
    >
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" className="process-arrowhead" />
        </marker>
      </defs>
      {stubs.map((s) => (
        <g key={s.key} className="process-edge process-stub">
          <circle cx={s.out ? s.x1 : s.x0} cy={s.y} r={2.5 * k} className="process-arrowhead" />
          <path d={`M${s.x0},${s.y} L${s.x1},${s.y}`} markerEnd={`url(#${markerId})`} strokeWidth={edgeStroke} />
          <text x={s.label.x} y={s.label.y} textAnchor="middle" dominantBaseline="central" className="process-edge-label" strokeWidth={labelHalo}>
            {s.label.text}
          </text>
        </g>
      ))}
      {arrows.map(({ key, p0, c, p2, label }) => (
        <g key={key} className="process-edge">
          <path d={`M${p0.x},${p0.y} Q${c.x},${c.y} ${p2.x},${p2.y}`} markerEnd={`url(#${markerId})`} strokeWidth={edgeStroke} />
          <text x={label.x} y={label.y} textAnchor="middle" dominantBaseline="central" className="process-edge-label" strokeWidth={labelHalo}>
            {label.text}
          </text>
        </g>
      ))}
      {nodes.map(({ state, box }) => node(state, box, items.filter((i) => i.state === state).length))}
      {unmapped.length > 0 && node(null, unmappedBox, unmapped.length)}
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
