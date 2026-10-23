import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { question } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const answered = (over: Parameters<typeof question>[0]) => question({ status: "answered", ...over });

describe("decisions", () => {
  it("lists answered questions newest first with decision, date, issue and ADR", async () => {
    const client = fakeClient({
      answered: async () => [
        answered({
          id: "old",
          question: "Older question",
          answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-01T09:00:00.000Z" },
        }),
        answered({
          id: "new",
          issue: "WT-30",
          question: "Newer question",
          adr: "0004",
          answer: { optionKey: null, text: "Use both", answeredBy: "user", answeredAt: "2026-10-22T09:00:00.000Z" },
        }),
      ],
    });
    renderApp(client, "/decisions");

    const cards = await screen.findAllByRole("article");
    expect(client.questions.list).toHaveBeenCalledWith({ status: "answered" });
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual([
      "Newer question",
      "Older question",
    ]);

    const [newer, older] = cards as [HTMLElement, HTMLElement];
    expect(within(newer).getByText("Use both")).toBeInTheDocument();
    expect(within(newer).getByText("0004")).toBeInTheDocument();
    expect(within(newer).getByRole("link", { name: "WT-30" })).toHaveAttribute(
      "href",
      "https://linear.app/vibegarage/issue/WT-30",
    );
    expect(within(newer).getByText(/Oct 22, 2026/)).toHaveAttribute("datetime", "2026-10-22T09:00:00.000Z");
    expect(within(older).getByText("SQLite file")).toBeInTheDocument();
    expect(within(older).queryByText("ADR")).not.toBeInTheDocument();
  });

  it("says when the agent decided without asking", async () => {
    const client = fakeClient({
      answered: async () => [
        answered({
          id: "agent",
          question: "Agent question",
          answer: { optionKey: "sqlite", text: "Keep it local.", answeredBy: "agent", answeredAt: "2026-10-22T09:00:00.000Z" },
        }),
        answered({
          id: "user",
          question: "User question",
          answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-21T09:00:00.000Z" },
        }),
      ],
    });
    renderApp(client, "/decisions");

    const [agent, user] = (await screen.findAllByRole("article")) as [HTMLElement, HTMLElement];
    expect(within(agent).getByText("Decided by the agent")).toBeInTheDocument();
    expect(within(agent).getByText("Keep it local.")).toBeInTheDocument();
    expect(within(user).queryByText("Decided by the agent")).not.toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    renderApp(fakeClient(), "/decisions");
    expect(await screen.findByText("No decisions yet.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ answered: () => Promise.reject(new Error("HTTP 500")) }), "/decisions");
    expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 500");
  });
});
