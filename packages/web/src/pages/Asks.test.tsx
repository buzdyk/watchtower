import { render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { ClientProvider } from "../client.tsx";
import { ask } from "../test/fixtures.ts";
import { fakeClient, InTeam } from "../test/render.tsx";
import { AskList } from "./Asks.tsx";

// The Inbox tab, the counts and the Done click on the watch page are in WatchPage.test.tsx.
const show = (asks: ReturnType<typeof ask>[]) =>
  within(
    render(
      <ClientProvider client={fakeClient()}>
        <MemoryRouter>
          <InTeam>
            <AskList asks={asks} onChange={() => {}} />
          </InTeam>
        </MemoryRouter>
      </ClientProvider>,
    ).container,
  );

describe("AskList", () => {
  it("lists the asks oldest first: an open one has Done and Dismiss, a closed one shows its status", () => {
    const v = show([ask({ id: "k1" }), ask({ id: "k2", title: "Log in to Fly", status: "dismissed", closedAt: "2026-10-20T11:00:00.000Z" })]);
    const [open, closed] = v.getAllByRole("article");
    expect(open).toHaveAccessibleName("Merge PR #12");
    expect(open).toHaveTextContent("The checks pass. Only you can merge it.");
    expect(within(open!).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Chat", "Done"]);
    expect(within(closed!).getByText("dismissed")).toBeInTheDocument();
    expect(within(closed!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the action link and the kind of the run that asked, with no link to the same watch", () => {
    const url = "https://github.com/buzdyk/watchtower/pull/12";
    const v = show([ask({ id: "k1", url, urlLabel: "PR #12", runKind: "handoff" }), ask({ id: "k2", title: "No kind", runKind: null })]);
    const card = v.getByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["PR #12", url]]);
    expect(within(card).getByText("Asked in the handoff run")).toBeInTheDocument();
    expect(within(card).queryByText(/^Asked by/)).not.toBeInTheDocument();
    const noKind = v.getByRole("article", { name: "No kind" });
    expect(within(noKind).queryByRole("link")).not.toBeInTheDocument();
    expect(within(noKind).queryByText(/^Asked/)).not.toBeInTheDocument();
  });

  it.for(["done", "dismissed"] as const)("shows the body of a %s ask as Markdown", (status) => {
    const v = show([ask({ status, closedAt: "2026-10-20T11:00:00.000Z", body: "1. **Merge** the PR.\n2. Run `make up`." })]);
    const card = v.getByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Merge the PR.", "Run make up."]);
    expect(card.querySelector("ol strong")).toHaveTextContent(/^Merge$/);
    expect(card.querySelector("ol code")).toHaveTextContent(/^make up$/);
  });
});
