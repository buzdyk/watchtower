import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { inProgressWatch, run } from "../test/fixtures.ts";
import { TeamContext } from "../team.tsx";
import { LiveWork } from "./LiveWork.tsx";

afterEach(cleanup);

describe("LiveWork", () => {
  // The Process page loads only the watches of the team of the context (WT-1000): the live work has no team filter, and
  // it lists each watch that it gets.
  it("has no team filter, also with the watches of two teams", () => {
    render(
      <MemoryRouter>
        <TeamContext.Provider value="WT">
          <LiveWork
            watches={[inProgressWatch({ id: "w1", issue: "WT-1", team: "WT" }), inProgressWatch({ id: "w2", issue: "NS-2", team: "NS" })]}
            sightings={[]}
            stale={false}
          />
        </TeamContext.Provider>
      </MemoryRouter>,
    );
    const live = screen.getByRole("region", { name: "Live work" });
    expect(within(live).queryByRole("combobox")).toBeNull();
    expect(within(live).getByRole("link", { name: "WT-1" })).toBeInTheDocument();
    expect(within(live).getByRole("link", { name: "NS-2" })).toBeInTheDocument();
  });

  it("shows the stage of a watch with testPr, not the label of the test watch", () => {
    render(
      <MemoryRouter>
        <TeamContext.Provider value="WT">
          <LiveWork watches={[inProgressWatch({ id: "w8", issue: "WT-8", testPr: true, latestRun: run({ kind: "handoff" }) })]} sightings={[]} stale={false} />
        </TeamContext.Provider>
      </MemoryRouter>,
    );
    const live = screen.getByRole("region", { name: "Live work" });
    const cell = within(within(live).getByRole("link", { name: "WT-8" }).closest("tr")!).getByRole("cell", { name: /Handoff/ });
    expect(cell).toHaveTextContent("Handoff");
    expect(live).not.toHaveTextContent("Release checks: test PR, keep open");
  });

  it("links each row to the Path of its watch", () => {
    render(
      <MemoryRouter>
        <TeamContext.Provider value="WT">
          <LiveWork watches={[inProgressWatch({ id: "w1", issue: "WT-1", team: "WT" })]} sightings={[]} stale={false} />
        </TeamContext.Provider>
      </MemoryRouter>,
    );
    const live = screen.getByRole("region", { name: "Live work" });
    expect(within(live).getByRole("link", { name: "Path of WT-1" })).toHaveAttribute("href", "/wt/watches/w1#path");
  });

  // The key and the title clip with an ellipsis. The Path link is a sibling of the element that clips, so a long title
  // does not hide the link.
  it("keeps the Path link out of the element that clips the key and the title", () => {
    render(
      <MemoryRouter>
        <TeamContext.Provider value="WT">
          <LiveWork watches={[inProgressWatch({ id: "w1", issue: "WT-1", team: "WT" })]} sightings={[]} stale={false} />
        </TeamContext.Provider>
      </MemoryRouter>,
    );
    const live = screen.getByRole("region", { name: "Live work" });
    const key = within(live).getByRole("link", { name: "WT-1" });
    const path = within(live).getByRole("link", { name: "Path of WT-1" });
    const name = key.closest(".live-name");
    expect(name).not.toBeNull();
    expect(name).not.toContainElement(path);
    expect(path.parentElement).toBe(name?.parentElement);
  });
});
