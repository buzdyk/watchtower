import { act, waitFor, within } from "@testing-library/react";
import { ApiRequestError, type Chat, type Run } from "@watchtower/contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { activity, ask, chatListItem, chatWithRuns, extraction, feedEvent, message, question, run, search, suggestion } from "../test/fixtures.ts";
import { changes, fakeClient, findNoOpenChats, reload, renderApp, setupUser, view, type View } from "../test/render.tsx";

// A chat is its own entity, not a watch (ADR 0038).

const tabNames = (v: View) => v.getAllByRole("tab").map((t) => /^\w+/.exec(t.textContent ?? "")?.[0]);
const agentText = (text: string) => message({ id: "m2", watchId: null, chatId: "c1", author: "agent", runId: "r9", text, createdAt: "2026-10-20T10:05:00.000Z" });

describe("the chat page", () => {
  it("shows the messages with the suggestion cards and the composer, and the tabs Extractions, Searches and Activity", async () => {
    const client = fakeClient({
      getChat: async () =>
        chatWithRuns({
          suggestions: [suggestion({ watchId: null, chatId: "c1", runId: "r9", createdAt: "2026-10-20T10:06:00.000Z" })],
          searches: [search({ watchId: null, chatId: "c1" })],
        }),
      chatMessages: async () => [agentText("The runner restarts after each crash.")],
    });
    const v = view(client, "/wt/chats/c1");
    expect(await v.findByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    expect(await v.findByText("The runner restarts after each crash.")).toBeInTheDocument();
    expect(v.getAllByText("Look into the logs").length).toBeGreaterThan(0);
    // The suggestion card of the agent, in the messages.
    expect(await v.findByText("It unblocks the proofs in runs.")).toBeInTheDocument();
    expect(v.getByRole("form", { name: "Send a message" })).toBeInTheDocument();
    await waitFor(() => expect(tabNames(v)).toEqual(["Messages", "Extractions", "Searches", "Activity"]));
    // No Runs, Inbox, Actions or Draft: a chat has no runs list, no inbox and no actions.
    for (const name of ["Runs", "Inbox", "Actions", "Draft"]) expect(v.queryByRole("tab", { name: new RegExp(`^${name}`) })).not.toBeInTheDocument();
    expect(client.chats.get).toHaveBeenCalledWith("c1");
    expect(client.chats.messages).toHaveBeenCalledWith("c1");
    expect(client.watches.get).not.toHaveBeenCalled();
  });

  it.each([
    { startedBy: "overseer", startedVia: "overseer", words: "Started by the overseer" },
    { startedBy: "user", startedVia: "overseer", words: "Started by the user, via the overseer" },
    { startedBy: "user", startedVia: null, words: "Started by the user" },
  ] as const)("the start line of a chat with startedBy $startedBy and startedVia $startedVia: $words", async ({ startedBy, startedVia, words }) => {
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ startedBy, startedVia }) }), "/wt/chats/c1");
    expect(await v.findByText(words)).toBeInTheDocument();
  });

  it("has no Searches tab without searches", async () => {
    const v = view(fakeClient({ getChat: async () => chatWithRuns() }), "/wt/chats/c1");
    await waitFor(() => expect(tabNames(v)).toEqual(["Messages", "Extractions", "Activity"]));
  });

  it("lists the extractions and the activity of the chat in their tabs, with no Fix here", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getChat: async () => chatWithRuns(),
      chatExtractions: async () => [extraction({ watchId: null, chatId: "c1", title: "Retry the sync" })],
      chatActivity: async () => [activity({ runId: "r9" })],
    });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("tab", { name: /^Extractions/ }));
    const panel = v.getByRole("tabpanel", { name: /^Extractions/ });
    expect(await within(panel).findByText("Retry the sync")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Fix here" })).not.toBeInTheDocument();
    await user.click(v.getByRole("tab", { name: /^Activity/ }));
    expect(await within(v.getByRole("tabpanel", { name: /^Activity/ })).findByText("pnpm test")).toBeInTheDocument();
    expect(client.chats.extractions).toHaveBeenCalledWith("c1");
    expect(client.chats.activity).toHaveBeenCalledWith("c1");
  });

  it("sends a message with POST /chats/:id/messages", async ({ signal }) => {
    const user = setupUser(signal);
    const sent = message({ id: "m3", watchId: null, chatId: "c1", text: "Go on", createdAt: "2026-10-20T10:07:00.000Z" });
    const client = fakeClient({ getChat: async () => chatWithRuns(), sendChat: async () => sent });
    const v = view(client, "/wt/chats/c1");
    await user.type(await v.findByRole("textbox", { name: "Message" }), "Go on");
    await user.click(v.getByRole("button", { name: "Send" }));
    expect(client.chats.send).toHaveBeenCalledWith("c1", { text: "Go on" });
    expect(await v.findByText("Go on")).toBeInTheDocument();
  });

  it("closes the chat with Close, and then has no composer and an Open button that opens it", async ({ signal }) => {
    const user = setupUser(signal);
    const open = chatWithRuns();
    const closed = { ...open, closedAt: "2026-10-20T11:00:00.000Z" };
    const { runs: _r, suggestions: _s, searches: _se, messageWaits: _m, latestRunUnstarted: _l, ...chat } = open;
    const client = fakeClient({
      getChat: vi.fn(async () => open),
      closeChat: async () => ({ ...chat, closedAt: closed.closedAt }),
      openChat: async () => chat,
    });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Close" }));
    expect(client.chats.close).toHaveBeenCalledWith("c1");
    expect(await v.findByRole("button", { name: "Open" })).toBeInTheDocument();
    // The closed line gets the focus after Close, and the title after Open.
    expect(document.activeElement).toHaveTextContent(/^Chat closed/);
    expect(v.getByText("The chat is closed. Open it to send a message.")).toBeInTheDocument();
    expect(v.queryByRole("form", { name: "Send a message" })).not.toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Open" }));
    expect(client.chats.open).toHaveBeenCalledWith("c1");
    expect(await v.findByRole("form", { name: "Send a message" })).toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1, name: "Chat" })).toHaveFocus();
  });

  it("moves the focus back to Close when the close fails and the focus is on no element", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ getChat: async () => chatWithRuns(), closeChat: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/wt/chats/c1");
    (await v.findByRole("button", { name: "Close" })).focus();
    await user.keyboard("{Enter}");
    const button = v.getByRole("button", { name: "Closing…" }) as HTMLButtonElement;
    expect(button).toBeDisabled();
    // A browser moves the focus from a disabled button to the page. jsdom does not, and it does not blur a disabled
    // button, so the test enables the button for the blur.
    button.disabled = false;
    button.blur();
    button.disabled = true;
    expect(document.body).toHaveFocus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat run is queued, running or interrupted" })));

    expect(await v.findByRole("alert")).toHaveTextContent(/^Could not close the chat: the chat run is queued, running or interrupted$/);
    expect(v.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(v.getByRole("button", { name: "Close" })).toHaveFocus();
    // The row does not stretch the button to the height of the error line (the rule is checked in Layout.test.tsx).
    expect(v.getByRole("button", { name: "Close" }).parentElement).toHaveClass("chat-actions");
  });

  it("keeps the focus on the element of the user when the close fails", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ getChat: async () => chatWithRuns(), closeChat: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Close" }));
    const tab = v.getByRole("tab", { name: "Messages" });
    tab.focus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat run is queued, running or interrupted" })));

    expect(v.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(tab).toHaveFocus();
  });

  it("keeps the focus on the element of the user when the close ends", async ({ signal }) => {
    const user = setupUser(signal);
    const open = chatWithRuns();
    const { runs: _r, suggestions: _s, searches: _se, messageWaits: _m, latestRunUnstarted: _l, ...chat } = open;
    let resolve: (chat: Chat) => void = () => {};
    const client = fakeClient({ getChat: async () => open, closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Close" }));
    const tab = v.getByRole("tab", { name: "Messages" });
    tab.focus();
    await act(async () => resolve({ ...chat, closedAt: "2026-10-20T11:00:00.000Z" }));

    expect(await v.findByRole("button", { name: "Open" })).toBeEnabled();
    expect(tab).toHaveFocus();
  });

  it("moves no focus when the open ends after the user goes to another chat", async ({ signal }) => {
    const user = setupUser(signal);
    const closedAt = "2026-10-20T11:00:00.000Z";
    const { runs: _r, suggestions: _s, searches: _se, messageWaits: _m, latestRunUnstarted: _l, ...chat } = chatWithRuns();
    let resolve: (chat: Chat) => void = () => {};
    const client = fakeClient({
      chats: async () => [chatListItem({ id: "c2", title: "Other chat" })],
      getChat: async (id) => chatWithRuns({ id, closedAt: id === "c1" ? closedAt : null }),
      openChat: () => new Promise((r) => (resolve = r)),
    });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Open" }));
    expect(v.getByRole("button", { name: "Opening…" })).toBeDisabled();
    // The key of ChatView gives the page of c2 a new ChatView, so the Open button of c1 is not on the page.
    await user.click(v.getAllByRole("link", { name: /^Chats\b/ })[0]!);
    await user.click(within(await v.findByRole("article", { name: "Other chat" })).getByRole("link", { name: "Other chat" }));
    expect(await v.findByRole("button", { name: "Close" })).toBeInTheDocument();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.body).toHaveFocus();
    await act(async () => resolve(chat));

    // The focus stays on the page. It does not go to the title of the page of c2.
    expect(client.chats.open).toHaveBeenCalledWith("c1");
    expect(document.body).toHaveFocus();
  });

  it.each([
    ["queued", "The agent is working."],
    ["running", "The agent is working."],
    ["interrupted", "The runner resumes the run."],
  ] as const)("disables Close while the chat run is %s", async (status, line) => {
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [busy] }) }), "/wt/chats/c1");
    expect(await v.findByRole("button", { name: "Close" })).toBeDisabled();
    expect(v.getByText(`${line} Close the chat after its turn.`)).toBeInTheDocument();
  });
});

