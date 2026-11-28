import { act, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, CANCELED_BY_USER, StartedChat, UnreadableBodyError } from "@watchtower/contract";
import { chatListItem, run, runnerState, watch } from "../test/fixtures.ts";
import { changes, fakeClient, findNoOpenChats, setupUser, type View, view } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const promptBox = (v: View) => v.getByRole("textbox", { name: "Prompt" });
const keyField = (v: View) => v.getByRole("textbox", { name: "Issue key" });
const advanced = (v: View) => v.getByRole("button", { name: "Advanced ›" });
const start = (v: View) => v.getByRole("button", { name: /^Start (watch|chat)$/ });
const plus = (v: View) => v.getByRole("button", { name: "New chat" });
const closeButton = (v: View, title: string) => v.getByRole("button", { name: `Close the chat ${title}` });
const openButton = (v: View, title: string) => v.getByRole("button", { name: `Open the chat ${title}` });
const openForm = (user: ReturnType<typeof setupUser>, v: View) => user.click(plus(v));
const started = (issue: string | null, prompt = "") => ({
  watch: watch({ id: "w9", issue }),
  run: run({ id: "r9", watchId: "w9", issue, prompt }),
});

// A started chat (ADR 0038).
const startedChat = (prompt = "") => ({
  chat: { id: "c9", team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null, extractionId: null, askId: null },
  run: run({ id: "r9", watchId: null, chatId: "c9", issue: null, kind: "chat", prompt }),
});

// The page of the new chat.
function onChatPage(client: ReturnType<typeof fakeClient>) {
  client.chats.get.mockResolvedValue({
    ...startedChat().chat,
    title: "No prompt",
    titleSource: "prompt",
    titleRefreshing: false,
    extractions: { filed: 0, total: 0 },
    runs: [], suggestions: [], searches: [], messageWaits: false, latestRunUnstarted: false });
}

// The page of the new watch.
function onWatchPage(client: ReturnType<typeof fakeClient>, issue: string | null) {
  client.watches.get.mockResolvedValue({ ...watch({ id: "w9", issue }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] });
}

describe("start form", () => {
  it("hides the issue key until the user clicks Advanced, and has no kind select", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/chats");
    await openForm(user, v);
    await findNoOpenChats(v);
    expect(promptBox(v)).toBeVisible();
    expect(v.queryByRole("textbox", { name: "Issue key" })).not.toBeInTheDocument();
    expect(within(v.getByRole("main")).queryByRole("combobox")).not.toBeInTheDocument();
    expect(advanced(v)).toHaveAttribute("aria-expanded", "false");

    await user.click(advanced(v));
    expect(advanced(v)).toHaveAttribute("aria-expanded", "true");
    expect(keyField(v)).toBeVisible();
  });

  it("starts a watch without an issue from a prompt and opens its page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));

    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    // The heading shows before the effect of the page loads the watch.
    await waitFor(() => expect(client.chats.get).toHaveBeenCalledWith("c9"));
  });

  it("starts a watch on an issue without a prompt, with the key trimmed and upper-cased", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ createWatch: async () => started("WT-40") });
    onWatchPage(client, "WT-40");
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "  wt-40 ");
    await user.click(start(v));

    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "", issue: "WT-40" }, { team: "WT", timeoutMs: 30_000 });
    expect(await v.findByRole("heading", { level: 1, name: "WT-40" })).toBeInTheDocument();
  });

  it("starts a watch on an issue with a prompt", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ createWatch: async () => started("WT-40", "Keep it small") });
    onWatchPage(client, "WT-40");
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Keep it small");
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-40");
    await user.click(start(v));
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Keep it small", issue: "WT-40" }, { team: "WT", timeoutMs: 30_000 });
  });

  it("shows an error on the prompt box without a prompt and an issue key, and sends nothing", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient();
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "   ");
    await user.click(start(v));

    expect(promptBox(v)).toBeInvalid();
    expect(promptBox(v)).toHaveAccessibleDescription("write a prompt, or give an issue key");
    expect(promptBox(v)).toHaveFocus();
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the 400 of the API on the prompt box", async ({ signal }) => {
    const user = setupUser(signal);
    const error = new ApiRequestError(400, {
      error: "validation failed",
      issues: [{ path: "prompt", message: "write a prompt, or give an issue key" }],
    });
    const v = view(fakeClient({ startChat: () => Promise.reject(error) }), "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into it");
    await user.click(start(v));
    await waitFor(() => expect(promptBox(v)).toBeInvalid());
    expect(promptBox(v)).toHaveAccessibleDescription("write a prompt, or give an issue key");
    expect(promptBox(v)).toHaveFocus();
  });

  it("shows the message next to an invalid key and sends nothing", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient();
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT 12");
    await user.click(start(v));

    expect(keyField(v)).toBeInvalid();
    expect(keyField(v)).toHaveAccessibleDescription("Linear issue key, for example WT-12");
    expect(keyField(v)).toHaveFocus();
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("sends no issue key when the user closes Advanced", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.click(advanced(v));
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
  });

  it("shows the API message on a 409 and keeps the key", async ({ signal }) => {
    const user = setupUser(signal);
    const message = "issue WT-12 already has a queued, running, waiting or interrupted run";
    const v = view(fakeClient({ createWatch: () => Promise.reject(new ApiRequestError(409, { error: message })) }), "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.click(start(v));

    const form = v.getByRole("form", { name: "New chat" });
    expect(await within(form).findByRole("alert")).toHaveTextContent(message);
    expect(keyField(v)).toHaveValue("WT-12");
  });
});

