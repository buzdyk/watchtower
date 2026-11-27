import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import type { WatchPath } from "@watchtower/contract";
import { afterEach, describe, expect, it } from "vitest";
import { pathLanes, WatchPathView } from "./WatchPath.tsx";
import { formatDate } from "../time.ts";
import { run, watch } from "../test/fixtures.ts";
import { changes, fakeClient, view } from "../test/render.tsx";

afterEach(cleanup);

const from = "2026-10-20T00:00:00.000Z";
const t = (h: number) => new Date(Date.parse(from) + h * 3_600_000).toISOString();
const closed = "https://github.com/buzdyk/watchtower/pull/11";
const merged = "https://github.com/buzdyk/watchtower/pull/12";

// A merged watch: its issue, a PR that closed with no merge, a PR that merged, and a dev run that waits twice.
const path: WatchPath = {
  from,
  to: t(10),
  issue: {
    key: "WT-12",
    spans: [
      { state: "Todo", startedAt: t(-2), endedAt: t(1) },
      { state: "In Progress", startedAt: t(1), endedAt: t(6) },
      { state: "Done", startedAt: t(6), endedAt: null },
    ],
  },
  prs: [
    {
      url: closed,
      spans: [
        { state: "PrOpen", startedAt: t(2), endedAt: t(3) },
        { state: "PrClosed", startedAt: t(3), endedAt: null },
      ],
    },
    {
      url: merged,
      spans: [
        { state: "PrOpen", startedAt: t(4), endedAt: t(6) },
        { state: "PrMerged", startedAt: t(6), endedAt: null },
      ],
    },
  ],
  runs: [
    {
      id: "r1",
      kind: "dev",
      partial: false,
      spans: [
        { state: "Queued", startedAt: t(0), endedAt: t(1) },
        { state: "Running", startedAt: t(1), endedAt: t(2) },
        { state: "Waiting", startedAt: t(2), endedAt: t(4) },
        { state: "Queued", startedAt: t(4), endedAt: t(4) },
        { state: "Running", startedAt: t(4), endedAt: t(5) },
        { state: "Waiting", startedAt: t(5), endedAt: t(7) },
        { state: "Queued", startedAt: t(7), endedAt: t(7) },
        { state: "Running", startedAt: t(7), endedAt: t(8) },
        { state: "Done", startedAt: t(8), endedAt: null },
      ],
    },
    { id: "r0", kind: "scoping", partial: true, spans: [{ state: "Done", startedAt: t(1), endedAt: null }] },
  ],
};

const withRuns = () => ({ ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run()] });

const bars = (v: ReturnType<typeof within>, lane: string) =>
  within(v.getByRole("list", { name: lane })).getAllByRole("listitem");

