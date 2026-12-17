import { render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ApiRequestError, type Watch } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesProvider } from "../../changes.tsx";
import { ClientProvider, type WebClient } from "../../client.tsx";
import { IssueTitlesProvider } from "../../issueTitles.tsx";
import { OpenWatchesProvider } from "../../openWatches.tsx";
import { formatRelative } from "../../time.ts";
import { changes, fakeClient, InTeam, reload, type View } from "../../test/render.tsx";
import { inProgressWatch, issue, watch } from "../../test/fixtures.ts";
import { WatchHeader } from "./WatchHeader.tsx";

afterEach(() => {
  vi.useRealTimers();
});

// The header with the watch that the page loaded, or undefined before its load ends. The tests of the controls in the
// header, of the tabs and of the loads of the page are in WatchPage.test.tsx.
const pr = "https://github.com/buzdyk/watchtower/pull/9";
const created = "2026-10-20T10:00:00.000Z";
const titled = issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" });

function show(client: WebClient, shown: Watch | undefined, path = "/wt/watches/w1") {
  const tree = (w: Watch | undefined) => (
    <ClientProvider client={client}>
      <ChangesProvider source={changes}>
        <MemoryRouter initialEntries={[path]}>
          <InTeam>
            <IssueTitlesProvider>
            <OpenWatchesProvider>
              <WatchHeader watchId="w1" watch={w} doneLine={<p>Watch done line</p>}>
                <p>The children</p>
              </WatchHeader>
            </OpenWatchesProvider>
            </IssueTitlesProvider>
          </InTeam>
        </MemoryRouter>
      </ChangesProvider>
    </ClientProvider>
  );
  const r = render(tree(shown));
  return { v: within(r.container) as View, rerender: (w: Watch | undefined) => r.rerender(tree(w)) };
}

const status = (v: View) => v.queryByText((_, el) => el?.tagName === "P" && /^Linear status /.test(el.textContent ?? ""));
const startLine = (v: View) => v.queryByText((_, el) => el?.tagName === "P" && /^Started /.test(el.textContent ?? ""));
const items = (list: HTMLElement) => within(list).getAllByRole("listitem").map((li) => li.textContent);

describe("the heading before the load of the watch", () => {
  // The watch w1 is on WT-12. The open watches of the team give the issue of the watch before the load ends.
  it.each([
    ["the header of its issue for a watch of the open watches", "w1", "Store the agent messages"],
    ["Watch for another watch", "w2", "Watch"],
  ])("shows %s", async (_, listed, name) => {
    const client = fakeClient({
      inProgress: async () => [inProgressWatch({ id: listed })],
      issues: async () => [titled],
      getIssue: () => new Promise<never>(() => {}),
    });
    const { v } = show(client, undefined);
    await waitFor(() => expect(client.inProgress.list).toHaveBeenCalled());
    expect(await v.findByRole("heading", { level: 1, name })).toHaveAttribute("id", "page-title");
  });

  it("keeps the text of the heading of an open watch when the load of the watch ends", async () => {
    const client = fakeClient({ inProgress: async () => [inProgressWatch()], issues: async () => [titled], getIssue: async () => titled });
    const { v, rerender } = show(client, undefined);
    const before = (await v.findByRole("heading", { level: 1, name: "Store the agent messages" })).textContent;
    rerender(watch());
    expect(v.getByRole("heading", { level: 1 }).textContent).toBe(before);
  });
});

