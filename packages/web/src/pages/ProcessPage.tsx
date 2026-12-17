import { useState } from "react";
import { atPrLimit, prLimitReason } from "@watchtower/contract";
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
  type ProcessData,
  type ProcessItem,
} from "../processMap.ts";
import { useOpenPrs } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { LiveWork } from "./LiveWork.tsx";
import { liveKey, useLive } from "../useLive.ts";
import { useTeam } from "../team.tsx";
import { LoadStrip } from "../components/LoadStrip.tsx";

// The specs on GitHub: the intro of the Model section links to them.
const SPECS_URL = "https://github.com/buzdyk/watchtower/tree/main/specs/quint";

// The live work of the team of the context, the stuck watches first. Then the status machines of the Quint specs, with the live runs, issues,
// sightings and PRs of the team in their states (WT-43). The Model section shows a compact diagram of each machine on the desktop,
// with the count of the live entities in each state. A click on a state opens its panel: its entities, the moves from
// it and the steps that keep it. The phone shows a list of each machine, by state.
export function ProcessPage() {
  const client = useClient();
  const team = useTeam();
  const state = useLive(
    async (): Promise<ProcessData> => {
      const [watches, issues, sightings] = await Promise.all([
        client.inProgress.list({ team }),
        client.issues.list({ team }),
        client.sightings.list({ team }),
      ]);
      return { watches, issues, sightings };
    },
    topicsOf("inProgress", "issues", "sightings"),
    liveKey("process", team),
  );
  const [selected, setSelected] = useState<Selection | null>(null);
  const items = state.data ? liveItems(MACHINES, state.data) : null;

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Process
      </h1>
      {state.loading && (
        <LoadStrip />
      )}
      {state.error && (
        <p className="state state-error" role="alert">
          {state.data ? "Could not refresh. Showing the last data." : `Could not load: ${state.error.message}`}
        </p>
      )}
      <OpenPrs />
      {state.data && <LiveWork watches={state.data.watches} sightings={state.data.sightings} stale={state.saved || state.error !== undefined} />}
      {items && (
        <section className="process-model" aria-labelledby="process-model">
          <h2 id="process-model">Model</h2>
          <p className="process-intro">
            The status machines of the Quint specs in <a href={SPECS_URL}>specs/quint</a>, with the count of the live
            entities in each state. On a wide page, a click on a state lists them.
          </p>
          {MACHINES.map((machine) => {
            const list = items[machine.id];
            const pick = selected?.machine === machine.id ? selected : null;
            return (
              <section key={machine.id} className="process-machine" aria-labelledby={`process-${machine.id}`}>
                <h3 id={`process-${machine.id}`}>
                  {machine.title} <span className="process-spec">{machine.spec}</span>
                </h3>
                <div className="process-diagram">
                  <div className="process-diagram-main">
                    <ProcessDiagram
                      machine={machine}
                      items={list}
                      selected={selected}
                      onSelect={(s) => setSelected(pick && pick.state === s.state ? null : s)}
                    />
                    <AnyMoves machine={machine} />
                  </div>
                  {pick && <StateDetail machine={machine} state={pick.state} items={list.filter((i) => i.state === pick.state)} />}
                </div>
                <StateList machine={machine} items={list} />
              </section>
            );
          })}
        </section>
      )}
    </section>
  );
}

// The open PRs of each team with a limit (max_open_prs), from the report of the runner of the team while it holds the
// lease. At the limit, the runner claims no dev run that is not forced. Nothing when no team has a limit.
function OpenPrs() {
  const teams = useOpenPrs();
  if (teams.length === 0) return null;
  return (
    <ul className="process-open-prs" aria-label="Open PRs">
      {teams.map(({ team, open }) => (
        <li key={team}>
          {team}: {prLimitReason(open)}.{atPrLimit(open) && " The runner starts no new dev run until a PR merges or closes, or a dev run ends with no PR."}
        </li>
      ))}
    </ul>
  );
}

