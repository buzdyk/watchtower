import { CLOSED_STATUSES, RunStatus, SightingStatus, WAITING_STATUSES } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "./test/fixtures.ts";
import { apiNames, ISSUE_STATES, LIVE_ONLY, liveItems, MACHINES, movesFrom, RUN_STATES, SIGHTING_STATES, specState, type Machine, type MachineId } from "./processMap.ts";

const machine = (id: MachineId): Machine => {
  const m = MACHINES.find((x) => x.id === id);
  if (!m) throw new Error(`no machine ${id}`);
  return m;
};

describe("the process map", () => {
  it("has the run, issue and sighting machines of the specs", () => {
    expect(MACHINES.map((m) => [m.id, m.spec])).toEqual([
      ["run", "base.qnt"],
      ["issue", "issue.qnt"],
      ["sighting", "issue.qnt"],
    ]);
    for (const m of MACHINES) {
      expect(m.states).toContain(m.initial);
      // Each move goes between two states of its machine.
      for (const move of m.moves) expect([m.states.includes(move.from), m.states.includes(move.to)]).toEqual([true, true]);
    }
  });

  it("lists the next moves of a state", () => {
    expect(movesFrom(machine("run"), "Running").map((m) => `${m.name}>${m.to}`)).toEqual([
      "endTurn>Waiting",
      "endTurn>Done",
      "endTurn>Failed",
      "interrupt>Interrupted",
    ]);
    expect(movesFrom(machine("sighting"), "Dismissed")).toEqual([]);
  });

  // Each state of a mapping is a state of the spec, so a state that the spec renames or drops fails here.
  it.each([
    ["run", RUN_STATES],
    ["issue", ISSUE_STATES],
    ["sighting", SIGHTING_STATES],
  ] as const)("maps the %s states of the api to states of the spec", (id, states) => {
    const m = machine(id);
    for (const state of Object.values(states)) {
      expect(m.states).toContain(state);
      expect(state).not.toBe(m.initial);
    }
  });

  it("maps each run status and each sighting status of the contract", () => {
    expect(RunStatus.options.map((s) => specState(machine("run"), s))).toEqual(["Queued", "Running", "Waiting", "Interrupted", "Done", "Failed"]);
    expect(SightingStatus.options.map((s) => specState(machine("sighting"), s))).toEqual(["SightingOpen", "Dismissed", "Watched"]);
  });

  it("maps the Linear statuses of the team, and no other status", () => {
    const m = machine("issue");
    expect(WAITING_STATUSES.map((s) => specState(m, s))).toEqual(["Backlog", "InScoping", "Todo"]);
    expect(["In Progress", "In Review", "Done", "Canceled"].map((s) => specState(m, s))).toEqual([
      "InProgress",
      "InReview",
      "IssueDone",
      "IssueCanceled",
    ]);
    // A closed status that the spec does not have, a status of another workflow, and a name of the spec.
    expect(CLOSED_STATUSES).toContain("Duplicate");
    for (const s of ["Duplicate", "Released", "Triage", "InScoping", "toString", ""]) expect(specState(m, s)).toBeNull();
  });
});

describe("the names of a state", () => {
  it("gives the names of the api for a state of the spec, from the map", () => {
    expect(apiNames(machine("issue"), "IssueDone")).toEqual(["Done"]);
    expect(apiNames(machine("issue"), "InScoping")).toEqual(["Scoping"]);
    expect(apiNames(machine("sighting"), "SightingOpen")).toEqual(["open"]);
    expect(apiNames(machine("run"), "Interrupted")).toEqual(["interrupted"]);
    expect(apiNames(machine("run"), "NoRun")).toEqual([]);
  });

  it("marks only states of the spec as live only", () => {
    for (const [id, states] of Object.entries(LIVE_ONLY)) for (const s of states) expect(machine(id as MachineId).states).toContain(s);
  });
});

describe("the live items", () => {
  it("puts the newest run of each open watch in its state, with a link to the watch", () => {
    const items = liveItems(MACHINES, {
      watches: [
        inProgressWatch({ id: "w1", issue: "WT-12", openQuestions: 1, latestRun: run({ id: "r1", status: "waiting" }) }),
        inProgressWatch({ id: "w2", issue: null, issueTitle: null, prompt: "Look at the logs\nmore", latestRun: run({ id: "r2", kind: "chat", issue: null, status: "done" }) }),
        inProgressWatch({ id: "w3", issue: "WT-13", latestRun: null }),
      ],
      issues: [],
      sightings: [],
    });
    expect(items.run).toEqual([
      { id: "r2", label: "Chat", to: "/watches/w2", title: "Look at the logs", apiState: "done", state: "Done", note: null },
      { id: "r1", label: "WT-12", to: "/watches/w1", title: "Sync the issues", apiState: "waiting", state: "Waiting", note: "1 open question" },
    ]);
  });

  it("takes the open issues, and the closed issues of an open watch or an open sighting", () => {
    const items = liveItems(MACHINES, {
      watches: [inProgressWatch({ issue: "WT-3" })],
      issues: [
        issue({ key: "WT-1", status: "Todo", closedAt: null }),
        issue({ key: "WT-2", status: "Done" }),
        issue({ key: "WT-3", status: "Done" }),
        issue({ key: "WT-4", status: "Duplicate" }),
        issue({ key: "WT-5", status: "Triage", closedAt: null }),
      ],
      sightings: [],
    });
    expect(items.issue.map((i) => [i.label, i.state, i.to])).toEqual([
      ["WT-1", "Todo", "/issues/WT-1"],
      ["WT-3", "IssueDone", "/issues/WT-3"],
      // Not in the spec: the page shows it in red.
      ["WT-5", null, "/issues/WT-5"],
    ]);
  });

  it("takes the newest sighting of each live issue, and each open sighting", () => {
    const items = liveItems(MACHINES, {
      watches: [],
      issues: [issue({ key: "WT-1", status: "Backlog", closedAt: null }), issue({ key: "WT-2", status: "Done" })],
      sightings: [
        sighting({ id: "s1", issue: "WT-1", status: "dismissed", createdAt: "2026-10-01T00:00:00.000Z" }),
        sighting({ id: "s2", issue: "WT-1", status: "watched", watchId: "w7", createdAt: "2026-10-02T00:00:00.000Z" }),
        sighting({ id: "s3", issue: "WT-2", status: "dismissed" }),
        sighting({ id: "s4", issue: "WT-9", status: "open" }),
      ],
    });
    expect(items.sighting.map((i) => [i.id, i.state, i.to])).toEqual([
      ["s2", "Watched", "/watches/w7"],
      ["s4", "SightingOpen", "/inbox/routing"],
    ]);
  });
});
