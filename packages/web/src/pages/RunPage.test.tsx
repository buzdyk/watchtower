import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { ClientProvider } from "../client.tsx";
import { message, question, run } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const card = () => screen.getByRole("article", { name: "Which store holds agent messages?" });

const withSession = run({ status: "running", sessionId: "s1", claimedAt: "2026-10-20T09:58:00.000Z" });

// The run chat of r1, with these questions in its session.
function chat(questions: () => Promise<ReturnType<typeof question>[]>, more: Parameters<typeof fakeClient>[0] = {}) {
  const client = fakeClient({ getRun: async () => withSession, ofSession: questions, ...more });
  renderApp(client, "/runs/r1");
  return client;
}

describe("run chat", () => {
  it("shows the question with its issue, context and options", async () => {
    chat(async () => [question()]);
    const q = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(q).getByRole("link", { name: "WT-12" })).toHaveAttribute(
      "href",
      "https://linear.app/vibegarage/issue/WT-12",
    );
    expect(within(q).getByText(/resume sessions after a restart/)).toBeInTheDocument();
    expect(within(q).getByRole("radio", { name: /SQLite file/ })).toHaveAccessibleDescription(
      "One file next to the API.",
    );
    expect(within(q).getByRole("radio", { name: "Linear agent sessions" })).toBeInTheDocument();
  });

  it("marks the recommended option", async () => {
    chat(async () => [question({ recommendation: "linear" })]);
    await screen.findByRole("log", { name: "Chat" });
    expect(screen.getByRole("radio", { name: "Linear agent sessions Recommended" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "SQLite file" })).toBeInTheDocument();
  });

  it("sends the chosen option only after confirm and keeps the answered question", async () => {
    const user = userEvent.setup();
    const client = chat(async () => [question()], {
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z" },
        }),
    });
    await screen.findByRole("log", { name: "Chat" });
    const confirm = within(card()).getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.click(within(card()).getByRole("radio", { name: "Linear agent sessions" }));
    expect(client.questions.answer).not.toHaveBeenCalled();

    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "linear", text: null });
    await waitFor(() => expect(within(card()).queryByRole("radio")).not.toBeInTheDocument());
    expect(within(card()).getByText("answered")).toBeInTheDocument();
    expect(within(card()).getByText("Linear agent sessions")).toBeInTheDocument();
    expect(card()).toHaveFocus();
  });

  it("removes the answered question from the open count at once", async () => {
    const user = userEvent.setup();
    chat(async () => [question()], {
      open: async () => [question()],
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z" },
        }),
    });
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByRole("link", { name: /^Inbox\s*1\s*open$/ })).toBeInTheDocument();
    await screen.findByRole("log", { name: "Chat" });
    await user.click(screen.getByRole("radio", { name: /SQLite file/ }));
    await user.click(screen.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(within(card()).queryByRole("radio")).not.toBeInTheDocument());
    expect(within(nav).getByRole("link", { name: /^Inbox$/ })).toBeInTheDocument();
  });

  it("does not move the focus to an answered question on load", async () => {
    chat(async () => [
      question({
        status: "answered",
        answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z" },
      }),
    ]);
    await screen.findByRole("log", { name: "Chat" });
    expect(card()).not.toHaveFocus();
  });

  it("sends a free-text answer", async () => {
    const user = userEvent.setup();
    const client = chat(async () => [question()], {
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z" },
        }),
    });
    await screen.findByRole("log", { name: "Chat" });
    await user.click(screen.getByRole("radio", { name: "Write my own answer" }));
    const confirm = screen.getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.type(screen.getByRole("textbox", { name: "Free-text answer" }), "  Postgres  ");
    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: null, text: "Postgres" });
  });

  it("keeps the card and shows the error when the answer fails", async () => {
    const user = userEvent.setup();
    chat(async () => [question()], { answer: () => Promise.reject(new Error("HTTP 409")) });
    await screen.findByRole("log", { name: "Chat" });
    await user.click(screen.getByRole("radio", { name: /SQLite file/ }));
    await user.click(screen.getByRole("button", { name: "Confirm answer" }));
    expect(await within(card()).findByRole("alert")).toHaveTextContent("HTTP 409");
    expect(card()).toBeInTheDocument();
  });

  it("shows the run, then messages and questions oldest first", async () => {
    const client = chat(async () => [question()], {
      messages: async () => [
        message({ id: "m1", text: "Reading the API routes." }),
        message({ id: "m2", text: "I have a question.", createdAt: "2026-10-20T10:01:00.000Z" }),
      ],
    });
    expect(await screen.findByRole("heading", { name: "WT-12 run" })).toBeInTheDocument();
    expect(client.runs.get).toHaveBeenCalledWith("r1");
    const log = await screen.findByRole("log", { name: "Chat" });
    expect(within(log).getByRole("list")).toBeInTheDocument();
    const items = within(log).getAllByRole("article");
    const names = items.map((a) => a.getAttribute("aria-label") ?? a.querySelector("h2")?.textContent);
    expect(names).toEqual([
      "Agent message",
      "Which store holds agent messages?",
      "Agent message",
    ]);
    expect(items[0]).toHaveTextContent("Reading the API routes.");
    expect(client.sessions.messages).toHaveBeenCalledWith("s1");
    expect(client.questions.list).toHaveBeenCalledWith({ sessionId: "s1" });
    expect(screen.queryByRole("link", { name: "Chat" })).not.toBeInTheDocument();
  });

  it("shows an answered question without the form", async () => {
    chat(async () => [
      question({
        status: "answered",
        answer: { optionKey: "sqlite", text: "Keep it local.", answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z" },
      }),
    ]);
    await screen.findByRole("log", { name: "Chat" });
    expect(within(card()).queryByRole("button")).not.toBeInTheDocument();
    expect(within(card()).getByText("SQLite file")).toBeInTheDocument();
    expect(within(card()).getByText("Keep it local.")).toBeInTheDocument();
  });

  it("shows the run and the empty state when the run has no session", async () => {
    const client = fakeClient({ getRun: async () => run() });
    renderApp(client, "/runs/r1");
    expect(await screen.findByText("No messages yet.")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "WT-12 scoping" })).toHaveTextContent("queued");
    expect(client.sessions.messages).not.toHaveBeenCalled();
  });

  it("does not show the chat of the last run after a move to another run", async () => {
    const user = userEvent.setup();
    const second = run({ id: "r2", issue: "WT-13", status: "running", sessionId: "s2" });
    const client = fakeClient({
      getRun: async (id) => (id === "r1" ? withSession : second),
      messages: async (sessionId) => (sessionId === "s1" ? [message({ text: "Chat of r1." })] : new Promise(() => {})),
    });
    function GoToR2() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/runs/r2")}>Go to r2</button>;
    }
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={["/runs/r1"]}>
          <App />
          <GoToR2 />
        </MemoryRouter>
      </ClientProvider>,
    );
    expect(await screen.findByText("Chat of r1.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to r2" }));
    expect(screen.queryByText("Chat of r1.")).not.toBeInTheDocument();
    expect(client.runs.get).toHaveBeenCalledWith("r2");
  });

  it("keeps the same log from the empty chat to the first message", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let messages: ReturnType<typeof message>[] = [];
    chat(async () => [], { messages: async () => messages });
    const log = await screen.findByRole("log", { name: "Chat" });
    expect(log).toHaveTextContent("No messages yet.");

    messages = [message({ text: "Reading the API routes." })];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(within(log).getByRole("article", { name: "Agent message" })).toHaveTextContent("Reading the API routes.");
    expect(screen.getByRole("log", { name: "Chat" })).toBe(log);
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ getRun: () => Promise.reject(new Error("run not found")) }), "/runs/r1");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: run not found");
  });
});