describe("Cancel", () => {
  it("cancels a queued chat run with POST /runs/:id/cancel, and Close is then enabled and gets the focus", async ({ signal }) => {
    const user = setupUser(signal);
    const queued = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued" });
    const canceled = { ...queued, status: "failed" as const, error: "Canceled by the user.", stoppedAt: queued.updatedAt };
    const getChat = vi.fn(async () => chatWithRuns({ runs: [queued] }));
    const client = fakeClient({ getChat, cancelRun: async () => canceled });
    const v = view(client, "/wt/chats/c1");
    expect(await v.findByRole("button", { name: "Close" })).toBeDisabled();
    const cancel = v.getByRole("button", { name: "Cancel run" });
    expect(v.getByRole("complementary", { name: "Agent status" })).toContainElement(cancel);
    expect(cancel).toHaveAttribute("title", "Cancel the queued run");
    expect(v.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    await user.click(cancel);
    getChat.mockImplementation(async () => chatWithRuns({ runs: [canceled] }));
    await user.click(v.getByRole("button", { name: "Confirm" }));
    expect(client.runs.cancel).toHaveBeenCalledWith("r9");
    await waitFor(() => expect(v.getByRole("button", { name: "Close" })).toBeEnabled());
    expect(v.getByRole("button", { name: "Close" })).toHaveFocus();
    expect(v.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
  });
});

describe("Stop", () => {
  it.for(["running", "interrupted"] as const)(
    "stops a %s chat run with POST /runs/:id/stop, and Close is then enabled and gets the focus",
    async (status, { signal }) => {
      const user = setupUser(signal);
      const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status });
      const stopped = { ...busy, status: "failed" as const, error: "Stopped by the user." };
      const getChat = vi.fn(async () => chatWithRuns({ runs: [busy] }));
      const client = fakeClient({ getChat, stopRun: async () => stopped });
      const v = view(client, "/wt/chats/c1");
      expect(await v.findByRole("button", { name: "Close" })).toBeDisabled();
      await user.click(v.getByRole("button", { name: "Stop" }));
      // The reload after the stop gets the stopped run.
      getChat.mockImplementation(async () => chatWithRuns({ runs: [stopped] }));
      await user.click(v.getByRole("button", { name: "Confirm" }));
      expect(client.runs.stop).toHaveBeenCalledWith("r9");
      await waitFor(() => expect(v.getByRole("button", { name: "Close" })).toBeEnabled());
      expect(v.getByRole("button", { name: "Close" })).toHaveFocus();
      expect(v.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      expect(v.queryByText(/Close the chat after its turn/)).not.toBeInTheDocument();
    },
  );

  it("enables Close and gives it the focus before the reload after the stop ends", async ({ signal }) => {
    const user = setupUser(signal);
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running" });
    const stopped = { ...busy, status: "failed" as const, error: "Stopped by the user." };
    const getChat = vi.fn(async () => chatWithRuns({ runs: [busy] }));
    const client = fakeClient({ getChat, stopRun: async () => stopped });
    const v = view(client, "/wt/chats/c1");
    expect(await v.findByRole("button", { name: "Close" })).toBeDisabled();
    await user.click(v.getByRole("button", { name: "Stop" }));
    // The reload after the stop does not end: only the stopped run of the stop enables Close.
    getChat.mockImplementation(() => new Promise(() => {}));
    await user.click(v.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(v.getByRole("button", { name: "Close" })).toBeEnabled());
    expect(v.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("shows Run again after the stop when the reload gives a message that waits and an unstarted latest run", async ({ signal }) => {
    const user = setupUser(signal);
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running", prompt: "Look into the logs" });
    const stopped = { ...busy, status: "failed" as const, error: "Stopped by the user." };
    const getChat = vi.fn(async () => chatWithRuns({ runs: [busy], messageWaits: true }));
    const client = fakeClient({ getChat, stopRun: async () => stopped });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Stop" }));
    getChat.mockImplementation(async () => chatWithRuns({ runs: [stopped], messageWaits: true, latestRunUnstarted: true }));
    await user.click(v.getByRole("button", { name: "Confirm" }));
    expect(await v.findByRole("button", { name: "Run again" })).toBeInTheDocument();
  });

  it("is an icon button in the one line of the agent status of a running chat, next to the heartbeat icon", async () => {
    const busy = run({
      id: "r9",
      watchId: null,
      chatId: "c1",
      issue: null,
      kind: "chat",
      status: "running",
      sdkSessionId: "8a59ae42-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
      lastHeartbeatAt: new Date().toISOString(),
    });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [busy] }) }), "/wt/chats/c1");
    const stop = await v.findByRole("button", { name: "Stop" });
    const status = v.getByRole("complementary", { name: "Agent status" });
    // One line: the agent, the status, the heartbeat icon and its age, and Stop, with no status text.
    const line = status.querySelector(".card-meta")!;
    expect(status.children).toEqual(expect.objectContaining({ length: 1 }));
    expect(line).toContainElement(within(status).getByRole("img", { name: /^Healthy, last heartbeat/ }));
    expect(line).toContainElement(stop);
    expect(line).toHaveTextContent(/^Agent 8a59ae42running(just now|.+ ago)$/);
    expect(stop).toHaveAttribute("title", "Stop the run");
    expect(stop).toHaveTextContent("");
    expect(stop.querySelector("svg")).toHaveAttribute("width", "14");
    // A filled square in the color of the button, not an outline.
    expect(stop.querySelector("svg")).toHaveAttribute("fill", "currentColor");
    expect(stop.querySelector("svg")).toHaveAttribute("stroke-linejoin", "round");
  });

  it("shows no heartbeat icon in the agent status of the saved chat of an earlier mount, and shows it when the load ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running", lastHeartbeatAt: new Date().toISOString() });
    const saved = chatWithRuns({ runs: [busy] });
    const first = renderApp(fakeClient({ getChat: async () => saved }), "/wt/chats/c1");
    expect(await within(first.container).findByRole("img", { name: /^Healthy, last heartbeat/ })).toBeInTheDocument();
    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
    let end!: (loaded: typeof saved) => void;
    const v = view(fakeClient({ getChat: () => new Promise((resolve) => void (end = resolve)) }), "/wt/chats/c1");
    const status = await v.findByRole("complementary", { name: "Agent status" });
    expect(within(status).queryByRole("img")).toBeNull();
    // The space of the icon stays, so the time next to it does not move when the icon comes.
    expect(status.querySelector(".working-heartbeat .heartbeat")).toHaveClass("heartbeat-space");
    expect(status).not.toHaveTextContent("No heartbeat");
    // The flag does not disable a button.
    expect(within(status).getByRole("button", { name: "Stop" })).toBeEnabled();
    await act(async () => end(saved));
    expect(within(status).getByRole("img", { name: /^Unhealthy, last heartbeat/ })).toBeInTheDocument();
    expect(status.querySelector(".heartbeat-space")).toBeNull();
    expect(status).toHaveTextContent("No heartbeat for more than 2 minutes.");
  });

  // As on the watch page: the first load of the mount is the list that announces nothing, not the saved list.
  it("announces no message for the difference between the saved entries and the first load of a later mount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const said = (id: string, text: string, minute: number) =>
      message({ id, watchId: null, chatId: "c1", author: "agent", runId: "r9", text, createdAt: `2026-10-20T10:0${minute}:00.000Z` });
    let messages = [said("m1", "First.", 1)];
    const client = () => fakeClient({ getChat: async () => chatWithRuns(), chatMessages: async () => [...messages] });
    const first = renderApp(client(), "/wt/chats/c1");
    await within(first.container).findByRole("log", { name: "Messages" });
    first.unmount();

    messages = [said("m2", "Sent while the page was closed.", 5), ...messages];
    const v = view(client(), "/wt/chats/c1");
    await waitFor(() => expect(v.getByRole("log", { name: "Messages" })).toHaveTextContent("Sent while the page was closed."));
    const status = v.getByRole("status", { name: "New messages" });
    expect(status).toBeEmptyDOMElement();

    messages = [said("m3", "Sent now.", 6), ...messages];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent(/^Agent: Sent now\.$/));
  });

  it("gives Confirm the focus when the group opens in the line, and Stop the focus when it closes", async ({ signal }) => {
    const user = setupUser(signal);
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running" });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [busy] }) }), "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Stop" }));
    const confirm = v.getByRole("button", { name: "Confirm" });
    expect(confirm).toHaveFocus();
    expect(v.getByRole("complementary", { name: "Agent status" })).toContainElement(confirm);
    await user.click(v.getByRole("button", { name: "Cancel" }));
    expect(v.getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  it("gives Stop the focus back and shows the error under the line when the stop fails", async ({ signal }) => {
    const user = setupUser(signal);
    const busy = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running" });
    const stopRun = async () => {
      throw new Error("409 the run is not active");
    };
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [busy] }), stopRun }), "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Stop" }));
    await user.click(v.getByRole("button", { name: "Confirm" }));
    const error = await v.findByRole("alert");
    expect(error).toHaveTextContent("Could not stop the run: 409 the run is not active");
    expect(v.getByRole("complementary", { name: "Agent status" })).toContainElement(error);
    expect(v.getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  // The watch page shows no row for a waiting run, but the chat page does: its Stop is only in the row.
  it("is in the row of the agent status of a waiting chat run, next to the Heart icon", async () => {
    const latest = run({
      id: "r9",
      watchId: null,
      chatId: "c1",
      issue: null,
      kind: "chat",
      status: "waiting",
      lastHeartbeatAt: new Date().toISOString(),
    });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [latest] }) }), "/wt/chats/c1");
    const stop = await v.findByRole("button", { name: "Stop" });
    const status = v.getByRole("complementary", { name: "Agent status" });
    expect(status).toContainElement(stop);
    expect(within(status).getByRole("img", { name: /^Waiting for an answer, last heartbeat/ })).toBeInTheDocument();
    expect(status).toHaveTextContent(/^Agentwaiting.+$/);
  });

  it.each(["done", "failed"] as const)("shows no row of the agent status for a %s chat run", async (status) => {
    const latest = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [latest] }) }), "/wt/chats/c1");
    expect(await v.findByRole("button", { name: /^(Close|Open)$/ })).toBeInTheDocument();
    expect(v.queryByRole("complementary", { name: "Agent status" })).not.toBeInTheDocument();
  });

  it.each(["queued", "done", "failed"] as const)("is not there for a %s chat run", async (status) => {
    const latest = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [latest] }) }), "/wt/chats/c1");
    expect(await v.findByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });
});

