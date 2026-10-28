import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { extraction, run, watch } from "../test/fixtures.ts";
import { changes, fakeClient, renderApp } from "../test/render.tsx";

const page = () => screen.getByRole("region", { name: "Extractions" });

describe("extractions page", () => {
  it("lists the extractions of all the watches: the unfiled ones first, then newest first, each with a link to its watch", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e3", title: "Newest dropped", status: "dropped", createdAt: "2026-10-20T12:00:00.000Z" }),
          extraction({ id: "e2", watchId: "w2", title: "Newer unfiled", createdAt: "2026-10-20T11:00:00.000Z" }),
          extraction({ id: "e1", title: "Older unfiled", createdAt: "2026-10-20T10:00:00.000Z" }),
        ],
        watches: async () => [watch(), watch({ id: "w2", issue: "WT-13" })],
      }),
      "/inbox/extractions",
    );
    const list = await within(page()).findByRole("list", { name: "Extractions" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Newer unfiled", "Older unfiled", "Newest dropped"]);
    expect(cards.map((c) => within(c).getByRole("link", { name: "Open the watch" }).getAttribute("href"))).toEqual([
      "/watches/w2",
      "/watches/w1",
      "/watches/w1",
    ]);
  });

  it("shows Fix here only when the latest run of the open watch has a worktree", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [extraction({ id: "e1" }), extraction({ id: "e2", watchId: "w2", title: "Second" })],
        watches: async () => [watch(), watch({ id: "w2", issue: "WT-13" })],
        // Newest first: the latest run of w1 has a worktree, the latest run of w2 has none.
        runs: async () => [
          run({ id: "r3", watchId: "w2", worktree: null }),
          run({ id: "r2", watchId: "w1", worktree: "/repos/wt-12" }),
          run({ id: "r1", watchId: "w2", worktree: "/repos/wt-13" }),
        ],
      }),
      "/inbox/extractions",
    );
    await waitFor(() => expect(within(page()).getAllByRole("button", { name: "Fix here" })).toHaveLength(1));
    const [first, second] = within(page()).getAllByRole("article");
    expect(within(first!).getByRole("button", { name: "Fix here" })).toBeInTheDocument();
    expect(within(second!).queryByRole("button", { name: "Fix here" })).toBeNull();
  });

  it("drops an extraction, and the nav count goes down at once", async () => {
    const user = userEvent.setup();
    const e = extraction();
    const client = fakeClient({
      allExtractions: async () => [e],
      watches: async () => [watch()],
      dropExtraction: async () => ({ ...e, status: "dropped" }),
    });
    renderApp(client, "/inbox/extractions");
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await within(page()).findByRole("button", { name: "Drop" }));
    expect(client.extractions.drop).toHaveBeenCalledWith("e1");
    expect(await within(page()).findByText("dropped")).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Extractions" })).toBeInTheDocument();
  });

  it("loads the page and the nav count again on a change of the extractions", async () => {
    let list = [extraction()];
    renderApp(fakeClient({ allExtractions: async () => list, watches: async () => [watch()] }), "/inbox/extractions");
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*1\s*open$/ })).toBeInTheDocument();
    expect(await within(page()).findAllByRole("article")).toHaveLength(1);
    list = [extraction({ id: "e2", title: "Second" }), ...list];
    await act(async () => changes.change("extractions"));
    expect(await within(side).findByRole("link", { name: /^Extractions\s*2\s*open$/ })).toBeInTheDocument();
    expect(await within(page()).findByRole("heading", { name: "Second" })).toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    renderApp(fakeClient(), "/inbox/extractions");
    expect(await within(page()).findByText("No extractions yet.")).toBeInTheDocument();
  });
});
