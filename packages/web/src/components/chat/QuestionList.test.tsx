import { cleanup, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Answer, Question } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { ClientProvider } from "../../client.tsx";
import { IssueTitlesProvider } from "../../issueTitles.tsx";
import { question } from "../../test/fixtures.ts";
import { fakeClient, InTeam, setupUser, type View } from "../../test/render.tsx";
import { useChatBoxes } from "../ChatBox.tsx";
import { noWaitText, QuestionList } from "./QuestionList.tsx";

// The list with the boxes of a page, as the Inbox tab of the watch page gives them.
function Questions({ questions, stoppedRuns = new Set(), watchDone = false }: { questions: Question[]; stoppedRuns?: ReadonlySet<string>; watchDone?: boolean }) {
  const boxes = useChatBoxes();
  return (
    <QuestionList
      idPrefix="p"
      questions={questions}
      stoppedRuns={stoppedRuns}
      watchDone={watchDone}
      focusId={null}
      box={boxes.box}
      onAnswered={() => {}}
      onGone={() => {}}
    />
  );
}

function list(questions: Question[], more: { stoppedRuns?: ReadonlySet<string>; watchDone?: boolean } = {}): View {
  const { container } = render(
    <ClientProvider client={fakeClient()}>
      <MemoryRouter>
        <InTeam>
          <IssueTitlesProvider>
            <Questions questions={questions} {...more} />
          </IssueTitlesProvider>
        </InTeam>
      </MemoryRouter>
    </ClientProvider>,
  );
  return within(container);
}

const at = "2026-10-20T10:05:00.000Z";
const answered = (answer: Partial<Answer> = {}, more: Partial<Question> = {}) =>
  question({ status: "answered", answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: at, via: null, ...answer }, ...more });
const card = (v: View, name = "Which store holds agent messages?") => v.getByRole("article", { name });