describe("Start now", () => {
  it("the chat page shows Start now for a queued latest run; a click calls runs.startNow and shows the forced note", async ({ signal }) => {
    const user = setupUser(signal);
    const queued = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued" });
    const forced = { ...queued, forcedAt: "2026-10-20T10:06:00.000Z" };
    const getChat = vi.fn(async () => chatWithRuns({ runs: [queued] }));
    const client = fakeClient({ getChat, startNow: async () => forced });
    const v = view(client, "/wt/chats/c1");
    const button = await v.findByRole("button", { name: "Start now" });
    // Start now and its note are in the row of the agent status, so they line up with it.
    const status = v.getByRole("complementary", { name: "Agent status" });
    expect(status).toContainElement(button);
    expect(status).toContainElement(v.getByText(/^Goes past max_runs:/));
    // An icon button in the line, with the note as its tooltip and its description.
    expect(button).toHaveAccessibleDescription(/^Goes past max_runs:/);
    expect(button.getAttribute("title")).toMatch(/^Start now\. Goes past max_runs:/);
    expect(button.querySelector("svg")).toHaveAttribute("width", "14");
    expect(status.querySelector(".card-meta")).toContainElement(button);
    // The reload after the start gets the forced run.
    getChat.mockImplementation(async () => chatWithRuns({ runs: [forced] }));
    await user.click(button);
    expect(client.runs.startNow).toHaveBeenCalledWith("r9");
    const note = await v.findByText(/^Forced .*: the run takes a free slot or the one extra slot of the team\./);
    expect(v.getByRole("complementary", { name: "Agent status" })).toContainElement(note);
    expect(v.queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });

  it.each(["running", "done"] as const)("is not there for a %s chat run", async (status) => {
    const latest = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status });
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ runs: [latest] }) }), "/wt/chats/c1");
    expect(await v.findByRole("button", { name: /^(Close|Open)$/ })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });
});

