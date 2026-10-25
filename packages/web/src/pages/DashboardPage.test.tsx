import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { question, sighting } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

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
});
