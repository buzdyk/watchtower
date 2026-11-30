import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchAdditions, watchChanges } from "../test/a11y.ts";
import { extraction, extractionHint, run, runnerState, watch } from "../test/fixtures.ts";
import { percentText } from "./Extractions.tsx";
import { formatRelative } from "../time.ts";
import { changes, fakeClient, reload, setupUser, teamRowsOf, view, type View } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { expectSmallIcons, expectWatchIcon } from "../test/iconLinks.ts";

const page = (v: View) => v.getByRole("region", { name: "Extractions" });

describe("extractions page", () => {
  it("opens on the Open tab: the unfiled and fixing extractions of all the watches in the order of the api, each with a link to its watch", async () => {
    // The fixing row is newer than the unfiled rows, so a sort by createdAt breaks the order of the api.
    const client = fakeClient({
      allExtractions: async () => [
        extraction({ id: "e2", watchId: "w2", title: "Newer unfiled", createdAt: "2026-10-20T11:00:00.000Z" }),
        extraction({ id: "e1", title: "Older unfiled", createdAt: "2026-10-20T10:00:00.000Z" }),
        extraction({ id: "e4", title: "Fixing", status: "fixing", createdAt: "2026-10-20T13:00:00.000Z" }),
        extraction({ id: "e3", title: "Dropped", status: "dropped", createdAt: "2026-10-20T12:00:00.000Z" }),
      ],
      watches: async () => [watch(), watch({ id: "w2", issue: "WT-13" })],
    });
    const v = view(client, "/inbox/extractions");
    expect(within(page(v)).getByRole("tab", { name: "Open" })).toHaveAttribute("aria-selected", "true");
    const panel = within(page(v)).getByRole("tabpanel", { name: "Open" });
    const list = await within(panel).findByRole("list", { name: "Extractions" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Newer unfiled", "Older unfiled", "Fixing"]);
    for (const [i, href] of ["/watches/w2", "/watches/w1", "/watches/w1"].entries()) {
      expectWatchIcon(cards[i]!, "Open the watch", href);
      expect(within(cards[i]!).getByRole("link", { name: "Open the watch" }).querySelector("svg")).toHaveClass("lucide-tower-control");
    }
    expect(client.extractions.list).toHaveBeenCalledWith({ status: ["unfiled", "fixing"], limit: 50, cursor: undefined, team: "WT" });
  });

  it("shows the filed, dropped and fixed extractions on the Processed tab, each with its badge, issue, started watch and sha", async ({ signal }) => {
    const user = setupUser(signal);
    const sha = "0123456789abcdef0123456789abcdef01234567";
    // The api order is by decidedAt. The createdAt order is the reverse, so a sort by createdAt breaks the order.
    const decided = (createdAt: string, decidedAt: string) => ({ createdAt, decidedAt });
    const client = fakeClient({
      allExtractions: async () => [
        extraction({ id: "e1", title: "Unfiled" }),
        extraction({
          id: "e2",
          title: "Filed",
          status: "filed",
          issue: "WT-40",
          startedWatchId: "w9",
          ...decided("2026-10-20T08:00:00.000Z", "2026-10-21T12:00:00.000Z"),
        }),
        extraction({ id: "e3", title: "Fixed", status: "fixed", sha, ...decided("2026-10-20T09:00:00.000Z", "2026-10-21T11:00:00.000Z") }),
        extraction({ id: "e4", title: "Dropped", status: "dropped", ...decided("2026-10-20T10:00:00.000Z", "2026-10-21T10:00:00.000Z") }),
      ],
      watches: async () => [watch()],
    });
    const v = view(client, "/inbox/extractions");
    await within(page(v)).findByRole("heading", { name: "Unfiled" });
    await user.click(within(page(v)).getByRole("tab", { name: "Processed" }));
    expect(within(page(v)).getByRole("tab", { name: "Processed" })).toHaveAttribute("aria-selected", "true");
    const panel = within(page(v)).getByRole("tabpanel", { name: "Processed" });
    const cards = await within(panel).findAllByRole("article");
    expect(client.extractions.list).toHaveBeenLastCalledWith({ status: ["filed", "dropped", "fixed"], limit: 50, cursor: undefined, team: "WT" });
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Filed", "Fixed", "Dropped"]);
    ["filed", "fixed", "dropped"].forEach((badge, at) => expect(within(cards[at]!).getByText(badge)).toBeInTheDocument());
    expect(within(cards[0]!).getByRole("link", { name: "WT-40" })).toHaveAttribute("href", "/issues/WT-40");
    expectWatchIcon(cards[0]!, "Open the watch of WT-40", "/watches/w9");
    // The started watch has a play button, so it does not look like the tower of the source watch.
    expect(within(cards[0]!).getByRole("link", { name: "Open the watch of WT-40" }).querySelector("svg")).toHaveClass("lucide-circle-play");
    expect(within(cards[0]!).getByRole("link", { name: "WT-40" }).nextElementSibling).toBe(
      within(cards[0]!).getByRole("link", { name: "Open the watch of WT-40" }),
    );
    expect(within(cards[1]!).getByText("0123456")).toHaveAttribute("title", sha);
    const writeText = mockClipboard();
    for (const c of cards.slice(0, 2)) expectSmallIcons(c);
    await user.click(within(cards[1]!).getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(sha);
    expect(within(page(v)).queryByRole("heading", { name: "Unfiled" })).toBeNull();
  });

  describe("the pages", () => {
    // Page 1 has e1 and e2, page 2 (cursor c1) e3 and e4, page 3 (cursor c2) e5.
    const pages: Record<string, { ids: string[]; next: string | null }> = {
      "": { ids: ["e1", "e2"], next: "c1" },
      c1: { ids: ["e3", "e4"], next: "c2" },
      c2: { ids: ["e5"], next: null },
    };
    const paged = () =>
      fakeClient({
        listExtractions: async ({ cursor } = {}) => {
          const p = pages[cursor ?? ""]!;
          return { items: p.ids.map((id) => extraction({ id, title: id })), next: p.next };
        },
        watches: async () => [watch()],
      });
    const titles = async (v: View, ...want: string[]) =>
      waitFor(() => expect(within(page(v)).getAllByRole("article").map((c) => within(c).getByRole("heading").textContent)).toEqual(want));
    const button = (v: View, name: string) => within(page(v)).queryByRole("button", { name });
    const lastCursor = (client: ReturnType<typeof paged>) => client.extractions.list.mock.lastCall?.[0]?.cursor;

    it("shows Older only when the page has a next, and Newer only after page 1; Newer goes back to the cursor before", async ({ signal }) => {
      const user = setupUser(signal);
      const client = paged();
      const v = view(client, "/inbox/extractions");
      await titles(v, "e1", "e2");
      expect(button(v, "Newer")).toBeNull();
      await user.click(button(v, "Older")!);
      await titles(v, "e3", "e4");
      expect(lastCursor(client)).toBe("c1");
      expect(button(v, "Newer")).toBeInTheDocument();
      expect(v.getByRole("heading", { level: 1, name: "Extractions" })).toHaveFocus();
      await user.click(button(v, "Older")!);
      await titles(v, "e5");
      expect(lastCursor(client)).toBe("c2");
      expect(button(v, "Older")).toBeNull();
      await user.click(button(v, "Newer")!);
      await titles(v, "e3", "e4");
      expect(lastCursor(client)).toBe("c1");
      await user.click(button(v, "Newer")!);
      await titles(v, "e1", "e2");
      expect(lastCursor(client)).toBeUndefined();
      expect(button(v, "Newer")).toBeNull();
    });

    it("loads the shown page again at its cursor on a change of the extractions", async ({ signal }) => {
      const user = setupUser(signal);
      const client = paged();
      const v = view(client, "/inbox/extractions");
      await titles(v, "e1", "e2");
      await user.click(button(v, "Older")!);
      await titles(v, "e3", "e4");
      client.extractions.list.mockClear();
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(client.extractions.list).toHaveBeenCalledWith({ status: ["unfiled", "fixing"], limit: 50, cursor: "c1", team: "WT" }));
      expect(client.extractions.list).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 50, cursor: undefined }));
      await titles(v, "e3", "e4");
    });

    const title = (v: View) => v.getByRole("heading", { level: 1, name: "Extractions" });

    it("moves the focus to the page title when a load takes out Older", async () => {
      let next: string | null = "c1";
      const client = fakeClient({
        listExtractions: async () => ({ items: [extraction({ id: "e1", title: "e1" })], next }),
        watches: async () => [watch()],
      });
      const v = view(client, "/inbox/extractions");
      await titles(v, "e1");
      button(v, "Older")!.focus();
      next = null;
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(button(v, "Older")).toBeNull());
      expect(title(v)).toHaveFocus();
    });

    it("says that a later page is empty, not that the tab is empty, and keeps Newer", async ({ signal }) => {
      const user = setupUser(signal);
      let later = ["e3"];
      const client = fakeClient({
        listExtractions: async ({ cursor } = {}) =>
          cursor === undefined
            ? { items: [extraction({ id: "e1", title: "e1" })], next: "c1" }
            : { items: later.map((id) => extraction({ id, title: id })), next: null },
        watches: async () => [watch()],
      });
      const v = view(client, "/inbox/extractions");
      await titles(v, "e1");
      await user.click(button(v, "Older")!);
      await titles(v, "e3");
      later = [];
      await act(async () => changes.change("extractions"));
      expect(await within(page(v)).findByText("No more extractions on this page.")).toBeInTheDocument();
      expect(within(page(v)).queryByText("No open extractions.")).toBeNull();
      expect(button(v, "Newer")).toBeInTheDocument();
    });

    it("goes to page 1 on a change of tab, and the arrow keys move between the tabs", async ({ signal }) => {
      const user = setupUser(signal);
      const client = paged();
      const v = view(client, "/inbox/extractions");
      await titles(v, "e1", "e2");
      await user.click(button(v, "Older")!);
      await titles(v, "e3", "e4");
      const tab = (v: View, name: string) => within(page(v)).getByRole("tab", { name });
      expect(within(page(v)).getByRole("tablist", { name: "Extractions" })).toBeInTheDocument();
      await user.click(tab(v, "Open"));
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Processed")).toHaveFocus();
      expect(tab(v, "Processed")).toHaveAttribute("aria-selected", "true");
      expect(client.extractions.list).toHaveBeenLastCalledWith({ status: ["filed", "dropped", "fixed"], limit: 50, cursor: undefined, team: "WT" });
      await titles(v, "e1", "e2");
      expect(button(v, "Newer")).toBeNull();
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Open")).toHaveFocus();
      expect(tab(v, "Open")).toHaveAttribute("aria-selected", "true");
      await user.keyboard("{ArrowLeft}");
      expect(tab(v, "Processed")).toHaveAttribute("aria-selected", "true");
      expect(within(page(v)).getByRole("tabpanel", { name: "Processed" })).toBeVisible();
      const controlled = tab(v, "Open").getAttribute("aria-controls");
      expect(page(v).querySelector(`[id="${controlled}"]`)).not.toBeVisible();
    });
  });

  it("shows Fix here only when the latest run of the open watch has a worktree, is not an answer run, and its PR has not merged", async () => {
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1" }),
          extraction({ id: "e2", watchId: "w2", title: "Second" }),
          extraction({ id: "e3", watchId: "w3", title: "Third" }),
          extraction({ id: "e4", watchId: "w4", title: "Fourth" }),
        ],
        watches: async () => [
          watch(),
          watch({ id: "w2", issue: "WT-13" }),
          watch({ id: "w3", issue: "WT-14", prMergedAt: "2026-10-20T11:00:00.000Z" }),
          watch({ id: "w4", issue: "WT-15" }),
        ],
        // Newest first: the latest run of w1 has a worktree, the latest run of w2 has none. The PR of w3 merged.
        // The latest run of w4 is an answer run, which does not push.
        runs: async () => [
          run({ id: "r6", watchId: "w4", kind: "answer", worktree: "/repos/wt-15" }),
          run({ id: "r5", watchId: "w4", kind: "handoff", worktree: "/repos/wt-15" }),
          run({ id: "r4", watchId: "w3", worktree: "/repos/wt-14" }),
          run({ id: "r3", watchId: "w2", worktree: null }),
          run({ id: "r2", watchId: "w1", worktree: "/repos/wt-12" }),
          run({ id: "r1", watchId: "w2", worktree: "/repos/wt-13" }),
        ],
      }),
      "/inbox/extractions",
    );
    await waitFor(() =>
      expect(within(page(v)).getAllByRole("button", { name: "Fix here" }).filter((b) => !(b as HTMLButtonElement).disabled)).toHaveLength(1),
    );
    const [first, second, third, fourth] = within(page(v)).getAllByRole("article");
    expect(within(first!).getByRole("button", { name: "Fix here" })).toBeEnabled();
    // The others show Fix here disabled, with a note of why.
    for (const card of [second!, third!, fourth!]) {
      const fix = within(card).getByRole("button", { name: "Fix here" });
      expect(fix).toBeDisabled();
      expect(fix).toHaveAccessibleDescription(/needs a latest run of the watch with a worktree/);
    }
  });

  it("drops an extraction: the card stays in its place until the next load, and the nav count goes down at once", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction(), extraction({ id: "e2", title: "Second" })];
    const client = fakeClient({
      allExtractions: async () => list,
      watches: async () => [watch()],
      dropExtraction: async () => ({ ...list[0]!, status: "dropped" }),
    });
    const v = view(client, "/inbox/extractions");
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*2\s*open$/ })).toBeInTheDocument();
    // The nav count reads all the unfiled extractions, with no limit.
    expect(client.extractions.list).toHaveBeenCalledWith({ status: ["unfiled"], team: "WT" });
    const [first] = await within(page(v)).findAllByRole("article");
    await user.click(within(first!).getByRole("button", { name: "Drop" }));
    expect(client.extractions.drop).toHaveBeenCalledWith("e1");
    expect(await within(first!).findByText("dropped")).toBeInTheDocument();
    expect(within(page(v)).getAllByRole("article").map((c) => within(c).getByRole("heading").textContent)).toEqual([
      "Retry the Linear sync",
      "Second",
    ]);
    expect(within(side).getByRole("link", { name: /^Extractions\s*1\s*open$/ })).toBeInTheDocument();
    list = [{ ...list[0]!, status: "dropped" }, list[1]!];
    await act(async () => changes.change("extractions"));
    await waitFor(() => expect(within(page(v)).getAllByRole("article")).toHaveLength(1));
    expect(within(page(v)).getByRole("heading", { name: "Second" })).toBeInTheDocument();
  });

  it("moves the focus to the heading of the card after a click on its text and then on Drop", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      allExtractions: async () => [extraction()],
      watches: async () => [watch()],
      dropExtraction: async () => extraction({ status: "dropped" }),
    });
    const v = view(client, "/inbox/extractions");
    const card = await within(page(v)).findByRole("article", { name: "Retry the Linear sync" });
    // A click on text gives the focus to no control. Safari and Firefox on macOS do not give the focus to a button
    // on a click, so the click on Drop is an event with no focus change.
    await user.click(within(card).getByText("It stops after one error."));
    expect(v.getByRole("main")).not.toHaveFocus();
    fireEvent.click(within(card).getByRole("button", { name: "Drop" }));
    await waitFor(() => expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus());
  });

  describe("the focus after a load takes out the dropped card", () => {
    const dropped = (ids: string[]) => {
      let list = ids.map((id) => extraction({ id, title: id }));
      const client = fakeClient({
        allExtractions: async () => list,
        watches: async () => [watch()],
        dropExtraction: async (id) => ({ ...list.find((e) => e.id === id)!, status: "dropped" }),
      });
      const v = view(client, "/inbox/extractions");
      return {
        v,
        drop: async (user: ReturnType<typeof setupUser>, id: string) => {
          const card = (await within(page(v)).findByRole("heading", { name: id })).closest("article")!;
          await user.click(within(card as HTMLElement).getByRole("button", { name: "Drop" }));
          await waitFor(() => expect(within(page(v)).getByRole("heading", { name: id })).toHaveFocus());
        },
        load: async (next: string[]) => {
          list = list.filter((e) => next.includes(e.id));
          await act(async () => changes.change("extractions"));
          await waitFor(() => expect(within(page(v)).queryAllByRole("article")).toHaveLength(next.length));
        },
      };
    };

    it("moves the focus to the heading of the next card", async ({ signal }) => {
      const user = setupUser(signal);
      const { v, ...p } = dropped(["e1", "e2", "e3"]);
      await p.drop(user, "e2");
      await p.load(["e1", "e3"]);
      expect(within(page(v)).getByRole("heading", { name: "e3" })).toHaveFocus();
    });

    it("moves the focus to the heading of the card before it when the dropped card was the last", async ({ signal }) => {
      const user = setupUser(signal);
      const { v, ...p } = dropped(["e1", "e2"]);
      await p.drop(user, "e2");
      await p.load(["e1"]);
      expect(within(page(v)).getByRole("heading", { name: "e1" })).toHaveFocus();
    });

    it("moves the focus to the page title when the dropped card was the only card", async ({ signal }) => {
      const user = setupUser(signal);
      const { v, ...p } = dropped(["e1"]);
      await p.drop(user, "e1");
      await p.load([]);
      expect(v.getByRole("heading", { level: 1, name: "Extractions" })).toHaveFocus();
    });
  });

  it("keeps a card with an open form on the page when a load pushes it to the next page, until the form closes", async ({ signal }) => {
    const user = setupUser(signal);
    let ids = ["e1", "e2"];
    const client = fakeClient({
      // The shared unfiled list has no limit, and e2 stays in it: e2 stays unfiled.
      listExtractions: async ({ limit } = {}) => ({
        items: (limit === undefined ? ["e0", "e1", "e2"] : ids).map((id) => extraction({ id, title: id })),
        next: limit === undefined ? null : "c1",
      }),
      watches: async () => [watch()],
    });
    const v = view(client, "/inbox/extractions");
    const card = (await within(page(v)).findByRole("heading", { name: "e2" })).closest("article") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "File" }));
    const input = within(card).getByLabelText("Title");
    await user.clear(input);
    await user.type(input, "My draft");
    // A new row comes on page 1, and the page of 2 rows has no place for e2.
    ids = ["e0", "e1"];
    await act(async () => changes.change("extractions"));
    await within(page(v)).findByRole("heading", { name: "e0" });
    const titles = (v: View) => within(page(v)).getAllByRole("article").map((c) => within(c).getByRole("heading").textContent);
    expect(titles(v)).toEqual(["e0", "e1", "e2"]);
    expect(within(page(v)).getByLabelText("Title")).toHaveValue("My draft");
    // The Cancel removes the held card at once, with no load, and the focus goes to the card before it.
    const loads = client.extractions.list.mock.calls.length;
    await user.click(within(page(v)).getByRole("button", { name: "Cancel" }));
    expect(titles(v)).toEqual(["e0", "e1"]);
    expect(client.extractions.list).toHaveBeenCalledTimes(loads);
    expect(within(page(v)).getByRole("heading", { name: "e1" })).toHaveFocus();
  });

  it("closes the form of a held card when another tab files it, and keeps the card until the next load", async ({ signal }) => {
    const user = setupUser(signal);
    let ids = ["e1", "e2"];
    let filed = false;
    const row = (id: string) =>
      id === "e2" && filed
        ? extraction({ id, title: id, status: "filed", issue: "WT-40", decidedBy: "user", decidedAt: "2026-10-21T10:00:00.000Z" })
        : extraction({ id, title: id });
    const client = fakeClient({
      // The shared unfiled list has no limit. The Open tab has pages of 2 rows.
      listExtractions: async ({ status, limit } = {}) => {
        const rows = (limit === undefined ? ["e0", "e1", "e2"] : ids).map(row);
        return { items: rows.filter((e) => !status || status.includes(e.status)), next: limit === undefined ? null : "c1" };
      },
      getExtraction: async (id) => row(id),
      watches: async () => [watch()],
    });
    const v = view(client, "/inbox/extractions");
    const card = (await within(page(v)).findByRole("heading", { name: "e2" })).closest("article") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "File" }));
    // A new row comes on page 1: the page holds e2.
    ids = ["e0", "e1"];
    await act(async () => changes.change("extractions"));
    await within(page(v)).findByRole("heading", { name: "e0" });
    const titles = (v: View) => within(page(v)).getAllByRole("article").map((c) => within(c).getByRole("heading").textContent);
    expect(titles(v)).toEqual(["e0", "e1", "e2"]);
    expect(within(page(v)).getByLabelText("Title")).toBeInTheDocument();
    // Another tab files e2. It leaves the shared unfiled list.
    filed = true;
    await act(async () => changes.change("extractions"));
    await waitFor(() => expect(within(page(v)).queryByLabelText("Title")).toBeNull());
    expect(client.extractions.get).toHaveBeenCalledWith("e2");
    expect(titles(v)).toEqual(["e0", "e1", "e2"]);
    const held = within(page(v)).getByRole("heading", { name: "e2" });
    expect(held).toHaveFocus();
    expect(within(held.closest("article") as HTMLElement).getByRole("status")).toHaveTextContent("The extraction is filed in another tab.");
    // The next load takes the card out.
    await act(async () => changes.change("extractions"));
    await waitFor(() => expect(titles(v)).toEqual(["e0", "e1"]));
  });

  it("shows the time of the decision on a decided card, and the time of the creation on an open card", async ({ signal }) => {
    const user = setupUser(signal);
    const createdAt = "2026-10-20T08:00:00.000Z";
    const decidedAt = "2026-10-22T15:00:00.000Z";
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", title: "Open", createdAt }),
          extraction({ id: "e2", title: "Filed", status: "filed", issue: "WT-40", createdAt, decidedAt }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    const open = (await within(page(v)).findByRole("heading", { name: "Open" })).closest("article") as HTMLElement;
    expect(within(open).getByText(formatRelative(createdAt))).toHaveAttribute("dateTime", createdAt);
    await user.click(within(page(v)).getByRole("tab", { name: "Processed" }));
    const filed = (await within(page(v)).findByRole("heading", { name: "Filed" })).closest("article") as HTMLElement;
    expect(within(filed).getByText(formatRelative(decidedAt))).toHaveAttribute("dateTime", decidedAt);
    expect(within(filed).queryByText(formatRelative(createdAt))).toBeNull();
  });

  it("does not move the focus to the page title when the user left the dropped card before the load took it out", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction(), extraction({ id: "e2", title: "Second" })];
    const client = fakeClient({
      allExtractions: async () => list,
      watches: async () => [watch()],
      dropExtraction: async () => ({ ...list[0]!, status: "dropped" }),
    });
    const v = view(client, "/inbox/extractions");
    const [first] = await within(page(v)).findAllByRole("article");
    await user.click(within(first!).getByRole("button", { name: "Drop" }));
    const heading = within(first!).getByRole("heading");
    await waitFor(() => expect(heading).toHaveFocus());
    // A click on empty space: the focus goes to the body, with no new target.
    await act(async () => heading.blur());
    list = [list[1]!];
    await act(async () => changes.change("extractions"));
    await waitFor(() => expect(within(page(v)).getAllByRole("article")).toHaveLength(1));
    expect(v.getByRole("heading", { level: 1, name: "Extractions" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  describe("the body of an extraction", () => {
    const card = async (body: string) => {
      const v = view(fakeClient({ allExtractions: async () => [extraction({ body })], watches: async () => [watch()] }), "/inbox/extractions");
      return within(page(v)).findByRole("article", { name: "Retry the Linear sync" });
    };

    it("shows a numbered list, bold text and code spans as Markdown", async () => {
      const box = await card("1. **Retry** the sync.\n2. Run `make up`.");
      expect(within(box).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Retry the sync.", "Run make up."]);
      expect(box.querySelector("ol strong")).toHaveTextContent(/^Retry$/);
      expect(box.querySelector("ol code")).toHaveTextContent(/^make up$/);
      expect(box).not.toHaveTextContent("**");
      expect(box.querySelector(".message-markdown")).not.toBeNull();
    });

    it("shows a link of another scheme and raw HTML as text", async () => {
      const box = await card('[click](javascript:alert(1)) and <b onclick="x()">bold</b>');
      expect(within(box).queryByRole("link", { name: "click" })).toBeNull();
      expect(box.querySelector(".message-markdown b, .message-markdown [onclick]")).toBeNull();
      expect(box).toHaveTextContent('click and <b onclick="x()">bold</b>');
    });

    it("shows no body element for an empty body", async () => {
      const box = await card("");
      expect(box.querySelector(".message-markdown, .message-text")).toBeNull();
    });
  });

  describe("an action on a card", () => {
    const cardTitles = (v: View) => within(page(v)).getAllByRole("article").map((c) => within(c).getByRole("heading").textContent);
    const worktree = { watches: async () => [watch()], runs: async () => [run({ watchId: "w1", worktree: "/repos/wt-12" })] };

    it("Fix here: the card stays in its place until the next load, then the order of the api shows", async ({ signal }) => {
      const user = setupUser(signal);
      let list = [extraction(), extraction({ id: "e2", title: "Second", createdAt: "2026-10-20T10:01:00.000Z" })];
      const fixing = { ...list[0]!, status: "fixing" as const };
      const v = view(fakeClient({ allExtractions: async () => list, fixHere: async () => fixing, ...worktree }), "/inbox/extractions");
      const [first] = await within(page(v)).findAllByRole("article");
      await user.click(await within(first!).findByRole("button", { name: "Fix here" }));
      expect(await within(first!).findByText("fixing")).toBeInTheDocument();
      expect(cardTitles(v)).toEqual(["Retry the Linear sync", "Second"]);
      // The api gives the unfiled rows before the fixing ones.
      list = [list[1]!, fixing];
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(cardTitles(v)).toEqual(["Second", "Retry the Linear sync"]));
    });

    it("Fix here when the latest run of the watch is queued with no worktree yet: the note says that the fix goes to the next run", async ({
      signal,
    }) => {
      const user = setupUser(signal);
      const fixing = extraction({ status: "fixing" });
      // The runs are newest first: the queued handoff, then the done dev run.
      const runs = async () => [
        run({ id: "r2", watchId: "w1", kind: "handoff" }),
        run({ watchId: "w1", kind: "dev", status: "done", worktree: "/repos/wt-12" }),
      ];
      const client = fakeClient({ allExtractions: async () => [extraction()], fixHere: async () => fixing, watches: async () => [watch()], runs });
      const v = view(client, "/inbox/extractions");
      const card = await within(page(v)).findByRole("article", { name: "Retry the Linear sync" });
      const fix = await within(card).findByRole("button", { name: "Fix here" });
      expect(fix).toHaveAccessibleDescription("The latest run of the watch has no worktree yet. Fix here goes to the next run.");
      await user.click(fix);
      expect(await within(card).findByText("fixing")).toBeInTheDocument();
    });

    it("Fix here is disabled when the latest run of the watch is a queued answer run", async () => {
      const runs = async () => [
        run({ id: "r2", watchId: "w1", kind: "answer" }),
        run({ watchId: "w1", kind: "dev", status: "done", worktree: "/repos/wt-12" }),
      ];
      const v = view(fakeClient({ allExtractions: async () => [extraction()], watches: async () => [watch()], runs }), "/inbox/extractions");
      const card = await within(page(v)).findByRole("article", { name: "Retry the Linear sync" });
      await within(card).findByRole("button", { name: "Drop" });
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
    });

    it("File: the card stays in its place until the next load, then the order of the api shows", async ({ signal }) => {
      const user = setupUser(signal);
      let list = [extraction(), extraction({ id: "e2", title: "Second", createdAt: "2026-10-20T10:01:00.000Z" })];
      const filing = { ...list[0]!, filing: true };
      const v = view(fakeClient({ allExtractions: async () => list, fileExtraction: async () => filing, ...worktree }), "/inbox/extractions");
      const [first] = await within(page(v)).findAllByRole("article");
      await user.click(within(first!).getByRole("button", { name: "File" }));
      await user.click(within(first!).getByRole("button", { name: "File to Linear" }));
      expect(await within(first!).findByText("filing")).toBeInTheDocument();
      expect(cardTitles(v)).toEqual(["Retry the Linear sync", "Second"]);
      // The runner linked the issue: the row is filed and leaves the Open tab. A new row comes first.
      list = [extraction({ id: "e3", title: "Third", createdAt: "2026-10-20T11:00:00.000Z" }), list[1]!];
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(cardTitles(v)).toEqual(["Third", "Second"]));
    });
  });

  it("loads the page and the nav count again on a change of the extractions", async () => {
    let list = [extraction()];
    const v = view(fakeClient({ allExtractions: async () => list, watches: async () => [watch()] }), "/inbox/extractions");
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*1\s*open$/ })).toBeInTheDocument();
    expect(await within(page(v)).findAllByRole("article")).toHaveLength(1);
    list = [extraction({ id: "e2", title: "Second" }), ...list];
    await act(async () => changes.change("extractions"));
    expect(await within(side).findByRole("link", { name: /^Extractions\s*2\s*open$/ })).toBeInTheDocument();
    expect(await within(page(v)).findByRole("heading", { name: "Second" })).toBeInTheDocument();
  });

  it("files a dropped extraction of an open watch, and shows no File on a dropped extraction of a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const e = extraction({ status: "dropped" });
    const client = fakeClient({
      allExtractions: async () => [e, extraction({ id: "e2", watchId: "w2", title: "Done watch", status: "dropped" })],
      watches: async () => [watch(), watch({ id: "w2", issue: "WT-13", doneAt: "2026-10-21T10:00:00.000Z" })],
      fileExtraction: async () => ({ ...e, status: "unfiled", filing: true, decidedBy: "user" }),
    });
    const v = view(client, "/inbox/extractions");
    await user.click(await within(page(v)).findByRole("tab", { name: "Processed" }));
    const [open, done] = await within(page(v)).findAllByRole("article");
    await user.click(await within(open!).findByRole("button", { name: "File" }));
    expect(within(done!).queryByRole("button", { name: "File" })).toBeNull();
    await user.click(within(open!).getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", { title: e.title, body: e.body, team: e.team });
    expect(await within(open!).findByText("filing")).toBeInTheDocument();
  });

  it("shows Jev and the probability of the action on an extraction that Jev decided, and nothing for the user", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", status: "dropped", decidedBy: "jev", hint: extractionHint() }),
          extraction({ id: "e2", title: "Second", status: "dropped", decidedBy: "user", hint: extractionHint() }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    await user.click(await within(page(v)).findByRole("tab", { name: "Processed" }));
    const [jev, mine] = await within(page(v)).findAllByRole("article");
    expect(within(jev!).getByText(/^Decided by/).parentElement?.textContent).toBe("Decided by Jev, Jev hint 94%");
    expect(within(mine!).queryByText(/^Decided by/)).toBeNull();
  });

  it("shows Watch Tower on an extraction that the merge filed", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", status: "filed", issue: "WT-50", decidedBy: "watchtower", hint: extractionHint() }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    await user.click(await within(page(v)).findByRole("tab", { name: "Processed" }));
    const [card] = await within(page(v)).findAllByRole("article");
    expect(within(card!).getByText(/^Decided by/).parentElement?.textContent).toBe("Decided by Watch Tower");
  });

  it("shows the overseer on an extraction that the overseer decided, and the user via the overseer (ADR 0040)", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", status: "dropped", decidedBy: "overseer", decidedVia: "overseer" }),
          extraction({ id: "e2", status: "dropped", decidedBy: "user", decidedVia: "overseer" }),
          extraction({ id: "e3", status: "dropped", decidedBy: "user", decidedVia: null }),
        ],
        watches: async () => [watch()],
      }),
      "/inbox/extractions",
    );
    await user.click(await within(page(v)).findByRole("tab", { name: "Processed" }));
    const [overseer, onBehalf, own] = await within(page(v)).findAllByRole("article");
    expect(within(overseer!).getByText(/^Decided/).parentElement?.textContent).toBe("Decided by the overseer");
    expect(within(onBehalf!).getByText(/^Decided/).parentElement?.textContent).toBe("Decided by the user, via the overseer");
    expect(within(own!).queryByText(/^Decided/)).toBeNull();
  });

  it("shows the empty state of each tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/inbox/extractions");
    expect(await within(page(v)).findByText("No open extractions.")).toBeInTheDocument();
    await user.click(within(page(v)).getByRole("tab", { name: "Processed" }));
    expect(await within(page(v)).findByText("No processed extractions.")).toBeInTheDocument();
  });

  describe("the drafts of the open forms", () => {
    type User = ReturnType<typeof setupUser>;
    const tab = (v: View, name: string) => within(page(v)).getByRole("tab", { name });
    const card = async (v: View, name: string) => (await within(page(v)).findByRole("heading", { name })).closest("article") as HTMLElement;
    const fields = (c: HTMLElement) => ({
      title: (within(c).getByLabelText("Title") as HTMLInputElement).value,
      body: (within(c).getByLabelText("Body") as HTMLTextAreaElement).value,
      team: (within(c).getByLabelText("Team") as HTMLSelectElement).value,
    });
    // Opens the form of the action on the card and edits each field.
    const edit = async (user: User, c: HTMLElement, action: string, title: string) => {
      await user.click(within(c).getByRole("button", { name: action }));
      await user.clear(within(c).getByLabelText("Title"));
      await user.type(within(c).getByLabelText("Title"), title);
      await user.type(within(c).getByLabelText("Body"), " more");
      await user.selectOptions(within(c).getByLabelText("Team"), "NS");
    };
    const roundTrip = async (v: View, user: User) => {
      await user.click(tab(v, "Processed"));
      await within(page(v)).findByText("No processed extractions.");
      await user.click(tab(v, "Open"));
    };
    const open = (rows: () => ReturnType<typeof extraction>[], more: Parameters<typeof fakeClient>[0] = {}) => {
      const client = fakeClient({
        listExtractions: async ({ status } = {}) => ({ items: rows().filter((e) => !status || status.includes(e.status)), next: null }),
        watches: async () => [watch()],
        // The team picker lists the teams of GET /runners (WT-794).
        runners: async () => [runnerState("NS")],
        ...more,
      });
      return { client, v: view(client, "/inbox/extractions") };
    };

    it("lists WT first, then the teams of GET /runners, and keeps the team of the extraction", async ({ signal }) => {
      const user = setupUser(signal);
      // CD has a row of GET /teams and no runner: a file to it gets 400, so the picker does not list it (WT-1150).
      const teams = async () => teamRowsOf([{ team: "CD" }, { team: "NS" }, { team: "OPS" }, { team: "WT" }]);
      const { v } = open(() => [extraction({ team: "AB" })], { runners: async () => [runnerState("NS"), runnerState("OPS")], teams });
      const c = await card(v, "Retry the Linear sync");
      await user.click(within(c).getByRole("button", { name: "File" }));
      const select = within(c).getByLabelText("Team") as HTMLSelectElement;
      await within(select).findByRole("option", { name: "OPS" });
      expect([...select.options].map((o) => o.value)).toEqual(["WT", "NS", "OPS", "AB"]);
      expect(select.value).toBe("AB");
    });

    it("says that it could not load the teams when GET /runners fails, and lists WT and the team of the extraction", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction({ team: "AB" })], { runners: async () => Promise.reject(new Error("GET /runners failed")) });
      const c = await card(v, "Retry the Linear sync");
      await user.click(within(c).getByRole("button", { name: "File" }));
      const status = await within(c).findByText("Could not load the teams: the list has only WT and the team of the extraction.");
      expect(status).toHaveAttribute("role", "status");
      const select = within(c).getByLabelText("Team") as HTMLSelectElement;
      expect([...select.options].map((o) => o.value)).toEqual(["WT", "AB"]);
      expect(select.value).toBe("AB");
    });

    it("opens the form again with its draft after a change of tab, and leaves the focus on the tab", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction({ body: "The body" })]);
      await edit(user, await card(v, "Retry the Linear sync"), "Scope", "My draft");
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      expect(fields(c)).toEqual({ title: "My draft", body: "The body more", team: "NS" });
      expect(within(c).getByRole("button", { name: "File and scope" })).toBeInTheDocument();
      expect(tab(v, "Open")).toHaveFocus();
    });

    it("opens the form again with its draft after Older and Newer, and leaves the focus on the page title", async ({ signal }) => {
      const user = setupUser(signal);
      const client = fakeClient({
        listExtractions: async ({ cursor } = {}) =>
          cursor === undefined
            ? { items: [extraction({ id: "e1", title: "e1" })], next: "c1" }
            : { items: [extraction({ id: "e2", title: "e2" })], next: null },
        watches: async () => [watch()],
        runners: async () => [runnerState("NS")],
      });
      const v = view(client, "/inbox/extractions");
      await edit(user, await card(v, "e1"), "Dev", "My draft");
      await user.click(within(page(v)).getByRole("button", { name: "Older" }));
      await card(v, "e2");
      await user.click(within(page(v)).getByRole("button", { name: "Newer" }));
      const c = await card(v, "e1");
      expect(fields(c)).toEqual({ title: "My draft", body: extraction().body + " more", team: "NS" });
      expect(within(c).getByRole("button", { name: "File and dev" })).toBeInTheDocument();
      // The Older and Newer buttons go with their page, so the page title has the focus.
      expect(v.getByRole("heading", { level: 1, name: "Extractions" })).toHaveFocus();
    });

    it("moves the focus to the title of a new form", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction()]);
      const c = await card(v, "Retry the Linear sync");
      await user.click(within(c).getByRole("button", { name: "File" }));
      expect(within(c).getByLabelText("Title")).toHaveFocus();
    });

    it("keeps the form and its draft on a live load of the shown page", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = open(() => [extraction()]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      const loads = client.extractions.list.mock.calls.length;
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(client.extractions.list.mock.calls.length).toBeGreaterThan(loads));
      expect(fields(await card(v, "Retry the Linear sync"))).toEqual({ title: "My draft", body: extraction().body + " more", team: "NS" });
      // The live load also keeps the draft of the page.
      await roundTrip(v, user);
      expect(fields(await card(v, "Retry the Linear sync"))).toEqual({ title: "My draft", body: extraction().body + " more", team: "NS" });
    });

    it("moves the focus to the title of a new form after Cancel of the form of a draft", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction()]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      await user.click(within(c).getByRole("button", { name: "Cancel" }));
      await user.click(within(c).getByRole("button", { name: "File" }));
      expect(within(c).getByLabelText("Title")).toHaveFocus();
    });

    it("drops the draft on Cancel: the next open starts from the extraction", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction()]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await user.click(within(page(v)).getByRole("button", { name: "Cancel" }));
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      expect(within(c).queryByLabelText("Title")).toBeNull();
      await user.click(within(c).getByRole("button", { name: "File" }));
      expect(fields(c)).toEqual({ title: extraction().title, body: extraction().body, team: extraction().team });
    });

    it("drops the draft when the send succeeds", async ({ signal }) => {
      const user = setupUser(signal);
      // The runner stops the filing: the row is unfiled again, so the card could open a form.
      const { v } = open(() => [extraction()], { fileExtraction: async () => extraction({ filing: true }) });
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await user.click(within(page(v)).getByRole("button", { name: "File to Linear" }));
      await within(page(v)).findByText("filing");
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      expect(within(c).getByRole("button", { name: "File" })).toBeInTheDocument();
      expect(within(c).queryByLabelText("Title")).toBeNull();
    });

    it("keeps the draft with the error when the send fails", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction()], { fileExtraction: async () => Promise.reject(new Error("Linear is down")) });
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await user.click(within(page(v)).getByRole("button", { name: "File to Linear" }));
      const c = await card(v, "Retry the Linear sync");
      expect(await within(c).findByRole("alert")).toHaveTextContent("Could not change the extraction: Linear is down");
      expect(fields(c).title).toBe("My draft");
      await roundTrip(v, user);
      expect(fields(await card(v, "Retry the Linear sync"))).toEqual({ title: "My draft", body: extraction().body + " more", team: "NS" });
    });

    describe("a send that a change of tab interrupts", () => {
      // The answer of the api comes when the test settles it.
      const deferred = () => {
        let settle!: { resolve: (e: ReturnType<typeof extraction>) => void; reject: (err: Error) => void };
        const promise = new Promise<ReturnType<typeof extraction>>((resolve, reject) => (settle = { resolve, reject }));
        return { promise, ...settle };
      };
      const sendAndLeave = async (user: User) => {
        const answer = deferred();
        const { client, v } = open(() => [extraction()], { fileExtraction: () => answer.promise });
        await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
        await user.click(within(page(v)).getByRole("button", { name: "File to Linear" }));
        await user.click(tab(v, "Processed"));
        await within(page(v)).findByText("No processed extractions.");
        return { answer, client, v };
      };

      it("shows the send on the card that mounts again, and its success", async ({ signal }) => {
        const user = setupUser(signal);
        const { answer, client, v } = await sendAndLeave(user);
        await user.click(tab(v, "Open"));
        const c = await card(v, "Retry the Linear sync");
        expect(within(c).getByRole("button", { name: "Filing…" })).toBeDisabled();
        expect(within(c).getByLabelText("Title")).toBeDisabled();
        expect(fields(c).title).toBe("My draft");
        await act(async () => answer.resolve(extraction({ filing: true })));
        await waitFor(() => expect(within(c).queryByLabelText("Title")).toBeNull());
        expect(within(c).getByText("filing")).toBeInTheDocument();
        expect(within(c).getByRole("status")).toHaveTextContent("The extraction is filing.");
        // The focus is on the tab, out of the card, so it stays there.
        expect(tab(v, "Open")).toHaveFocus();
        expect(client.extractions.file).toHaveBeenCalledTimes(1);
      });

      it("leaves the focus on the control of the user when the send succeeds after a change of tab", async ({ signal }) => {
        const user = setupUser(signal);
        const answer = deferred();
        const { v } = open(() => [extraction({ id: "e1", title: "e1" }), extraction({ id: "e2", title: "e2" })], { fileExtraction: () => answer.promise });
        await edit(user, await card(v, "e1"), "File", "My draft");
        await user.click(within(page(v)).getByRole("button", { name: "File to Linear" }));
        await roundTrip(v, user);
        const second = await card(v, "e2");
        await user.click(within(second).getByRole("button", { name: "File" }));
        await user.type(within(second).getByLabelText("Title"), " more");
        await act(async () => answer.resolve(extraction({ id: "e1", title: "e1", filing: true })));
        const first = await card(v, "e1");
        await waitFor(() => expect(within(first).queryByLabelText("Title")).toBeNull());
        expect(within(first).getByRole("status")).toHaveTextContent("The extraction is filing.");
        expect(within(second).getByLabelText("Title")).toHaveFocus();
        expect(within(second).getByLabelText("Title")).toHaveValue("e2 more");
      });

      it("shows the error and the draft on the card that mounts again, when the send fails", async ({ signal }) => {
        const user = setupUser(signal);
        const { answer, v } = await sendAndLeave(user);
        await act(async () => answer.reject(new Error("Linear is down")));
        await user.click(tab(v, "Open"));
        const c = await card(v, "Retry the Linear sync");
        expect(within(c).getByRole("alert")).toHaveTextContent("Could not change the extraction: Linear is down");
        expect(fields(c)).toEqual({ title: "My draft", body: extraction().body + " more", team: "NS" });
        expect(within(c).getByRole("button", { name: "File to Linear" })).toBeEnabled();
      });

      it("shows the filing row with no form on the card that mounts again, and drops the draft after the success", async ({ signal }) => {
        const user = setupUser(signal);
        const answer = deferred();
        // As the api does, the list gives the row as filing after the POST of the file.
        let filing = false;
        const { client, v } = open(() => [extraction({ filing })], {
          fileExtraction: () => {
            filing = true;
            return answer.promise;
          },
        });
        await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
        await user.click(within(page(v)).getByRole("button", { name: "File to Linear" }));
        await roundTrip(v, user);
        const c = await card(v, "Retry the Linear sync");
        expect(within(c).getByText("filing")).toBeInTheDocument();
        expect(within(c).queryByLabelText("Title")).toBeNull();
        await act(async () => answer.resolve(extraction({ filing: true })));
        await waitFor(() => expect(within(c).getByRole("status")).toHaveTextContent("The extraction is filing."));
        expect(client.extractions.file).toHaveBeenCalledTimes(1);
        // The runner stops the filing: the row is unfiled again. The draft is gone, so no form opens.
        filing = false;
        await roundTrip(v, user);
        const again = await card(v, "Retry the Linear sync");
        await within(again).findByRole("button", { name: "File" });
        expect(within(again).queryByLabelText("Title")).toBeNull();
      });

      it("drops the draft when the send succeeds while the card does not mount", async ({ signal }) => {
        const user = setupUser(signal);
        const { answer, v } = await sendAndLeave(user);
        await act(async () => answer.resolve(extraction({ filing: true })));
        await user.click(tab(v, "Open"));
        const c = await card(v, "Retry the Linear sync");
        await within(c).findByRole("button", { name: "File" });
        expect(within(c).queryByLabelText("Title")).toBeNull();
      });
    });

    it("drops the draft when a load closes the form, with the announcement and the focus as before", async ({ signal }) => {
      const user = setupUser(signal);
      let status: "unfiled" | "fixing" = "unfiled";
      const { v } = open(() => [extraction({ status })]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      // Another tab starts a fix, then puts it back to unfiled.
      status = "fixing";
      await act(async () => changes.change("extractions"));
      const c = await card(v, "Retry the Linear sync");
      await waitFor(() => expect(within(c).queryByLabelText("Title")).toBeNull());
      expect(within(c).getByRole("status")).toHaveTextContent("The extraction is fixing in another tab.");
      expect(within(c).getByRole("heading")).toHaveFocus();
      status = "unfiled";
      await act(async () => changes.change("extractions"));
      await within(c).findByRole("button", { name: "File" });
      await roundTrip(v, user);
      expect(within(await card(v, "Retry the Linear sync")).queryByLabelText("Title")).toBeNull();
    });

    it("leaves the focus on the tab when a load closes the form of a draft", async ({ signal }) => {
      const user = setupUser(signal);
      let dropped = false;
      const row = () => (dropped ? extraction({ status: "dropped", decidedBy: "jev", decidedAt: "2026-10-21T10:00:00.000Z" }) : extraction());
      const { v } = open(() => [row()], { getExtraction: async () => row() });
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      expect(fields(c).title).toBe("My draft");
      expect(tab(v, "Open")).toHaveFocus();
      // Jev drops the extraction. It leaves the Open tab, and the page holds the card until the form closes.
      dropped = true;
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(within(c).queryByLabelText("Title")).toBeNull());
      expect(within(c).getByRole("status")).toHaveTextContent("The extraction is dropped by Jev.");
      expect(tab(v, "Open")).toHaveFocus();
    });

    it.for([
      { decidedBy: "overseer", decidedVia: "overseer", words: "The extraction is dropped by the overseer." },
      { decidedBy: "user", decidedVia: "overseer", words: "The extraction is dropped by the user, via the overseer." },
    ] as const)("announces a drop with decidedBy $decidedBy and decidedVia $decidedVia after a load: $words", async ({ decidedBy, decidedVia, words }, { signal }) => {
      const user = setupUser(signal);
      let dropped = false;
      const row = () => (dropped ? extraction({ status: "dropped", decidedBy, decidedVia, decidedAt: "2026-10-21T10:00:00.000Z" }) : extraction());
      const { v } = open(() => [row()], { getExtraction: async () => row() });
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await roundTrip(v, user);
      const c = await card(v, "Retry the Linear sync");
      dropped = true;
      await act(async () => changes.change("extractions"));
      await waitFor(() => expect(within(c).queryByLabelText("Title")).toBeNull());
      expect(within(c).getByRole("status")).toHaveTextContent(words);
    });

    it("leaves the focus in the form of another card when a load closes the form of a card", async ({ signal }) => {
      const user = setupUser(signal);
      let status: "unfiled" | "fixing" = "unfiled";
      const { v } = open(() => [extraction({ id: "e1", title: "e1", status }), extraction({ id: "e2", title: "e2" })]);
      await edit(user, await card(v, "e1"), "File", "My draft");
      const second = await card(v, "e2");
      await user.click(within(second).getByRole("button", { name: "File" }));
      await user.type(within(second).getByLabelText("Title"), " more");
      // Another tab starts a fix of e1.
      status = "fixing";
      await act(async () => changes.change("extractions"));
      const first = await card(v, "e1");
      await waitFor(() => expect(within(first).queryByLabelText("Title")).toBeNull());
      expect(within(first).getByRole("status")).toHaveTextContent("The extraction is fixing in another tab.");
      expect(within(second).getByLabelText("Title")).toHaveFocus();
      expect(within(second).getByLabelText("Title")).toHaveValue("e2 more");
    });

    it("opens no form and drops the draft when a card mounts with a draft but can no longer file", async ({ signal }) => {
      const user = setupUser(signal);
      let status: "unfiled" | "fixing" = "unfiled";
      const { v } = open(() => [extraction({ status })]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      await user.click(tab(v, "Processed"));
      await within(page(v)).findByText("No processed extractions.");
      // Another tab starts a fix while the card does not mount.
      status = "fixing";
      await user.click(tab(v, "Open"));
      const c = await card(v, "Retry the Linear sync");
      expect(within(c).getByText("fixing")).toBeInTheDocument();
      expect(within(c).queryByLabelText("Title")).toBeNull();
      expect(tab(v, "Open")).toHaveFocus();
      // Back to unfiled: the draft is gone, so no form opens.
      status = "unfiled";
      await roundTrip(v, user);
      const again = await card(v, "Retry the Linear sync");
      await within(again).findByRole("button", { name: "File" });
      expect(within(again).queryByLabelText("Title")).toBeNull();
    });

    it("opens no form and drops the draft when a card mounts with a draft and a new status that can file", async ({ signal }) => {
      const user = setupUser(signal);
      let dropped = false;
      const { v } = open(() => [dropped ? extraction({ status: "dropped", decidedBy: "jev", decidedAt: "2026-10-21T10:00:00.000Z" }) : extraction()]);
      await edit(user, await card(v, "Retry the Linear sync"), "Scope", "My draft");
      // Jev drops the extraction while the card does not mount. The dropped card in an open watch has File.
      dropped = true;
      await user.click(tab(v, "Processed"));
      const c = await card(v, "Retry the Linear sync");
      expect(within(c).getByText("dropped")).toBeInTheDocument();
      await within(c).findByRole("button", { name: "File" });
      expect(within(c).queryByLabelText("Title")).toBeNull();
      expect(within(c).queryByRole("button", { name: "File and scope" })).toBeNull();
      expect(tab(v, "Processed")).toHaveFocus();
      // Back to unfiled: the draft is gone, so no form opens.
      dropped = false;
      await user.click(tab(v, "Open"));
      const again = await card(v, "Retry the Linear sync");
      await within(again).findByRole("button", { name: "File" });
      expect(within(again).queryByLabelText("Title")).toBeNull();
    });

    it("drops the drafts when the user leaves the Extractions route", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction()]);
      await edit(user, await card(v, "Retry the Linear sync"), "File", "My draft");
      const side = v.getByRole("navigation", { name: "Main" });
      await user.click(within(side).getByRole("button", { name: "More" }));
      await user.click(within(side).getByRole("link", { name: "Events" }));
      await waitFor(() => expect(v.queryByRole("region", { name: "Extractions" })).toBeNull());
      await user.click(within(side).getByRole("link", { name: /^Extractions/ }));
      const c = await card(v, "Retry the Linear sync");
      expect(within(c).queryByLabelText("Title")).toBeNull();
    });

    it("keeps the draft of each card", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = open(() => [extraction({ id: "e1", title: "e1" }), extraction({ id: "e2", title: "e2", team: "NS" })]);
      await edit(user, await card(v, "e1"), "Scope", "First draft");
      await user.click(within(await card(v, "e2")).getByRole("button", { name: "File" }));
      await user.clear(within(await card(v, "e2")).getByLabelText("Title"));
      await user.type(within(await card(v, "e2")).getByLabelText("Title"), "Second draft");
      await roundTrip(v, user);
      const first = await card(v, "e1");
      const second = await card(v, "e2");
      expect(fields(first)).toEqual({ title: "First draft", body: extraction().body + " more", team: "NS" });
      expect(within(first).getByRole("button", { name: "File and scope" })).toBeInTheDocument();
      expect(fields(second)).toEqual({ title: "Second draft", body: extraction().body, team: "NS" });
      expect(within(second).getByRole("button", { name: "File to Linear" })).toBeInTheDocument();
    });
  });

  describe("the Jev hint", () => {
    // An open watch whose latest run has a worktree, so the card has Fix here.
    const withHint = (hint: ReturnType<typeof extractionHint> | null, worktree: string | null = "/repos/wt-12") =>
      fakeClient({
        allExtractions: async () => [extraction({ hint })],
        watches: async () => [watch()],
        runs: async () => [run({ watchId: "w1", worktree })],
      });

    const buttons = async (v: View) => {
      const card = await within(page(v)).findByRole("article");
      await waitFor(() => expect(within(card).getAllByRole("button")).toHaveLength(6));
      return within(card)
        .getAllByRole("button")
        .map((b) => [b.textContent, b.className]);
    };

    it("shows the percent of each action, and the answer is the primary button", async () => {
      const v = view(withHint(extractionHint()), "/inbox/extractions");
      expect(await buttons(v)).toEqual([
        ["Drop, Jev hint 94%", "primary"],
        ["Fix here, Jev hint 2%", "secondary"],
        ["Scope, Jev hint 1%", "secondary"],
        ["Dev, Jev hint 1%", "secondary"],
        ["File, Jev hint 2%", "secondary"],
        ["Chat", "secondary"],
      ]);
    });

    it("keeps File primary when the hint has no answer", async () => {
      const hint = extractionHint({ answer: null, probabilities: { file: 0.5, drop: 0.2, fix: 0.1, scope: 0.1, dev: 0.1 } });
      const v = view(withHint(hint), "/inbox/extractions");
      expect((await buttons(v)).filter(([, c]) => c === "primary")).toEqual([["File, Jev hint 50%", "primary"]]);
    });

    it("shows Fix here disabled with its percent without a worktree, and File is primary when the answer is fix", async () => {
      const hint = extractionHint({ answer: "fix", probabilities: { file: 0.02, drop: 0.02, fix: 0.93, scope: 0.02, dev: 0.01 } });
      const v = view(withHint(hint, null), "/inbox/extractions");
      const card = await within(page(v)).findByRole("article");
      await within(card).findByRole("button", { name: /^File/ });
      const fix = within(card).getByRole("button", { name: /Fix here/ });
      expect(fix).toBeDisabled();
      expect(fix.textContent).toContain("93%");
      expect(within(card).getByRole("button", { name: /^File/ }).className).toBe("primary");
    });

    it("runs the action that the user picks, also when it is not the answer", async ({ signal }) => {
      const user = setupUser(signal);
      const client = withHint(extractionHint());
      const v = view(client, "/inbox/extractions");
      await user.click(await within(page(v)).findByRole("button", { name: /^File/ }));
      expect(within(page(v)).getByRole("button", { name: "File to Linear" })).toBeInTheDocument();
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

describe("the new count on the extractions page", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces the new count of the unfiled extractions when a poll adds one, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = [extraction(), extraction({ id: "e4", title: "Fixing", status: "fixing" })];
    const client = fakeClient({ allExtractions: async () => all, watches: async () => [watch()] });
    const v = view(client, "/inbox/extractions");
    await within(page(v)).findByRole("heading", { name: "Retry the Linear sync" });
    const status = within(page(v)).getByRole("status", { name: "New extractions" });
    // The first load announces nothing.
    expect(status).toBeEmptyDOMElement();

    // A new fixing extraction is not unfiled, so the count does not change.
    all = [...all, extraction({ id: "e5", title: "Other fixing", status: "fixing" })];
    await reload();
    await within(page(v)).findByRole("heading", { name: "Other fixing" });
    expect(status).toBeEmptyDOMElement();

    all = [extraction({ id: "e2", title: "Newer", createdAt: "2026-10-20T11:00:00.000Z" }), ...all];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 unfiled extractions, 1 new."));

    const changed = watchChanges(status);
    const loads = client.extractions.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.extractions.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed()).toBe(0);
  });

  it("clears the new count, and announces nothing, when a poll takes the new extraction out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = [extraction()];
    const v = view(fakeClient({ allExtractions: async () => all, watches: async () => [watch()] }), "/inbox/extractions");
    await within(page(v)).findByRole("heading", { name: "Retry the Linear sync" });
    const status = within(page(v)).getByRole("status", { name: "New extractions" });

    all = [extraction({ id: "e2", title: "Newer", createdAt: "2026-10-20T11:00:00.000Z" }), extraction()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 unfiled extractions, 1 new."));

    const added = watchAdditions(status);
    all = [extraction()];
    await reload();
    await waitFor(() => expect(within(page(v)).queryByRole("heading", { name: "Newer" })).not.toBeInTheDocument());
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });
});
