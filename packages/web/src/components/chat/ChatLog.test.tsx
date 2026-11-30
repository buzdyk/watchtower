import { act, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Exchange, ExchangeLabel, LabelValue, Message } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { ClientProvider } from "../../client.tsx";
import { headingFaults } from "../../test/a11y.ts";
import { message, question, run } from "../../test/fixtures.ts";
import { expectSmallIcons } from "../../test/iconLinks.ts";
import { fakeClient, InTeam, setupUser, type View } from "../../test/render.tsx";
import { rulesOf } from "../../test/watchPage.ts";
import { useChatBoxes } from "../ChatBox.tsx";
import { ChatLog, markTargets, type MarkTarget } from "./ChatLog.tsx";
import type { Entry } from "./entries.ts";

type LogProps = { entries: Entry[]; marks?: ReadonlyMap<string, MarkTarget>; onMark?: (exchangeId: string, value: LabelValue | null) => Promise<void> };

// The log with the boxes of a page, as the watch page gives them.
function Log({ entries, marks, onMark }: LogProps) {
  const boxes = useChatBoxes();
  return <ChatLog entries={entries} facts={null} box={boxes.box} onStarted={() => {}} marks={marks} onMark={onMark} />;
}

const ui = (props: LogProps) => (
  <ClientProvider client={fakeClient()}>
    <MemoryRouter>
      <InTeam>
        {/* The page title, for the levels of the headings of a message. */}
        <h1>WT-12</h1>
        <Log {...props} />
      </InTeam>
    </MemoryRouter>
  </ClientProvider>
);

// The log of the entries, newest first as loadEntries gives them. rerender: the log after a load with other entries.
function showLog(props: LogProps) {
  const { container, rerender } = render(ui(props));
  return { v: within(container) as View, rerender: (next: LogProps) => rerender(ui(next)) };
}

