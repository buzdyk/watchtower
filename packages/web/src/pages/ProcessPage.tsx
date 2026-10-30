import { useState } from "react";
import { useClient } from "../client.tsx";
import { ItemChip, ProcessDiagram, type Selection } from "../components/ProcessDiagram.tsx";
import { apiNames, isLiveOnly, liveItems, MACHINES, movesFrom, type Machine, type ProcessData, type ProcessItem } from "../processMap.ts";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

// The status machines of the Quint specs, with the live runs, issues and sightings in their states (WT-43). The
// desktop shows a diagram of each machine, and a click on a state lists its entities and the moves from it. The
// phone shows a list of each machine, by state.
export function ProcessPage() {
  const client = useClient();
  const state = useLive(
    async (): Promise<ProcessData> => {
      const [watches, issues, sightings] = await Promise.all([client.inProgress.list(), client.issues.list(), client.sightings.list()]);
      return { watches, issues, sightings };
    },
    topicsOf("inProgress", "issues", "sightings"),
  );
  const [selected, setSelected] = useState<Selection | null>(null);
  const items = state.data ? liveItems(MACHINES, state.data) : null;

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Process
      </h1>
      <p className="process-intro">
        The status machines of the Quint specs in <code>specs/quint</code>, with the live runs, issues and sightings in
        their states. A live state that the spec does not have shows in red.
      </p>
      <p className="process-intro">
        Live: the newest run of each watch that is not done, each issue that is not closed, each closed issue with a watch
        that is not done or with an open sighting, the newest sighting of each of these issues, and each open sighting. A
        state marked “live only” shows only these. The other entities in it, for example the issues that closed with
        their watch, do not show.
      </p>
      {state.loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {state.error && (
        <p className="state state-error" role="alert">
          {state.data ? "Could not refresh. Showing the last data." : `Could not load: ${state.error.message}`}
        </p>
      )}
      {items &&
        MACHINES.map((machine) => {
          const list = items[machine.id];
          const pick = selected?.machine === machine.id ? selected : null;
          return (
            <section key={machine.id} className="process-machine" aria-labelledby={`process-${machine.id}`}>
              <h2 id={`process-${machine.id}`}>
                {machine.title} <span className="process-spec">{machine.spec}</span>
              </h2>
              <div className="process-diagram">
                <ProcessDiagram
                  machine={machine}
                  items={list}
                  selected={selected}
                  onSelect={(s) => setSelected(pick && pick.state === s.state ? null : s)}
                />
                <AnyMoves machine={machine} />
                {pick && <StateDetail machine={machine} state={pick.state} items={list.filter((i) => i.state === pick.state)} />}
              </div>
              <StateList machine={machine} items={list} />
            </section>
          );
        })}
    </section>
  );
}

// The spec name of a state, then its names in the api and the live-only mark, for example "IssueDone · Done · live
// only".
function StateName({ machine, state }: { machine: Machine; state: string }) {
  const sub = [...apiNames(machine, state), ...(isLiveOnly(machine, state) ? ["live only"] : [])];
  return (
    <>
      {state}
      {sub.length > 0 && <span className="process-state-api"> · {sub.join(" · ")}</span>}
    </>
  );
}

function AnyMoves({ machine }: { machine: Machine }) {
  if (machine.anyMoves.length === 0) return null;
  return (
    <ul className="process-any">
      {machine.anyMoves.map((m) => (
        <li key={m.name}>
          From each state: <code>{m.name}</code> to each other state. {m.what}
        </li>
      ))}
    </ul>
  );
}

// The moves that can happen next from a state of the spec.
function NextMoves({ machine, state }: { machine: Machine; state: string | null }) {
  if (state === null) return <p className="process-next">The spec has no such state, so it has no move from it.</p>;
  const moves = movesFrom(machine, state);
  const any = state !== machine.initial ? machine.anyMoves : [];
  if (moves.length === 0 && any.length === 0) return <p className="process-next">No move of the spec starts here.</p>;
  return (
    <ul className="process-next" aria-label={`Next from ${state}`}>
      {moves.map((m) => (
        <li key={`${m.name}>${m.to}`}>
          <code>{m.name}</code> → {m.to}: {m.what}
        </li>
      ))}
      {any.map((m) => (
        <li key={`any-${m.name}`}>
          <code>{m.name}</code> → each other state: {m.what}
        </li>
      ))}
    </ul>
  );
}

function ItemList({ items }: { items: ProcessItem[] }) {
  if (items.length === 0) return <p className="state">No live entity in this state.</p>;
  return (
    <ul className="process-items">
      {items.map((item) => (
        <li key={item.id}>
          <ItemChip item={item} />
          <span className="process-item-title">{item.title}</span>
          {item.note && <span className="badge">{item.note}</span>}
        </li>
      ))}
    </ul>
  );
}

// The panel of the selected state on the desktop.
function StateDetail({ machine, state, items }: { machine: Machine; state: string | null; items: ProcessItem[] }) {
  const name = state ?? "Not in the spec";
  return (
    <section className={`process-detail${state === null ? " process-detail-unmapped" : ""}`} aria-label={`${machine.title} ${name}`}>
      <h3>
        {machine.title}: {state === null ? name : <StateName machine={machine} state={state} />}
      </h3>
      <ItemList items={items} />
      <h4>Next</h4>
      <NextMoves machine={machine} state={state} />
    </section>
  );
}

// The phone list: each state of the spec with its entities and its next moves, then the entities that are not in
// the spec.
function StateList({ machine, items }: { machine: Machine; items: ProcessItem[] }) {
  const unmapped = items.filter((i) => i.state === null);
  const states = machine.states.filter((s) => s !== machine.initial);
  return (
    <ul className="process-list" aria-label={`${machine.title} by state`}>
      {states.map((state) => {
        const list = items.filter((i) => i.state === state);
        return (
          <li key={state} className="process-group">
            <h3>
              <StateName machine={machine} state={state} /> <span className="process-node-count">{list.length}</span>
            </h3>
            {list.length > 0 && <ItemList items={list} />}
            <NextMoves machine={machine} state={state} />
          </li>
        );
      })}
      {unmapped.length > 0 && (
        <li className="process-group process-group-unmapped">
          <h3>
            Not in the spec <span className="process-node-count">{unmapped.length}</span>
          </h3>
          <ItemList items={unmapped} />
        </li>
      )}
    </ul>
  );
}