describe("the chat list", () => {
  it("lists only the chats of the team of the context, each with a link under that team", async () => {
    const chats = [chatListItem({ id: "c4", team: "NS", title: "NS chat" }), chatListItem({ id: "c5", team: "WT", title: "WT chat" })];
    const client = fakeClient({ runners: async () => [runnerState("WT"), runnerState("NS")], chats: async (params) => (params?.closed ? [] : chats) });
    const v = view(client, "/ns/chats");
    const row = await v.findByRole("article", { name: "NS chat" });
    expect(within(row).getByRole("link", { name: "NS chat" })).toHaveAttribute("href", "/ns/chats/c4");
    expect(v.queryByRole("article", { name: "WT chat" })).not.toBeInTheDocument();
    expect(client.chats.list).toHaveBeenCalledWith({ closed: false, team: "NS" });
    expect(client.chats.list).toHaveBeenLastCalledWith({ closed: false, team: "NS" });
  });
});

describe("start a chat", () => {
  it("says Start chat without an issue key and Start watch with one, and starts a chat with no kind", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Write an ADR") });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Start chat" })).toBeInTheDocument();
    await user.click(advanced(v));
    expect(v.getByRole("button", { name: "Start chat" })).toBeInTheDocument();
    await user.type(keyField(v), "WT-12");
    expect(v.getByRole("button", { name: "Start watch" })).toBeInTheDocument();
    await user.clear(keyField(v));
    await user.type(promptBox(v), "Write an ADR");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Write an ADR", team: "WT" }, { timeoutMs: 30_000 });
  });

});