describe("the Path of a watch", () => {
  it("has a lane for the issue, each PR and each run, with the state and the time on each bar", () => {
    const v = within(render(<WatchPathView path={path} now={Date.parse(t(20))} />).container);
    expect(bars(v, "Issue WT-12").map((b) => b.textContent)).toEqual(["Todo 3h 0m", "In Progress 5h 0m", "Done 4h 0m"]);
    expect(bars(v, "PR #11").map((b) => b.textContent)).toEqual(["PrOpen 1h 0m", "PrClosed 7h 0m"]);
    expect(bars(v, "PR #12").map((b) => b.textContent)).toEqual(["PrOpen 2h 0m", "PrMerged 4h 0m"]);
    const dev = bars(v, "dev run");
    expect(dev.map((b) => b.textContent!.split(" ")[0])).toEqual([
      "Queued",
      "Running",
      "Waiting",
      "Queued",
      "Running",
      "Waiting",
      "Queued",
      "Running",
      "Done",
    ]);
    expect(dev.filter((b) => b.textContent!.startsWith("Waiting")).map((b) => b.textContent)).toEqual(["Waiting 2h 0m", "Waiting 2h 0m"]);
  });

  it("gives each bar a width in proportion to its time, from the start of the watch to its end", () => {
    const v = within(render(<WatchPathView path={path} now={Date.parse(t(20))} />).container);
    const [todo, doing, done] = bars(v, "Issue WT-12");
    // The span before the start of the watch starts at the left edge.
    expect(todo).toHaveStyle({ left: "0%", width: "10%" });
    expect(doing).toHaveStyle({ left: "10%", width: "50%" });
    // A span with no end goes to the doneAt of the watch.
    expect(done).toHaveStyle({ left: "60%", width: "40%" });
  });

  it("gives each bar the colours of the role of its state, and a state with no role the neutral colours", () => {
    const other = { ...path, issue: { key: "WT-12", spans: [{ state: "Triage", startedAt: t(0), endedAt: null }] } };
    const v = within(render(<WatchPathView path={other} now={Date.parse(t(20))} />).container);
    expect(bars(v, "Issue WT-12")[0]).toHaveClass("path-neutral");
    expect(bars(v, "PR #11")[1]).toHaveClass("path-danger");
    expect(bars(v, "PR #12")[1]).toHaveClass("path-done");
  });

  it("ends the scale and each span with no end at the doneAt of a done watch, not at now", () => {
    // An issue span that ends after the doneAt does not stretch the scale.
    const late = {
      ...path,
      issue: { key: "WT-12", spans: [...path.issue!.spans!.slice(0, 2), { state: "Done", startedAt: t(6), endedAt: null }, { state: "Todo", startedAt: t(9), endedAt: t(30) }] },
      runs: [...path.runs, { id: "r2", kind: "review" as const, partial: false, spans: [{ state: "Done", startedAt: t(9), endedAt: t(10) }] }],
    };
    const v = within(render(<WatchPathView path={late} now={Date.parse(t(48))} />).container);
    // The time of the watch is an element of its own, so that it does not wrap inside.
    expect(v.getByText("10h 0m")).toBeInTheDocument();
    // The header is one item of its flex line, so the line puts no gap before the time.
    expect(v.getByText("10h 0m").parentElement!.parentElement).toHaveClass("card-meta");
    const [, doing, done] = bars(v, "Issue WT-12");
    expect(doing).toHaveStyle({ left: "10%", width: "50%" });
    expect(done).toHaveStyle({ left: "60%", width: "40%" });
    expect(done).toHaveAttribute("title", `Done · 4h 0m · ${formatDate(t(6))} to ${formatDate(t(10))}`);
    expect(bars(v, "review run")[0]).toHaveStyle({ left: "90%", width: "10%" });
  });

  it("ends the scale of a done watch at a merge after its doneAt, and gives a span with no end from that merge no time", () => {
    const later = { ...path, prs: [{ url: merged, spans: [{ state: "PrOpen", startedAt: t(4), endedAt: t(12) }, { state: "PrMerged", startedAt: t(12), endedAt: null }] }] };
    const v = within(render(<WatchPathView path={later} now={Date.parse(t(20))} />).container);
    const [, merge] = bars(v, "PR #12");
    expect(merge).toHaveAttribute("title", `PrMerged · from ${formatDate(t(12))}`);
    expect(merge!.title).not.toMatch(/0s|to |now/);
    expect(merge).toHaveTextContent(/^PrMerged$/);
    // Its floor of width sits against the right edge of the lane, not past it.
    expect(merge!.style.right).toBe("0px");
    expect(merge!.style.left).toBe("");
    expect(merge!.style.width).toBe("0%");
    // A span with no end measures to the merge, not to the doneAt or now.
    expect(bars(v, "Issue WT-12")[2]).toHaveAttribute("title", `Done · 6h 0m · ${formatDate(t(6))} to ${formatDate(t(12))}`);
  });

  it("lists the text of each bar of a lane under its bars, in a details that is collapsed at first", () => {
    const v = within(render(<WatchPathView path={path} now={Date.parse(t(20))} />).container);
    const summary = v.getByText("States of Issue WT-12");
    expect(summary.tagName).toBe("SUMMARY");
    // A summary takes focus, so a key opens the list.
    summary.focus();
    expect(summary).toHaveFocus();
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    const items = within(details).getAllByRole("listitem");
    expect(items[0]).not.toBeVisible();
    // One tab stop for each lane, not one for each span.
    expect(v.getAllByText(/^States of /).map((s) => s.textContent)).toEqual([
      "States of Issue WT-12",
      "States of PR #11",
      "States of PR #12",
      "States of dev run",
      "States of scoping run",
    ]);
  });

  it("gives each item of the list the text of the title of its bar, in the order of the bars", () => {
    // An open watch: a span with no end goes to now.
    const open = {
      ...path,
      to: null,
      issue: { key: "WT-12", spans: [{ state: "Todo", startedAt: t(0), endedAt: t(1) }, { state: "In Progress", startedAt: t(1), endedAt: null }] },
    };
    const v = within(render(<WatchPathView path={open} now={Date.parse(t(20))} />).container);
    const summary = v.getByText("States of Issue WT-12");
    summary.click();
    const details = summary.closest("details")!;
    expect(details).toHaveAttribute("open");
    const items = within(details).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([
      `Todo · 1h 0m · ${formatDate(t(0))} to ${formatDate(t(1))}`,
      `In Progress · 19h 0m · ${formatDate(t(1))} to now`,
    ]);
    items.forEach((item) => expect(item).toBeVisible());
    expect(items.map((i) => i.textContent)).toEqual(bars(v, "Issue WT-12").map((b) => b.title));
    cleanup();
    // A closed watch: a span with no end goes to the end of the scale, and a span that starts there has no time.
    const later = { ...path, prs: [{ url: merged, spans: [{ state: "PrOpen", startedAt: t(4), endedAt: t(12) }, { state: "PrMerged", startedAt: t(12), endedAt: null }] }] };
    const w = within(render(<WatchPathView path={later} now={Date.parse(t(20))} />).container);
    w.getByText("States of Issue WT-12").click();
    w.getByText("States of PR #12").click();
    const issue = within(w.getByText("States of Issue WT-12").closest("details")!).getAllByRole("listitem");
    expect(issue[2]).toHaveTextContent(`Done · 6h 0m · ${formatDate(t(6))} to ${formatDate(t(12))}`);
    expect(issue[2]).toBeVisible();
    const pr = within(w.getByText("States of PR #12").closest("details")!).getAllByRole("listitem");
    expect(pr.map((i) => i.textContent)).toEqual([`PrOpen · 8h 0m · ${formatDate(t(4))} to ${formatDate(t(12))}`, `PrMerged · from ${formatDate(t(12))}`]);
    expect(pr.map((i) => i.textContent)).toEqual(bars(w, "PR #12").map((b) => b.title));
  });

  it("numbers the lanes of two runs of the same kind", () => {
    const twice = { ...path, runs: [path.runs[0]!, { ...path.runs[0]!, id: "r3", spans: [{ state: "Running", startedAt: t(9), endedAt: null }] }] };
    const v = within(render(<WatchPathView path={twice} now={Date.parse(t(20))} />).container);
    expect(bars(v, "dev run 1")).toHaveLength(9);
    expect(bars(v, "dev run 2").map((b) => b.textContent)).toEqual(["Running 1h 0m"]);
  });

  it("names the repo of two PRs with the same number in different repos", () => {
    const spans = [{ state: "PrOpen", startedAt: t(1), endedAt: null }];
    const prs = [
      { url: merged, spans },
      { url: "https://github.com/buzdyk/other/pull/12", spans },
    ];
    expect(pathLanes({ ...path, issue: null, prs, runs: [] }).map((l) => l.label)).toEqual(["buzdyk/watchtower PR #12", "buzdyk/other PR #12"]);
  });

  it("marks a run from before the turn log as partial", () => {
    const v = within(render(<WatchPathView path={path} now={Date.parse(t(20))} />).container);
    const lanes = v.getAllByRole("list").filter((l) => l.hasAttribute("aria-label"));
    expect(lanes.map((l) => l.getAttribute("aria-label"))).toEqual(["Issue WT-12", "PR #11", "PR #12", "dev run", "scoping run"]);
    const mark = v.getByTitle(/before the turn log/);
    expect(mark).toHaveTextContent("partial");
    expect(within(mark.closest("li")!).getByRole("list", { name: "scoping run" })).toBeInTheDocument();
  });

  it("says that the watch has no issue, PR or run yet", () => {
    const v = within(render(<WatchPathView path={{ from, to: null, issue: null, prs: [], runs: [] }} now={Date.parse(t(1))} />).container);
    expect(v.getByText("The watch has no issue, PR or run yet.")).toBeInTheDocument();
    expect(v.queryByRole("list")).toBeNull();
  });

  it("says that the states of an issue are not synced yet, and that an issue has no states", () => {
    const v = within(render(<WatchPathView path={{ ...path, issue: { key: "WT-12", spans: null } }} now={Date.parse(t(20))} />).container);
    expect(v.getByText("States not synced yet")).toBeInTheDocument();
    expect(v.queryByText("States of Issue WT-12")).toBeNull();
    cleanup();
    const w = within(render(<WatchPathView path={{ ...path, issue: { key: "WT-12", spans: [] } }} now={Date.parse(t(20))} />).container);
    expect(w.getByText("No states")).toBeInTheDocument();
    expect(w.queryByText("States of Issue WT-12")).toBeNull();
  });

  it("opens the Path tab of the watch page from #path, and loads again on a change of the turns of a run", async () => {
    const client = fakeClient({ getWatch: async () => withRuns(), path: async () => path });
    const v = view(client, "/wt/watches/w1#path");
    const tab = await v.findByRole("tab", { name: "Path" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    const panel = v.getByRole("tabpanel", { name: "Path" });
    expect(await within(panel).findByRole("list", { name: "PR #12" })).toBeInTheDocument();
    expect(client.watches.path).toHaveBeenCalledWith("w1");
    const calls = client.watches.path.mock.calls.length;
    await act(async () => changes.change("run_turns"));
    await waitFor(() => expect(client.watches.path.mock.calls.length).toBeGreaterThan(calls));
  });
});