describe("the issue in the header", () => {
  it("shows the title, an issue icon link and the Linear status of the issue", async () => {
    const client = fakeClient({ getIssue: async () => titled });
    const { v } = show(client, watch());
    const heading = await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    expect(within(heading).queryByRole("link")).not.toBeInTheDocument();
    const link = v.getByRole("link", { name: "Issue WT-12" });
    expect(link).toHaveAttribute("href", "/wt/issues/WT-12");
    expect(link).not.toHaveAttribute("target");
    expect(link).toHaveTextContent(/^$/);
    expect(status(v)).toHaveTextContent(/^Linear status In Progress$/);
    expect(client.issues.get).toHaveBeenCalledWith("WT-12");
    expect(v.queryByRole("list", { name: "Blocked by" })).not.toBeInTheDocument();
    expect(startLine(v)).toBeNull();
    expect(v.queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
  });

  it.each([
    [
      "open, Done or Canceled",
      [
        { key: "NS-4", title: null, status: "Done", closedAt: "2026-10-20T08:00:00.000Z" },
        { key: "OPS-2", title: null, status: "Canceled", closedAt: "2026-10-20T09:00:00.000Z" },
        { key: "WT-11", title: null, status: "In Progress", closedAt: null },
      ],
      ["NS-4 Done", "OPS-2 Canceled", "WT-11 open"],
      "OPS-2",
    ],
    [
      "a closed blocker with no status name as closed, and one with a status name by that name",
      [
        { key: "NS-5", title: null, status: "", closedAt: "2026-10-20T08:00:00.000Z" },
        { key: "NS-6", title: null, status: "Shipped", closedAt: "2026-10-20T09:00:00.000Z" },
      ],
      ["NS-5 closed", "NS-6 Shipped"],
      "NS-5",
    ],
    ["a digit in the team key", [{ key: "AB2-3", title: null, status: "In Progress", closedAt: null }], ["AB2-3 open"], "AB2-3"],
  ])("shows the blockers with the status of each: %s", async (_, blockers, texts, linked) => {
    const { v } = show(fakeClient({ getIssue: async () => issue({ key: "WT-12", blockers }) }), watch());
    const list = await v.findByRole("list", { name: "Blocked by" });
    expect(items(list)).toEqual(texts);
    expect(within(list).getByRole("link", { name: linked })).toHaveAttribute("href", `/issues/${linked}`);
  });

  it("shows only the key when the issue is not synced", async () => {
    const client = fakeClient();
    const { v } = show(client, watch());
    await waitFor(() => expect(client.issues.get).toHaveBeenCalledWith("WT-12"));
    const heading = await v.findByRole("heading", { level: 1, name: "WT-12" });
    expect(heading).toHaveTextContent(/^WT-12$/);
    expect(v.getByRole("link", { name: "Issue WT-12" })).toHaveAttribute("href", "/issues/WT-12");
    expect(status(v)).not.toBeInTheDocument();
    expect(v.queryByText("could not load")).not.toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["the key", [], "WT-12 could not load"],
    ["the title of the issue titles", [titled], "Store the agent messages could not load"],
  ])("marks %s when the issue does not load", async (_, listed, name) => {
    const client = fakeClient({
      issues: async () => listed,
      getIssue: () => Promise.reject(new ApiRequestError(500, { error: "the store is down" })),
    });
    const { v } = show(client, watch());
    expect(await v.findByRole("heading", { level: 1, name })).toBeInTheDocument();
    expect(status(v)).not.toBeInTheDocument();
  });

  it("keeps the last issue when a later load fails, and shows only the key when a later load answers 404", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail: number | null = null;
    const { v } = show(
      fakeClient({
        getIssue: async () => {
          if (fail) throw new ApiRequestError(fail, { error: "no" });
          return titled;
        },
      }),
      watch(),
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    fail = 500;
    await reload();
    expect(v.getByRole("heading", { level: 1, name: "Store the agent messages" })).toBeInTheDocument();
    expect(status(v)).toHaveTextContent(/^Linear status In Progress$/);
    fail = 404;
    await reload();
    expect(v.getByRole("heading", { level: 1 })).toHaveTextContent(/^WT-12$/);
    expect(status(v)).not.toBeInTheDocument();
  });
});

describe("the PR in the header", () => {
  it.each([
    ["with an issue", {}, "Store the agent messages"],
    ["with no issue", { issue: null }, "Watch"],
  ] as const)("shows the PR of a watch %s as an icon link after the heading, with no issue link in a watch with no issue", async (_, base, title) => {
    const { v } = show(fakeClient({ getIssue: async () => titled }), watch({ ...base, prUrl: pr }));
    const link = await v.findByRole("link", { name: "Pull request #9" });
    expect(link).toHaveTextContent(/^$/);
    expect(link.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(link).toHaveAttribute("href", pr);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    const heading = await v.findByRole("heading", { level: 1, name: title });
    const line = heading.parentElement!;
    expect(line.firstElementChild).toBe(heading);
    expect(line.closest("header")).not.toBeNull();
    const names = within(line).getAllByRole("link").map((a) => a.getAttribute("aria-label"));
    expect(names).toEqual("issue" in base ? ["Pull request #9"] : ["Issue WT-12", "Pull request #9"]);
    // The title line is not a .card-meta, so the icon is 16 px.
    expect(link.querySelector("svg")).toHaveAttribute("width", "16");
  });

  it("shows PR merged after the PR link of an open watch, and not on an open PR or a done watch", async () => {
    const merged = "2026-10-21T11:00:00.000Z";
    const doneLine = (v: View) => v.queryByText("Watch done line");
    for (const base of [{}, { issue: null }]) {
      const open = watch({ ...base, prUrl: pr, prMergedAt: merged });
      const { v, rerender } = show(fakeClient({ getIssue: async () => titled }), open);
      const heading = await v.findByRole("heading", { level: 1, name: "issue" in base ? "Watch" : "Store the agent messages" });
      const link = await v.findByRole("link", { name: "Pull request #9" });
      const badge = await v.findByText("PR merged");
      expect(link.nextElementSibling).toBe(badge);
      expect(badge).toHaveClass("badge-merged");
      expect(badge.parentElement).toBe(heading.parentElement);
      // The done line is the next element after the title line.
      expect(heading.parentElement!.nextElementSibling).toBe(doneLine(v));
      // The merge closed the watch and the user reopened it: the badge shows.
      rerender({ ...open, mergeDoneAt: merged });
      expect(v.getByText("PR merged")).toBeInTheDocument();
      // The user marked the watch done after the merge: the done line shows instead.
      rerender({ ...open, doneAt: merged });
      expect(v.queryByText("PR merged")).not.toBeInTheDocument();
      // The PR is open.
      rerender({ ...open, prMergedAt: null });
      expect(v.queryByText("PR merged")).not.toBeInTheDocument();
      expect(v.getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
    }
  });
});

describe("the start line in the header", () => {
  it.each([
    ["user", null, "Started by the user"],
    ["agent", null, "Started by an agent"],
    ["watchtower", null, "Started by Watchtower"],
    ["overseer", "overseer", "Started by the overseer"],
    ["user", "overseer", "Started by the user, via the overseer"],
  ] as const)("says in the header of a watch with an issue who started it: %s via %s", async (startedBy, startedVia, text) => {
    const { v } = show(fakeClient({ getIssue: async () => titled }), watch({ startedBy, startedVia }));
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    await waitFor(() => expect(startLine(v)).toHaveTextContent(new RegExp(`^${text}$`)));
  });

  it("shows Watch and the date the watch started for a watch without an issue, with the actor when it has one", async () => {
    const client = fakeClient();
    const { v, rerender } = show(client, watch({ issue: null }));
    expect(await v.findByRole("heading", { level: 1, name: "Watch" })).toBeInTheDocument();
    const date = await v.findByText(formatRelative(created));
    expect(date).toHaveAttribute("dateTime", created);
    expect(startLine(v)).toHaveTextContent(`Started ${formatRelative(created)}`);
    expect(client.issues.get).not.toHaveBeenCalled();
    rerender(watch({ issue: null, startedBy: "watchtower" }));
    expect(startLine(v)).toHaveTextContent(`Started by Watchtower ${formatRelative(created)}`);
  });
});
