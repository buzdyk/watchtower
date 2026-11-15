import { fireEvent, within } from "@testing-library/react";
import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { fakeClient, setupUser, view, type View } from "../test/render.tsx";
import { METRICS_JEV, METRICS_PRS } from "../test/metricsFixture.ts";
import { ESTIMATE_TITLE } from "./MetricsPage.tsx";

const page = (v: View) => v.getByRole("region", { name: "Metrics" });
const group = (v: View, name: RegExp) => within(page(v)).getByRole("region", { name });
const table = (scope: HTMLElement, caption: string | RegExp) => within(scope).getByRole("table", { name: caption });
const rows = (t: HTMLElement) =>
  within(t)
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell").map((c) => c.textContent));
const RANGE = "/metrics?from=2026-11-01&to=2026-11-15";

describe("Metrics page", () => {
  it("loads the merged PRs of the team for the range of the URL, and links from the nav", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "2026-11-01T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" });
    expect(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Metrics" })).toHaveAttribute("href", "/metrics");
    expect(v.getByLabelText("Merged from")).toHaveValue("2026-11-01");
    expect(v.getByLabelText("to")).toHaveValue("2026-11-15");
  });

  it("Time: shows the groups with their PR counts, the p50 and the p90 by day, and the estimate mark of a resumed run", async () => {
    const v = view(fakeClient({ metricsPrs: () => Promise.resolve(METRICS_PRS) }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "wt v2 · 0 PRs",
      "wt v1 · 2 PRs",
      "mixed: runs of two or more versions · 1 PR",
      "none: no bundle version · 1 PR",
    ]);
    const v1 = group(v, /^wt v1/);
    expect(rows(table(v1, /By day/))).toEqual([["2026-11-14", "2", "2h 0m / 3h 0m", "1m 0s / 6m 0s", "≈5m 0s / 40m 0s", "1h 14m / 2h 54m"]]);
    expect(rows(table(v1, /Runs by kind/))).toEqual([
      ["scoping", "3", "2m 0s / 5m 0s", "8m 0s / 10m 0s"],
      ["dev", "1", "1m 0s / 1m 0s", "≈30m 0s / 30m 0s"],
    ]);
    const prRows = rows(table(v1, "PRs"));
    expect(prRows).toEqual([
      ["WT-4 #4", "3h 0m", "1m 0s", "5m 0s", "2h 54m", "scoping 5m 0s"],
      ["WT-1 #1", "2h 0m", "6m 0s", "≈40m 0s", "1h 14m", "scoping 10m 0s, dev ≈30m 0s"],
    ]);
    expect(within(table(v1, "PRs")).getAllByTitle(ESTIMATE_TITLE)).toHaveLength(2);
    // The mixed PR has no run in its group: its runs are in wt v1, wt v2 and none.
    const mixed = group(v, /^mixed/);
    expect(within(mixed).queryByRole("table", { name: /Runs by kind/ })).not.toBeInTheDocument();
    expect(rows(table(mixed, "PRs"))).toEqual([["WT-2 #2", "1h 0m", "5m 0s", "28m 0s", "27m 0s", "scoping 8m 0s, dev 20m 0s, review –"]]);
    // The review that failed in the queue has no slot wait and no span.
    expect(rows(table(group(v, /^none/), /Runs by kind/))).toEqual([
      ["dev", "1", "10m 0s / 10m 0s", "40m 0s / 40m 0s"],
      ["review", "1", "– / –", "– / –"],
    ]);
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

  it("loads again for a new range", async () => {
    const prs = vi.fn(() => Promise.resolve(METRICS_PRS));
    const v = view(fakeClient({ metricsPrs: prs }), RANGE);
    await within(page(v)).findByRole("region", { name: /^wt v1/ });
    // A date input takes no typed keys in jsdom.
    fireEvent.change(v.getByLabelText("Merged from"), { target: { value: "2026-11-10" } });
    await vi.waitFor(() =>
      expect(prs).toHaveBeenLastCalledWith({ team: "WT", from: "2026-11-10T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" }),
    );
  });

  it("shows the error of the api, and a line for no merged PR", async () => {
    const failed = view(
      fakeClient({ metricsPrs: () => Promise.reject(new ApiRequestError(400, { error: "validation failed" })) }),
      RANGE,
    );
    expect(await within(page(failed)).findByRole("alert")).toHaveTextContent("Could not load the metrics: validation failed");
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
    expect(v.getByLabelText("From")).toHaveValue("2026-11-01");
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
    expect(v.getByLabelText("From")).toHaveValue("2026-11-01");
    expect(v.queryByLabelText("Decided from")).toBeNull();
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
});