describe("Run again", () => {
  const failed = run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "failed", prompt: "Look into the logs", sdkSessionId: null });
  const stuck = { runs: [failed], messageWaits: true, latestRunUnstarted: true };

  it("starts a new chat run with the prompt of the latest run when a message waits and the latest run did not start", async ({ signal }) => {
    const user = setupUser(signal);
    const queued = run({ id: "r10", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued", prompt: "Look into the logs" });
    const client = fakeClient({ getChat: async () => chatWithRuns(stuck), startChatRun: async () => queued });
    const v = view(client, "/wt/chats/c1");
    expect(
      await v.findByText("The latest run did not start, so no agent reads this message now. Run again starts a run that reads it."),
    ).toBeInTheDocument();
    await user.click(await v.findByRole("button", { name: "Run again" }));
    expect(client.chats.startRun).toHaveBeenCalledWith("c1", { prompt: "Look into the logs" });
    await waitFor(() => expect(v.queryByRole("button", { name: "Run again" })).not.toBeInTheDocument());
    expect(v.getByRole("heading", { level: 1, name: "Chat" })).toHaveFocus();
  });

  it("moves the focus back to Run again when the start fails and the focus is on no element", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ getChat: async () => chatWithRuns(stuck), startChatRun: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/wt/chats/c1");
    (await v.findByRole("button", { name: "Run again" })).focus();
    await user.keyboard("{Enter}");
    const button = v.getByRole("button", { name: "Starting…" }) as HTMLButtonElement;
    expect(button).toBeDisabled();
    // jsdom does not blur a disabled button, so the test enables the button for the blur.
    button.disabled = false;
    button.blur();
    button.disabled = true;
    expect(document.body).toHaveFocus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat has an active run" })));

    expect(await v.findByRole("alert")).toHaveTextContent(/^Could not start the run: the chat has an active run$/);
    expect(v.getByRole("button", { name: "Run again" })).toBeEnabled();
    expect(v.getByRole("button", { name: "Run again" })).toHaveFocus();
  });

  it("keeps the focus on the element of the user when the start fails", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ getChat: async () => chatWithRuns(stuck), startChatRun: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Run again" }));
    const tab = v.getByRole("tab", { name: "Messages" });
    tab.focus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat has an active run" })));

    expect(v.getByRole("button", { name: "Run again" })).toBeEnabled();
    expect(tab).toHaveFocus();
  });

  it("keeps the focus on the element of the user when the start ends", async ({ signal }) => {
    const user = setupUser(signal);
    const queued = run({ id: "r10", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued", prompt: "Look into the logs" });
    let resolve: (run: Run) => void = () => {};
    const client = fakeClient({ getChat: async () => chatWithRuns(stuck), startChatRun: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Run again" }));
    const tab = v.getByRole("tab", { name: "Messages" });
    tab.focus();
    await act(async () => resolve(queued));

    expect(v.queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
    expect(tab).toHaveFocus();
  });

  // As on the watch page: the saved chat of the first mount has the number of its third load, and the number of a
  // load on the second mount is higher.
  it("shows after a sent message on a second mount, while the load of the page does not end", async ({ signal }) => {
    const user = setupUser(signal);
    const first = fakeClient({ getChat: async () => chatWithRuns({ runs: [failed] }) });
    const { unmount } = renderApp(first, "/wt/chats/c1");
    for (const loads of [1, 2, 3]) {
      await waitFor(() => expect(first.chats.get).toHaveBeenCalledTimes(loads));
      await act(async () => changes.ready());
    }
    unmount();

    let calls = 0;
    const client = fakeClient({
      getChat: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(chatWithRuns(stuck))),
      sendChat: async () => message({ id: "m3", watchId: null, chatId: "c1", text: "Go on" }),
    });
    const v = view(client, "/wt/chats/c1");
    await user.type(await v.findByRole("textbox", { name: "Message" }), "Go on");
    await user.click(v.getByRole("button", { name: "Send" }));
    expect(await v.findByRole("button", { name: "Run again" })).toBeInTheDocument();
    expect(client.chats.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["no message waits", { messageWaits: false }],
    ["the latest run started", { latestRunUnstarted: false }],
    ["the chat is closed", { closedAt: "2026-10-20T11:00:00.000Z" }],
    ["a run is active", { runs: [failed, run({ id: "r10", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "queued" })] }],
  ])("is not there when %s", async (_, overrides) => {
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ ...stuck, ...overrides }) }), "/wt/chats/c1");
    expect(await v.findByRole("button", { name: /^(Close|Open)$/ })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
  });
});

