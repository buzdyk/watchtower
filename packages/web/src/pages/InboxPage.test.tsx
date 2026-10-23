import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { question } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const card = () => screen.getByRole("article", { name: "Which store holds agent messages?" });

describe("inbox", () => {
  it("shows the question with its issue, context and options", async () => {
    renderApp(fakeClient({ open: async () => [question()] }));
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
    renderApp(fakeClient({ open: async () => [question({ recommendation: "linear" })] }));
    await screen.findByRole("article");
    expect(screen.getByRole("radio", { name: "Linear agent sessions Recommended" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "SQLite file" })).toBeInTheDocument();
  });

  it("sends the chosen option only after confirm and removes the card", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      open: async () => [question()],
      answer: async () => question({ status: "answered" }),
    });
    renderApp(client);
    await screen.findByRole("article");
    const confirm = within(card()).getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.click(within(card()).getByRole("radio", { name: "Linear agent sessions" }));
    expect(client.questions.answer).not.toHaveBeenCalled();

    client.questions.list.mockClear();
    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "linear", text: null });
    await waitFor(() => expect(screen.queryByRole("article")).not.toBeInTheDocument());
    expect(screen.getByText(/No open questions/)).toBeInTheDocument();
  });

  it("sends a free-text answer", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      open: async () => [question()],
      answer: async () => question({ status: "answered" }),
    });
    renderApp(client);
    await screen.findByRole("article");
    await user.click(screen.getByRole("radio", { name: "Write my own answer" }));
    const confirm = screen.getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.type(screen.getByRole("textbox", { name: "Free-text answer" }), "  Postgres  ");
    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: null, text: "Postgres" });
  });

  it("keeps the card and shows the error when the answer fails", async () => {
    const user = userEvent.setup();
    renderApp(
      fakeClient({ open: async () => [question()], answer: () => Promise.reject(new Error("HTTP 409")) }),
    );
    await screen.findByRole("article");
    await user.click(screen.getByRole("radio", { name: /SQLite file/ }));
    await user.click(screen.getByRole("button", { name: "Confirm answer" }));
    expect(await within(card()).findByRole("alert")).toHaveTextContent("HTTP 409");
    expect(card()).toBeInTheDocument();
  });

  it("asks only for open questions", async () => {
    const client = fakeClient();
    renderApp(client);
    await screen.findByText(/No open questions/);
    expect(client.questions.list).toHaveBeenCalledWith({ status: "open" });
  });

  it("shows a loading state, then the empty state", async () => {
    renderApp(fakeClient());
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(await screen.findByText(/No open questions/)).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ open: () => Promise.reject(new Error("HTTP 500")) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });
});
