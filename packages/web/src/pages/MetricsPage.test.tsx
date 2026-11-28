import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { ApiRequestError, type MetricsPr } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runnerState } from "../test/fixtures.ts";
import { App } from "../App.tsx";
import { ChangesProvider } from "../changes.tsx";
import { ClientProvider, type WebClient } from "../client.tsx";
import { changes, fakeClient, InTeam, setupUser, view, type View } from "../test/render.tsx";
import { METRICS_JEV, METRICS_PRS, MODEL_PRS, metricsRun, TURN_PRS } from "../test/metricsFixture.ts";
import { usage } from "../test/fixtures.ts";
import { mockOverflow } from "../test/a11y.ts";
import { BETWEEN_ESTIMATE_TITLE, ESTIMATE_TITLE, OTHER_CLAMPED_TITLE, OTHER_MODEL_TITLE, PARTIAL_TITLE } from "./MetricsPage.tsx";

const page = (v: View) => v.getByRole("region", { name: "Metrics" });
const group = (v: View, name: RegExp) => within(page(v)).getByRole("region", { name });
const table = (scope: HTMLElement, caption: string | RegExp) => within(scope).getByRole("table", { name: caption });
const rows = (t: HTMLElement) =>
  within(t)
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell").map((c) => c.textContent));
const RANGE = "/metrics?from=2026-11-01&to=2026-11-15";