describe("the watch page of a moved chat", () => {
  it("goes to /chats/:id", async () => {
    const client = fakeClient({
      getWatch: async () => Promise.reject(new ApiRequestError(404, { error: "watch not found" })),
      getChat: async () => chatWithRuns(),
    });
    const v = view(client, "/wt/watches/c1");
    expect(await v.findByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    expect(client.chats.get).toHaveBeenCalledWith("c1");
    expect(await v.findByRole("form", { name: "Send a message" })).toBeInTheDocument();
  });

  it("shows watch not found when no chat has the id", async () => {
    const client = fakeClient({ getWatch: async () => Promise.reject(new ApiRequestError(404, { error: "watch not found" })) });
    const v = view(client, "/wt/watches/w404");
    expect(await v.findByText(/Could not load: watch not found/)).toBeInTheDocument();
  });
});

describe("the Chats page", () => {
  it("shows no extraction text on a card of a chat with no extractions", async () => {
    const v = view(fakeClient({ chats: async () => [chatListItem({ extractions: { filed: 0, total: 0 } })] }), "/chats");
    const row = await v.findByRole("article", { name: "Look into the logs" });
    expect(within(row).queryByRole("img", { name: /extractions filed/ })).not.toBeInTheDocument();
    expect(row.querySelector(".lucide-notebook-pen")).toBeNull();
    expect(row).not.toHaveTextContent("0/0");
  });

  it("lists the open chats of GET /chats, and the closed ones on Closed", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      chats: async (params) =>
        params?.closed
          ? [chatListItem({ id: "c2", title: "Old chat", closedAt: "2026-10-20T11:00:00.000Z", latestRun: { status: "done", stoppedAt: null, error: null } })]
          : [chatListItem({ extractions: { filed: 1, total: 3 }, latestRun: { status: "waiting", stoppedAt: null, error: null } })],
    });
    const v = view(client, "/");
    // The count of Chats in the nav loads the open chats too. Clear its call, so the assertion below pins the call of the page.
    await waitFor(() => expect(client.chats.list).toHaveBeenCalled());
    vi.mocked(client.chats.list).mockClear();
    await user.click(v.getAllByRole("link", { name: /^Chats\b/ })[0]!);
    const row = await v.findByRole("article", { name: "Look into the logs" });
    expect(within(row).getByRole("link", { name: "Look into the logs" })).toHaveAttribute("href", "/wt/chats/c1");
    // The extractions as filed/total, with the NotebookPen icon, in place of the unfiled badge.
    const count = within(row).getByRole("img", { name: "1 of 3 extractions filed" });
    expect(count).toHaveTextContent("1/3");
    expect(count.querySelector("svg")).toHaveClass("lucide-notebook-pen");
    expect(row).not.toHaveTextContent("unfiled");
    expect(row).toHaveTextContent("waiting");
    expect(client.chats.list).toHaveBeenCalledWith({ closed: false, team: "WT" });
    await user.click(v.getByRole("button", { name: "Closed" }));
    expect(await v.findByRole("article", { name: "Old chat" })).toBeInTheDocument();
    expect(client.chats.list).toHaveBeenCalledWith({ closed: true, team: "WT" });
    // The filter button keeps the focus when the list changes.
    expect(v.getByRole("button", { name: "Closed" })).toHaveFocus();
    expect(v.getByRole("button", { name: "Closed" })).toHaveAttribute("aria-pressed", "true");
  });

  it("goes from /watches/chats to /chats", async () => {
    const v = view(fakeClient(), "/wt/watches/chats");
    await findNoOpenChats(v);
  });

  it("starts a chat with POST /chats from the start button, and opens its page", async ({ signal }) => {
    const user = setupUser(signal);
    const started = { chat: { id: "c1", team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null, extractionId: null, askId: null }, run: chatWithRuns().runs[0]! };
    const client = fakeClient({ startChat: async () => started, getChat: async () => chatWithRuns() });
    const v = view(client, "/chats");
    await user.click(v.getByRole("button", { name: "New chat" }));
    await user.type(v.getByRole("textbox", { name: "Prompt" }), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
    expect(client.watches.create).not.toHaveBeenCalled();
    expect(await v.findByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    await act(async () => {});
  });
});

