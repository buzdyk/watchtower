import { isCanceled, isClosed, type InProgressWatch, type Issue, type Run, type RunKind, type RunStatus, type Sighting, type SightingStatus } from "@watchtower/contract";
import map from "./processMap.json" with { type: "json" };
import { watchPath } from "./owner.ts";
import { teamOfIssue } from "./runners.tsx";
import { issuePath, teamPath } from "./team.tsx";

// The status machines of the Quint specs, from specs/quint/process_map.qnt. The specs check fails when
// processMap.json is not the export of the spec.
export type MachineId = "run" | "issue" | "sighting" | "pr";
export type Move = { name: string; from: string; to: string; what: string; test: string };
// A move from each state to each other state.
export type AnyMove = { name: string; what: string; test: string };
// A step that keeps the entity in its state, for example the handoff of an open PR.
export type Note = { name: string; state: string; what: string; test: string };
export type Machine = {
  id: MachineId;
  title: string;
  spec: string;
  // The state of an entity that does not exist yet. No live entity is in it.
  initial: string;
  states: string[];
  moves: Move[];
  anyMoves: AnyMove[];
  notes: Note[];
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

// The api has no status of a PR. The state of the PR of a watch comes from its prUrl and its prMergedAt: see
// prState.
export const PR_STATES: Record<PrState, string> = {
  open: "PrOpen",
  merged: "PrMerged",
};
export type PrState = "open" | "merged";

// The state of the PR of a watch, or null for a watch with no PR. prMergedAt: the runner saw the merge. The api
// does not store a PR that closed with no merge, so the PR of such a watch is open here.
export const prState = (watch: Pick<InProgressWatch, "prUrl" | "prMergedAt">): PrState | null =>
  watch.prUrl === null ? null : watch.prMergedAt === null ? "open" : "merged";

const STATES: Record<MachineId, Record<string, string>> = { run: RUN_STATES, issue: ISSUE_STATES, sighting: SIGHTING_STATES, pr: PR_STATES };

// The states of the spec that the api does not store, and what the page shows for them.
export const API_GAPS: Record<MachineId, Readonly<Record<string, string>>> = {
  run: {},
  issue: {},
  sighting: {},
  pr: { PrClosed: "The api does not store a PR that closed with no merge, so no live watch shows here. Its watch shows in PrOpen." },
};
export const apiGap = (machine: Machine, state: string): string | null =>
  Object.hasOwn(API_GAPS[machine.id], state) ? (API_GAPS[machine.id][state] ?? null) : null;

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
  pr: ["PrOpen", "PrMerged"],
};
export const isLiveOnly = (machine: Machine, state: string): boolean => LIVE_ONLY[machine.id].includes(state);

// The moves that can happen next from a state.
export const movesFrom = (machine: Machine, state: string): Move[] => machine.moves.filter((m) => m.from === state);

// The steps that keep an entity in a state.
export const notesOf = (machine: Machine, state: string): Note[] => machine.notes.filter((n) => n.state === state);

// The name of a run kind on the page.
export const KIND_NAMES: Record<RunKind, string> = {
  scoping: "scoping",
  dev: "dev",
  review: "review",
  handoff: "handoff",
  merge: "merge",
  answer: "answer",
  chat: "chat",
  ops: "ops",
  check: "check",
};
// A run from before the kind was stored is a dev run when it has a branch, as on the Dev page
// (WatchesPage.tsx). Else its kind is not known.
export const kindName = (run: Pick<Run, "kind" | "branch">): string => {
  const kind = run.kind ?? (run.branch ? "dev" : null);
  return kind ? KIND_NAMES[kind] : "run";
};

// The status of a run as a page shows it: canceled for a canceled run (isCanceled), else the status of the api.
export const runStatusName = (run: Pick<Run, "status" | "stoppedAt" | "error">): string => (isCanceled(run) ? "canceled" : run.status);

