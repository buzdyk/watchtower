import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { ask } from "../test/fixtures.ts";
import { changes, fakeClient, renderApp } from "../test/render.tsx";

const page = () => screen.getByRole("region", { name: "Asks" });
const side = () => screen.getByRole("navigation", { name: "Main" });
const closed = "2026-10-20T11:00:00.000Z";

describe("asks page", () => {
  it("lists the open asks of all the watches, newest first, each with a link to its watch", async () => {
    const client = fakeClient({
      allAsks: async () => [
        ask({ id: "k3", title: "Newest", watchId: "w2", createdAt: "2026-10-20T12:00:00.000Z" }),
        ask({ id: "k2", title: "Closed", status: "done", closedAt: closed }),
        ask({ id: "k1", title: "Older", createdAt: "2026-10-20T10:00:00.000Z" }),
      ],
    });
    renderApp(client, "/inbox/asks");
    const list = await within(page()).findByRole("list", { name: "Asks" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Newest", "Older"]);
    expect(cards.map((c) => within(c).getByRole("link", { name: "Open the watch" }).getAttribute("href"))).toEqual([
      "/watches/w2",
      "/watches/w1",
    ]);
    expect(client.asks.list).toHaveBeenCalledWith({ status: "open" });
  });

  it("shows the count of the open asks in the nav, under Inbox", async () => {
    renderApp(fakeClient({ allAsks: async () => [ask({ id: "k1" }), ask({ id: "k2" })] }), "/");
    const inbox = within(side()).getByRole("list", { name: "Inbox" });
    expect(await within(inbox).findByRole("link", { name: /^Asks\s*2\s*open$/ })).toHaveAttribute("href", "/inbox/asks");
  });

  it.each([
    ["Done", "done", "done"],
    ["Dismiss", "dismiss", "dismissed"],
  ] as const)("%s takes the ask out of the list, and the nav count goes down at once", async (label, method, status) => {
    const user = userEvent.setup();
    const open = ask();
    const client = fakeClient({
      allAsks: async () => [open],
      doneAsk: async () => ({ ...open, status: "done", closedAt: closed }),
      dismissAsk: async () => ({ ...open, status: "dismissed", closedAt: closed }),
    });
    renderApp(client, "/inbox/asks");
    expect(await within(side()).findByRole("link", { name: /^Asks\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await within(page()).findByRole("button", { name: label }));
    expect(client.asks[method]).toHaveBeenCalledWith("k1");
    expect(await within(page()).findByText("No open asks.")).toBeInTheDocument();
    expect(within(page()).getByRole("status")).toHaveTextContent(`The ask "Merge PR #12" is ${status}.`);
    expect(within(page()).getByRole("heading", { level: 1, name: "Asks" })).toHaveFocus();
    expect(within(side()).getByRole("link", { name: "Asks" })).toBeInTheDocument();
  });

  it("shows the error of a 409, and keeps the card with its actions", async () => {
    const user = userEvent.setup();
    renderApp(
      fakeClient({ allAsks: async () => [ask()], doneAsk: () => Promise.reject(new ApiRequestError(409, { error: "ask is already dismissed" })) }),
      "/inbox/asks",
    );
    await user.click(await within(page()).findByRole("button", { name: "Done" }));
    const card = within(page()).getByRole("article", { name: "Merge PR #12" });
    expect(await within(card).findByRole("alert")).toHaveTextContent(/^Could not change the ask: .*ask is already dismissed/);
    expect(within(card).getByRole("button", { name: "Done" })).toBeEnabled();
  });

  it("loads the page and the nav count again on a change of the asks", async () => {
    let list = [ask()];
    renderApp(fakeClient({ allAsks: async () => list }), "/inbox/asks");
    expect(await within(side()).findByRole("link", { name: /^Asks\s*1\s*open$/ })).toBeInTheDocument();
    list = [ask({ id: "k2", title: "Set LINEAR_TOKEN", createdAt: "2026-10-20T12:00:00.000Z" }), ...list];
    await act(async () => changes.change("asks"));
    expect(await within(side()).findByRole("link", { name: /^Asks\s*2\s*open$/ })).toBeInTheDocument();
    await waitFor(() => expect(within(page()).getAllByRole("article")).toHaveLength(2));
  });

  it("shows the empty state", async () => {
    renderApp(fakeClient(), "/inbox/asks");
    expect(await within(page()).findByText("No open asks.")).toBeInTheDocument();
  });
});