describe("start popup", () => {
  it("shows New chat as the first card of the Open list of /chats, with no form, and no button on the title line", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : [chatListItem({ id: "c1", title: "First chat" })]) });
    const v = view(client, "/chats");
    const title = await v.findByRole("heading", { level: 1, name: "Chats" });
    // The sidenav list of the chat titles has its own name, so this list is the list of the page.
    const list = await v.findByRole("list", { name: "Open chats" });
    expect(plus(v)).toBeVisible();
    // The caption is the name of the button. The plus icon has no name.
    expect(plus(v)).toHaveTextContent(/^New chat$/);
    expect(plus(v)).not.toHaveAttribute("aria-label");
    expect(plus(v)).toHaveClass("start-card");
    expect(plus(v).querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    // The card is above the chats.
    expect(plus(v).compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.parentElement?.classList.contains("page-head")).toBe(false);
    expect(v.getAllByRole("button", { name: "New chat" })).toHaveLength(1);
    expect(v.queryByRole("form", { name: "New chat" })).not.toBeInTheDocument();

    // The Closed filter has no card.
    await user.click(v.getByRole("button", { name: "Closed" }));
    expect(await v.findByText("No closed chats.")).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "New chat" })).not.toBeInTheDocument();
  });

  it("shows the New chat card while the Open list loads", async () => {
    const v = view(fakeClient({ chats: () => new Promise(() => {}) }), "/chats");
    expect(await v.findByText("Loading…")).toBeInTheDocument();
    expect(plus(v)).toBeVisible();
  });

  it("shows the New chat card after a failed load of the Open list", async () => {
    const v = view(fakeClient({ chats: async () => { throw new Error("down"); } }), "/chats");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: down");
    expect(plus(v)).toBeVisible();
  });

  it("shows no checkouts and no line about the teams on /chats", async () => {
    const v = view(fakeClient({ runners: async () => { throw new Error("down"); } }), "/chats");
    await findNoOpenChats(v);
    expect(v.queryByRole("list", { name: /^Checkouts?$/ })).not.toBeInTheDocument();
    expect(v.queryByText(/^Could not load the teams/)).not.toBeInTheDocument();
  });

  it("opens from Enter and Space on the card, and puts the focus back on the card after Close and a click on the backdrop", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/chats");
    await findNoOpenChats(v);
    plus(v).focus();
    await user.keyboard("{Enter}");
    expect(v.getByRole("dialog", { name: "New chat" })).toBeInTheDocument();
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(plus(v)).toHaveFocus();
    await user.keyboard(" ");
    expect(v.getByRole("dialog", { name: "New chat" })).toBeInTheDocument();
    await user.click(document.querySelector(".modal-backdrop")!);
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(plus(v)).toHaveFocus();
  });

  it("keeps a typed prompt after Close, Escape and a click outside, and empties it when the watch starts", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(plus(v)).toHaveFocus();
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.keyboard("{Escape}");
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.click(v.getByRole("dialog").parentElement!);
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    // The prompt stays when the user goes to another page.
    await user.click(within(v.getByRole("complementary")).getByRole("link", { name: "Watch Tower, Dashboard" }));
    await user.click(v.getByRole("link", { name: "Chats" }));
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.click(start(v));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    await user.click(v.getByRole("link", { name: "Chats" }));
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("");
  });

  it("shows Starting… in a popup that opens again while the watch starts, and sends the prompt once", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (value: ReturnType<typeof startedChat>) => void = () => {};
    const client = fakeClient({ startChat: () => new Promise((r) => (resolve = r)) });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(promptBox(v)).toBeDisabled();
    expect(promptBox(v)).toHaveValue("Look into the logs");
    // The prompt box is disabled, so the focus goes to Close, and Escape closes the popup.
    expect(within(v.getByRole("dialog")).getByRole("button", { name: "Close" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    await user.click(v.getByRole("button", { name: "Starting…" }));
    expect(client.chats.start).toHaveBeenCalledTimes(1);
    await act(async () => resolve(startedChat("Look into the logs")));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    await user.click(v.getByRole("link", { name: "Chats" }));
    await openForm(user, v);
    expect(start(v)).toBeEnabled();
    expect(promptBox(v)).toHaveValue("");
  });

  it("stops Starting… and shows the error after 30 s without an answer, also in a popup that opens again", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The API never answers. Like the real client, the create stops at its timeout.
    const client = fakeClient({
      startChat: (_input, options) =>
        new Promise((_resolve, reject) => {
          if (options?.timeoutMs !== undefined) setTimeout(() => reject(new ApiTimeoutError(options.timeoutMs!)), options.timeoutMs);
        }),
    });
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();

    await act(async () => vi.advanceTimersByTime(29_000));
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await act(async () => vi.advanceTimersByTime(1_000));
    const message = "The API did not answer in 30 s, so the page does not know if it started the chat. Look in Chats before you start it again.";
    expect(start(v)).toBeEnabled();
    expect(within(v.getByRole("form", { name: "New chat" })).getByRole("alert")).toHaveTextContent(message);
    expect(within(v.getByRole("form", { name: "New chat" })).getByRole("alert")).not.toHaveTextContent("Could not start");
    expect(promptBox(v)).toHaveValue("Look into the logs");

    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    expect(start(v)).toBeEnabled();
    expect(within(v.getByRole("form", { name: "New chat" })).getByRole("alert")).toHaveTextContent(message);
  });

  it("points to Watches, not Chats, when the start of a watch with an issue key gets no answer", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ createWatch: () => Promise.reject(new ApiTimeoutError(30_000)) }), "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(await within(v.getByRole("form", { name: "New chat" })).findByRole("alert")).toHaveTextContent(
      "so the page does not know if it started the watch. Look in Watches before you start it again.",
    );
  });

  it("a 201 whose body the client cannot read tells that the API started the chat, not that the start failed", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ startChat: () => Promise.reject(new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input"))) }), "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "New chat" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API answered 201: it started the chat. The page cannot read the body of the answer: look in Chats for the chat.");
    expect(alert).not.toHaveTextContent("Could not start");
  });

  it("a 201 whose body does not agree with the schema tells that the API started the chat, not that the start failed", async ({ signal }) => {
    const user = setupUser(signal);
    const zod = StartedChat.safeParse({ chat: 1 }).error;
    const v = view(fakeClient({ startChat: () => Promise.reject(zod) }), "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "New chat" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API started the chat. The page cannot read the body of the answer: look in Chats for the chat.");
    expect(alert).not.toHaveTextContent("Could not start");
  });

  it("a 201 of a watch with an issue key whose body the client cannot read tells that the API started the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ createWatch: () => Promise.reject(new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input"))) }), "/chats");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "New chat" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API answered 201: it started the watch. The page cannot read the body of the answer: look in Watches for the watch.");
  });

  it("opens from New chat of the Chats page as the popup New chat with the focus on the prompt, and closes on Escape with the focus back on New chat", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/chats");
    expect(plus(v)).toHaveAttribute("aria-expanded", "false");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    // The popup, its heading and its form have the name of the button that opens the popup.
    expect(plus(v)).toHaveTextContent(/^New chat$/);
    const dialog = v.getByRole("dialog", { name: "New chat" });
    expect(within(dialog).getByRole("heading", { level: 2, name: "New chat" })).toBeInTheDocument();
    expect(within(dialog).getByRole("form", { name: "New chat" })).toBeInTheDocument();
    expect(within(dialog).queryByText("Start a watch")).not.toBeInTheDocument();
    expect(promptBox(v)).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(plus(v)).toHaveFocus();
  });

  it("closes on Close and on a click outside the popup", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/chats");
    await openForm(user, v);
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    await user.click(v.getByRole("dialog").parentElement!);
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the focus in the popup on Tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/chats");
    await openForm(user, v);
    const close = within(v.getByRole("dialog")).getByRole("button", { name: "Close" });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(v.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    close.focus();
    await user.tab({ shift: true });
    expect(start(v)).toHaveFocus();
    // After a click on the title, the popup has the focus. Tab goes to the first item, Shift+Tab to the last item.
    const title = within(v.getByRole("dialog")).getByRole("heading", { name: "New chat" });
    await user.click(title);
    await user.tab();
    expect(close).toHaveFocus();
    await user.click(title);
    await user.tab({ shift: true });
    expect(start(v)).toHaveFocus();
  });

  it("keeps the focus in the popup on Tab while the watch starts", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: () => new Promise(() => {}) });
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    const close = within(v.getByRole("dialog")).getByRole("button", { name: "Close" });
    expect(close).toHaveFocus();
    // The fields are disabled, so Close is the only item that can have the focus.
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
  });

  it("moves the focus to Close when the watch starts, so that Escape closes the popup", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: () => new Promise(() => {}) });
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();
    // A browser moves the focus from a disabled button to the page, so the popup moves it to Close.
    expect(within(v.getByRole("dialog")).getByRole("button", { name: "Close" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows the error of a start that fails after the popup closed, and removes it when the user starts again", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (reason: Error) => void = () => {};
    const create = vi.fn(() => new Promise<ReturnType<typeof startedChat>>((_, r) => (reject = r)));
    const client = fakeClient({ startChat: create });
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await act(async () => reject(new Error("The runner is down")));
    await openForm(user, v);
    expect(v.getByRole("alert")).toHaveTextContent("Could not start the chat: The runner is down");
    expect(start(v)).toBeEnabled();
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.click(start(v));
    expect(create).toHaveBeenCalledTimes(2);
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("opens the page of a watch that starts after the popup closed, also from another page, and empties the prompt", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (value: ReturnType<typeof startedChat>) => void = () => {};
    const client = fakeClient({ startChat: () => new Promise((r) => (resolve = r)) });
    onChatPage(client);
    const v = view(client, "/chats");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await user.click(within(v.getByRole("complementary")).getByRole("link", { name: "Watch Tower, Dashboard" }));
    expect(v.queryByRole("heading", { level: 1, name: "Chats" })).not.toBeInTheDocument();
    await act(async () => resolve(startedChat("Look into the logs")));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    await user.click(v.getByRole("link", { name: "Chats" }));
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("");
  });

  it("closes on Escape after a click on the title or on Starting…", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: () => new Promise(() => {}) });
    const v = view(client, "/chats");
    // A click on a spot that cannot have the focus moves the focus to the popup, so the popup gets Escape.
    await openForm(user, v);
    await user.click(within(v.getByRole("dialog")).getByRole("heading", { name: "New chat" }));
    expect(v.getByRole("dialog")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(v.getByRole("button", { name: "Starting…" }));
    expect(v.getByRole("dialog")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("has no New chat in the nav or in the mobile menu", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
    expect(await v.findByRole("heading", { level: 1, name: "Dev" })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "New chat" })).not.toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Menu" }));
    expect(within(v.getByRole("navigation", { name: "Menu" })).queryByRole("button", { name: "New chat" })).not.toBeInTheDocument();
  });
});

