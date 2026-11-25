import { act, waitFor, within } from "@testing-library/react";
import { ApiRequestError } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchAdditions, watchChanges } from "../test/a11y.ts";
import { ask } from "../test/fixtures.ts";
import { changes, fakeClient, reload, setupUser, view, type View } from "../test/render.tsx";

const page = (v: View) => v.getByRole("region", { name: "Asks" });
const side = (v: View) => v.getByRole("navigation", { name: "Main" });
const closed = "2026-10-20T11:00:00.000Z";

describe("asks page", () => {
  it("lists the open asks of all the watches, newest first, each with a link to its watch", async () => {
    const client = fakeClient({
      allAsks: async () => [
        ask({ id: "k3", title: "Newest", watchId: "w2", watchIssue: "WT-2", watchIssueTitle: "Log in", createdAt: "2026-10-20T12:00:00.000Z" }),
        ask({ id: "k2", title: "Closed", status: "done", closedAt: closed }),
        ask({ id: "k1", title: "Older", createdAt: "2026-10-20T10:00:00.000Z" }),
      ],
    });
    const v = view(client, "/inbox/asks");
    const list = await within(page(v)).findByRole("list", { name: "Asks" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Newest", "Older"]);
    expect(cards.map((c) => within(c).getByRole("link", { name: /^WT-\d/ }).getAttribute("href"))).toEqual(["/wt/watches/w2", "/wt/watches/w1"]);
    expect(within(page(v)).queryByRole("link", { name: "Open the watch" })).not.toBeInTheDocument();
    expect(client.asks.list).toHaveBeenCalledWith({ status: "open", team: "WT" });
  });

  it("shows the action link with its label first in the links, then the line of the watch that asked", async () => {
    const url = "https://github.com/buzdyk/watchtower/pull/12";
    const v = view(fakeClient({ allAsks: async () => [ask({ url, urlLabel: "PR #12" })] }), "/inbox/asks");
    const card = await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    const links = within(card).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["PR #12", url],
      ["WT-1 Sync the issues", "/wt/watches/w1"],
    ]);
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(within(card).getByText(/^Asked by/)).toHaveTextContent(/^Asked by WT-1 Sync the issues · dev$/);
  });

  it("shows Open the page for a url without a label, and no action link for an ask without a url", async () => {
    const v = view(
      fakeClient({
        allAsks: async () => [ask({ id: "k2", title: "With a url", url: "https://linear.app/wt/issue/WT-1" }), ask({ id: "k1", title: "No url" })],
      }),
      "/inbox/asks",
    );
    const withUrl = await within(page(v)).findByRole("article", { name: "With a url" });
    expect(within(withUrl).getByRole("link", { name: "Open the page" })).toHaveAttribute("href", "https://linear.app/wt/issue/WT-1");
    const noUrl = within(page(v)).getByRole("article", { name: "No url" });
    expect(within(noUrl).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-1 Sync the issues"]);
  });

  it("names a watch with no issue Chat, and leaves out the kind when the run has none", async () => {
    const v = view(
      fakeClient({
        allAsks: async () => [
          ask({ id: "k2", title: "From a chat", watchId: "w2", watchIssue: null, watchIssueTitle: null, runKind: "chat" }),
          ask({ id: "k1", title: "No kind", watchIssueTitle: null, runKind: null }),
        ],
      }),
      "/inbox/asks",
    );
    const chat = await within(page(v)).findByRole("article", { name: "From a chat" });
    expect(within(chat).getByText(/^Asked by/)).toHaveTextContent(/^Asked by Chat · chat$/);
    expect(within(chat).getByRole("link", { name: "Chat" })).toHaveAttribute("href", "/watches/w2");
    const noKind = within(page(v)).getByRole("article", { name: "No kind" });
    expect(within(noKind).getByText(/^Asked by/)).toHaveTextContent(/^Asked by WT-1$/);
    expect(within(noKind).getByRole("link", { name: "WT-1" })).toHaveAttribute("href", "/wt/watches/w1");
  });

  it.for([
    ["check", "Release check"],
    ["ops", "Ops"],
  ] as const)("names a watch with no issue by the kind of its run: %s is %s, not Chat", async ([runKind, name]) => {
    const v = view(fakeClient({ allAsks: async () => [ask({ watchId: "w2", watchIssue: null, watchIssueTitle: null, runKind })] }), "/inbox/asks");
    const card = await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getByText(/^Asked by/)).toHaveTextContent(new RegExp(`^Asked by ${name} · ${runKind}$`));
    expect(within(card).queryByRole("link", { name: "Chat" })).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name })).toHaveAttribute("href", "/watches/w2");
  });

  it("names a watch with no issue and no run kind A watch with no issue", async () => {
    const v = view(fakeClient({ allAsks: async () => [ask({ watchId: "w2", watchIssue: null, watchIssueTitle: null, runKind: null })] }), "/inbox/asks");
    const card = await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getByText(/^Asked by/)).toHaveTextContent(/^Asked by A watch with no issue$/);
    expect(within(card).getByRole("link", { name: "A watch with no issue" })).toHaveAttribute("href", "/watches/w2");
  });

  it("shows the count of the open asks in the nav, under Inbox", async () => {
    const v = view(fakeClient({ allAsks: async () => [ask({ id: "k1" }), ask({ id: "k2" })] }), "/");
    const inbox = within(side(v)).getByRole("list", { name: "Inbox" });
    expect(await within(inbox).findByRole("link", { name: /^Asks\s*2\s*open$/ })).toHaveAttribute("href", "/wt/inbox/asks");
  });

  it.for([
    ["Done", "done", "done"],
    ["Dismiss", "dismiss", "dismissed"],
  ] as const)("%s takes the ask out of the list, and the nav count goes down at once", async ([label, method, status], { signal }) => {
    const user = setupUser(signal);
    const open = ask();
    const client = fakeClient({
      allAsks: async () => [open],
      doneAsk: async () => ({ ...open, status: "done", closedAt: closed }),
      dismissAsk: async () => ({ ...open, status: "dismissed", closedAt: closed }),
    });
    const v = view(client, "/inbox/asks");
    expect(await within(side(v)).findByRole("link", { name: /^Asks\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await within(page(v)).findByRole("button", { name: label }));
    expect(client.asks[method]).toHaveBeenCalledWith("k1");
    expect(await within(page(v)).findByText("No open asks.")).toBeInTheDocument();
    // The status of the page has no name. The new count has one.
    expect(within(page(v)).getByRole("status", { name: "" })).toHaveTextContent(`The ask "Merge PR #12" is ${status}.`);
    expect(within(page(v)).getByRole("heading", { level: 1, name: "Asks" })).toHaveFocus();
    expect(within(side(v)).getByRole("link", { name: "Asks" })).toBeInTheDocument();
  });

  it("shows the error of a 409, and keeps the card with its actions", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({ allAsks: async () => [ask()], doneAsk: () => Promise.reject(new ApiRequestError(409, { error: "ask is already dismissed" })) }),
      "/inbox/asks",
    );
    await user.click(await within(page(v)).findByRole("button", { name: "Done" }));
    const card = within(page(v)).getByRole("article", { name: "Merge PR #12" });
    expect(await within(card).findByRole("alert")).toHaveTextContent(/^Could not change the ask: .*ask is already dismissed/);
    expect(within(card).getByRole("button", { name: "Done" })).toBeEnabled();
  });

  it("loads the page and the nav count again on a change of the asks", async () => {
    let list = [ask()];
    const v = view(fakeClient({ allAsks: async () => list }), "/inbox/asks");
    expect(await within(side(v)).findByRole("link", { name: /^Asks\s*1\s*open$/ })).toBeInTheDocument();
    list = [ask({ id: "k2", title: "Set LINEAR_TOKEN", createdAt: "2026-10-20T12:00:00.000Z" }), ...list];
    await act(async () => changes.change("asks"));
    expect(await within(side(v)).findByRole("link", { name: /^Asks\s*2\s*open$/ })).toBeInTheDocument();
    await waitFor(() => expect(within(page(v)).getAllByRole("article")).toHaveLength(2));
  });

  it("loads the page again on a change of the watches, for a watch that got an issue", async () => {
    let list = [ask({ watchIssue: null, watchIssueTitle: null, runKind: "chat" })];
    const v = view(fakeClient({ allAsks: async () => list }), "/inbox/asks");
    const card = await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getByText(/^Asked by/)).toHaveTextContent(/^Asked by Chat · chat$/);
    list = [ask({ runKind: "chat" })];
    await act(async () => changes.change("watches"));
    await waitFor(() => expect(within(page(v)).getByText(/^Asked by/)).toHaveTextContent(/^Asked by WT-1 Sync the issues · chat$/));
  });

  describe("the body of an ask", () => {
    const card = async (body: string) => {
      const v = view(fakeClient({ allAsks: async () => [ask({ body })] }), "/inbox/asks");
      return within(page(v)).findByRole("article", { name: "Merge PR #12" });
    };

    it("shows a numbered list, bold text and code spans as Markdown", async () => {
      const box = await card("1. **Merge** the PR.\n2. Run `make up`.");
      const items = within(box).getAllByRole("listitem");
      expect(items.map((li) => li.textContent)).toEqual(["Merge the PR.", "Run make up."]);
      expect(box.querySelector("ol strong")).toHaveTextContent(/^Merge$/);
      expect(box.querySelector("ol code")).toHaveTextContent(/^make up$/);
      expect(box).not.toHaveTextContent("**");
      expect(box.querySelector(".message-markdown")).not.toBeNull();
    });

    it("links a Linear issue of the workspace to the issue page of Watch Tower", async () => {
      const box = await card("See [the issue](https://linear.app/vibegarage/issue/WT-12/store-the-runs).");
      const link = within(box).getByRole("link", { name: "the issue" });
      expect(link).toHaveAttribute("href", "/wt/issues/WT-12");
      expect(link).not.toHaveAttribute("target");
    });

    it.each(["https://example.com/pr/12", "http://example.com/pr/12", "mailto:me@example.com"])(
      "opens a %s link in a new tab",
      async (href) => {
        const box = await card(`Open [the link](${href}).`);
        const link = within(box).getByRole("link", { name: "the link" });
        expect(link).toHaveAttribute("href", href);
        expect(link).toHaveAttribute("target", "_blank");
      },
    );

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

  it("shows the empty state", async () => {
    const v = view(fakeClient(), "/inbox/asks");
    expect(await within(page(v)).findByText("No open asks.")).toBeInTheDocument();
  });
});

