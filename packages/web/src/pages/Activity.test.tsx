import { render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ACTIVITY_LIST_LIMIT, type Run } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activity, run } from "../test/fixtures.ts";
import { ActivityList } from "./Activity.tsx";

// The Activity tab, its load and its failed mark are in WatchPage.test.tsx.
afterEach(() => {
  vi.useRealTimers();
});

const show = (list: ReturnType<typeof activity>[], runs: Run[] | undefined) =>
  within(
    render(
      <MemoryRouter>
        <ActivityList activity={list} runs={runs} />
      </MemoryRouter>,
    ).container,
  );
const rowsOf = (v: ReturnType<typeof show>) => within(v.getByRole("table", { name: "Activity" })).getAllByRole("row").slice(1);
const column = (v: ReturnType<typeof show>, at: number) => rowsOf(v).map((r) => within(r).getAllByRole("cell")[at]!.textContent);

describe("ActivityList", () => {
  it("shows the tool calls and the subagents of the run, newest first", () => {
    const v = show([
      activity({ id: "a3", kind: "stop", tool: null, summary: "", status: null, durationMs: null, at: "2026-10-20T10:00:09.000Z" }),
      activity({ id: "a2", tool: "Read", summary: "/repo/missing.ts", status: "error", durationMs: 40, agent: { id: "agent-1", type: "Explore" }, at: "2026-10-20T10:00:07.000Z" }),
      activity({ id: "a1" }),
    ], [run()]);
    expect(rowsOf(v).map((r) => within(r).getAllByRole("cell").slice(1).map((c) => c.textContent))).toEqual([
      ["Main", "Turn ended", "", ""],
      ["Explore", "Read /repo/missing.ts", "Failed", "40ms"],
      ["Main", "Bash pnpm test", "OK", "1.2s"],
    ]);
    // One run: no Run column.
    expect(v.queryByRole("columnheader", { name: "Run" })).not.toBeInTheDocument();
  });

  it("shows a tool call that the gate denied as Denied, not as OK", () => {
    const v = show([activity({ summary: "git push origin main", status: "denied", durationMs: null })], [run()]);
    const row = rowsOf(v)[0]!;
    expect(within(row).getAllByRole("cell").slice(1).map((c) => c.textContent)).toEqual(["Main", "Bash git push origin main", "Denied", ""]);
    expect(row).toHaveClass("activity-denied");
  });

  // The table can be wider than a phone screen. Its box scrolls, so a keyboard user must be able to focus it.
  // The table has the name "Activity", so the region has a different name: a screen reader reads each name one time.
  it("puts the box of the activity table in the tab order as a named region", () => {
    const box = show([activity()], [run()]).getByRole("region", { name: "Activity table" });
    expect(box).toHaveAttribute("tabindex", "0");
    expect(within(box).getByRole("table", { name: "Activity" })).toBeInTheDocument();
  });

  it.for([
    ["tells the run of each row when the watch has more than one run", [run({ status: "done" }), run({ id: "r2", kind: "dev", status: "running" })], ["2. dev", "1. scoping"]],
    ["labels a run with no kind as the run card does", [run({ status: "done", kind: null }), run({ id: "r2", kind: "dev" })], ["2. dev", "1. from status"]],
    ["labels a row of a run that the watch does not list yet", [run({ status: "done" })], ["New run r2", "1. scoping"]],
    ["does not label a row as a new run when the watch does not load", undefined, ["Run r2", "Run r1"]],
  ] as const)("%s", ([, runs, labels]) => {
    const v = show([activity({ id: "a2", runId: "r2" }), activity({ id: "a1", runId: "r1" })], runs as Run[] | undefined);
    expect(column(v, 1)).toEqual(labels);
  });

  it("shows the date of a row that is not from today", () => {
    // Noon in the time zone of the test, so that each time falls on its day in each time zone.
    const noon = (day: number) => new Date(2026, 9, day, 12).toISOString();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(noon(21));
    const v = show([activity({ id: "a3", at: noon(21) }), activity({ id: "a2", at: noon(20) }), activity({ id: "a1", at: noon(19) })], [run()]);
    const times = column(v, 0);
    expect(times[0]).not.toMatch(/Oct/);
    expect(times[1]).toMatch(/^Oct 20, 2026, /);
    expect(times[2]).toMatch(/^Oct 19, 2026, /);
  });

  it("says that the list shows only the newest events when it is full", () => {
    const v = show(Array.from({ length: ACTIVITY_LIST_LIMIT }, (_, i) => activity({ id: `a${i}` })), [run()]);
    expect(v.getByText(`The newest ${ACTIVITY_LIST_LIMIT} events.`)).toBeInTheDocument();
  });
});