describe("close a chat from the list", () => {
  const open = [
    chatListItem({ id: "c1", title: "First chat" }),
    chatListItem({ id: "c2", title: "Second chat" }),
    chatListItem({ id: "c3", title: "Third chat" }),
  ];
  const closedChat = (id: string) => ({ id, team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: "2026-10-20T12:00:00.000Z", extractionId: null, askId: null });

  it("closes the chat, takes its row from the Open list and moves the focus to the next row", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: async (id) => closedChat(id) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));

    expect(client.chats.close).toHaveBeenCalledWith("c2");
    await waitFor(() => expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument());
    expect(within(v.getByRole("article", { name: "Third chat" })).getByRole("link", { name: "Third chat" })).toHaveFocus();
  });

  it("moves the focus to the row before after a close of the last row, and to the title after the close of the only row", async ({ signal }) => {
    const user = setupUser(signal);
    let rows = open.slice(0, 2);
    const client = fakeClient({
      chats: async (params) => (params?.closed ? [] : rows),
      closeChat: async (id) => {
        rows = rows.filter((c) => c.id !== id);
        return closedChat(id);
      },
    });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    await waitFor(() => expect(within(v.getByRole("article", { name: "First chat" })).getByRole("link", { name: "First chat" })).toHaveFocus());

    await user.click(closeButton(v, "First chat"));
    await findNoOpenChats(v);
    expect(v.getByRole("heading", { level: 1, name: "Chats" })).toHaveFocus();
  });

  it("keeps the focus on the Closed filter when the user clicks it before the close returns", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    const closedFilter = v.getByRole("button", { name: "Closed" });
    await user.click(closedFilter);
    await v.findByText("No closed chats.");
    await act(async () => resolve(closedChat("c2")));

    expect(closedFilter).toHaveFocus();
  });

  it("keeps the focus on no element when the user goes to the Closed filter and the focus is on no element when the close returns", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    await user.click(v.getByRole("button", { name: "Closed" }));
    await v.findByText("No closed chats.");
    // The list of the Open filter is not on the page now. The focus is on no element.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.body).toHaveFocus();
    await act(async () => resolve(closedChat("c2")));

    expect(v.getByRole("heading", { level: 1, name: "Chats" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("moves the focus to the next row of the list of the page when a load added a chat during the close", async ({ signal }) => {
    const user = setupUser(signal);
    let rows = open;
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : rows), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    rows = [chatListItem({ id: "c4", title: "Newer chat" }), ...open];
    await act(async () => changes.change("chats"));
    await v.findByRole("article", { name: "Newer chat" });
    await act(async () => resolve(closedChat("c2")));

    expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument();
    expect(within(v.getByRole("article", { name: "Third chat" })).getByRole("link", { name: "Third chat" })).toHaveFocus();
  });

  it("moves the focus to the title when a load removed the row during the close", async ({ signal }) => {
    const user = setupUser(signal);
    let rows = open;
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : rows), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    rows = open.filter((c) => c.id !== "c2");
    await act(async () => changes.change("chats"));
    await waitFor(() => expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument());
    await act(async () => resolve(closedChat("c2")));

    expect(v.getByRole("heading", { level: 1, name: "Chats" })).toHaveFocus();
  });

  it("disables the button while the close waits for the API, and sends the close once", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    expect(closeButton(v, "Second chat")).toBeDisabled();
    await user.click(closeButton(v, "Second chat"));
    expect(client.chats.close).toHaveBeenCalledTimes(1);

    await act(async () => resolve(closedChat("c2")));
    expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument();
  });

  it("disables the button while the chat run is queued, running or interrupted, and says why", async () => {
    const client = fakeClient({
      chats: async (params) =>
        params?.closed
          ? []
          : [
              chatListItem({ id: "c1", title: "Queued chat", latestRun: { status: "queued", stoppedAt: null, error: null } }),
              chatListItem({ id: "c2", title: "Running chat", latestRun: { status: "running", stoppedAt: null, error: null } }),
              chatListItem({ id: "c3", title: "Interrupted chat", latestRun: { status: "interrupted", stoppedAt: null, error: null } }),
              chatListItem({ id: "c4", title: "Waiting chat", latestRun: { status: "waiting", stoppedAt: null, error: null } }),
            ],
    });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Queued chat" });
    for (const title of ["Queued chat", "Running chat"]) {
      expect(closeButton(v, title)).toBeDisabled();
      expect(closeButton(v, title)).toHaveAccessibleDescription("The agent is working. Close the chat after its turn.");
      expect(closeButton(v, title)).toHaveAttribute("title", "The agent is working. Close the chat after its turn.");
    }
    expect(closeButton(v, "Interrupted chat")).toBeDisabled();
    expect(closeButton(v, "Interrupted chat")).toHaveAccessibleDescription("The runner resumes the run. Close the chat after its turn.");
    expect(closeButton(v, "Waiting chat")).toBeEnabled();
    expect(closeButton(v, "Waiting chat")).toHaveAttribute("title", "Close the chat Waiting chat");
  });

  it("shows canceled, not failed, for a chat whose latest run the user canceled, and failed for a run that failed", async () => {
    const client = fakeClient({
      chats: async (params) =>
        params?.closed
          ? []
          : [
              chatListItem({ id: "c1", title: "Canceled chat", latestRun: { status: "failed", stoppedAt: "2026-10-20T10:05:00.000Z", error: CANCELED_BY_USER } }),
              chatListItem({ id: "c2", title: "Failed chat", latestRun: { status: "failed", stoppedAt: null, error: "no slot" } }),
            ],
    });
    const v = view(client, "/chats");
    const canceled = await v.findByRole("article", { name: "Canceled chat" });
    expect(within(canceled).getByText("canceled")).toHaveClass("badge", "badge-canceled");
    expect(within(canceled).queryByText("failed")).toBeNull();
    expect(closeButton(v, "Canceled chat")).toBeEnabled();
    expect(within(v.getByRole("article", { name: "Failed chat" })).getByText("failed")).toHaveClass("badge", "badge-failed");
  });

  it("shows an error line when the close fails, and keeps the row", async ({ signal }) => {
    const user = setupUser(signal);
    const error = new ApiRequestError(409, { error: "the chat run is queued, running or interrupted" });
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open.slice(0, 1)), closeChat: () => Promise.reject(error) });
    const v = view(client, "/chats");
    const row = await v.findByRole("article", { name: "First chat" });
    await user.click(closeButton(v, "First chat"));

    expect(await within(row).findByRole("alert")).toHaveTextContent(/^Could not close the chat: the chat run is queued, running or interrupted$/);
    expect(v.getByRole("article", { name: "First chat" })).toBeInTheDocument();
    expect(closeButton(v, "First chat")).toBeEnabled();
  });

  it("moves the focus back to the Close button when the close fails and the focus is on no element", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    closeButton(v, "Second chat").focus();
    await user.keyboard("{Enter}");
    const button = closeButton(v, "Second chat") as HTMLButtonElement;
    expect(button).toBeDisabled();
    // A browser moves the focus from a disabled button to the page. jsdom does not, and it does not blur a disabled
    // button, so the test enables the button for the blur.
    button.disabled = false;
    button.blur();
    button.disabled = true;
    expect(document.body).toHaveFocus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat run is queued, running or interrupted" })));

    expect(closeButton(v, "Second chat")).toBeEnabled();
    expect(closeButton(v, "Second chat")).toHaveFocus();
  });

  it("keeps the focus on the element of the user when the close fails", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((_, r) => (reject = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    const first = within(v.getByRole("article", { name: "First chat" })).getByRole("link", { name: "First chat" });
    first.focus();
    await act(async () => reject(new ApiRequestError(409, { error: "the chat run is queued, running or interrupted" })));

    expect(closeButton(v, "Second chat")).toBeEnabled();
    expect(first).toHaveFocus();
  });

  it("keeps the focus on the link of another row when the user moves it there before the close returns", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof closedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open), closeChat: () => new Promise((r) => (resolve = r)) });
    const v = view(client, "/chats");
    await v.findByRole("article", { name: "Second chat" });
    await user.click(closeButton(v, "Second chat"));
    const first = within(v.getByRole("article", { name: "First chat" })).getByRole("link", { name: "First chat" });
    first.focus();
    await act(async () => resolve(closedChat("c2")));

    expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument();
    expect(first).toHaveFocus();
  });

  it("gives no Open button to an open chat", async () => {
    const client = fakeClient({ chats: async (params) => (params?.closed ? [] : open.slice(0, 1)) });
    const v = view(client, "/chats");
    const row = await v.findByRole("article", { name: "First chat" });
    expect(within(row).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Close the chat First chat"]);
  });
});