describe("the new count on the asks page", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces the new count of the open asks when a poll adds one, and nothing when a poll adds a closed ask or changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = [ask()];
    const client = fakeClient({ allAsks: async () => all });
    const v = view(client, "/inbox/asks");
    await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    const status = within(page(v)).getByRole("status", { name: "New asks" });
    // The first load announces nothing.
    expect(status).toBeEmptyDOMElement();

    // The page loads only the open asks, so a poll that gets a closed ask from the api changes no count.
    all = [ask({ id: "k3", title: "Closed", status: "done", closedAt: closed, createdAt: "2026-10-20T11:00:00.000Z" }), ask()];
    const before = client.asks.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.asks.list.mock.calls.length).toBeGreaterThan(before));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(client.asks.list).toHaveBeenLastCalledWith({ status: "open", team: "WT" });
    expect(within(page(v)).queryByRole("article", { name: "Closed" })).not.toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();

    all = [ask({ id: "k2", title: "Set the token", createdAt: "2026-10-20T11:00:00.000Z" }), ask()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 open asks, 1 new."));

    const changed = watchChanges(status);
    const loads = client.asks.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.asks.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed()).toBe(0);
  });

  it("clears the new count, and announces nothing, when a poll takes the new ask out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = [ask()];
    const v = view(fakeClient({ allAsks: async () => all }), "/inbox/asks");
    await within(page(v)).findByRole("article", { name: "Merge PR #12" });
    const status = within(page(v)).getByRole("status", { name: "New asks" });

    all = [ask({ id: "k2", title: "Set the token", createdAt: "2026-10-20T11:00:00.000Z" }), ask()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 open asks, 1 new."));

    const added = watchAdditions(status);
    all = [ask()];
    await reload();
    await waitFor(() => expect(within(page(v)).queryByRole("article", { name: "Set the token" })).not.toBeInTheDocument());
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });
});
