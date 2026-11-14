import { useState } from "react";
import { useClient } from "../client.tsx";
import { ItemChip, ProcessDiagram, type Selection } from "../components/ProcessDiagram.tsx";
import {
  apiGap,
  apiNames,
  isLiveOnly,
  liveItems,
  MACHINES,
  movesFrom,
  notesOf,
  type Machine,
  type MachineId,
  type ProcessData,
  type ProcessItem,
} from "../processMap.ts";
import { topicsOf } from "../topics.ts";
import { LiveWork } from "./LiveWork.tsx";
import { useLive } from "../useLive.ts";

// What a machine shows, when the page needs to say more than its states.
const ABOUT: Partial<Record<MachineId, string>> = {
  pr: "The PR of each watch that is not done, with the kind and the status of the newest run of the watch. The api state of a PR comes from the watch: open when it has a PR and no merge, merged when the runner saw the merge. The api does not store a PR that closed with no merge: PrClosed shows no live watch, and the watch of a closed PR shows in PrOpen.",
};

// The live work, the stuck watches first. Then the status machines of the Quint specs, with the live runs,
// issues, sightings and PRs in their states (WT-43). The desktop shows a diagram of each machine, and a click on a
// state lists its entities and the moves from it. The phone shows a list of each machine, by state.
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
      {state.data && <LiveWork watches={state.data.watches} sightings={state.data.sightings} stale={state.error !== undefined} />}
      <p className="process-intro">
        The status machines of the Quint specs in <code>specs/quint</code>, with the live runs, issues, sightings and PRs
        in their states. A live state that the spec does not have shows in red.
      </p>
      <p className="process-intro">
        Live: the newest run of each watch that is not done, each issue that is not closed, each closed issue with a watch
        that is not done or with an open sighting, the newest sighting of each of these issues, each open sighting, and the
        PR of each watch that is not done. A state marked “live only” shows only these. The other entities in it, for example the issues that closed with
        their watch, do not show.
      </p>
      {items &&
        MACHINES.map((machine) => {
          const list = items[machine.id];
          const pick = selected?.machine === machine.id ? selected : null;
          return (
            <section key={machine.id} className="process-machine" aria-labelledby={`process-${machine.id}`}>
              <h2 id={`process-${machine.id}`}>
                {machine.title} <span className="process-spec">{machine.spec}</span>
              </h2>
              {ABOUT[machine.id] && <p className="process-about">{ABOUT[machine.id]}</p>}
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
  const sub = [
    ...apiNames(machine, state),
    ...(apiGap(machine, state) !== null ? ["not in the api"] : []),
    ...(isLiveOnly(machine, state) ? ["live only"] : []),
  ];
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

// What the api does not store of a state.
function ApiGap({ machine, state }: { machine: Machine; state: string | null }) {
  const gap = state === null ? null : apiGap(machine, state);
  return gap && <p className="process-gap">{gap}</p>;
}

// The steps that keep the state: the steps of the spec that do not change it.
function StateNotes({ machine, state }: { machine: Machine; state: string | null }) {
  const notes = state === null ? [] : notesOf(machine, state);
  if (state === null || notes.length === 0) return null;
  return (
    <>
      <h4>Keeps the state</h4>
      <ul className="process-next" aria-label={`Steps that keep ${state}`}>
        {notes.map((n) => (
          <li key={n.name}>
            <code>{n.name}</code>: {n.what}
          </li>
        ))}
      </ul>
    </>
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
      <ApiGap machine={machine} state={state} />
      <h4>Next</h4>
      <NextMoves machine={machine} state={state} />
      <StateNotes machine={machine} state={state} />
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
            <ApiGap machine={machine} state={state} />
            <h4>Next</h4>
            <NextMoves machine={machine} state={state} />
            <StateNotes machine={machine} state={state} />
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