// The spec name of a state, then its names in the api, for example "IssueDone · Done".
function StateName({ machine, state }: { machine: Machine; state: string }) {
  const sub = [
    ...apiNames(machine, state),
    ...(apiGap(machine, state) !== null ? ["not in the api"] : []),
  ];
  return (
    <>
      {state}
      {/* The space is out of the span: the name of the heading keeps it. */}
      {sub.length > 0 && (
        <>
          {" "}
          <span className="process-state-api">· {sub.join(" · ")}</span>
        </>
      )}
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

// The name of the witness test of a move of the spec.
function WitnessTest({ test }: { test: string }) {
  return (
    <>
      {" "}
      <span className="process-test">
        test <code>{test}</code>
      </span>
    </>
  );
}

// The moves that can happen next from a state of the spec, each with its witness test.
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
          <WitnessTest test={m.test} />
        </li>
      ))}
      {any.map((m) => (
        <li key={`any-${m.name}`}>
          <code>{m.name}</code> → each other state: {m.what}
          <WitnessTest test={m.test} />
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

// A state that shows only the live entities says what live is.
function LiveOnly({ machine, state }: { machine: Machine; state: string | null }) {
  if (state === null || !isLiveOnly(machine, state)) return null;
  return (
    <p className="process-live">
      Live only: this state shows only the live entities, not the others in it, for example the issues that closed with
      their watch. Live: the newest run of each watch that is not done, each issue that is not closed, each closed issue
      with a watch that is not done or with an open sighting, the newest sighting of each of these issues, each open
      sighting, and the PR of each watch that is not done.
    </p>
  );
}

// The steps that keep the state: the steps of the spec that do not change it.
function StateNotes({ machine, state }: { machine: Machine; state: string | null }) {
  const notes = state === null ? [] : notesOf(machine, state);
  if (state === null || notes.length === 0) return null;
  return (
    <>
      <h5>Keeps the state</h5>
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

// The panel of the selected state on the desktop: each of its entities, the moves from it and the steps that keep it.
function StateDetail({ machine, state, items }: { machine: Machine; state: string | null; items: ProcessItem[] }) {
  const name = state ?? "Not in the spec";
  return (
    <section className={`process-detail${state === null ? " process-detail-unmapped" : ""}`} aria-label={`${machine.title} ${name}`}>
      <h4>
        {machine.title}: {state === null ? name : <StateName machine={machine} state={state} />}
      </h4>
      <ItemList items={items} />
      <ApiGap machine={machine} state={state} />
      <LiveOnly machine={machine} state={state} />
      <h5>Next</h5>
      <NextMoves machine={machine} state={state} />
      <StateNotes machine={machine} state={state} />
    </section>
  );
}

// The phone list: each state of the spec with its count, then the entities that are not in the spec. A state with
// entities is open: its entities, its next moves and the steps that keep it. A state with none folds to one line.
function StateList({ machine, items }: { machine: Machine; items: ProcessItem[] }) {
  const unmapped = items.filter((i) => i.state === null);
  const states = machine.states.filter((s) => s !== machine.initial);
  return (
    <ul className="process-list" aria-label={`${machine.title} by state`}>
      {states.map((state) => {
        const list = items.filter((i) => i.state === state);
        return (
          <li key={state} className="process-group">
            <details open={list.length > 0}>
              <summary>
                <h4>
                  <StateName machine={machine} state={state} /> <span className="process-node-count">{list.length}</span>
                </h4>
              </summary>
              {list.length > 0 && <ItemList items={list} />}
              <ApiGap machine={machine} state={state} />
              <LiveOnly machine={machine} state={state} />
              <h5>Next</h5>
              <NextMoves machine={machine} state={state} />
              <StateNotes machine={machine} state={state} />
            </details>
          </li>
        );
      })}
      {unmapped.length > 0 && (
        <li className="process-group process-group-unmapped">
          <h4>
            Not in the spec <span className="process-node-count">{unmapped.length}</span>
          </h4>
          <ItemList items={unmapped} />
        </li>
      )}
    </ul>
  );
}