describe("links to a chat", () => {
  it("links an ask of a chat to its chat in the Asks inbox", async () => {
    const client = fakeClient({ allAsks: async () => [ask({ watchId: null, chatId: "c1", watchIssue: null, runKind: "chat" })] });
    const v = view(client, "/inbox/asks");
    expect(await v.findByRole("link", { name: "Chat" })).toHaveAttribute("href", "/chats/c1");
  });

  it("links a question of a chat to its chat in the Questions inbox", async () => {
    const client = fakeClient({ open: async () => [question({ watchId: null, chatId: "c1", issue: null })] });
    const v = view(client, "/inbox/questions");
    expect(await v.findByRole("link", { name: "Chat" })).toHaveAttribute("href", "/wt/chats/c1");
  });

  it("links an extraction of a chat to its chat in the Extractions inbox", async () => {
    const client = fakeClient({ allExtractions: async () => [extraction({ watchId: null, chatId: "c1", title: "Retry the sync" })] });
    const v = view(client, "/inbox/extractions");
    const card = await v.findByRole("article", { name: /Retry the sync/ });
    // "Open the chat" names the button that opens a closed chat on the Chats page, so the link has another name.
    expect(within(card).getByRole("link", { name: "Go to the chat" })).toHaveAttribute("href", "/chats/c1");
    expect(within(card).queryByRole("link", { name: "Open the chat" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: "Open the watch" })).not.toBeInTheDocument();
  });

  it("links an event of a chat to its chat in the events", async () => {
    const event = feedEvent({ watchId: null, chatId: "c1", issue: null, watchTitle: "Look into the logs", text: "Chat run done." });
    const v = view(fakeClient({ feed: async () => ({ events: [event], next: null }) }), "/events");
    expect(await v.findByRole("link", { name: "Look into the logs" })).toHaveAttribute("href", "/chats/c1");
  });
});