const messages = (...list: Message[]): Entry[] => list.map((m) => ({ kind: "message" as const, message: m }));
const at = (minute: number) => `2026-10-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

describe("the chat log", () => {
  it("shows the empty state in a log that does not announce: ChatNews says each message once", () => {
    const { v } = showLog({ entries: [] });
    const log = v.getByRole("log", { name: "Messages" });
    expect(log).toHaveAttribute("aria-live", "off");
    expect(log).toHaveTextContent("No messages yet.");
  });

  it("shows an agent message as Markdown and a user message as plain text", () => {
    const { v } = showLog({
      entries: messages(
        message({ id: "m2", author: "user", runId: null, text: "Is **this** bold?", createdAt: at(2) }),
        message({ id: "m1", text: "See **WT-7**: https://linear.app/vibegarage/issue/WT-7", createdAt: at(1) }),
      ),
    });
    const agent = v.getByRole("article", { name: "Agent message" });
    expect(within(agent).getByText("WT-7").tagName).toBe("STRONG");
    expect(within(agent).getByRole("link", { name: "https://linear.app/vibegarage/issue/WT-7" })).toHaveAttribute("href", "/issues/WT-7");
    const user = v.getByRole("article", { name: "Your message" });
    expect(user.querySelector("strong")).toBeNull();
    expectSmallIcons(agent);
    expectSmallIcons(user);
    expect(user.querySelector(".message-text")).toHaveTextContent("Is **this** bold?");
  });

  it("shows the prompt of a run as a user message in plain text", () => {
    const { v } = showLog({ entries: [{ kind: "prompt", run: run({ prompt: "Read **the logs**." }) }] });
    const log = v.getByRole("log", { name: "Messages" });
    expect(within(log).getByRole("article", { name: "Your message" })).toHaveTextContent("Read **the logs**.");
    expect(log.querySelector("strong")).toBeNull();
  });

  it("leaves the questions out of the log: they are in the Inbox tab", () => {
    const { v } = showLog({ entries: [{ kind: "question", question: question() }, ...messages(message())] });
    expect(v.getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual(["Agent message"]);
  });

  it("shows a withdrawn message as muted, with a withdrawn tag", () => {
    const { v } = showLog({
      entries: messages(
        message({ id: "m2", author: "user", runId: null, text: "Go on.", createdAt: at(4) }),
        message({ id: "m1", author: "user", runId: null, text: "Fix the extraction.", withdrawnAt: at(3) }),
      ),
    });
    const withdrawn = v.getByText("Fix the extraction.").closest("article")!;
    const sent = v.getByText("Go on.").closest("article")!;
    expect(withdrawn).toHaveClass("message-withdrawn");
    expect(within(withdrawn).getByText("withdrawn")).toHaveClass("badge");
    expect(sent).not.toHaveClass("message-withdrawn");
    expect(within(sent).queryByText("withdrawn")).toBeNull();
    expect(rulesOf("message-withdrawn").join()).toMatch(/color:\s*var\(--gray-11\)/);
  });

  it("shows a subagent message as Markdown", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = showLog({ entries: messages(message({ id: "m1", text: "A **bold** word.", subagent: { id: "a1", label: "Grill: State" } })) });
    await user.click(v.getByText("Grill: State · 1 message"));
    const sub = v.getByRole("article", { name: "Subagent message" });
    expect(within(sub).getByText("bold").tagName).toBe("STRONG");
  });

  it("shows the messages of each subagent in one collapsed group, at the place of its newest message", () => {
    const state = { id: "a1", label: "Grill: State" };
    const naming = { id: "a2", label: "Grill: Naming" };
    const { v } = showLog({
      entries: messages(
        message({ id: "m6", author: "user", runId: null, text: "Thanks.", createdAt: at(6) }),
        message({ id: "m5", text: "The grills are done.", createdAt: at(5) }),
        message({ id: "m4", text: "State 2.", subagent: state, createdAt: at(4) }),
        message({ id: "m3", text: "Naming 1.", subagent: naming, createdAt: at(3) }),
        message({ id: "m2", text: "State 1.", subagent: state, createdAt: at(2) }),
        message({ id: "m1", text: "I start the grills.", createdAt: at(1) }),
      ),
    });
    const log = v.getByRole("log", { name: "Messages" });
    // The items of the list of the messages, not the items of the list in a group.
    const list = within(log).getAllByRole("list")[0]!;
    const items = within(list).getAllByRole("listitem", { hidden: true }).filter((li) => li.parentElement === list);
    const expected = [
      { article: "Your message", text: "Thanks." },
      { article: "Agent message", text: "The grills are done." },
      { group: "Grill: State · 2 messages" },
      { group: "Grill: Naming · 1 message" },
      { article: "Agent message", text: "I start the grills." },
    ];
    expect(items).toHaveLength(expected.length);
    items.forEach((li, i) => {
      const e = expected[i]!;
      if (e.group) {
        expect(within(li).getByRole("group")).toContainElement(within(li).getByText(e.group));
      } else {
        expect(within(li).queryByRole("group")).toBeNull();
        expect(within(li).getByRole("article", { name: e.article })).toContainElement(within(li).getByText(e.text!));
      }
    });
    const group = within(items[2]!).getByRole("group");
    expect(within(group).getByText("State 1.")).not.toBeVisible();
    const inGroup = within(group).getAllByRole("article", { hidden: true, name: "Subagent message" });
    expect(inGroup).toHaveLength(2);
    expect(inGroup[0]).toHaveTextContent("State 2.");
    expect(inGroup[1]).toHaveTextContent("State 1.");
  });

  it("moves a subagent group to its newest message and keeps its open or closed state when a load adds a message", async ({ signal }) => {
    const user = setupUser(signal);
    const state = { id: "a1", label: "Grill: State" };
    const naming = { id: "a2", label: "Grill: Naming" };
    const first = [
      message({ id: "m2", text: "Naming 1.", subagent: naming, createdAt: at(2) }),
      message({ id: "m1", text: "State 1.", subagent: state, createdAt: at(1) }),
    ];
    const { v, rerender } = showLog({ entries: messages(...first) });
    const log = v.getByRole("log", { name: "Messages" });
    await user.click(within(log).getByText("Grill: State · 1 message"));
    // Newest first: Naming (10:02), then State (10:01).
    const [closed, opened] = within(log).getAllByRole("group");
    expect(within(opened!).getByText("State 1.")).toBeVisible();
    expect(within(closed!).getByText("Naming 1.")).not.toBeVisible();

    rerender({
      entries: messages(
        message({ id: "m4", text: "State 2.", subagent: state, createdAt: at(4) }),
        message({ id: "m3", text: "Naming 2.", subagent: naming, createdAt: at(3) }),
        ...first,
      ),
    });
    const groups = within(log).getAllByRole("group");
    expect(groups).toHaveLength(2);
    // State has the newest message now (10:04), so it moves up. The same element, so it stays open.
    expect(groups[0]).toBe(opened);
    expect(groups[1]).toBe(closed);
    expect(groups[0]).toContainElement(within(log).getByText("Grill: State · 2 messages"));
    expect(groups[1]).toContainElement(within(log).getByText("Grill: Naming · 2 messages"));
    expect(within(groups[0]!).getByText("State 1.")).toBeVisible();
    expect(within(groups[0]!).getByText("State 2.")).toBeVisible();
    expect(within(groups[1]!).getByText("Naming 1.")).not.toBeVisible();
    expect(within(groups[1]!).getByText("Naming 2.")).not.toBeVisible();
  });
});

describe("the box of an agent message", () => {
  const key = "wt.chat.box.message.m1";
  const text = "## The plan\n\nRead the API routes, then the tests.";
  const article = (v: View, name = "Agent message") => v.getByRole("article", { name });
  const toggle = (v: View, name?: string) => within(article(v, name)).getByRole("button", { name: /^(Minimize|Show)$/ });
  const body = (v: View, name?: string) => article(v, name).querySelector<HTMLElement>(`[id="${toggle(v, name).getAttribute("aria-controls")}"]`)!;

  it("starts an agent message open, and the eye button minimizes it to the label and its first line, then opens it again", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = showLog({ entries: messages(message({ text })) });
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAccessibleDescription(/^The plan.*Read the API routes, then the tests\.$/);
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(toggle(v).querySelector("svg")).toHaveAttribute("width", "14");
    expect(within(body(v)).getByRole("heading", { name: "The plan" })).toBeVisible();

    await user.click(toggle(v));
    expect(toggle(v)).toHaveAccessibleName("Show");
    expect(toggle(v)).toHaveAccessibleDescription("The plan");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
    expect(toggle(v).querySelector("svg")).toHaveClass("lucide-eye-off");
    expect(body(v)).not.toBeVisible();
    const line = within(article(v)).getByText("The plan", { selector: ".box-line-text" });
    expect(line).toBeVisible();
    expect(line.closest("p")).toHaveTextContent("Agent");
    expect(within(article(v)).getByRole("button", { name: /copy/i })).toBeVisible();
    expectSmallIcons(article(v));
    expect(localStorage.getItem(key)).toBe("min");

    await user.click(toggle(v));
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(body(v)).toBeVisible();
    expect(localStorage.getItem(key)).toBe("open");
  });

  it("puts the headings of an agent message right below the page title, with no gap", () => {
    const { v } = showLog({ entries: messages(message({ text: "## The plan\n\n#### Steps\n\nRead the routes." })) });
    const agent = article(v);
    expect(within(agent).getByRole("heading", { level: 2, name: "The plan" })).toBeInTheDocument();
    expect(within(agent).getByRole("heading", { level: 3, name: "Steps" })).toBeInTheDocument();
    expect(headingFaults(document.body)).toEqual([]);
  });

  it("starts an agent message minimized when the store says so", () => {
    localStorage.setItem(key, "min");
    const { v } = showLog({ entries: messages(message({ text })) });
    expect(toggle(v)).toHaveAccessibleName("Show");
    expect(body(v)).not.toBeVisible();
  });

  it("minimizes a subagent message in its group", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = showLog({ entries: messages(message({ text: "- A **bold** word.", subagent: { id: "a1", label: "Grill: State" } })) });
    await user.click(v.getByText("Grill: State · 1 message"));
    const name = "Subagent message";
    await user.click(toggle(v, name));
    expect(toggle(v, name)).toHaveAccessibleDescription("A **bold** word.");
    expect(toggle(v, name)).toHaveAccessibleName("Show");
    expect(body(v, name)).not.toBeVisible();
    expect(within(article(v, name)).getByText("Grill: State")).toBeVisible();
    expect(localStorage.getItem(key)).toBe("min");
  });
});

describe("the mark control of a turn", () => {
  const entries = messages(message({ id: "m2", text: "Second.", createdAt: at(2) }), message({ id: "m1", text: "First.", createdAt: at(1) }));
  const marks = (value: LabelValue | null = null) => new Map([["m2", { exchangeId: "x1", value }]]);
  const control = (v: View) => v.getByRole("group", { name: "Mark the turn" });

  it("is in the box of its message, so it does not read as a part of the older message under it", () => {
    const { v } = showLog({ entries, marks: marks(), onMark: async () => {} });
    expect(v.getAllByRole("group", { name: "Mark the turn" })).toHaveLength(1);
    expect(control(v).closest("article")).toHaveAccessibleName("Agent message");
    expect(within(control(v).closest("article")!).getByText("Second.")).toBeInTheDocument();
  });

  it("shows no control without onMark", () => {
    const { v } = showLog({ entries, marks: marks() });
    expect(v.queryByRole("group", { name: "Mark the turn" })).not.toBeInTheDocument();
  });

  it("stays when its message is minimized", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = showLog({ entries, marks: marks(), onMark: async () => {} });
    const article = control(v).closest("article")!;
    await user.click(within(article).getByRole("button", { name: "Minimize" }));
    expect(within(article).getByRole("button", { name: "Show" })).toBeInTheDocument();
    expect(within(article).getByRole("group", { name: "Mark the turn" })).toBeVisible();
  });

  it.for([
    ["no mark", null, "Right", "right"],
    ["no mark", null, "Missed", "missed"],
    ["right", "right", "Missed", "missed"],
    ["right", "right", "Right", null],
    ["missed", "missed", "Missed", null],
  ] as const)("with %s, a press on %s writes %s", async ([, value, press, written], { signal }) => {
    const user = setupUser(signal);
    const onMark = vi.fn(async () => {});
    const { v } = showLog({ entries, marks: marks(value), onMark });
    expect(within(control(v)).getByRole("button", { name: "Right" })).toHaveAttribute("aria-pressed", String(value === "right"));
    expect(within(control(v)).getByRole("button", { name: "Missed" })).toHaveAttribute("aria-pressed", String(value === "missed"));
    await user.click(within(control(v)).getByRole("button", { name: press }));
    expect(onMark).toHaveBeenCalledWith("x1", written);
  });

  it("shows the error of a failed mark", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = showLog({ entries, marks: marks(), onMark: () => Promise.reject(new Error("the exchange is open")) });
    await user.click(within(control(v)).getByRole("button", { name: "Right" }));
    expect(await v.findByRole("alert")).toHaveTextContent("Could not mark the turn: the exchange is open");
  });

  it("keeps the focus on the button during the write, and sends no second write on a second press", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve!: () => void;
    const onMark = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    const { v } = showLog({ entries, marks: marks(), onMark });
    const right = within(control(v)).getByRole("button", { name: "Right" });
    right.focus();
    await user.keyboard("{Enter}");
    expect(right).toHaveAttribute("aria-disabled", "true");
    expect(right).not.toHaveAttribute("disabled");
    expect(right).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onMark).toHaveBeenCalledTimes(1);
    await act(async () => resolve());
    await waitFor(() => expect(right).not.toHaveAttribute("aria-disabled"));
  });
});

describe("markTargets", () => {
  const exchange = (overrides: Partial<Exchange> = {}): Exchange => ({
    id: "x1",
    runId: "r1",
    watchId: "w1",
    chatId: null,
    seq: 1,
    input: "start",
    inputText: "Store the runs",
    replyText: "",
    facts: { toolCalls: 0, toolErrors: 0, denied: 0, filesEdited: [], subagents: 0, durationMs: 0, trail: [], commits: [], partial: false },
    end: "reply",
    startedAt: "2026-10-20T09:58:00.000Z",
    endedAt: "2026-10-20T10:00:00.000Z",
    ...overrides,
  });
  const mark = (value: LabelValue, exchangeId = "x1"): ExchangeLabel => ({
    id: `l-${exchangeId}`,
    exchangeId,
    runId: "r1",
    source: "mark",
    value,
    findingId: null,
    createdAt: "2026-10-20T10:01:00.000Z",
  });
  // The messages of r1: two of the main agent and one of a subagent in the time of x1, and one after it.
  const list = [
    message({ id: "m1", text: "First.", createdAt: "2026-10-20T09:58:30.000Z" }),
    message({ id: "m2", text: "Second.", createdAt: "2026-10-20T09:59:00.000Z" }),
    message({ id: "m3", text: "Of the subagent.", createdAt: "2026-10-20T09:59:30.000Z", subagent: { id: "t1", label: "Explore" } }),
    message({ id: "m4", text: "Later.", createdAt: "2026-10-20T10:02:00.000Z" }),
  ];
  const note = message({ id: "m5", text: "The run stopped.", createdAt: "2026-10-20T09:59:50.000Z", note: true });

  it.each([
    ["the last main-agent message in the time of the closed exchange gets the target, with its mark", list, [exchange()], [mark("missed")], [["m2", { exchangeId: "x1", value: "missed" }]]],
    ["a turn that has not ended has no closed exchange, so no target", list, [], [], []],
    ["a closed exchange with only a subagent message in its time gets no target", list, [exchange({ startedAt: "2026-10-20T09:59:10.000Z", endedAt: "2026-10-20T09:59:40.000Z" })], [], []],
    ["a subagent message gets no target", list, [exchange({ startedAt: "2026-10-20T09:59:10.000Z" })], [], []],
    [
      "a message at endedAt is in the time of the exchange, a message at startedAt is not",
      list,
      [exchange({ startedAt: "2026-10-20T09:58:30.000Z", endedAt: "2026-10-20T09:58:30.000Z" }), exchange({ id: "x2", startedAt: "2026-10-20T09:58:30.000Z", endedAt: "2026-10-20T10:02:00.000Z" })],
      [],
      [["m4", { exchangeId: "x2", value: null }]],
    ],
    ["a note of the runner gets no target: the target goes on the last reply before it", [...list, note], [exchange()], [], [["m2", { exchangeId: "x1", value: null }]]],
  ] as const)("%s", (_, msgs, exchanges, labels, targets) => {
    expect(markTargets(messages(...msgs), { exchanges: [...exchanges], labels: [...labels] })).toEqual(new Map<string, MarkTarget>(targets));
  });
});
