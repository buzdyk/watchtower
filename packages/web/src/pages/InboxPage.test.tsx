import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { question, run } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const answer = (answeredBy: string) => ({
  optionKey: "sqlite",
  text: null,
  answeredBy,
  answeredAt: "2026-10-20T11:00:00.000Z",
});

describe("inbox", () => {
  it("shows open questions first, then the other events newest first", async () => {
    const runs = [
      run({ id: "r1", status: "running", sessionId: "s1", claimedAt: "2026-10-20T09:00:00.000Z" }),
      run({
        id: "r2",
        issue: "WT-7",
        status: "done",
        sessionId: "s2",
        prUrl: "https://github.com/buzdyk/watchtower/pull/9",
        claimedAt: "2026-10-20T08:00:00.000Z",
        updatedAt: "2026-10-20T12:00:00.000Z",
      }),
    ];
    const questions = [
      question({ id: "q1", createdAt: "2026-10-20T10:00:00.000Z" }),
      question({ id: "q2", sessionId: "s2", issue: "WT-7", question: "Which port?", status: "answered", answer: answer("user") }),
    ];
    renderApp(fakeClient({ runs: async () => runs, all: async () => questions }));

    const cards = await screen.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([
      "WT-12 Agent asks: Which store holds agent messages?",
      "WT-7 Run done.",
      "WT-7 Answered: Which port?",
      "WT-7 Agent asks: Which port?",
      "WT-12 Run started.",
      "WT-7 Run started.",
    ]);
    expect(within(cards[0]!).getByText("needs answer")).toBeInTheDocument();
    expect(within(cards[0]!).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/runs/r1");
    expect(within(cards[1]!).getByRole("link", { name: "Pull request" })).toHaveAttribute(
      "href",
      "https://github.com/buzdyk/watchtower/pull/9",
    );
  });

  it("shows a failed run with its error and an agent decision", async () => {
    const runs = [run({ status: "failed", sessionId: "s1", error: "boom", updatedAt: "2026-10-20T12:00:00.000Z" })];
    const questions = [question({ status: "answered", answer: answer("agent") })];
    renderApp(fakeClient({ runs: async () => runs, all: async () => questions }));
    expect(await screen.findByRole("article", { name: "WT-12 Run failed: boom" })).toBeInTheDocument();
    const decided = screen.getByRole("article", { name: "WT-12 Agent decided: Which store holds agent messages?" });
    expect(within(decided).queryByText("needs answer")).not.toBeInTheDocument();
    expect(within(decided).getByRole("link", { name: "Chat" })).toHaveAttribute("href", "/runs/r1");
  });

  it("shows the pull request of a running run", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const runs = [run({ status: "running", sessionId: "s1", prUrl: pr })];
    renderApp(fakeClient({ runs: async () => runs }));
    const opened = await screen.findByRole("article", { name: "WT-12 Pull request opened." });
    expect(within(opened).getByRole("link", { name: "Pull request" })).toHaveAttribute("href", pr);
  });

  it("answers an open question without a run in the inbox", async () => {
    const user = userEvent.setup();
    const orphan = question({ sessionId: "s-orphan" });
    const client = fakeClient({
      open: async () => [orphan],
      all: async () => [orphan],
      answer: async () => question({ sessionId: "s-orphan", status: "answered", answer: answer("user") }),
    });
    renderApp(client);
    const asked = await screen.findByRole("article", { name: "WT-12 Agent asks: Which store holds agent messages?" });
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByRole("link", { name: /^Inbox\s*1\s*open$/ })).toBeInTheDocument();
    expect(within(asked).getByText("needs answer")).toBeInTheDocument();
    expect(within(asked).getAllByText(/Which store holds agent messages\?/)).toHaveLength(1);
    expect(within(asked).getAllByRole("link", { name: "WT-12" })).toHaveLength(1);

    await user.click(within(asked).getByRole("radio", { name: /SQLite file/ }));
    await user.click(within(asked).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "sqlite", text: null });
    expect(await screen.findByRole("article", { name: "WT-12 Answered: Which store holds agent messages?" })).toBeInTheDocument();
    expect(screen.queryByText("needs answer")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: /^Inbox$/ })).toBeInTheDocument();
  });

  it("moves the focus to the event card when its form goes away with the answer", async () => {
    const user = userEvent.setup();
    const orphan = question({ sessionId: "s-orphan" });
    renderApp(
      fakeClient({
        all: async () => [orphan],
        answer: async () => question({ sessionId: "s-orphan", status: "answered", answer: answer("user") }),
      }),
    );
    const name = "WT-12 Agent asks: Which store holds agent messages?";
    const asked = await screen.findByRole("article", { name });
    expect(asked).not.toHaveFocus();
    await user.click(within(asked).getByRole("radio", { name: /SQLite file/ }));
    await user.click(within(asked).getByRole("button", { name: "Confirm answer" }));
    await screen.findByRole("article", { name: "WT-12 Answered: Which store holds agent messages?" });
    expect(screen.getByRole("article", { name })).toHaveFocus();
  });

  it("answers a question without a session in the inbox", async () => {
    const runs = [run({ status: "running", sessionId: "s1", claimedAt: "2026-10-20T09:00:00.000Z" })];
    renderApp(fakeClient({ runs: async () => runs, all: async () => [question({ sessionId: null })] }));
    const asked = await screen.findByRole("article", { name: "WT-12 Agent asks: Which store holds agent messages?" });
    expect(within(asked).getByRole("button", { name: "Confirm answer" })).toBeInTheDocument();
    expect(within(asked).queryByRole("link", { name: /chat/i })).not.toBeInTheDocument();
  });

  it("opens the run chat from an event", async () => {
    const user = userEvent.setup();
    const r = run({ status: "running", sessionId: "s1", claimedAt: "2026-10-20T09:00:00.000Z" });
    const client = fakeClient({ runs: async () => [r], getRun: async () => r, all: async () => [question()] });
    renderApp(client);
    const link = await screen.findByRole("link", { name: "Answer in the chat" });
    expect(link).toHaveAttribute("href", "/runs/r1");
    await user.click(link);
    expect(await screen.findByRole("heading", { name: "WT-12 run" })).toBeInTheDocument();
    expect(client.runs.get).toHaveBeenCalledWith("r1");
  });

  it("shows a loading state, then the empty state", async () => {
    renderApp(fakeClient());
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(await screen.findByText("Nothing happened yet.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });
});
