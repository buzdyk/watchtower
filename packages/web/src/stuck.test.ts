import { describe, expect, it } from "vitest";
import { CANCELED_BY_USER } from "@watchtower/contract";
import { inProgressWatch, run } from "./test/fixtures.ts";
import { MACHINES, type Machine, type MachineId } from "./processMap.ts";
import { HEARTBEAT_LIMIT_MS, liveRows, marksOf, QUEUED_LIMIT_MS, WAITING_LIMIT_MS } from "./stuck.ts";

const NOW = Date.parse("2026-10-21T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const prUrl = "https://github.com/buzdyk/watchtower/pull/4";
const kinds = (w: Parameters<typeof marksOf>[0], machines?: Machine[]) => marksOf(w, NOW, machines).map((m) => m.kind);
// The machines with one state of one machine taken out, as a spec that does not have the state.
const without = (id: MachineId, state: string): Machine[] =>
  MACHINES.map((m) => (m.id === id ? { ...m, states: m.states.filter((s) => s !== state) } : m));

describe("marksOf", () => {
  it("marks an interrupted run", () => {
    expect(marksOf(inProgressWatch({ latestRun: run({ status: "interrupted" }) }), NOW)).toEqual([{ kind: "interrupted", text: "Interrupted" }]);
  });

  it("marks a failed run", () => {
    expect(marksOf(inProgressWatch({ latestRun: run({ status: "failed" }) }), NOW)).toEqual([{ kind: "failed", text: "Failed" }]);
  });

  it("gives no Failed mark to a canceled run", () => {
    const canceled = run({ status: "failed", error: CANCELED_BY_USER, stoppedAt: "2026-10-20T10:00:00.000Z" });
    expect(marksOf(inProgressWatch({ latestRun: canceled }), NOW)).toEqual([]);
  });

  it("marks a running run with a heartbeat older than the limit, not one at the limit", () => {
    const running = (lastHeartbeatAt: string | null, claimedAt: string | null = ago(1000)) =>
      inProgressWatch({ latestRun: run({ status: "running", lastHeartbeatAt, claimedAt }) });
    expect(marksOf(running(ago(HEARTBEAT_LIMIT_MS + 1000)), NOW)).toEqual([{ kind: "stale-heartbeat", text: "Stale heartbeat" }]);
    expect(kinds(running(ago(HEARTBEAT_LIMIT_MS)))).toEqual([]);
    // Before the first heartbeat, the claim time counts, as in the runner.
    expect(kinds(running(null, ago(HEARTBEAT_LIMIT_MS + 1000)))).toEqual(["stale-heartbeat"]);
    expect(kinds(running(null, ago(HEARTBEAT_LIMIT_MS - 1000)))).toEqual([]);
    // A waiting run gets no heartbeats: an old one is not stale.
    expect(kinds(inProgressWatch({ latestRun: run({ status: "waiting", lastHeartbeatAt: ago(HEARTBEAT_LIMIT_MS * 2), statusAt: ago(1000) }) }))).toEqual([]);
  });

  it("marks a queued run after 30 min, only when no blocker, no open work on its paths and no check run holds it", () => {
    const queued = (statusAt: string, heldBy: string[] = []) => inProgressWatch({ latestRun: run({ status: "queued", statusAt, heldBy }) });
    expect(marksOf(queued(ago(QUEUED_LIMIT_MS + 1000)), NOW)).toEqual([{ kind: "waits-long", text: "Waits long" }]);
    expect(kinds(queued(ago(QUEUED_LIMIT_MS - 1000)))).toEqual([]);
    expect(kinds(queued(ago(QUEUED_LIMIT_MS + 1000), ["WT-1"]))).toEqual([]);
    // Open work that changes the paths of the run (ADR 0042) holds it too.
    const overlap = run({ status: "queued", statusAt: ago(QUEUED_LIMIT_MS + 1000), heldByPaths: [{ issue: "WT-9", paths: ["docs/"] }] });
    expect(kinds(inProgressWatch({ latestRun: overlap }))).toEqual([]);
    // A forced run does not wait for the open work on its paths.
    const forced = run({ ...overlap, forcedAt: ago(QUEUED_LIMIT_MS + 1000) });
    expect(marksOf(inProgressWatch({ latestRun: forced }), NOW)).toEqual([{ kind: "waits-long", text: "Waits long" }]);
    // A queued check run that another check run holds (ADR 0027) does not wait long.
    const held = run({ status: "queued", statusAt: ago(QUEUED_LIMIT_MS + 1000), waitsForCheck: { runId: "r9", watchId: "w9", release: null } });
    expect(kinds(inProgressWatch({ latestRun: held }))).toEqual([]);
  });

  it("marks a waiting run after 24 h", () => {
    const waiting = (statusAt: string) => inProgressWatch({ latestRun: run({ status: "waiting", statusAt }) });
    expect(marksOf(waiting(ago(WAITING_LIMIT_MS + 1000)), NOW)).toEqual([{ kind: "waits-long", text: "Waits long" }]);
    expect(kinds(waiting(ago(WAITING_LIMIT_MS - 1000)))).toEqual([]);
  });

  it("gives no marks of time when the data is old, and keeps the other marks", () => {
    const old = (over: Parameters<typeof run>[0]) => marksOf(inProgressWatch({ latestRun: run(over) }), null).map((m) => m.kind);
    expect(old({ status: "running", lastHeartbeatAt: ago(HEARTBEAT_LIMIT_MS * 10), claimedAt: ago(HEARTBEAT_LIMIT_MS * 10) })).toEqual([]);
    expect(old({ status: "queued", statusAt: ago(QUEUED_LIMIT_MS * 10) })).toEqual([]);
    expect(old({ status: "waiting", statusAt: ago(WAITING_LIMIT_MS * 10) })).toEqual([]);
    expect(old({ status: "failed" })).toEqual(["failed"]);
    expect(old({ status: "interrupted" })).toEqual(["interrupted"]);
  });

  it("marks an open PR when the newest run is a done dev run", () => {
    const pr = (over: Parameters<typeof run>[0], merged = false) =>
      inProgressWatch({ prUrl, prOpenedAt: ago(1000), prMergedAt: merged ? ago(500) : null, latestRun: run({ status: "done", ...over }) });
    expect(marksOf(pr({ kind: "dev" }), NOW)).toEqual([{ kind: "pr-no-handoff", text: "PR with no handoff" }]);
    // A run from before the kind was stored is a dev run when it has a branch.
    expect(kinds(pr({ kind: null, branch: "wt-12" }))).toEqual(["pr-no-handoff"]);
    expect(kinds(pr({ kind: "handoff" }))).toEqual([]);
    expect(kinds(pr({ kind: "dev", status: "running", lastHeartbeatAt: ago(1000) }))).toEqual([]);
    expect(kinds(pr({ kind: "dev" }, true))).toEqual([]);
    expect(kinds(inProgressWatch({ latestRun: run({ kind: "dev", status: "done" }) }))).toEqual([]);
  });

  it("marks a run status, an issue status or a PR state that has no spec state, with the api state", () => {
    expect(marksOf(inProgressWatch({ issueStatus: "Triage", latestRun: run({ statusAt: ago(1000) }) }), NOW)).toEqual([
      { kind: "not-in-spec", text: "Not in the spec: Issue Triage" },
    ]);
    expect(marksOf(inProgressWatch({ latestRun: run({ statusAt: ago(1000) }) }), NOW, without("run", "Queued"))).toEqual([
      { kind: "not-in-spec", text: "Not in the spec: Run queued" },
    ]);
    expect(
      marksOf(inProgressWatch({ prUrl, prOpenedAt: ago(1000), prMergedAt: ago(500), latestRun: run({ statusAt: ago(1000) }) }), NOW, without("pr", "PrMerged")),
    ).toEqual([{ kind: "not-in-spec", text: "Not in the spec: PR merged" }]);
    // A watch with no issue, or an issue that is not synced, has no issue status to check.
    expect(kinds(inProgressWatch({ issue: null, issueStatus: null, latestRun: run({ kind: "check", issue: null, status: "done" }) }))).toEqual([]);
  });

  it("gives no mark to a watch with nothing stuck", () => {
    expect(kinds(inProgressWatch({ latestRun: run({ status: "running", lastHeartbeatAt: ago(1000), statusAt: ago(1000) }) }))).toEqual([]);
    expect(kinds(inProgressWatch({ latestRun: null }))).toEqual([]);
  });
});

describe("liveRows", () => {
  it("puts the rows with a mark first, then the oldest status first", () => {
    const rows = liveRows(
      [
        inProgressWatch({ id: "new", latestRun: run({ status: "running", lastHeartbeatAt: ago(1000), statusAt: ago(1000) }) }),
        inProgressWatch({ id: "old", latestRun: run({ status: "running", lastHeartbeatAt: ago(1000), statusAt: ago(60_000) }) }),
        inProgressWatch({ id: "failed", latestRun: run({ status: "failed", statusAt: ago(10) }) }),
        inProgressWatch({ id: "norun", createdAt: ago(30_000), latestRun: null }),
      ],
      NOW,
    );
    expect(rows.map((r) => r.watch.id)).toEqual(["failed", "old", "norun", "new"]);
  });
});