// The page at path, and the path and the search of the URL after each change.
function viewAt(client: WebClient, path: string) {
  const at = { current: "" };
  const Probe = () => {
    const location = useLocation();
    at.current = location.pathname + location.search;
    return null;
  };
  const v = within(
    render(
      <ClientProvider client={client}>
        <ChangesProvider source={changes}>
          <MemoryRouter initialEntries={[path]}>
            <InTeam>
              <App />
              <Probe />
            </InTeam>
          </MemoryRouter>
        </ChangesProvider>
      </ClientProvider>,
    ).container,
  );
  return { v, at };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Metrics page", () => {
  it("loads the merged PRs of the team for the range of the URL, and links from the nav", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "2026-11-01T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
    expect(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Metrics" })).toHaveAttribute("href", "/wt/metrics");
    expect(v.getByLabelText("Merged from (UTC)")).toHaveValue("2026-11-01");
    expect(v.getByLabelText("to (UTC)")).toHaveValue("2026-11-15");
  });

  // A merged PR has no team: the path with no team loads the watch and goes on to its team, not to the prefix of the key.
  it("links a PR to the watch page with no team", async () => {
    const dev = { ...METRICS_PRS[1]!, issue: "DEV-2" };
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([dev]) }), RANGE);
    expect(await within(page(v)).findByRole("link", { name: "DEV-2" })).toHaveAttribute("href", "/watches/w2");
  });

  it("Time: shows the groups with their PR counts, the p50 and the p90 by day, and the estimate mark of a resumed run", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(table(group(v, /^wt v1/), /By day/)).toHaveAccessibleName("By day of the merge (UTC, p50 / p90)");
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "wt v2 · 0 PRs",
      "wt v1 · 2 PRs",
      "mixed: runs of two or more versions · 1 PR",
      "none: no bundle version, or no run that reads the run models · 1 PR",
    ]);
    const v1 = group(v, /^wt v1/);
    expect(rows(table(v1, /By day/))).toEqual([["2026-11-14", "2", "2h 0m / 3h 0m", "1m 0s / 6m 0s", "≈estimate 5m 0s / 40m 0s", "–", "1h 14m / 2h 54m"]]);
    expect(rows(table(v1, /Runs by kind/))).toEqual([
      ["scoping", "3", "2m 0s / 5m 0s", "8m 0s / 10m 0s"],
      ["dev", "1", "1m 0s / 1m 0s", "≈estimate 30m 0s / 30m 0s"],
    ]);
    const prRows = rows(table(v1, "PRs"));
    expect(prRows).toEqual([
      ["WT-4 #4", "3h 0m", "1m 0s", "5m 0s", "–", "2h 54m", "scoping 5m 0s"],
      ["WT-1 #1", "2h 0m", "6m 0s", "≈estimate 40m 0s", "–", "1h 14m", "scoping 10m 0s, dev ≈estimate 30m 0s"],
    ]);
    expect(within(table(v1, "PRs")).getAllByTitle(ESTIMATE_TITLE)).toHaveLength(2);
    const wt1 = within(table(v1, "PRs")).getByRole("row", { name: /^WT-1/ });
    // The accessible name has the hidden text and not the glyph. The name of each part is trimmed.
    expect(within(wt1).getByRole("cell", { name: /^estimate\s?40m 0s$/ })).toBeInTheDocument();
    for (const mark of within(wt1).getAllByTitle(ESTIMATE_TITLE)) expect(mark).toHaveAttribute("aria-hidden", "true");
    // The mixed PR has no run in its group: its runs are in wt v1, wt v2 and none.
    const mixed = group(v, /^mixed/);
    expect(within(mixed).queryByRole("table", { name: /Runs by kind/ })).not.toBeInTheDocument();
    expect(rows(table(mixed, "PRs"))).toEqual([["WT-2 #2", "1h 0m", "5m 0s", "28m 0s", "–", "27m 0s", "scoping 8m 0s, dev 20m 0s, review –"]]);
    // The review that failed in the queue has no slot wait and no span.
    expect(rows(table(group(v, /^none/), /Runs by kind/))).toEqual([
      ["dev", "1", "10m 0s / 10m 0s", "40m 0s / 40m 0s"],
      ["review", "1", "– / –", "– / –"],
    ]);
  });

  it("Time: splits a run with turns into the slot waits, the work and the waits between turns by reason, and keeps the estimate of a run with no turns", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(TURN_PRS) }), RANGE);
    const v3 = await within(page(v)).findByRole("region", { name: /^wt v3/ });
    expect(rows(table(v3, /By day/))).toEqual([
      ["2026-11-12", "1", "4h 0m / 4h 0m", "6m 0s / 6m 0s", "≈estimate 1h 10m / 1h 10m", "≈estimate 2h 0m / 2h 0m", "44m 0s / 44m 0s"],
    ]);
    // The dev run has turns: its slot wait and its work are exact, with no estimate mark. The review run has none.
    expect(rows(table(v3, /Runs by kind/))).toEqual([
      ["dev", "1", "5m 0s / 5m 0s", "50m 0s / 50m 0s"],
      ["review", "1", "1m 0s / 1m 0s", "≈estimate 20m 0s / 20m 0s"],
    ]);
    expect(rows(table(v3, /Waits between turns by reason/))).toEqual([
      ["answer", "1", "1h 0m / 1h 0m"],
      ["usage limit", "1", "1h 0m / 1h 0m"],
    ]);
    expect(rows(table(v3, "PRs"))).toEqual([
      ["WT-5 #5", "4h 0m", "6m 0s", "≈estimate 1h 10m", "≈estimate 2h 0m", "44m 0s", "dev 50m 0s, review ≈estimate 20m 0s"],
    ]);
    expect(within(table(v3, "PRs")).getAllByTitle(ESTIMATE_TITLE)).toHaveLength(2);
    // The waits between turns of the PR and of its day do not include those of the review run, from before the turn log.
    const between = within(within(table(v3, "PRs")).getAllByRole("row")[1]!).getAllByRole("cell")[4]!;
    expect(within(between).getByTitle(BETWEEN_ESTIMATE_TITLE)).toHaveAttribute("aria-hidden", "true");
    const dayBetween = within(within(table(v3, /By day/)).getAllByRole("row")[1]!).getAllByRole("cell")[5]!;
    expect(within(dayBetween).getByTitle(BETWEEN_ESTIMATE_TITLE)).toBeInTheDocument();
  });

  it("Time: shows no table of the waits between turns when no run has turns", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(within(page(v)).queryByRole("table", { name: /Waits between turns/ })).not.toBeInTheDocument();
  });

  it("Cost: shows the tokens and the dollars by kind and by PR, with the failed runs", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.click(v.getByRole("tab", { name: "Cost" }));
    expect(v.getByRole("tab", { name: "Cost" })).toHaveAttribute("aria-selected", "true");
    const v1 = group(v, /^wt v1/);
    expect(table(v1, /Runs by kind/)).toHaveAccessibleName("Runs by kind: $2.75 in total");
    expect(rows(table(v1, /Runs by kind/))).toEqual([
      ["scoping", "3", "0", "9K", "$1.25"],
      ["dev", "1", "0", "3K", "$1.50"],
    ]);
    expect(rows(table(group(v, /^mixed/), "PRs"))).toEqual([["WT-2 #2", "3", "1", "9K", "$2.60", "scoping $0.50, dev $2.00, review $0.10"]]);
    expect(rows(table(group(v, /^none/), /Runs by kind/))).toEqual([
      ["dev", "1", "0", "0", "$0.00"],
      ["review", "1", "1", "3K", "$0.10"],
    ]);
  });

  it("Rework: shows the p50, the p90 and the total of each count of the group, and the counts of each PR", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.click(v.getByRole("tab", { name: "Rework" }));
    expect(v.getByRole("tab", { name: "Rework" })).toHaveAttribute("aria-selected", "true");
    const v1 = group(v, /^wt v1/);
    expect(rows(table(v1, "Rework of the PRs"))).toEqual([
      ["Review rounds", "1", "2", "3"],
      ["Blocking findings", "0", "3", "3"],
      ["Re-grill blockers", "1", "1", "1"],
      ["Proof defects", "2", "2", "2"],
      ["Handoff runs", "1", "2", "3"],
      ["Handoff runs with an outcome", "0", "1", "1"],
      ["Hand-backs", "0", "1", "1"],
      ["Answer runs", "0", "1", "1"],
      ["Merge runs", "1", "1", "2"],
      ["Extractions", "1", "4", "5"],
      ["Extractions filed", "1", "2", "3"],
      ["Extractions dropped", "0", "1", "1"],
      ["Extractions fixed", "0", "1", "1"],
      ["Questions", "1", "3", "4"],
      ["Not taken by the user", "0", "1", "1"],
      ["Not taken by the overseer", "0", "1", "1"],
    ]);
    // The PRs table has short headers. Its caption gives the order of the breakdowns.
    const prs = table(v1, "PRs. Extractions: filed / dropped / fixed. Not taken: user / overseer.");
    expect(within(prs).getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "PR",
      "Rounds",
      "Blocking",
      "Re-grill",
      "Proof",
      "Handoff",
      "Outcomes",
      "Hand-backs",
      "Answer",
      "Merge",
      "Extractions",
      "Questions",
      "Not taken",
    ]);
    expect(rows(prs)).toEqual([
      ["WT-4 #4", "2", "3", "1", "2", "2", "1", "1", "1", "1", "4 (2 / 1 / 1)", "3", "1 / 1"],
      // A PR with no handoff outcome shows "–" for its re-grill blockers and proof defects.
      ["WT-1 #1", "1", "0", "–", "–", "1", "0", "0", "0", "1", "1 (1 / 0 / 0)", "1", "0 / 0"],
    ]);
    // wt v2 has a run and no PR, so no rework.
    expect(within(group(v, /^wt v2/)).queryByRole("table")).not.toBeInTheDocument();
    expect(within(group(v, /^wt v2/)).getByText("No PR has the totals in this group.")).toBeVisible();
    const none = rows(table(group(v, /^none/), "Rework of the PRs"));
    expect(none[0]).toEqual(["Review rounds", "0", "0", "0"]);
    expect(none[2]).toEqual(["Re-grill blockers", "–", "–", "–"]);
    expect(none[3]).toEqual(["Proof defects", "–", "–", "–"]);
  });

  it("moves between the tabs with the arrow keys", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.click(v.getByRole("tab", { name: "Cost" }));
    await user.keyboard("{ArrowRight}");
    expect(v.getByRole("tab", { name: "Rework" })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: "Rework" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(v.getByRole("tab", { name: "Jev" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowLeft}");
    expect(v.getByRole("tab", { name: "Rework" })).toHaveAttribute("aria-selected", "true");
  });

  it("loads again for a new range", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    // A date input takes no typed keys in jsdom.
    fireEvent.change(v.getByLabelText("Merged from (UTC)"), { target: { value: "2026-11-10" } });
    await vi.waitFor(() =>
      expect(prs).toHaveBeenLastCalledWith({ team: "WT", from: "2026-11-10T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" }),
    );
  });

  it("shows the error of the api", async () => {
    const failed = view(
      fakeClient({ metricsPrs: () => Promise.reject(new ApiRequestError(400, { error: "validation failed" })) }),
      RANGE,
    );
    expect(await within(page(failed)).findByRole("alert")).toHaveTextContent("Could not load the metrics: validation failed");
  });

  it("shows that the from day is after the to day, and does not load the metrics", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), "/metrics?from=2025-03-05&to=2025-03-01");
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("The from day is after the to day.");
    await act(async () => {});
    expect(prs).not.toHaveBeenCalled();
  });

  it("shows a line when no PR merged in the range", async () => {
    const v = view(fakeClient({}), RANGE);
    expect(await within(page(v)).findByText("No PR merged in this range.")).toBeVisible();
  });

  it("Jev: shows the extraction hints and the handoff shapes against the final decision, by model and week", async ({ signal }) => {
    const user = setupUser(signal);
    const jev = vi.fn(() => Promise.resolve(METRICS_JEV));
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS), metricsJev: jev }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.click(v.getByRole("tab", { name: "Jev" }));
    expect(v.getByRole("tab", { name: "Jev" })).toHaveAttribute("aria-selected", "true");
    const hints = await within(page(v)).findByRole("table", { name: "Extraction hint: 5 of 6 match" });
    expect(jev).toHaveBeenCalledWith({ team: "WT", from: "2026-11-01T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
    expect(v.getByLabelText("From (UTC)")).toHaveValue("2026-11-01");
    expect(rows(hints)).toEqual([
      ["2026-11-09", "jev-latest@1.14.0", "drop", "drop", "match", "3"],
      ["2026-11-09", "jev-latest@1.14.0", "file", "dev", "miss", "1"],
      ["2026-11-02", "jev-latest@1.13.0", "fix", "fix", "match", "2"],
    ]);
    expect(rows(table(page(v), "Handoff shape: 1 of 8 too light"))).toEqual([
      ["2026-11-09", "jev-latest@1.14.0", "light", "output", "clean", "match", "4"],
      ["2026-11-09", "jev-latest@1.14.0", "light", "output", "found", "miss: too light", "1"],
      ["2026-11-02", "jev-latest@1.13.0", "full", "shots", "clean", "more care than needed", "2"],
      ["2026-11-02", "jev-latest@1.13.0", "full", "shots", "found", "match", "1"],
    ]);
  });

  it("Jev: the note tells that only the decisions of the user count", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve(METRICS_JEV) }), `${RANGE}&tab=jev`);
    expect(await within(page(v)).findByText(/Only the decisions of the user count\./)).toBeVisible();
  });

  it("Jev: the note tells that only the reviews that Jev picked count", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve(METRICS_JEV) }), `${RANGE}&tab=jev`);
    expect(await within(page(v)).findByText(/Only the reviews that Jev picked count, not the reviews that a rule forced\./)).toBeVisible();
  });

  it("Jev: the date field reads From: the handoff table filters on the time of the run, not of a decision", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve(METRICS_JEV) }), `${RANGE}&tab=jev`);
    await within(page(v)).findByRole("table", { name: /^Extraction hint/ });
    expect(v.getByLabelText("From (UTC)")).toHaveValue("2026-11-01");
    expect(v.queryByLabelText("Decided from")).toBeNull();
  });

  it("Jev: has no Group by field, and Time shows it again", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({ metricsJev: () => Promise.resolve(METRICS_JEV), metricsPrs: () => Promise.resolve(METRICS_PRS) }),
      `${RANGE}&tab=jev&group=model`,
    );
    await within(page(v)).findByRole("table", { name: /^Extraction hint/ });
    expect(v.queryByLabelText("Group by")).toBeNull();
    await user.click(v.getByRole("tab", { name: "Time" }));
    expect(v.getByLabelText("Group by")).toHaveValue("model");
  });

  it("Jev: the note tells that the weeks start on Monday in UTC, and that the first and the last week are part weeks", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve(METRICS_JEV) }), `${RANGE}&tab=jev`);
    expect(
      await within(page(v)).findByText(/The weeks start on Monday, in UTC\. The first and the last week count only the days in the range\./),
    ).toBeVisible();
  });

  it("the arrow keys wrap: ArrowLeft on Time selects Jev, ArrowRight on Jev selects Time, and the focus follows", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS), metricsJev: () => Promise.resolve(METRICS_JEV) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    const [time, jev] = [v.getByRole("tab", { name: "Time" }), v.getByRole("tab", { name: "Jev" })];
    time.focus();
    await user.keyboard("{ArrowLeft}");
    expect(jev).toHaveAttribute("aria-selected", "true");
    expect(jev).toHaveFocus();
    await within(page(v)).findByRole("table", { name: /^Extraction hint/ });
    await user.keyboard("{ArrowRight}");
    expect(time).toHaveAttribute("aria-selected", "true");
    expect(time).toHaveFocus();
  });

  it("Jev: shows the line of the empty extraction table next to the handoff table", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve({ extraction: [], handoff: METRICS_JEV.handoff }) }), `${RANGE}&tab=jev`);
    expect(await within(page(v)).findByText("No extraction hint with a final decision in this range.")).toBeVisible();
    expect(table(page(v), /^Handoff shape/)).toBeVisible();
    expect(within(page(v)).queryByRole("table", { name: /^Extraction hint/ })).toBeNull();
  });

  it("Jev: shows the line of the empty handoff table next to the extraction table", async () => {
    const v = view(fakeClient({ metricsJev: () => Promise.resolve({ extraction: METRICS_JEV.extraction, handoff: [] }) }), `${RANGE}&tab=jev`);
    expect(await within(page(v)).findByText("No handoff run with a review that Jev picked and an outcome in this range.")).toBeVisible();
    expect(table(page(v), /^Extraction hint/)).toBeVisible();
    expect(within(page(v)).queryByRole("table", { name: /^Handoff shape/ })).toBeNull();
  });

  it("Jev: shows a line when Jev has no answer with a final decision in the range", async () => {
    const v = view(fakeClient({}), `${RANGE}&tab=jev`);
    expect(await within(page(v)).findByText("No Jev answer with a final decision in this range.")).toBeVisible();
  });

  it("loads the metrics of the team of the context only, with no team picker", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs, runners: async () => [runnerState("NS"), runnerState("WT")] }), `/ns${RANGE}`);
    // The page of NS waits for the load of the teams.
    await within(await v.findByRole("region", { name: "Metrics" })).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "NS", from: "2026-11-01T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
    expect(prs).not.toHaveBeenCalledWith(expect.objectContaining({ team: "WT" }));
    expect(within(page(v)).queryByLabelText("Team")).not.toBeInTheDocument();
  });

  it("marks the time and the cost of a PR with a run that is not over as at least the value", async ({ signal }) => {
    const user = setupUser(signal);
    const pr = METRICS_PRS[3]!;
    // The running run waited 10 min for an answer after its first turn of 3 min, and its second turn runs.
    const running = metricsRun("r32", "2026-11-13T07:00:00.000Z", 2, 0, {
      status: "running",
      endedAt: null,
      spanMs: null,
      usage: usage({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.3, queries: 1 }),
      turns: [
        { n: 1, queuedAt: "2026-11-13T07:00:00.000Z", startedAt: "2026-11-13T07:02:00.000Z", endedAt: "2026-11-13T07:05:00.000Z", endStatus: "waiting", wakeupReason: null },
        { n: 2, queuedAt: "2026-11-13T07:15:00.000Z", startedAt: "2026-11-13T07:16:00.000Z", endedAt: null, endStatus: null, wakeupReason: "question-answered" },
      ],
    });
    // The queued runs wait for a slot.
    const queued = metricsRun("r33", "2026-11-13T07:30:00.000Z", null, 0, { status: "queued", endedAt: null, turns: [] });
    const review = { ...queued, id: "r34", kind: "review" as const };
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([{ ...pr, runs: [...pr.runs, running, queued, review] }]) }), RANGE);
    const none = await within(page(v)).findByRole("region", { name: /^none/ });
    // The span of the dev kind includes the ended turn of the running run, and its slot wait has no value of the queued
    // run. The review kind has no value, so it has no mark.
    expect(rows(table(none, /Runs by kind/))).toEqual([
      ["dev", "3", "≥at least 3m 0s / 10m 0s", "≥at least 3m 0s / 40m 0s"],
      ["review", "1", "– / –", "– / –"],
    ]);
    expect(within(table(none, /Runs by kind/)).getAllByTitle(PARTIAL_TITLE)).toHaveLength(2);
    const timeRow = within(table(none, "PRs")).getAllByRole("row")[1]!;
    const [, , , runs, between, other] = within(timeRow).getAllByRole("cell");
    expect(runs).toHaveTextContent("≥at least 43m 0s");
    expect(within(runs!).getByTitle(PARTIAL_TITLE)).toHaveAttribute("aria-hidden", "true");
    // The PR also has a run from before the turn log. That run did not resume and is over, so it has no wait between
    // turns, and the waits between turns are not an estimate.
    expect(between).toHaveTextContent(/^≥at least 10m 0s$/);
    expect(within(between!).getByTitle(PARTIAL_TITLE)).toBeInTheDocument();
    const dayBetween = within(within(table(none, /By day/)).getAllByRole("row")[1]!).getAllByRole("cell")[5]!;
    expect(dayBetween).toHaveTextContent(/^≥at least 10m 0s \/ 10m 0s$/);
    expect(other).toHaveTextContent(/^≈/);
    await user.click(v.getByRole("tab", { name: "Cost" }));
    const costRow = within(table(group(v, /^none/), "PRs")).getAllByRole("row")[1]!;
    const cost = within(costRow).getAllByRole("cell")[4]!;
    expect(cost).toHaveTextContent("≥at least $0.30");
    expect(within(cost).getByTitle(PARTIAL_TITLE)).toBeInTheDocument();
    const partialNote = `≥: ${PARTIAL_TITLE.toLowerCase()}.`;
    expect(page(v).querySelector(".metrics-note")).toHaveTextContent(partialNote);
    await user.click(v.getByRole("tab", { name: "Rework" }));
    expect(page(v).querySelector(".metrics-note")).not.toHaveTextContent(partialNote);
  });

  it("marks the slot wait, the span and the cost of a PR with a run in the queue as at least the value", async ({ signal }) => {
    const user = setupUser(signal);
    const pr = METRICS_PRS[3]!;
    const queued = metricsRun("r32", "2026-11-13T07:00:00.000Z", null, 0, {
      status: "queued",
      endedAt: null,
      usage: usage({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.3, queries: 1 }),
    });
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([{ ...pr, runs: [...pr.runs, queued] }]) }), RANGE);
    const none = await within(page(v)).findByRole("region", { name: /^none/ });
    const prCells = within(within(table(none, "PRs")).getAllByRole("row")[1]!).getAllByRole("cell");
    expect(prCells[2]).toHaveTextContent("≥at least 10m 0s");
    expect(within(prCells[2]!).getByTitle(PARTIAL_TITLE)).toHaveAttribute("aria-hidden", "true");
    expect(prCells[3]).toHaveTextContent("≥at least 40m 0s");
    const dayCells = within(within(table(none, /By day/)).getAllByRole("row")[1]!).getAllByRole("cell");
    expect(dayCells[3]).toHaveTextContent("≥at least 10m 0s / 10m 0s");
    expect(within(dayCells[3]!).getByTitle(PARTIAL_TITLE)).toBeInTheDocument();
    expect(dayCells[4]).toHaveTextContent("≥at least 40m 0s / 40m 0s");
    await user.click(v.getByRole("tab", { name: "Cost" }));
    const kinds = table(group(v, /^none/), /Runs by kind/);
    expect(kinds).toHaveAccessibleName("Runs by kind: at least $0.30 in total");
    expect(rows(kinds)).toEqual([["dev", "2", "0", "≥at least 1K", "≥at least $0.30"]]);
  });

  it("marks the slot wait of a PR with an open logged run as at least the value: its next turn adds a slot wait", async () => {
    const pr = METRICS_PRS[3]!;
    const waiting = metricsRun("r35", "2026-11-13T07:00:00.000Z", 2, 0, {
      status: "waiting",
      endedAt: null,
      spanMs: null,
      turns: [
        { n: 1, queuedAt: "2026-11-13T07:00:00.000Z", startedAt: "2026-11-13T07:02:00.000Z", endedAt: "2026-11-13T07:05:00.000Z", endStatus: "waiting", wakeupReason: null },
      ],
    });
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([{ ...pr, runs: [waiting] }]) }), RANGE);
    const none = await within(page(v)).findByRole("region", { name: /^none/ });
    const prSlot = within(within(table(none, "PRs")).getAllByRole("row")[1]!).getAllByRole("cell")[2]!;
    expect(prSlot).toHaveTextContent(/^≥at least 2m 0s$/);
    expect(within(prSlot).getByTitle(PARTIAL_TITLE)).toHaveAttribute("aria-hidden", "true");
    const daySlot = within(within(table(none, /By day/)).getAllByRole("row")[1]!).getAllByRole("cell")[3]!;
    expect(daySlot).toHaveTextContent(/^≥at least 2m 0s \/ 2m 0s$/);
    expect(rows(table(none, /Runs by kind/))[0]![2]).toBe("≥at least 2m 0s / 2m 0s");
  });

  it("marks the other time as an estimate when the runs are longer than the time to merge, and shows the zero time as 0s", async () => {
    const pr = METRICS_PRS[3]!;
    const late = metricsRun("r32", "2026-11-13T11:00:00.000Z", 1, 300);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([{ ...pr, runs: [...pr.runs, late] }]) }), RANGE);
    const none = await within(page(v)).findByRole("region", { name: /^none/ });
    const prOther = within(within(table(none, "PRs")).getAllByRole("row")[1]!).getAllByRole("cell")[5]!;
    expect(prOther).toHaveTextContent(/^≈estimate 0s$/);
    expect(within(prOther).getByTitle(OTHER_CLAMPED_TITLE)).toHaveAttribute("aria-hidden", "true");
    const dayOther = within(within(table(none, /By day/)).getAllByRole("row")[1]!).getAllByRole("cell")[6]!;
    expect(dayOther).toHaveTextContent(/^≈estimate 0s \/ 0s$/);
    expect(within(dayOther).getByTitle(OTHER_CLAMPED_TITLE)).toBeInTheDocument();
  });

  it("explains the estimate mark of the other time in the note when a PR shows it", async () => {
    const OTHER_NOTE =
      "≈ on Other: an estimate when a run is not over, or when the slot waits, the runs and the waits between turns of a PR are longer than its time to merge.";
    const plain = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(plain)).findByRole("region", { name: /^wt v1/ });
    expect(page(plain).querySelector(".metrics-note")).not.toHaveTextContent(OTHER_NOTE);
    const pr = METRICS_PRS[3]!;
    const late = metricsRun("r32", "2026-11-13T11:00:00.000Z", 1, 300);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve([{ ...pr, runs: [...pr.runs, late] }]) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^none/ });
    expect(page(v).querySelector(".metrics-note")).toHaveTextContent(OTHER_NOTE);
  });

  it("explains the estimate mark of the waits between turns in the note when a PR shows it", async () => {
    const BETWEEN_NOTE = `≈ on Between turns: ${BETWEEN_ESTIMATE_TITLE.replace(/^An estimate: /, "")}.`;
    const plain = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(plain)).findByRole("region", { name: /^wt v1/ });
    expect(page(plain).querySelector(".metrics-note")).not.toHaveTextContent(BETWEEN_NOTE);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(TURN_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v3/ });
    expect(page(v).querySelector(".metrics-note")).toHaveTextContent(BETWEEN_NOTE);
  });

  it("uses the default range for a day in the URL that is not a day of the calendar", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), "/metrics?to=2026-13-01");
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "2026-10-16T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
    expect(v.getByLabelText("to (UTC)")).toHaveValue("2026-11-15");
  });

  it("starts the default range on 0001-01-01 at the earliest, as the api does", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), "/metrics?to=0001-01-05");
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "0001-01-01T00:00:00.000Z", to: "0001-01-05T23:59:59.999Z" });
    expect(v.getByLabelText("Merged from (UTC)")).toHaveValue("0001-01-01");
  });

  it("loads the last 30 days up to today with no range in the URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), "/metrics");
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "2026-10-16T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
  });

  it("clips the hidden text of the marks in the scroll box of a table, so that the page does not scroll to the side", () => {
    // The hidden text of a mark has position: absolute. A scroll box with no position does not clip it, and the page
    // gets wider than a phone. Vitest gives an empty string for a CSS import, so the test reads the file.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /(^|\})\s*\.metrics-table\s*\{([^}]*)\}/m.exec(css)?.[2];
    expect(rule).toMatch(/overflow-x:\s*auto/);
    expect(rule).toMatch(/(^|[^-])position:\s*relative/);
  });

  it.for(["time", "cost", "rework", "jev"])(
    "%s: the caption of each table is outside its scroll box, names the table and the box, and the box is a tab stop while it scrolls",
    async (tab) => {
      const layout = mockOverflow({ scrollWidth: 600, clientWidth: 300 });
      try {
        const client = fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS), metricsJev: () => Promise.resolve(METRICS_JEV) });
        const v = view(client, `${RANGE}&tab=${tab}`);
        const tables = await within(page(v)).findAllByRole("table");
        for (const t of tables) {
          const box = t.parentElement!;
          expect(box).toHaveClass("metrics-table");
          const caption = document.getElementById(t.getAttribute("aria-labelledby")!)!;
          expect(caption).toHaveClass("metrics-caption");
          expect(box).not.toContainElement(caption);
          expect(t).toHaveAccessibleName(caption.textContent!);
          expect(box).toHaveAttribute("tabindex", "0");
          expect(box).toHaveAttribute("role", "group");
          expect(box).toHaveAccessibleName(caption.textContent!);
        }
        act(() => layout.resize({ scrollWidth: 300, clientWidth: 300 }));
        for (const t of tables) {
          expect(t.parentElement).not.toHaveAttribute("tabindex");
          expect(t.parentElement).not.toHaveAttribute("role");
        }
      } finally {
        layout.restore();
      }
    },
  );

  it("keeps the first column of each table in view after a scroll to the side, with an opaque background", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /(^|\})\s*\.metrics-table :is\(th, td\):first-child\s*\{([^}]*)\}/m.exec(css)?.[2];
    expect(rule).toMatch(/position:\s*sticky/);
    expect(rule).toMatch(/left:\s*0/);
    expect(rule).toMatch(/background:\s*var\(--gray-1\)/);
  });

  it("selects the Cost tab with ArrowRight on the Time tab, and puts the tab in the URL", async ({ signal }) => {
    const user = setupUser(signal);
    const { v, at } = viewAt(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.click(v.getByRole("tab", { name: "Time" }));
    await user.keyboard("{ArrowRight}");
    expect(v.getByRole("tab", { name: "Cost" })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: "Cost" })).toHaveFocus();
    expect(new URLSearchParams(at.current.split("?")[1]).get("tab")).toBe("cost");
  });
});

