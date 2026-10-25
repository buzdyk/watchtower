import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { question, sighting } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";
import { REFRESH_MS } from "../usePolling.ts";

afterEach(() => {
  vi.useRealTimers();
});

const down = async (): Promise<never> => {
  throw new Error("down");
};

describe("dashboard", () => {
  it("shows a title and one line for each inbox page, with its count and a link", async () => {
    renderApp(
      fakeClient({
        sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
        open: async () => [question()],
      }),
    );
    const page = screen.getByRole("region", { name: "Dashboard" });
    expect(within(page).getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    const lines = within(page).getAllByRole("listitem");
    expect(lines).toHaveLength(3);
    expect(await within(lines[0]!).findByText("2 open")).toBeInTheDocument();
    expect(await within(lines[1]!).findByText("1 open")).toBeInTheDocument();
    expect(lines.map((l) => within(l).getByRole("link").getAttribute("href"))).toEqual([
      "/inbox/routing",
      "/inbox/questions",
      "/inbox/events",
    ]);
    expect(lines.map((l) => within(l).getByRole("link").textContent)).toEqual(["Routing", "Questions", "Events"]);
  });

  it("shows a zero count when nothing is open", async () => {
    renderApp(fakeClient());
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByText("0 open")).toBeInTheDocument();
    expect(within(lines[1]!).getByText("0 open")).toBeInTheDocument();
  });

  it("shows could not load, and no count, when a list fails to load", async () => {
    renderApp(fakeClient({ sightings: down, open: down }));
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByRole("status")).toHaveTextContent("Could not load.");
    expect(await within(lines[1]!).findByRole("status")).toHaveTextContent("Could not load.");
    expect(lines[0]).not.toHaveTextContent("open");
    expect(lines[1]).not.toHaveTextContent("open");
  });

  it("marks the last count as old when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = async () => [sighting()];
    renderApp(fakeClient({ sightings: () => sightings() }));
    const line = screen.getAllByRole("listitem").filter((l) => l.closest("main"))[0]!;
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    expect(within(line).queryByRole("status")).not.toBeInTheDocument();

    sightings = down;
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(line).toHaveTextContent("1 open");
    expect(within(line).getByRole("status")).toHaveTextContent("Could not refresh. Showing the last data.");
  });
});