describe("open a chat from the list", () => {
  const closedAt = "2026-10-20T12:00:00.000Z";
  const closed = [
    chatListItem({ id: "c1", title: "First chat", closedAt }),
    chatListItem({ id: "c2", title: "Second chat", closedAt }),
    chatListItem({ id: "c3", title: "Third chat", closedAt }),
  ];
  const openedChat = (id: string) => ({ id, team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null, extractionId: null, askId: null });

  // The page with the Closed filter on.
  async function closedList(user: ReturnType<typeof setupUser>, client: ReturnType<typeof fakeClient>) {
    const v = view(client, "/chats");
    await findNoOpenChats(v);
    await user.click(v.getByRole("button", { name: "Closed" }));
    await v.findByRole("list", { name: "Closed chats" });
    return v;
  }

  it("gives an Open button and no Close button to a closed chat, also while its run is queued", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      chats: async (params) => (params?.closed ? [chatListItem({ id: "c9", title: "Old chat", closedAt, latestRun: { status: "queued", stoppedAt: null, error: null } })] : []),
    });
    const v = await closedList(user, client);
    const row = v.getByRole("article", { name: "Old chat" });
    expect(within(row).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Open the chat Old chat"]);
    expect(openButton(v, "Old chat")).toBeEnabled();
    expect(openButton(v, "Old chat")).toHaveAttribute("title", "Open the chat Old chat");
    expect(openButton(v, "Old chat")).not.toHaveAttribute("aria-describedby");
  });

  it("opens the chat, takes its row from the Closed list and moves the focus to the next row", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed : []), openChat: async (id) => openedChat(id) });
    const v = await closedList(user, client);
    await user.click(openButton(v, "Second chat"));

    expect(client.chats.open).toHaveBeenCalledTimes(1);
    expect(client.chats.open).toHaveBeenCalledWith("c2");
    expect(client.chats.close).not.toHaveBeenCalled();
    await waitFor(() => expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument());
    expect(within(v.getByRole("article", { name: "Third chat" })).getByRole("link", { name: "Third chat" })).toHaveFocus();
  });

  it("moves the focus to the row before after an open of the last row, and to the title after the open of the only row", async ({ signal }) => {
    const user = setupUser(signal);
    let rows = closed.slice(0, 2);
    const client = fakeClient({
      chats: async (params) => (params?.closed ? rows : []),
      openChat: async (id) => {
        rows = rows.filter((c) => c.id !== id);
        return openedChat(id);
      },
    });
    const v = await closedList(user, client);
    await user.click(openButton(v, "Second chat"));
    await waitFor(() => expect(within(v.getByRole("article", { name: "First chat" })).getByRole("link", { name: "First chat" })).toHaveFocus());

    await user.click(openButton(v, "First chat"));
    expect(await v.findByText("No closed chats.")).toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1, name: "Chats" })).toHaveFocus();
  });

  it("keeps the focus on the Open filter when the user clicks it before the open returns", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof openedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed : []), openChat: () => new Promise((r) => (resolve = r)) });
    const v = await closedList(user, client);
    await user.click(openButton(v, "Second chat"));
    const openFilter = v.getByRole("button", { name: "Open" });
    await user.click(openFilter);
    await findNoOpenChats(v);
    await act(async () => resolve(openedChat("c2")));

    expect(openFilter).toHaveFocus();
  });

  it("keeps the focus on the link of another row when the user moves it there before the open returns", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof openedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed : []), openChat: () => new Promise((r) => (resolve = r)) });
    const v = await closedList(user, client);
    await user.click(openButton(v, "Second chat"));
    const first = within(v.getByRole("article", { name: "First chat" })).getByRole("link", { name: "First chat" });
    first.focus();
    await act(async () => resolve(openedChat("c2")));

    expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument();
    expect(first).toHaveFocus();
  });

  it("disables the button while the open waits for the API, and sends the open once", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (chat: ReturnType<typeof openedChat>) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed : []), openChat: () => new Promise((r) => (resolve = r)) });
    const v = await closedList(user, client);
    await user.click(openButton(v, "Second chat"));
    expect(openButton(v, "Second chat")).toBeDisabled();
    await user.click(openButton(v, "Second chat"));
    expect(client.chats.open).toHaveBeenCalledTimes(1);

    await act(async () => resolve(openedChat("c2")));
    expect(v.queryByRole("article", { name: "Second chat" })).not.toBeInTheDocument();
  });

  it("shows an error line when the open fails, and keeps the row", async ({ signal }) => {
    const user = setupUser(signal);
    const error = new ApiRequestError(404, { error: "chat not found" });
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed.slice(0, 1) : []), openChat: () => Promise.reject(error) });
    const v = await closedList(user, client);
    const row = v.getByRole("article", { name: "First chat" });
    await user.click(openButton(v, "First chat"));

    expect(await within(row).findByRole("alert")).toHaveTextContent(/^Could not open the chat: chat not found$/);
    expect(v.getByRole("article", { name: "First chat" })).toBeInTheDocument();
    expect(openButton(v, "First chat")).toBeEnabled();
  });

  it("moves the focus back to the Open button when the open fails and the focus is on no element", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const client = fakeClient({ chats: async (params) => (params?.closed ? closed : []), openChat: () => new Promise((_, r) => (reject = r)) });
    const v = await closedList(user, client);
    openButton(v, "Second chat").focus();
    await user.keyboard("{Enter}");
    const button = openButton(v, "Second chat") as HTMLButtonElement;
    expect(button).toBeDisabled();
    // jsdom does not blur a disabled button, so the test enables the button for the blur.
    button.disabled = false;
    button.blur();
    button.disabled = true;
    expect(document.body).toHaveFocus();
    await act(async () => reject(new ApiRequestError(404, { error: "chat not found" })));

    expect(openButton(v, "Second chat")).toBeEnabled();
    expect(openButton(v, "Second chat")).toHaveFocus();
  });
});