describe("the questions of a watch", () => {
  it("shows the empty state", () => {
    expect(list([]).getByText("No questions.")).toBeInTheDocument();
  });

  it("shows an answered question without the form", async ({ signal }) => {
    const user = setupUser(signal);
    const v = list([answered({ optionKey: "sqlite", text: "Keep it local." })]);
    await user.click(within(card(v)).getByRole("button", { name: "Show" }));
    expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(card(v)).queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
    expect(within(card(v)).getByText("SQLite file", { selector: "dd" })).toBeVisible();
    expect(within(card(v)).getByText("Keep it local.")).toBeVisible();
  });

  it("shows a decision of the agent as auto-resolved with its reason, apart from an answer of the user", async ({ signal }) => {
    const user = setupUser(signal);
    const v = list([
      answered({ optionKey: "sqlite", text: "The store is small.", answeredBy: "agent" }, { recommendation: "sqlite" }),
      answered({ text: "Keep it." }, { id: "q2", question: "Which port?" }),
    ]);
    const auto = card(v);
    const own = card(v, "Which port?");
    expect(within(auto).getByText("auto-resolved")).toBeVisible();
    expect(within(auto).queryByText("answered")).not.toBeInTheDocument();
    expect(within(own).getByText("answered")).toBeVisible();
    expect(within(own).queryByText("auto-resolved")).not.toBeInTheDocument();

    await user.click(within(auto).getByRole("button", { name: "Show" }));
    expect(within(auto).getByText("auto-resolved")).toBeVisible();
    expect(within(auto).getByText("Reason", { selector: "dt" })).toBeVisible();
    expect(within(auto).getByText("The store is small.")).toBeVisible();
    expect(within(auto).queryByText("Note", { selector: "dt" })).not.toBeInTheDocument();

    await user.click(within(own).getByRole("button", { name: "Show" }));
    expect(within(own).getByText("Note", { selector: "dt" })).toBeVisible();
    expect(within(own).queryByText("Reason", { selector: "dt" })).not.toBeInTheDocument();
  });

  it("shows who sent an answer of the overseer: by the overseer, or by the user, via the overseer (ADR 0040)", async ({ signal }) => {
    const user = setupUser(signal);
    const v = list([
      answered({ optionKey: "sqlite", answeredBy: "overseer", via: "overseer" }),
      answered({ via: "overseer" }, { id: "q2", question: "Which port?" }),
      answered({}, { id: "q3", question: "Which shell?" }),
    ]);
    const overseer = card(v);
    // On the minimized line, after the badge.
    expect(within(overseer).getByText("answered").closest("p")).toHaveTextContent("answeredby the overseer");
    expect(within(card(v, "Which port?")).getByText("answered").closest("p")).toHaveTextContent("answeredby the user, via the overseer");
    expect(card(v, "Which shell?")).not.toHaveTextContent(/overseer/);

    await user.click(within(overseer).getByRole("button", { name: "Show" }));
    expect(within(overseer).getByText("by the overseer")).toBeVisible();
  });

  it("shows a question and its answer as plain text", () => {
    const v = list([answered({ optionKey: null, text: "Use **SQLite**." }, { question: "Which **store**?", context: "" })]);
    const asked = card(v, "Which **store**?");
    expect(asked).toHaveTextContent("Use **SQLite**.");
    expect(asked.querySelector("strong")).toBeNull();
  });

  it.each([
    [new Set(["r1"]), false, "The run stopped: no answer is needed."],
    [new Set<string>(), true, "The watch is done: no answer is needed."],
    [new Set(["r1"]), true, "The run stopped: no answer is needed."],
    [new Set(["r9"]), false, "No answer is needed."],
  ])("shows the text in place of the answer form of an open question that does not wait (stopped %o, done %s)", (stoppedRuns, watchDone, text) => {
    const q = question({ waits: false });
    expect(noWaitText(q, stoppedRuns, watchDone)).toBe(text);
    const v = list([q], { stoppedRuns, watchDone });
    expect(within(card(v)).getByText(text)).toBeInTheDocument();
    expect(within(card(v)).queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
  });
});

describe("the boxes of the questions", () => {
  const key = "wt.chat.box.question.q1";
  const toggle = (v: View) => within(card(v)).getByRole("button", { name: /^(Minimize|Show)$/ });
  // The element that the button controls.
  const body = (v: View) => card(v).querySelector<HTMLElement>(`[id="${toggle(v).getAttribute("aria-controls")}"]`)!;

  it("starts an open question open, and the eye button minimizes it to the link and the text, then opens it again", async ({ signal }) => {
    const user = setupUser(signal);
    const v = list([question()]);
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAccessibleDescription("Which store holds agent messages?");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(body(v)).toContainElement(within(card(v)).getByRole("button", { name: "Confirm answer" }));
    expect(toggle(v).querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(toggle(v).querySelector("svg")).toHaveClass("lucide-eye");

    await user.click(toggle(v));
    expect(toggle(v)).toHaveAccessibleName("Show");
    expect(toggle(v)).toHaveAccessibleDescription("Which store holds agent messages?");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
    expect(toggle(v).querySelector("svg")).toHaveClass("lucide-eye-off");
    expect(toggle(v).querySelector("svg")).toHaveAttribute("width", "14");
    expect(toggle(v).querySelector("svg")).not.toHaveClass("lucide-eye");
    expect(body(v)).not.toBeVisible();
    expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument();
    const link = within(card(v)).getByRole("link", { name: "WT-12" });
    expect(link).toBeVisible();
    expect(link.closest("p")).toBeVisible();
    expect(link.closest("p")).toHaveTextContent("Which store holds agent messages?");
    expect(card(v)).toHaveAccessibleName("Which store holds agent messages?");
    expect(localStorage.getItem(key)).toBe("min");

    await user.click(toggle(v));
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(within(card(v)).getByRole("radio", { name: /SQLite file/ })).toBeVisible();
    expect(localStorage.getItem(key)).toBe("open");
  });

  it("keeps the chosen option of a question that the user minimizes and opens", async ({ signal }) => {
    const user = setupUser(signal);
    const v = list([question()]);
    await user.click(v.getByRole("radio", { name: /SQLite file/ }));
    await user.click(toggle(v));
    await user.click(toggle(v));
    expect(within(card(v)).getByRole("radio", { name: /SQLite file/ })).toBeChecked();
  });

  it("starts an answered question minimized, with the badge, the text and the answer label", async () => {
    const v = list([answered()]);
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName("Show"));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
    expect(body(v)).not.toBeVisible();
    expect(toggle(v)).toHaveAccessibleDescription("Which store holds agent messages?");
    const line = within(card(v)).getByText("answered").closest("p")!;
    expect(line).toBeVisible();
    expect(line).toHaveTextContent("Which store holds agent messages?");
    expect(line).toHaveTextContent("Linear agent sessions");
    expect(localStorage.getItem(key)).toBeNull();
  });

  it.each([
    ["an answered question", "open", answered, "Minimize", "true"],
    ["an open question", "min", () => question(), "Show", "false"],
  ] as const)("starts %s in its stored state %s, not in its default", async (_, stored, make, name, expanded) => {
    localStorage.setItem(key, stored);
    const v = list([make()]);
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName(name));
    expect(toggle(v)).toHaveAttribute("aria-expanded", expanded);
  });

  it("keeps a box that the user minimized after a reload of the page", async ({ signal }) => {
    const user = setupUser(signal);
    let v = list([question()]);
    await user.click(toggle(v));
    cleanup();

    v = list([question()]);
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName("Show"));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
  });

  it("toggles the box for the page with no error when the store throws", async ({ signal }) => {
    const user = setupUser(signal);
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    try {
      const v = list([question()]);
      await user.click(toggle(v));
      expect(toggle(v)).toHaveAccessibleName("Show");
      expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
      await user.click(toggle(v));
      expect(toggle(v)).toHaveAccessibleName("Minimize");
      expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
      expect(set).toHaveBeenCalled();
      expect(v.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});
