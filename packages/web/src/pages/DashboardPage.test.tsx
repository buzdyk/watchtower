import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ask, extraction, question, sighting } from "../test/fixtures.ts";
import { watchAdditions, watchChanges } from "../test/a11y.ts";
import { fakeClient, renderApp, reload } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

// The lines of the runner rows are in components/RunnerLines.test.tsx, and the rows of each team in teams.test.tsx.

const down = async (): Promise<never> => {
  throw new Error("down");
};

describe("dashboard", () => {
  it("shows a title and one line for each inbox page, with its count and a link", async () => {
    renderApp(
      fakeClient({
        sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
        open: async () => [question()],
        allAsks: async () => [ask(), ask({ id: "k2" }), ask({ id: "k3" })],
      }),
    );
    const page = screen.getByRole("region", { name: "Dashboard" });
    expect(within(page).getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    const runners = within(page).getByRole("list", { name: "Runners" });
    const lines = within(page).getAllByRole("listitem").filter((l) => !runners.contains(l));
    expect(lines).toHaveLength(5);
    expect(await within(lines[0]!).findByText("2 open")).toBeInTheDocument();
    expect(await within(lines[1]!).findByText("1 that waits")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("3 open")).toBeInTheDocument();
    expect(lines.map((l) => within(l).getByRole("link").getAttribute("href"))).toEqual([
      "/inbox/routing",
      "/inbox/questions",
      "/inbox/extractions",
      "/inbox/asks",
      "/events",
    ]);
    expect(lines.map((l) => within(l).getByRole("link").textContent)).toEqual(["Routing", "Questions", "Extractions", "Asks", "Events"]);
  });

  it("shows a zero count when nothing is open", async () => {
    renderApp(fakeClient());
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByText("0 open")).toBeInTheDocument();
    expect(within(lines[1]!).getByText("0 that wait")).toBeInTheDocument();
    expect(await within(lines[2]!).findByText("0 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("0 open")).toBeInTheDocument();
  });

  it("shows could not load, and no count, when a list fails to load", async () => {
    renderApp(fakeClient({ sightings: down, open: down, allExtractions: down, allAsks: down }));
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByRole("alert")).toHaveTextContent("Could not load.");
    expect(await within(lines[1]!).findByRole("alert")).toHaveTextContent("Could not load.");
    expect(await within(lines[2]!).findByRole("alert")).toHaveTextContent("Could not load.");
    expect(await within(lines[3]!).findByRole("alert")).toHaveTextContent("Could not load.");
    expect(lines[0]).not.toHaveTextContent("open");
    expect(lines[1]).not.toHaveTextContent("wait");
    expect(lines[2]).not.toHaveTextContent("open");
    expect(lines[3]).not.toHaveTextContent("open");
  });

  it("says the name of the line in the alert when a list fails to load", async () => {
    renderApp(fakeClient({ sightings: down }));
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByRole("alert")).toHaveTextContent(/^Routing: Could not load\.$/);
  });

  it("marks the last count as old when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = async () => [sighting()];
    renderApp(fakeClient({ sightings: () => sightings() }));
    const line = screen.getAllByRole("listitem").filter((l) => l.closest("main"))[0]!;
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    // A screen reader reads a change in a status that is already on the page.
    const status = within(line).getByRole("status");
    expect(status).toBeEmptyDOMElement();

    sightings = down;
    await reload();
    expect(line).toHaveTextContent("1 open");
    expect(within(line).getByRole("status")).toBe(status);
    expect(status).toHaveTextContent(/^Routing: Could not refresh\. Showing the last data\.$/);
  });
});

describe("the new count on the dashboard", () => {
  it("announces the new count when a poll adds a sighting or a question, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting()];
    let open = [question()];
    const client = fakeClient({ sightings: async () => sightings, open: async () => open });
    renderApp(client);
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[0]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[1]!).findByText("1 that waits")).toBeInTheDocument();
    const newSightings = within(page).getByRole("status", { name: "New sightings" });
    const newQuestions = within(page).getByRole("status", { name: "New questions" });
    expect(newSightings).toBeEmptyDOMElement();
    expect(newQuestions).toBeEmptyDOMElement();

    sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    await reload();
    expect(await within(newSightings).findByText("2 open sightings, 1 new.")).toBeInTheDocument();
    expect(newQuestions).toBeEmptyDOMElement();

    open = [question(), question({ id: "q2" }), question({ id: "q3" })];
    await reload();
    expect(await within(newQuestions).findByText("3 questions that wait, 2 new.")).toBeInTheDocument();

    const changed = [watchChanges(newSightings), watchChanges(newQuestions)];
    const loads = client.sightings.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.sightings.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed.map((c) => c())).toEqual([0, 0]);
  });

  it("clears the new count, and announces nothing, when a poll takes the new sighting out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting()];
    renderApp(fakeClient({ sightings: async () => sightings }));
    const page = screen.getByRole("region", { name: "Dashboard" });
    const line = within(page).getAllByRole("listitem")[0]!;
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    const status = within(page).getByRole("status", { name: "New sightings" });

    sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    await reload();
    expect(await within(status).findByText("2 open sightings, 1 new.")).toBeInTheDocument();

    const added = watchAdditions(status);
    sightings = [sighting()];
    await reload();
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });

  it("announces the new count when a poll adds an unfiled extraction or an open ask, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let extractions = [extraction()];
    let asks = [ask()];
    const client = fakeClient({ allExtractions: async () => extractions, allAsks: async () => asks });
    renderApp(client);
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    const newExtractions = within(page).getByRole("status", { name: "New extractions" });
    const newAsks = within(page).getByRole("status", { name: "New asks" });
    expect(newExtractions).toBeEmptyDOMElement();
    expect(newAsks).toBeEmptyDOMElement();

    extractions = [extraction({ id: "e2" }), extraction()];
    await reload();
    expect(await within(newExtractions).findByText("2 unfiled extractions, 1 new.")).toBeInTheDocument();
    expect(newAsks).toBeEmptyDOMElement();

    asks = [ask(), ask({ id: "k2" }), ask({ id: "k3" })];
    await reload();
    expect(await within(newAsks).findByText("3 open asks, 2 new.")).toBeInTheDocument();

    const changed = [watchChanges(newExtractions), watchChanges(newAsks)];
    const loads = client.asks.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.asks.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed.map((c) => c())).toEqual([0, 0]);
  });

  it("clears the new count, and announces nothing, when a poll takes the new extraction and the new ask out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let extractions = [extraction()];
    let asks = [ask()];
    renderApp(fakeClient({ allExtractions: async () => extractions, allAsks: async () => asks }));
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    const newExtractions = within(page).getByRole("status", { name: "New extractions" });
    const newAsks = within(page).getByRole("status", { name: "New asks" });

    extractions = [extraction({ id: "e2" }), extraction()];
    asks = [ask({ id: "k2" }), ask()];
    await reload();
    expect(await within(newExtractions).findByText("2 unfiled extractions, 1 new.")).toBeInTheDocument();
    expect(await within(newAsks).findByText("2 open asks, 1 new.")).toBeInTheDocument();

    const added = [watchAdditions(newExtractions), watchAdditions(newAsks)];
    extractions = [extraction()];
    asks = [ask()];
    await reload();
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    expect(newExtractions).toBeEmptyDOMElement();
    expect(newAsks).toBeEmptyDOMElement();
    expect(added.map((a) => a())).toEqual([0, 0]);
  });
});