describe("Metrics page: group by", () => {
  const OPUS = /^wt v1 · settings v2 · scoping default default, dev claude-opus-5-5 high/;
  const heads = (t: HTMLElement) => within(t).getAllByRole("columnheader").map((h) => h.textContent);

  it("groups by bundle by default, as with no group selector", async () => {
    const { v, at } = viewAt(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(v.getByLabelText("Group by")).toHaveValue("bundle");
    expect(at.current).not.toMatch(/group=/);
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["wt v1 · 5 PRs"]);
    const v1 = group(v, /^wt v1/);
    expect(heads(table(v1, /Runs by kind/))).toEqual(["Kind", "Runs", "Slot wait", "Span"]);
    expect(heads(table(v1, "PRs"))).toEqual(["PR", "Time to merge", "Slot wait", "Runs", "Between turns", "Other", "By kind"]);
    expect(within(page(v)).queryByTitle(new RegExp(OTHER_MODEL_TITLE))).toBeNull();
  });

  it("Time with bundle + model: a group for each bundle version and settings version, mixed for a PR with two, and the key columns", async ({ signal }) => {
    const user = setupUser(signal);
    const { v, at } = viewAt(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.selectOptions(v.getByLabelText("Group by"), "model");
    expect(new URLSearchParams(at.current.split("?")[1]).get("group")).toBe("model");
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "wt v1 · settings v4 · dev claude-sonnet-5-5 default · 1 PR",
      "wt v1 · settings v2 · scoping default default, dev claude-opus-5-5 high · 2 PRs",
      "wt v1 · no settings version · scoping default default · 1 PR",
      "mixed: runs of two or more bundle versions or settings versions · 1 PR",
    ]);
    const opus = group(v, OPUS);
    const kinds = table(opus, /Runs by key/);
    expect(heads(kinds)).toEqual(["Bundle", "Settings", "Kind", "Model", "Effort", "Runs", "Slot wait", "Span"]);
    // Settings version 2 has no entry for scoping: default model and effort.
    expect(rows(kinds)).toEqual([
      ["wt v1", "settings v2", "scoping", "default", "default", "2", "1m 0s / 2m 0s", "5m 0s / 10m 0s"],
      ["wt v1", "settings v2", "dev", "claude-opus-5-5 + also used claude-haiku-5-5", "high", "3", "1m 0s / 2m 0s", "20m 0s / 30m 0s"],
    ]);
    expect(rows(table(opus, "PRs"))).toEqual([
      ["WT-7 #7", "scoping default default, dev claude-opus-5-5 high + also used claude-haiku-5-5", "2h 0m", "3m 0s", "50m 0s", "–", "1h 7m", "scoping 10m 0s, dev ×2 40m 0s"],
      ["WT-5 #5", "scoping default default, dev claude-opus-5-5 high", "1h 0m", "4m 0s", "35m 0s", "–", "21m 0s", "scoping 5m 0s, dev 30m 0s"],
    ]);
    // The runs of a mixed PR are in mixed, with each key.
    const mixed = group(v, /^mixed/);
    expect(rows(table(mixed, /Runs by key/)).map((r) => r.slice(0, 6))).toEqual([
      ["wt v1", "settings v2", "dev", "claude-opus-5-5", "high", "1"],
      ["wt v1", "settings v3", "dev", "claude-opus-5-5", "low", "1"],
    ]);
    expect(rows(table(mixed, "PRs"))[0]![1]).toBe("wt v1 · settings v2 · dev claude-opus-5-5 high, wt v1 · settings v3 · dev claude-opus-5-5 low");
  });

  it("shows the settings version of each key of a PR that is mixed on two settings versions with the same setting", async () => {
    const at = "2026-11-14T09:00:00.000Z";
    const dev = (id: string, number: number) =>
      metricsRun(id, at, 1, 10, {
        bundleVersion: { bundle: "wt", number: 1 },
        settingsVersion: { team: "WT", number },
        modelSetting: { model: "claude-opus-5-5", effort: "high" },
      });
    const prs: MetricsPr[] = [{ ...MODEL_PRS[1]!, runs: [dev("a", 2), dev("b", 5)] }];
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(prs) }), `${RANGE}&group=model`);
    const mixed = await within(page(v)).findByRole("region", { name: /^mixed/ });
    expect(rows(table(mixed, /Runs by key/)).map((r) => r.slice(0, 6))).toEqual([
      ["wt v1", "settings v2", "dev", "claude-opus-5-5", "high", "1"],
      ["wt v1", "settings v5", "dev", "claude-opus-5-5", "high", "1"],
    ]);
    expect(rows(table(mixed, "PRs"))[0]![1]).toBe("wt v1 · settings v2 · dev claude-opus-5-5 high, wt v1 · settings v5 · dev claude-opus-5-5 high");
  });

  it("marks a key whose runs used a model that is not the model of the setting, and explains the mark", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), `${RANGE}&group=model`);
    const opus = await within(page(v)).findByRole("region", { name: OPUS });
    const marks = within(opus).getAllByTitle(`${OTHER_MODEL_TITLE}: claude-haiku-5-5`);
    // The Runs by key table and the PR WT-7.
    expect(marks).toHaveLength(2);
    for (const mark of marks) expect(mark).toHaveAttribute("aria-hidden", "true");
    // The names show as text after the mark, not only in a title or in the hidden text.
    const kinds = table(opus, /Runs by key/);
    const names = within(kinds).getByText("claude-haiku-5-5");
    expect(names.closest(".visually-hidden, [aria-hidden='true'], [title]")).toBeNull();
    expect(names.closest("td")).toHaveTextContent("claude-opus-5-5 + also used claude-haiku-5-5");
    expect(OTHER_MODEL_TITLE).toBe("A run also used another model, in a subagent or in an internal call of the SDK");
    expect(within(page(v)).getByText(/\+: a run also used another model, in a subagent or in an internal call of the SDK\./)).toBeInTheDocument();
    // The sonnet run used only its model.
    expect(within(group(v, /claude-sonnet-5-5/)).queryByTitle(new RegExp(OTHER_MODEL_TITLE))).toBeNull();
  });

  const REWORK_PRS = "PRs. Extractions: filed / dropped / fixed. Not taken: user / overseer.";
  const REWORK_HEADS = ["Rounds", "Blocking", "Re-grill", "Proof", "Handoff", "Outcomes", "Hand-backs", "Answer", "Merge", "Extractions", "Questions", "Not taken"];

  it("Rework with bundle: no Models column, no mark and no note of the other models", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), `${RANGE}&tab=rework`);
    const v1 = await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["wt v1 · 5 PRs"]);
    expect(heads(table(v1, REWORK_PRS))).toEqual(["PR", ...REWORK_HEADS]);
    expect(within(page(v)).queryByText(/\+: a run also used another model/)).toBeNull();
    expect(within(page(v)).queryByTitle(new RegExp(OTHER_MODEL_TITLE))).toBeNull();
  });

  it("Rework with bundle + model: the group headings, and a Models column with the keys of each PR, default, mixed and the mark", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), `${RANGE}&tab=rework`);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    await user.selectOptions(v.getByLabelText("Group by"), "model");
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "wt v1 · settings v4 · dev claude-sonnet-5-5 default · 1 PR",
      "wt v1 · settings v2 · scoping default default, dev claude-opus-5-5 high · 2 PRs",
      "wt v1 · no settings version · scoping default default · 1 PR",
      "mixed: runs of two or more bundle versions or settings versions · 1 PR",
    ]);
    const opus = group(v, OPUS);
    expect(table(opus, "Rework of the PRs")).toBeVisible();
    const prs = table(opus, REWORK_PRS);
    expect(heads(prs)).toEqual(["PR", "Models", ...REWORK_HEADS]);
    expect(rows(prs).map((r) => r.slice(0, 2))).toEqual([
      ["WT-7 #7", "scoping default default, dev claude-opus-5-5 high + also used claude-haiku-5-5"],
      ["WT-5 #5", "scoping default default, dev claude-opus-5-5 high"],
    ]);
    // The mark is on the key of WT-7 only, and the note explains it.
    const mark = within(prs).getByTitle(`${OTHER_MODEL_TITLE}: claude-haiku-5-5`);
    expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(mark.closest("tr")).toHaveTextContent(/^WT-7/);
    expect(within(page(v)).getByText(/\+: a run also used another model, in a subagent or in an internal call of the SDK\./)).toBeInTheDocument();
    expect(within(group(v, /claude-sonnet-5-5/)).queryByTitle(new RegExp(OTHER_MODEL_TITLE))).toBeNull();
    // A run with no settings version: model and effort default.
    expect(rows(table(group(v, /no settings version/), REWORK_PRS))[0]![1]).toBe("scoping default default");
    // In mixed, each key has its bundle version and its settings version.
    expect(rows(table(group(v, /^mixed/), REWORK_PRS))[0]![1]).toBe(
      "wt v1 · settings v2 · dev claude-opus-5-5 high, wt v1 · settings v3 · dev claude-opus-5-5 low",
    );
  });

  it("Cost with bundle + model: the tokens and the dollars by key and by PR", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(MODEL_PRS) }), `${RANGE}&group=model`);
    await within(page(v)).findByRole("region", { name: OPUS });
    await user.click(v.getByRole("tab", { name: "Cost" }));
    const opus = group(v, OPUS);
    expect(table(opus, /Runs by key/)).toHaveAccessibleName("Runs by key: $6.75 in total");
    expect(rows(table(opus, /Runs by key/))).toEqual([
      ["wt v1", "settings v2", "scoping", "default", "default", "2", "0", "6K", "$0.75"],
      ["wt v1", "settings v2", "dev", "claude-opus-5-5 + also used claude-haiku-5-5", "high", "3", "0", "9K", "$6.00"],
    ]);
    expect(heads(table(opus, "PRs"))).toEqual(["PR", "Models", "Runs", "Failed", "Tokens", "Cost", "By kind"]);
    expect(rows(table(group(v, /claude-sonnet-5-5/), "PRs"))).toEqual([["WT-8 #8", "dev claude-sonnet-5-5 default", "1", "0", "3K", "$0.75", "dev $0.75"]]);
  });

  it("shows — for the model and the effort of a kind that is not a model kind, and leaves it out of the models of the PR", async () => {
    // The supervisor runs an ops run: it has no bundle version, no settings version and no setting.
    const ops = metricsRun("r82", "2026-11-12T10:30:00.000Z", 1, 5, { kind: "ops", usedModels: ["claude-opus-5-5"] });
    const prs: MetricsPr[] = [{ ...MODEL_PRS[3]!, runs: [...MODEL_PRS[3]!.runs, ops] }];
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(prs) }), `${RANGE}&group=model`);
    const kinds = await within(page(v)).findByRole("table", { name: /Runs by key/ });
    expect(rows(kinds).map((r) => r.slice(0, 5))).toEqual([
      ["wt v1", "settings v4", "dev", "claude-sonnet-5-5", "default"],
      ["none", "—", "ops", "—", "—"],
    ]);
    const models = rows(within(page(v)).getByRole("table", { name: "PRs" }))[0]![1]!;
    expect(models).toMatch(/dev claude-sonnet-5-5 default$/);
    expect(models).not.toMatch(/ops/);
  });
});