// The label of a watch: the key of its issue. A watch with no issue is an ops or a check watch (ADR 0038).
const NO_ISSUE_LABELS: Partial<Record<RunKind, string>> = { ops: "Ops", check: "Check" };
export const watchLabel = (watch: InProgressWatch): string =>
  watch.issue ?? ((watch.latestRun?.kind && NO_ISSUE_LABELS[watch.latestRun.kind]) || "No issue");

// A watch with an issue and no title of the issue shows the text of the Watches page. A watch with no issue shows
// the kind of its run: an ops or a check watch has an empty prompt (ADR 0038).
export const watchTitle = (watch: InProgressWatch): string =>
  watch.issueTitle ?? (watch.issue ? "Not synced from Linear yet" : `${watch.latestRun ? kindName(watch.latestRun) : "no"} run`);

// A live entity on the map. state: the spec state, null when the api state does not map to one.
export type ProcessItem = {
  id: string;
  label: string;
  // The facts after the label, for example the kind of a run: "handoff".
  detail: string | null;
  // The page of the entity in the web app.
  to: string;
  title: string;
  apiState: string;
  state: string | null;
  // For example "1 question that waits".
  note: string | null;
};

export type ProcessData = { watches: InProgressWatch[]; issues: Issue[]; sightings: Sighting[] };

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;
const byLabel = (a: ProcessItem, b: ProcessItem) => a.label.localeCompare(b.label, undefined, { numeric: true }) || a.id.localeCompare(b.id);

// The live entities of each machine.
// Runs: the newest run of each watch that is not done. The other runs of a watch ended before it.
// Issues: the issues that are not closed, and the closed issues of a watch that is not done or of an open sighting.
// Sightings: the newest sighting of each of these issues, and each open sighting.
// PRs: the PR of each watch that is not done and has a PR, with the kind and the status of its newest run.
export function liveItems(machines: Machine[], { watches, issues, sightings }: ProcessData): Record<MachineId, ProcessItem[]> {
  const of = (id: MachineId) => machines.find((m) => m.id === id);
  const runMachine = of("run");
  const issueMachine = of("issue");
  const sightingMachine = of("sighting");
  const prMachine = of("pr");

  const runs = watches.flatMap((watch): ProcessItem[] => {
    const run = watch.latestRun;
    if (!run || !runMachine) return [];
    return [
      {
        id: run.id,
        label: watchLabel(watch),
        detail: kindName(run),
        to: watchPath(watch.id, watch.team),
        title: watchTitle(watch),
        // The spec has no canceled state: a canceled run is failed with a stop, so it is in the state Failed.
        apiState: run.status,
        state: specState(runMachine, run.status),
        note: watch.openQuestions > 0 ? plural(watch.openQuestions, "question that waits", "questions that wait") : null,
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
          detail: null,
          to: issuePath(i.key),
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
          detail: null,
          to: s.status === "open" ? teamPath(teamOfIssue(s.issue), "/inbox/routing") : s.watchId ? watchPath(s.watchId, teamOfIssue(s.issue)) : issuePath(s.issue),
          title: s.issueTitle ?? s.issue,
          apiState: s.status,
          state: specState(sightingMachine, s.status),
          note: s.hint ? `hint: ${s.hint.answer}` : null,
        }),
      )
    : [];

  const prs = watches.flatMap((watch): ProcessItem[] => {
    const pr = prState(watch);
    if (pr === null || !prMachine) return [];
    const run = watch.latestRun;
    return [
      {
        id: watch.id,
        label: watchLabel(watch),
        detail: run ? `${kindName(run)} ${runStatusName(run)}` : "no run",
        to: watchPath(watch.id, watch.team),
        title: watchTitle(watch),
        apiState: pr,
        state: specState(prMachine, pr),
        note: null,
      },
    ];
  });

  return { run: runs.sort(byLabel), issue: issueItems.sort(byLabel), sighting: sightingItems.sort(byLabel), pr: prs.sort(byLabel) };
}
