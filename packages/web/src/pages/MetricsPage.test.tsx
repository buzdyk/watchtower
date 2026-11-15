import { fireEvent, within } from "@testing-library/react";
import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { fakeClient, setupUser, view, type View } from "../test/render.tsx";
import { METRICS_PRS } from "../test/metricsFixture.ts";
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
    expect(v.getByRole("tab", { name: "Time" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowLeft}");
    expect(v.getByRole("tab", { name: "Rework" })).toHaveAttribute("aria-selected", "true");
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
});
