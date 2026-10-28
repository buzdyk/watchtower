import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { extraction, extractionHint, run, watch } from "../test/fixtures.ts";
import { percentText } from "./Extractions.tsx";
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

  it("shows Fix here only when the latest run of the open watch has a worktree and its PR has not merged", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1" }),
          extraction({ id: "e2", watchId: "w2", title: "Second" }),
          extraction({ id: "e3", watchId: "w3", title: "Third" }),
        ],
        watches: async () => [
          watch(),
          watch({ id: "w2", issue: "WT-13" }),
          watch({ id: "w3", issue: "WT-14", prMergedAt: "2026-10-20T11:00:00.000Z" }),
        ],
        // Newest first: the latest run of w1 has a worktree, the latest run of w2 has none. The PR of w3 merged.
        runs: async () => [
          run({ id: "r4", watchId: "w3", worktree: "/repos/wt-14" }),
          run({ id: "r3", watchId: "w2", worktree: null }),
          run({ id: "r2", watchId: "w1", worktree: "/repos/wt-12" }),
          run({ id: "r1", watchId: "w2", worktree: "/repos/wt-13" }),
        ],
      }),
      "/inbox/extractions",
    );
    await waitFor(() => expect(within(page()).getAllByRole("button", { name: "Fix here" })).toHaveLength(1));
    const [first, second, third] = within(page()).getAllByRole("article");
    expect(within(first!).getByRole("button", { name: "Fix here" })).toBeInTheDocument();
    expect(within(second!).queryByRole("button", { name: "Fix here" })).toBeNull();
    expect(within(third!).queryByRole("button", { name: "Fix here" })).toBeNull();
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

  it("files a dropped extraction of an open watch, and shows no File on a dropped extraction of a done watch", async () => {
    const user = userEvent.setup();
    const e = extraction({ status: "dropped" });
    const client = fakeClient({
      allExtractions: async () => [e, extraction({ id: "e2", watchId: "w2", title: "Done watch", status: "dropped" })],
      watches: async () => [watch(), watch({ id: "w2", issue: "WT-13", doneAt: "2026-10-21T10:00:00.000Z" })],
      fileExtraction: async () => ({ ...e, status: "unfiled", filing: true, decidedBy: "user" }),
    });
    renderApp(client, "/inbox/extractions");
    const [open, done] = await within(page()).findAllByRole("article");
    await user.click(await within(open!).findByRole("button", { name: "File" }));
    expect(within(done!).queryByRole("button", { name: "File" })).toBeNull();
    await user.click(within(open!).getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", { title: e.title, body: e.body, team: e.team });
    expect(await within(open!).findByText("filing")).toBeInTheDocument();
  });

  it("shows Jev and the probability of the action on an extraction that Jev decided, and nothing for the user", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", status: "dropped", decidedBy: "jev", hint: extractionHint() }),
          extraction({ id: "e2", title: "Second", status: "dropped", decidedBy: "user", hint: extractionHint() }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    const [jev, mine] = await within(page()).findAllByRole("article");
    expect(within(jev!).getByText(/^Decided by/).parentElement?.textContent).toBe("Decided by Jev, Jev hint 94%");
    expect(within(mine!).queryByText(/^Decided by/)).toBeNull();
  });

  it("shows Watch Tower on an extraction that the merge filed", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", status: "filed", issue: "WT-50", decidedBy: "watchtower", hint: extractionHint() }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    const [card] = await within(page()).findAllByRole("article");
    expect(within(card!).getByText(/^Decided by/).parentElement?.textContent).toBe("Decided by Watch Tower");
  });

  it("shows the empty state", async () => {
    renderApp(fakeClient(), "/inbox/extractions");
    expect(await within(page()).findByText("No extractions yet.")).toBeInTheDocument();
  });

  describe("the Jev hint", () => {
    // An open watch whose latest run has a worktree, so the card has Fix here.
    const withHint = (hint: ReturnType<typeof extractionHint> | null, worktree: string | null = "/repos/wt-12") =>
      fakeClient({
        allExtractions: async () => [extraction({ hint })],
        watches: async () => [watch()],
        runs: async () => [run({ watchId: "w1", worktree })],
      });

    const buttons = async () => {
      const card = await within(page()).findByRole("article");
      await waitFor(() => expect(within(card).getAllByRole("button")).toHaveLength(5));
      return within(card)
        .getAllByRole("button")
        .map((b) => [b.textContent, b.className]);
    };

    it("shows the percent of each action, and the answer is the primary button", async () => {
      renderApp(withHint(extractionHint()), "/inbox/extractions");
      expect(await buttons()).toEqual([
        ["Drop, Jev hint 94%", "primary"],
        ["Fix here, Jev hint 2%", "secondary"],
        ["Scope, Jev hint 1%", "secondary"],
        ["Dev, Jev hint 1%", "secondary"],
        ["File, Jev hint 2%", "secondary"],
      ]);
    });

    it("keeps File primary when the hint has no answer", async () => {
      const hint = extractionHint({ answer: null, probabilities: { file: 0.5, drop: 0.2, fix: 0.1, scope: 0.1, dev: 0.1 } });
      renderApp(withHint(hint), "/inbox/extractions");
      expect((await buttons()).filter(([, c]) => c === "primary")).toEqual([["File, Jev hint 50%", "primary"]]);
    });

    it("shows no Fix here and no fix percent without a worktree, and File is primary when the answer is fix", async () => {
      const hint = extractionHint({ answer: "fix", probabilities: { file: 0.02, drop: 0.02, fix: 0.93, scope: 0.02, dev: 0.01 } });
      renderApp(withHint(hint, null), "/inbox/extractions");
      const card = await within(page()).findByRole("article");
      await within(card).findByRole("button", { name: /^File/ });
      expect(within(card).queryByRole("button", { name: /Fix here/ })).toBeNull();
      expect(card.textContent).not.toContain("93%");
      expect(within(card).getByRole("button", { name: /^File/ }).className).toBe("primary");
    });

    it("runs the action that the user picks, also when it is not the answer", async () => {
      const user = userEvent.setup();
      const client = withHint(extractionHint());
      renderApp(client, "/inbox/extractions");
      await user.click(await within(page()).findByRole("button", { name: /^File/ }));
      expect(within(page()).getByRole("button", { name: "File to Linear" })).toBeInTheDocument();
    });

    it("rounds each percent down, and an action that is not the answer never shows the cutoff", () => {
      const hint = extractionHint({ answer: null, probabilities: { file: 0.8999999, drop: 0.29, fix: 0.0, scope: 0.1, dev: 0.0001 } });
      expect(percentText(hint, "file")).toBe("89%");
      expect(percentText(hint, "drop")).toBe("29%");
      expect(percentText(hint, "dev")).toBe("0%");
      expect(percentText(extractionHint({ answer: "drop", probabilities: { file: 0, drop: 0.9, fix: 0, scope: 0, dev: 0.1 } }), "drop")).toBe("90%");
    });
  });
});