describe("the title of the chat", () => {
  const titleLine = (v: View) => v.getByText("Logs of the runner crash", { selector: ".chat-title-text" });
  const summary = (overrides: Parameters<typeof chatWithRuns>[0] = {}) =>
    chatWithRuns({ title: "Logs of the runner crash", titleSource: "summary", ...overrides });

  it("shows the heading Chat and the title on a line under it", async () => {
    const v = view(fakeClient({ getChat: async () => summary() }), "/wt/chats/c1");
    const heading = await v.findByRole("heading", { level: 1, name: "Chat" });
    const line = await v.findByText("Logs of the runner crash", { selector: ".chat-title-text" });
    expect(heading.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading).not.toHaveTextContent("Logs of the runner crash");
  });

  it("has a Refresh button with the RefreshCw icon for a summary title", async () => {
    const v = view(fakeClient({ getChat: async () => summary() }), "/wt/chats/c1");
    const button = await v.findByRole("button", { name: "Refresh the title" });
    expect(button).toBeEnabled();
    expect(button.querySelector("svg")).toHaveClass("lucide-refresh-cw");
    expect(v.queryByText("A new title is on its way")).not.toBeInTheDocument();
  });

  it("disables the button while a new title is on its way", async () => {
    const v = view(fakeClient({ getChat: async () => summary({ titleRefreshing: true }) }), "/wt/chats/c1");
    const button = await v.findByRole("button", { name: "Refresh the title" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("A new title is on its way");
    expect(v.getByText("A new title is on its way")).toBeVisible();
  });

  it("has no Refresh button for the title of the prompt", async () => {
    const v = view(fakeClient({ getChat: async () => chatWithRuns({ titleSource: "prompt" }) }), "/wt/chats/c1");
    expect(await v.findByText("Look into the logs", { selector: ".chat-title-text" })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Refresh the title" })).not.toBeInTheDocument();
  });

  it("requests a new title with POST /chats/:id/title/refresh, and the button is then disabled", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ getChat: async () => summary(), refreshChatTitle: async () => summary({ titleRefreshing: true }) });
    const v = view(client, "/wt/chats/c1");
    await user.click(await v.findByRole("button", { name: "Refresh the title" }));
    expect(client.chats.refreshTitle).toHaveBeenCalledWith("c1");
    expect(await v.findByText("A new title is on its way")).toBeInTheDocument();
    expect(v.getByRole("button", { name: "Refresh the title" })).toBeDisabled();
    // The button is disabled, so the title line gets the focus.
    expect(titleLine(v)).toHaveFocus();
  });

  it.for([
    ["a 409", new ApiRequestError(409, { error: "the chat has no summary title" }), "the chat has no summary title"],
    ["a failure", new Error("network down"), "network down"],
  ] as const)("shows an alert after %s, and the button is enabled again", async ([, error, text], { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ getChat: async () => summary(), refreshChatTitle: () => Promise.reject(error) });
    const v = view(client, "/wt/chats/c1");
    const button = await v.findByRole("button", { name: "Refresh the title" });
    await user.click(button);
    expect(await v.findByRole("alert")).toHaveTextContent(`Could not refresh the title: ${text}`);
    expect(button).toBeEnabled();
    expect(button).toHaveFocus();
  });
});
