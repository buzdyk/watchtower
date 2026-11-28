import { CANCELED_BY_USER, CLOSED_STATUSES, RunKind, RunStatus, SightingStatus, WAITING_STATUSES } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "./test/fixtures.ts";
import {
  API_GAPS,
  apiGap,
  apiNames,
  ISSUE_STATES,
  kindName,
  LIVE_ONLY,
  liveItems,
  MACHINES,
  movesFrom,
  notesOf,
  PR_STATES,
  prState,
  RUN_STATES,
  SIGHTING_STATES,
  specState,
  type Machine,
  type MachineId,
} from "./processMap.ts";

const machine = (id: MachineId): Machine => {
  const m = MACHINES.find((x) => x.id === id);
  if (!m) throw new Error(`no machine ${id}`);
  return m;
};

describe("the process map", () => {
  it("has the run, issue, sighting and PR machines of the specs", () => {
    expect(MACHINES.map((m) => [m.id, m.spec])).toEqual([
      ["run", "base.qnt"],
      ["issue", "issue.qnt"],
      ["sighting", "issue.qnt"],
      ["pr", "pr.qnt"],
    ]);
    for (const m of MACHINES) {
      expect(m.states).toContain(m.initial);
      // Each move goes between two states of its machine, and each note is on a state of its machine.
      for (const move of m.moves) expect([m.states.includes(move.from), m.states.includes(move.to)]).toEqual([true, true]);
      for (const note of m.notes) expect(m.states).toContain(note.state);
    }
  });

  it("gives the PR stage steps that do not change the PR as notes of a state, not as moves", () => {
    const pr = machine("pr");
    expect(notesOf(pr, "NoPr").map((n) => n.name)).toEqual(["startDev", "endRun"]);
    expect(notesOf(pr, "PrOpen").map((n) => n.name)).toEqual(["startDev", "devDone", "queueHandoff", "startHandoff", "startAnswer", "mainMoves", "queueMerge", "endRun"]);
    expect(notesOf(pr, "PrMerged").map((n) => n.name)).toEqual(["startDev", "queueHandoff", "endRun", "checkMerged"]);
    expect(notesOf(pr, "PrClosed").map((n) => n.name)).toEqual(["startDev", "queueHandoff", "endRun"]);
    expect(pr.moves.map((m) => `${m.name}: ${m.from}>${m.to}`)).toEqual([
      "devDone: NoPr>PrOpen",
      "mergePr: PrOpen>PrMerged",
      "closePr: PrOpen>PrClosed",
      "devDone: PrMerged>PrOpen",
      "devDone: PrClosed>PrOpen",
    ]);
  });

  it("lists the next moves of a state", () => {
    expect(movesFrom(machine("run"), "Running").map((m) => `${m.name}>${m.to}`)).toEqual([
      "endTurn>Waiting",
      "endTurn>Done",
      "endTurn>Failed",
      "interrupt>Interrupted",
      "stop>Failed",
    ]);
    expect(movesFrom(machine("sighting"), "Dismissed")).toEqual([]);
  });

  // Each state of a mapping is a state of the spec, so a state that the spec renames or drops fails here.
  it.each([
    ["run", RUN_STATES],
    ["issue", ISSUE_STATES],
    ["sighting", SIGHTING_STATES],
    ["pr", PR_STATES],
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

describe("the PR of a watch", () => {
  const url = "https://github.com/buzdyk/watchtower/pull/7";
  it("is open with a PR URL and no merge, merged when the runner saw the merge, and none with no PR", () => {
    expect(prState({ prUrl: null, prMergedAt: null })).toBeNull();
    expect(prState({ prUrl: url, prMergedAt: null })).toBe("open");
    expect(prState({ prUrl: url, prMergedAt: "2026-10-21T00:00:00.000Z" })).toBe("merged");
    expect(["open", "merged"].map((s) => specState(machine("pr"), s))).toEqual(["PrOpen", "PrMerged"]);
  });

  it("says that the api does not store a closed PR, and that each other state is in the api", () => {
    const pr = machine("pr");
    expect(apiGap(pr, "PrClosed")).toMatch(/does not store a PR that closed with no merge/);
    expect(apiNames(pr, "PrClosed")).toEqual([]);
    for (const s of ["PrOpen", "PrMerged"]) expect(apiGap(pr, s)).toBeNull();
    // A gap names a state of the spec that no api state maps to.
    for (const [id, gaps] of Object.entries(API_GAPS))
      for (const s of Object.keys(gaps)) expect([machine(id as MachineId).states.includes(s), apiNames(machine(id as MachineId), s)]).toEqual([true, []]);
  });
});

describe("the kind of a run", () => {
  it("names each run kind of the contract", () => {
    expect(RunKind.options.map((kind) => kindName({ kind, branch: null }))).toEqual(["scoping", "dev", "review", "handoff", "merge", "answer", "chat", "ops", "check"]);
  });

  it("names a run with no kind dev when it has a branch, as the Dev page does, and run when it has none", () => {
    expect(kindName({ kind: null, branch: "wt-12-sync" })).toBe("dev");
    expect(kindName({ kind: null, branch: null })).toBe("run");
    // A stored kind wins over the branch.
    expect(kindName({ kind: "merge", branch: "wt-12-sync" })).toBe("merge");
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
        inProgressWatch({ id: "w2", issue: "WT-14", issueTitle: null, latestRun: run({ id: "r2", issue: "WT-14", status: "done" }) }),
        inProgressWatch({ id: "w3", issue: "WT-13", latestRun: null }),
      ],
      issues: [],
      sightings: [],
    });
    expect(items.run).toEqual([
      { id: "r1", label: "WT-12", detail: "scoping", to: "/wt/watches/w1", title: "Sync the issues", apiState: "waiting", state: "Waiting", note: "1 question that waits" },
      { id: "r2", label: "WT-14", detail: "scoping", to: "/wt/watches/w2", title: "Not synced from Linear yet", apiState: "done", state: "Done", note: null },
    ]);
  });

  // Only an ops or a check watch has no issue, and its prompt is empty (ADR 0038).
  it("gives an ops and a check watch the kind of its run as the title", () => {
    const items = liveItems(MACHINES, {
      watches: [
        inProgressWatch({ id: "w1", issue: null, issueTitle: null, latestRun: run({ id: "r1", kind: "ops", issue: null }) }),
        inProgressWatch({ id: "w2", issue: null, issueTitle: null, latestRun: run({ id: "r2", kind: "check", issue: null }) }),
      ],
      issues: [],
      sightings: [],
    });
    expect(items.run.map((i) => [i.id, i.title])).toEqual([
      ["r2", "check run"],
      ["r1", "ops run"],
    ]);
  });

  it("gives each run its kind, and an ops or a check run with no issue the label Ops or Check", () => {
    const items = liveItems(MACHINES, {
      watches: [
        inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ id: "r1", kind: "handoff" }) }),
        inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r2", kind: "dev" }) }),
        inProgressWatch({ id: "w3", issue: null, latestRun: run({ id: "r3", kind: "ops", issue: null }) }),
        inProgressWatch({ id: "w4", issue: "WT-14", latestRun: run({ id: "r4", kind: null }) }),
        inProgressWatch({ id: "w5", issue: null, latestRun: run({ id: "r5", kind: "check", issue: null }) }),
      ],
      issues: [],
      sightings: [],
    });
    expect(items.run.map((i) => `${i.label} · ${i.detail}`)).toEqual(["Check · check", "Ops · ops", "WT-12 · handoff", "WT-13 · dev", "WT-14 · run"]);
  });

  it("puts the PR of each open watch with a PR in its state, with the kind and the status of the newest run", () => {
    const url = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    const items = liveItems(MACHINES, {
      watches: [
        inProgressWatch({ id: "w1", issue: "WT-12", prUrl: url(1), latestRun: run({ id: "r1", kind: "handoff", status: "running" }) }),
        inProgressWatch({
          id: "w2",
          issue: "WT-13",
          prUrl: url(2),
          prMergedAt: "2026-10-21T00:00:00.000Z",
          latestRun: run({ id: "r2", kind: "merge", status: "done" }),
        }),
        inProgressWatch({ id: "w3", issue: "WT-14", prUrl: null, latestRun: run({ id: "r3", kind: "dev" }) }),
        inProgressWatch({ id: "w4", issue: "WT-15", prUrl: url(4), latestRun: null }),
      ],
      issues: [],
      sightings: [],
    });
    expect(items.pr.map((i) => [i.label, i.detail, i.apiState, i.state, i.to])).toEqual([
      ["WT-12", "handoff running", "open", "PrOpen", "/wt/watches/w1"],
      ["WT-13", "merge done", "merged", "PrMerged", "/wt/watches/w2"],
      ["WT-15", "no run", "open", "PrOpen", "/wt/watches/w4"],
    ]);
  });

  it("says canceled in the detail of the PR for a canceled newest run, and keeps the run in the spec state Failed", () => {
    const canceled = run({ id: "r1", kind: "handoff", status: "failed", error: CANCELED_BY_USER, stoppedAt: "2026-10-21T00:00:00.000Z" });
    const items = liveItems(MACHINES, {
      watches: [inProgressWatch({ id: "w1", issue: "WT-12", prUrl: "https://github.com/buzdyk/watchtower/pull/1", latestRun: canceled })],
      issues: [],
      sightings: [],
    });
    expect(items.pr.map((i) => i.detail)).toEqual(["handoff canceled"]);
    expect(items.run.map((i) => [i.apiState, i.state])).toEqual([["failed", "Failed"]]);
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
      ["WT-1", "Todo", "/wt/issues/WT-1"],
      ["WT-3", "IssueDone", "/wt/issues/WT-3"],
      // Not in the spec: the page shows it in red.
      ["WT-5", null, "/wt/issues/WT-5"],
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
      ["s2", "Watched", "/wt/watches/w7"],
      ["s4", "SightingOpen", "/wt/inbox/routing"],
    ]);
  });

  it("links each item of another team under the team of the item", () => {
    const items = liveItems(MACHINES, {
      watches: [inProgressWatch({ id: "w1", team: "NS", issue: "NS-12", latestRun: run({ id: "r1", issue: "NS-12" }) })],
      issues: [issue({ key: "NS-3", status: "Todo", closedAt: null }), issue({ key: "NS-4", status: "Todo", closedAt: null })],
      sightings: [
        sighting({ id: "s1", issue: "NS-3", status: "watched", watchId: "w7" }),
        sighting({ id: "s2", issue: "NS-4", status: "dismissed" }),
        sighting({ id: "s3", issue: "NS-9", status: "open" }),
      ],
    });
    expect(items.run.map((i) => i.to)).toEqual(["/ns/watches/w1"]);
    expect(items.issue.map((i) => i.to)).toEqual(["/ns/issues/NS-3", "/ns/issues/NS-4"]);
    expect(items.sighting.map((i) => [i.id, i.to])).toEqual([
      ["s1", "/ns/watches/w7"],
      ["s2", "/ns/issues/NS-4"],
      ["s3", "/ns/inbox/routing"],
    ]);
  });

  // Team NS syncs the issues of Linear team DEV: the items are under the team of the rows, not the prefix of the key.
  it("puts an issue and a sighting under the team of its row, not the prefix of its key", () => {
    const items = liveItems(MACHINES, {
      watches: [],
      issues: [issue({ key: "DEV-3", team: "NS", status: "Todo", closedAt: null }), issue({ key: "DEV-4", team: "NS", status: "Todo", closedAt: null })],
      sightings: [
        sighting({ id: "s1", issue: "DEV-3", team: "NS", status: "watched", watchId: "w7" }),
        sighting({ id: "s2", issue: "DEV-4", team: "NS", status: "dismissed" }),
        sighting({ id: "s3", issue: "DEV-9", team: "NS", status: "open" }),
      ],
    });
    expect(items.issue.map((i) => i.to)).toEqual(["/ns/issues/DEV-3", "/ns/issues/DEV-4"]);
    expect(items.sighting.map((i) => [i.id, i.to])).toEqual([
      ["s1", "/ns/watches/w7"],
      ["s2", "/ns/issues/DEV-4"],
      ["s3", "/ns/inbox/routing"],
    ]);
  });
});
