import { isClosed, type InProgressWatch, type Issue, type RunStatus, type Sighting, type SightingStatus } from "@watchtower/contract";
import map from "./processMap.json" with { type: "json" };

// The status machines of the Quint specs, from specs/quint/process_map.qnt. The specs check fails when
// processMap.json is not the export of the spec.
export type MachineId = "run" | "issue" | "sighting";
export type Move = { name: string; from: string; to: string; what: string; test: string };
// A move from each state to each other state.
export type AnyMove = { name: string; what: string; test: string };
export type Machine = {
  id: MachineId;
  title: string;
  spec: string;
  // The state of an entity that does not exist yet. No live entity is in it.
  initial: string;
  states: string[];
  moves: Move[];
  anyMoves: AnyMove[];
};

export const MACHINES = map.machines as Machine[];

// The state of the spec for each state of the api. A state of the api that is not here does not map to a spec
// state: the Process tab shows it in red.
export const RUN_STATES: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  interrupted: "Interrupted",
  done: "Done",
  failed: "Failed",
};

// The Linear status names of the team (ADR 0003).
export const ISSUE_STATES: Record<string, string> = {
  Backlog: "Backlog",
  Scoping: "InScoping",
  Todo: "Todo",
  "In Progress": "InProgress",
  "In Review": "InReview",
  Done: "IssueDone",
  Canceled: "IssueCanceled",
};

export const SIGHTING_STATES: Record<SightingStatus, string> = {
  open: "SightingOpen",
  watched: "Watched",
  dismissed: "Dismissed",
};

const STATES: Record<MachineId, Record<string, string>> = { run: RUN_STATES, issue: ISSUE_STATES, sighting: SIGHTING_STATES };

// The spec state of a state of the api, or null when the machine has no such state.
export function specState(machine: Machine, apiState: string): string | null {
  const state = Object.hasOwn(STATES[machine.id], apiState) ? STATES[machine.id][apiState] : undefined;
  return state !== undefined && machine.states.includes(state) && state !== machine.initial ? state : null;
}

// The names of the api for a state of the spec, for example ["Done"] for IssueDone. Empty for a state that no api
// state maps to, for example the initial state.
export const apiNames = (machine: Machine, state: string): string[] =>
  Object.entries(STATES[machine.id])
    .filter(([, spec]) => spec === state)
    .map(([api]) => api);

// The states that show only the live entities in them, not all the entities of the store: an entity stays in them
// after its watch or its issue is over. See liveItems.
export const LIVE_ONLY: Record<MachineId, readonly string[]> = {
  run: ["Done", "Failed"],
  issue: ["IssueDone", "IssueCanceled"],
  sighting: ["Watched", "Dismissed"],
};
export const isLiveOnly = (machine: Machine, state: string): boolean => LIVE_ONLY[machine.id].includes(state);

// The moves that can happen next from a state.
export const movesFrom = (machine: Machine, state: string): Move[] => machine.moves.filter((m) => m.from === state);

// A live entity on the map. state: the spec state, null when the api state does not map to one.
export type ProcessItem = {
  id: string;
  label: string;
  // The page of the entity in the web app.
  to: string;
  title: string;
  apiState: string;
  state: string | null;
  // For example "1 open question".
  note: string | null;
};

export type ProcessData = { watches: InProgressWatch[]; issues: Issue[]; sightings: Sighting[] };

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;
const byLabel = (a: ProcessItem, b: ProcessItem) => a.label.localeCompare(b.label, undefined, { numeric: true }) || a.id.localeCompare(b.id);
const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

// The live entities of each machine.
// Runs: the newest run of each watch that is not done. The other runs of a watch ended before it.
// Issues: the issues that are not closed, and the closed issues of a watch that is not done or of an open sighting.
// Sightings: the newest sighting of each of these issues, and each open sighting.
export function liveItems(machines: Machine[], { watches, issues, sightings }: ProcessData): Record<MachineId, ProcessItem[]> {
  const of = (id: MachineId) => machines.find((m) => m.id === id);
  const runMachine = of("run");
  const issueMachine = of("issue");
  const sightingMachine = of("sighting");

  const runs = watches.flatMap((watch): ProcessItem[] => {
    const run = watch.latestRun;
    if (!run || !runMachine) return [];
    return [
      {
        id: run.id,
        label: watch.issue ?? (run.kind === "chat" ? "Chat" : "No issue"),
        to: `/watches/${encodeURIComponent(watch.id)}`,
        title: watch.issueTitle ?? (firstLine(watch.prompt) || `${run.kind ?? "run"} run`),
        apiState: run.status,
        state: specState(runMachine, run.status),
        note: watch.openQuestions > 0 ? plural(watch.openQuestions, "open question", "open questions") : null,
      },
    ];
  });

  const watched = new Set(watches.flatMap((w) => (w.issue ? [w.issue] : [])));
  const open = new Set(sightings.filter((s) => s.status === "open").map((s) => s.issue));
  const live = issues.filter((i) => !isClosed(i) || watched.has(i.key) || open.has(i.key));
  const issueItems = issueMachine
    ? live.map(
        (i): ProcessItem => ({
          id: i.key,
          label: i.key,
          to: `/issues/${encodeURIComponent(i.key)}`,
          title: i.title,
          apiState: i.status,
          state: specState(issueMachine, i.status),
          note: null,
        }),
      )
    : [];

  // The newest sighting of each issue.
  const keys = new Set([...live.map((i) => i.key), ...open]);
  const newest = new Map<string, Sighting>();
  for (const s of sightings) {
    const seen = newest.get(s.issue);
    if (keys.has(s.issue) && (!seen || Date.parse(s.createdAt) > Date.parse(seen.createdAt))) newest.set(s.issue, s);
  }
  const sightingItems = sightingMachine
    ? [...newest.values()].map(
        (s): ProcessItem => ({
          id: s.id,
          label: s.issue,
          to: s.status === "open" ? "/inbox/routing" : s.watchId ? `/watches/${encodeURIComponent(s.watchId)}` : `/issues/${encodeURIComponent(s.issue)}`,
          title: s.issueTitle ?? s.issue,
          apiState: s.status,
          state: specState(sightingMachine, s.status),
          note: s.hint ? `hint: ${s.hint.answer}` : null,
        }),
      )
    : [];

  return { run: runs.sort(byLabel), issue: issueItems.sort(byLabel), sighting: sightingItems.sort(byLabel) };
}
