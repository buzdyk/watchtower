import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MetricsPr } from "@watchtower/contract";
import { METRICS_PRS } from "../test/metricsFixture.ts";
import { fakeClient, renderApp } from "../test/render.tsx";
import { lastDays, MERGED_DAYS } from "./DashboardPage.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const NOW = new Date("2026-11-16T10:00:00.000Z");
// A merged PR of the fixture, merged at the time given.
const merged = (mergedAt: string, i: number): MetricsPr => ({ ...METRICS_PRS[0]!, watchId: `w${i}`, mergedAt });

describe("dashboard", () => {
  it("shows the title and the chart of the PRs merged per day, and nothing else", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const prs = vi.fn(async () => [
      merged("2026-11-16T01:00:00.000Z", 1),
      merged("2026-11-16T09:00:00.000Z", 2),
      merged("2026-11-14T12:00:00.000Z", 3),
    ]);
    renderApp(fakeClient({ metricsPrs: prs }));
    const page = screen.getByRole("region", { name: "Dashboard" });
    expect(within(page).getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    expect(within(page).getByRole("heading", { level: 2, name: "PRs merged per day" })).toBeInTheDocument();
    expect(await within(page).findByText("3 in the last 30 days")).toBeInTheDocument();
    expect(within(page).getByRole("img", { name: "PRs merged per day" })).toBeInTheDocument();
    // The query asks for the main team and the 30 UTC days that end today.
    expect(prs).toHaveBeenCalledWith({ team: "WT", from: "2026-10-18T00:00:00.000Z", to: "2026-11-16T23:59:59.999Z" });
    // A table gives each day and its count.
    const rows = within(within(page).getByRole("table", { name: "PRs merged per day" })).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(MERGED_DAYS);
    expect(rows.at(-1)).toHaveTextContent("2026-11-162");
    expect(rows.at(-3)).toHaveTextContent("2026-11-141");
    // No inbox lines, no Events link. The only list is the runner row of the team of the pages (WT-874).
    expect(within(page).queryByRole("link")).toBeNull();
    const list = within(page).getByRole("list");
    expect(list).toHaveAccessibleName("Runners");
    expect(within(list).getAllByRole("article")).toEqual([within(list).getByRole("article", { name: "WT" })]);
  });

  it("shows a zero total when no PR merged in the days", async () => {
    renderApp(fakeClient());
    expect(await screen.findByText("0 in the last 30 days")).toBeInTheDocument();
  });

  it("alerts when the merged PRs fail to load", async () => {
    renderApp(
      fakeClient({
        metricsPrs: async () => {
          throw new Error("down");
        },
      }),
    );
    expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent("Could not load the merged PRs.");
  });
});

describe("lastDays", () => {
  it("gives the n UTC days that end with the day of now, oldest first", () => {
    expect(lastDays(3, new Date("2026-03-01T23:30:00.000Z"))).toEqual(["2026-02-27", "2026-02-28", "2026-03-01"]);
  });
});
