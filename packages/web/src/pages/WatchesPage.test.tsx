import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, DONE_LIMIT, type DoneIssue, type DoneRow, StartedChat, UnreadableBodyError } from "@watchtower/contract";
import { doneWatch, inProgressWatch, issue, run, stackRow, stackRun, stacks, watch } from "../test/fixtures.ts";
import { STACK_REPORT_LIMIT_MS } from "./RunCard.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { changes, fakeClient, renderApp, setupUser, type View, view } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const promptBox = (v: View) => v.getByRole("textbox", { name: "Prompt" });
const keyField = (v: View) => v.getByRole("textbox", { name: "Issue key" });
const advanced = (v: View) => v.getByRole("button", { name: "Advanced ›" });
const start = (v: View) => v.getByRole("button", { name: /^Start (watch|chat)$/ });
const plus = (v: View) => v.getByRole("button", { name: "Start a watch" });
const openForm = (user: ReturnType<typeof setupUser>, v: View) => user.click(plus(v));
const started = (issue: string | null, prompt = "") => ({
  watch: watch({ id: "w9", issue }),
  run: run({ id: "r9", watchId: "w9", issue, prompt }),
});

// A started chat (ADR 0038).
const startedChat = (prompt = "") => ({
  chat: { id: "c9", team: "WT", startedBy: "user" as const, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null },
  run: run({ id: "r9", watchId: null, chatId: "c9", issue: null, kind: "chat", prompt }),
});

// The page of the new chat.
function onChatPage(client: ReturnType<typeof fakeClient>) {
  client.chats.get.mockResolvedValue({ ...startedChat().chat, runs: [], suggestions: [], searches: [], messageWaits: false, latestRunUnstarted: false });
}

// The page of the new watch.
function onWatchPage(client: ReturnType<typeof fakeClient>, issue: string | null) {
  client.watches.get.mockResolvedValue({ ...watch({ id: "w9", issue }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] });
}

describe("start form", () => {
  it("hides the issue key until the user clicks Advanced, and has no kind select", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches");
    await openForm(user, v);
    await v.findByText("No watches in scoping.");
    expect(promptBox(v)).toBeVisible();
    expect(v.queryByRole("textbox", { name: "Issue key" })).not.toBeInTheDocument();
    expect(v.queryByRole("combobox")).not.toBeInTheDocument();
    expect(advanced(v)).toHaveAttribute("aria-expanded", "false");

    await user.click(advanced(v));
    expect(advanced(v)).toHaveAttribute("aria-expanded", "true");
    expect(keyField(v)).toBeVisible();
  });

  it("starts a watch without an issue from a prompt and opens its page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/watches");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));

    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs" }, { timeoutMs: 30_000 });
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    // The heading shows before the effect of the page loads the watch.
    await waitFor(() => expect(client.chats.get).toHaveBeenCalledWith("c9"));
  });

  it("starts a watch on an issue without a prompt, with the key trimmed and upper-cased", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ createWatch: async () => started("WT-40") });
    onWatchPage(client, "WT-40");
    const v = view(client, "/watches");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "  wt-40 ");
    await user.click(start(v));

    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "", issue: "WT-40" }, { timeoutMs: 30_000 });
    expect(await v.findByRole("heading", { level: 1, name: "WT-40" })).toBeInTheDocument();
  });

  it("starts a watch on an issue with a prompt", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ createWatch: async () => started("WT-40", "Keep it small") });
    onWatchPage(client, "WT-40");
    const v = view(client, "/watches");
    await openForm(user, v);
    await user.type(promptBox(v), "Keep it small");
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-40");
    await user.click(start(v));
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Keep it small", issue: "WT-40" }, { timeoutMs: 30_000 });
  });

  it("shows an error on the prompt box without a prompt and an issue key, and sends nothing", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient();
    const v = view(client, "/watches");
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
    const v = view(fakeClient({ startChat: () => Promise.reject(error) }), "/watches");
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
    const v = view(client, "/watches");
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
    const v = view(client, "/watches");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.click(advanced(v));
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs" }, { timeoutMs: 30_000 });
  });

  it("shows the API message on a 409 and keeps the key", async ({ signal }) => {
    const user = setupUser(signal);
    const message = "issue WT-12 already has a queued, running, waiting or interrupted run";
    const v = view(fakeClient({ createWatch: () => Promise.reject(new ApiRequestError(409, { error: message })) }), "/watches");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.click(start(v));

    const form = v.getByRole("form", { name: "Start a watch" });
    expect(await within(form).findByRole("alert")).toHaveTextContent(message);
    expect(keyField(v)).toHaveValue("WT-12");
  });
});

describe("start a chat", () => {
  it("says Start chat without an issue key and Start watch with one, and starts a chat with no kind", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Write an ADR") });
    onChatPage(client);
    const v = view(client, "/watches");
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Start chat" })).toBeInTheDocument();
    await user.click(advanced(v));
    expect(v.getByRole("button", { name: "Start chat" })).toBeInTheDocument();
    await user.type(keyField(v), "WT-12");
    expect(v.getByRole("button", { name: "Start watch" })).toBeInTheDocument();
    await user.clear(keyField(v));
    await user.type(promptBox(v), "Write an ADR");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Write an ADR" }, { timeoutMs: 30_000 });
  });

});

describe("start popup", () => {
  it("shows the + on /watches and no form", async () => {
    const v = view(fakeClient(), "/watches");
    expect(await v.findByRole("heading", { name: "Scoping" })).toBeInTheDocument();
    expect(plus(v)).toBeVisible();
    expect(v.queryByRole("form", { name: "Start a watch" })).not.toBeInTheDocument();
  });

  it("keeps a typed prompt after Close, Escape and a click outside, and empties it when the watch starts", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/watches/dev");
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
    await user.click(v.getByRole("link", { name: "Chats" }));
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.click(start(v));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("");
  });

  it("shows Starting… in a popup that opens again while the watch starts, and sends the prompt once", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (value: ReturnType<typeof startedChat>) => void = () => {};
    const client = fakeClient({ startChat: () => new Promise((r) => (resolve = r)) });
    onChatPage(client);
    const v = view(client, "/watches/dev");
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
    const v = view(client, "/watches/dev");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs" }, { timeoutMs: 30_000 });
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();

    await act(async () => vi.advanceTimersByTime(29_000));
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await act(async () => vi.advanceTimersByTime(1_000));
    const message = "The API did not answer in 30 s, so the page does not know if it started the chat. Look in Chats before you start it again.";
    expect(start(v)).toBeEnabled();
    expect(within(v.getByRole("form", { name: "Start a watch" })).getByRole("alert")).toHaveTextContent(message);
    expect(within(v.getByRole("form", { name: "Start a watch" })).getByRole("alert")).not.toHaveTextContent("Could not start");
    expect(promptBox(v)).toHaveValue("Look into the logs");

    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await openForm(user, v);
    expect(start(v)).toBeEnabled();
    expect(within(v.getByRole("form", { name: "Start a watch" })).getByRole("alert")).toHaveTextContent(message);
  });

  it("points to Watches, not Chats, when the start of a watch with an issue key gets no answer", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ createWatch: () => Promise.reject(new ApiTimeoutError(30_000)) }), "/watches/dev");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    expect(await within(v.getByRole("form", { name: "Start a watch" })).findByRole("alert")).toHaveTextContent(
      "so the page does not know if it started the watch. Look in Watches before you start it again.",
    );
  });

  it("a 201 whose body the client cannot read tells that the API started the chat, not that the start failed", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ startChat: () => Promise.reject(new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input"))) }), "/watches/dev");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "Start a watch" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API answered 201: it started the chat. The page cannot read the body of the answer: look in Chats for the chat.");
    expect(alert).not.toHaveTextContent("Could not start");
  });

  it("a 201 whose body does not agree with the schema tells that the API started the chat, not that the start failed", async ({ signal }) => {
    const user = setupUser(signal);
    const zod = StartedChat.safeParse({ chat: 1 }).error;
    const v = view(fakeClient({ startChat: () => Promise.reject(zod) }), "/watches/dev");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "Start a watch" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API started the chat. The page cannot read the body of the answer: look in Chats for the chat.");
    expect(alert).not.toHaveTextContent("Could not start");
  });

  it("a 201 of a watch with an issue key whose body the client cannot read tells that the API started the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ createWatch: () => Promise.reject(new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input"))) }), "/watches/dev");
    await openForm(user, v);
    await user.click(advanced(v));
    await user.type(keyField(v), "WT-12");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    const alert = await within(v.getByRole("form", { name: "Start a watch" })).findByRole("alert");
    expect(alert).toHaveTextContent("The API answered 201: it started the watch. The page cannot read the body of the answer: look in Watches for the watch.");
  });

  it("shares the prompt between the mobile menu and the side menu", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
    await user.click(v.getByRole("button", { name: "Menu" }));
    const menu = v.getByRole("navigation", { name: "Menu" });
    await user.click(within(menu).getByRole("button", { name: "Start a watch" }));
    await user.type(promptBox(v), "Look into the logs");
    await user.keyboard("{Escape}");
    await user.click(v.getByRole("button", { name: "Menu" }));
    expect(v.queryByRole("navigation", { name: "Menu" })).not.toBeInTheDocument();
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.keyboard("{Escape}");
    await user.click(v.getByRole("button", { name: "Menu" }));
    await user.click(within(v.getByRole("navigation", { name: "Menu" })).getByRole("button", { name: "Start a watch" }));
    expect(promptBox(v)).toHaveValue("Look into the logs");
  });

  it("opens from the + of the nav with the focus on the prompt, and closes on Escape with the focus back on the +", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
    expect(plus(v)).toHaveAttribute("aria-expanded", "false");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    const dialog = v.getByRole("dialog", { name: "Start a watch" });
    expect(within(dialog).getByRole("form", { name: "Start a watch" })).toBeInTheDocument();
    expect(promptBox(v)).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(plus(v)).toHaveFocus();
  });

  it("closes on Close and on a click outside the popup", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
    await openForm(user, v);
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    await openForm(user, v);
    await user.click(v.getByRole("dialog").parentElement!);
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the focus in the popup on Tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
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
    const title = within(v.getByRole("dialog")).getByRole("heading", { name: "Start a watch" });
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
    const v = view(client, "/watches/dev");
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

  it("closes a popup from the other menu when the watch that starts opens its page", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: (value: ReturnType<typeof startedChat>) => void = () => {};
    const client = fakeClient({ startChat: () => new Promise((r) => (resolve = r)) });
    onChatPage(client);
    const v = view(client, "/watches/dev");
    await user.click(v.getByRole("button", { name: "Menu" }));
    await user.click(within(v.getByRole("navigation", { name: "Menu" })).getByRole("button", { name: "Start a watch" }));
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await user.click(v.getByRole("button", { name: "Menu" }));
    expect(v.queryByRole("navigation", { name: "Menu" })).not.toBeInTheDocument();
    await openForm(user, v);
    expect(v.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await act(async () => resolve(startedChat("Look into the logs")));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("moves the focus to Close when the watch starts, so that Escape closes the popup", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: () => new Promise(() => {}) });
    const v = view(client, "/watches/dev");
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
    const v = view(client, "/watches/dev");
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
    const v = view(client, "/watches/dev");
    await openForm(user, v);
    await user.type(promptBox(v), "Look into the logs");
    await user.click(start(v));
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await user.click(v.getByRole("link", { name: "Chats" }));
    expect(await v.findByRole("heading", { level: 1, name: "Chats" })).toBeInTheDocument();
    await act(async () => resolve(startedChat("Look into the logs")));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    await openForm(user, v);
    expect(promptBox(v)).toHaveValue("");
  });

  it("closes on Escape after a click on the title or on Starting…, and the mobile menu stays open", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: () => new Promise(() => {}) });
    const v = view(client, "/watches/dev");
    // A click on a spot that cannot have the focus moves the focus to the popup, so the popup gets Escape.
    await openForm(user, v);
    await user.click(within(v.getByRole("dialog")).getByRole("heading", { name: "Start a watch" }));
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
    // In the mobile menu, Escape closes the popup and not the menu.
    await user.click(v.getByRole("button", { name: "Menu" }));
    const menu = v.getByRole("navigation", { name: "Menu" });
    await user.click(within(menu).getByRole("button", { name: "Start a watch" }));
    await user.click(within(v.getByRole("dialog")).getByRole("heading", { name: "Start a watch" }));
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(v.getByRole("navigation", { name: "Menu" })).toBeVisible();
    await user.click(within(menu).getByRole("button", { name: "Start a watch" }));
    await user.click(v.getByRole("button", { name: "Starting…" }));
    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(v.getByRole("navigation", { name: "Menu" })).toBeVisible();
  });

  it("closes the popup when the mobile menu closes", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/watches/dev");
    await user.click(v.getByRole("button", { name: "Menu" }));
    await user.click(within(v.getByRole("navigation", { name: "Menu" })).getByRole("button", { name: "Start a watch" }));
    // An Escape that the popup does not get closes the menu. The popup must not stay open in the hidden menu.
    // The Escape goes to the Menu button of this page, so a late test finds no button and sends no Escape.
    fireEvent.keyDown(v.getByRole("button", { name: "Menu" }), { key: "Escape" });
    expect(v.queryByRole("navigation", { name: "Menu" })).not.toBeInTheDocument();
    expect(v.queryByRole("dialog", { hidden: true })).not.toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Menu" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("starts a watch from the mobile menu, and closes the popup and the menu", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ startChat: async () => startedChat("Look into the logs") });
    onChatPage(client);
    const v = view(client, "/watches/dev");
    await user.click(v.getByRole("button", { name: "Menu" }));
    const menu = v.getByRole("navigation", { name: "Menu" });
    await user.click(within(menu).getByRole("button", { name: "Start a watch" }));
    await user.type(promptBox(v), "Look into the logs");
    await user.keyboard("{Escape}");
    // Escape closes the popup only.
    expect(v.getByRole("navigation", { name: "Menu" })).toBeVisible();
    await user.click(within(menu).getByRole("button", { name: "Start a watch" }));
    expect(promptBox(v)).toHaveValue("Look into the logs");
    await user.click(start(v));
    expect(await v.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(v.queryByRole("navigation", { name: "Menu" })).not.toBeInTheDocument();
  });
});

const cardLabels = (cards: HTMLElement[]) => cards.map((c) => c.getAttribute("aria-label"));

describe("watches in progress", () => {
  it("shows the rows of the API in its order, each with its title and a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      inProgress: async () => [
        inProgressWatch({ id: "w1", issue: "WT-1" }),
        inProgressWatch({ id: "w2", issue: "WT-2", issueTitle: null, issueStatus: null }),
      ],
      getWatch: async () => ({ ...watch({ id: "w1", issue: "WT-1" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] }),
    });
    const v = view(client, "/watches");
    expect(await v.findByRole("heading", { level: 1, name: "Scoping" })).toBeInTheDocument();
    const cards = await v.findAllByRole("article");
    expect(cardLabels(cards)).toEqual(["WT-1: Sync the issues", "WT-2: Not synced from Linear yet"]);
    const [withIssue, unsynced] = cards as [HTMLElement, HTMLElement];
    expect(client.watches.list).not.toHaveBeenCalled();
    expect(within(unsynced).getByRole("heading", { level: 2 })).toHaveTextContent("Not synced from Linear yet");

    expect(within(withIssue).getByRole("link", { name: "WT-1" })).toHaveAttribute("href", "/issues/WT-1");
    expect(withIssue).toHaveTextContent("Linear status In Progress");
    const link = within(withIssue).getByRole("link", { name: "WT-1: Sync the issues" });
    expect(link).toHaveAttribute("href", "/watches/w1");
    await user.click(link);
    expect(await v.findByRole("heading", { level: 1, name: "WT-1" })).toBeInTheDocument();
  });

  // The kind of the newest run picks the section. A merge or an answer run is a handoff, and a run from before the kind
  // was stored is a dev run when it has a branch. A chat is not a watch (ADR 0038).
  it.each([
    ["scoping", "Scoping", ["WT-1: Sync the issues"]],
    ["dev", "Dev", ["WT-2: Sync the issues", "WT-5: Sync the issues"]],
    ["handoff", "Handoff", ["WT-3: Sync the issues", "WT-4: Sync the issues", "WT-9: Sync the issues"]],
  ] as const)("shows on /watches/%s only the watches of that section", async (stage, title, labels) => {
    const rows = [
      inProgressWatch({ id: "w1", issue: "WT-1", latestRun: run({ kind: "scoping" }) }),
      inProgressWatch({ id: "w2", issue: "WT-2", latestRun: run({ kind: "dev" }) }),
      inProgressWatch({ id: "w3", issue: "WT-3", latestRun: run({ kind: "handoff" }) }),
      inProgressWatch({ id: "w4", issue: "WT-4", latestRun: run({ kind: "merge" }) }),
      inProgressWatch({ id: "w5", issue: "WT-5", latestRun: run({ kind: null, branch: "greg/wt-5" }) }),
      inProgressWatch({ id: "w9", issue: "WT-9", latestRun: run({ kind: "answer" }) }),
    ];
    const v = view(fakeClient({ inProgress: async () => rows }), `/watches/${stage}`);
    expect(await v.findByRole("heading", { level: 1, name: title })).toBeInTheDocument();
    expect(cardLabels(await v.findAllByRole("article"))).toEqual(labels);
  });

  it("titles an ops watch with the label of its action and a check watch with Release check", async () => {
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ id: "w4", issue: null, issueTitle: null, issueStatus: null, latestRun: run({ watchId: "w4", issue: null, kind: "ops", opsAction: "runner", status: "running" }) }),
          inProgressWatch({ id: "w5", issue: null, issueTitle: null, issueStatus: null, latestRun: run({ watchId: "w5", issue: null, kind: "check", status: "running" }) }),
        ],
      }),
      "/watches/scoping",
    );
    const [ops, check] = (await v.findAllByRole("article")) as [HTMLElement, HTMLElement];
    expect(within(ops).getByRole("link", { name: "No issue: Restart the runner" })).toHaveAttribute("href", "/watches/w4");
    expect(within(check).getByRole("link", { name: "No issue: Release check" })).toHaveAttribute("href", "/watches/w5");
  });

  it("shows the blockers that hold the queued dev run of a watch", async () => {
    const latestRun = run({ kind: "dev", heldBy: ["WT-7", "WT-8"] });
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ latestRun })] }), "/watches/dev");
    const card = await v.findByRole("article");
    expect(card).toHaveTextContent("Waiting for WT-7, WT-8");
    expect(within(card).getByRole("link", { name: "WT-8" })).toHaveAttribute("href", "/issues/WT-8");
  });

  it("shows the active check run that the queued check run of a watch waits for, with a link to its watch", async () => {
    const release = { id: "rel1", sha: "1a2b3c4".padEnd(40, "0") };
    const waits = run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release } });
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ issue: null, latestRun: waits })] }), "/watches/scoping");
    const card = await v.findByRole("article");
    expect(card).toHaveTextContent("Waiting for the check run of release 1a2b3c4.");
    expect(within(card).getByRole("link", { name: "Open the watch of the check run" })).toHaveAttribute("href", "/watches/w0");
  });

  it("shows no check wait for a run whose waitsForCheck is null", async () => {
    const latestRun = run({ kind: "check", issue: null });
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ issue: null, latestRun })] }), "/watches/scoping");
    expect(await v.findByRole("article")).not.toHaveTextContent("check run");
  });

  it("shows the empty text of the section", async () => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch()] }), "/watches/handoff");
    expect(await v.findByText("No watches in handoff.")).toBeInTheDocument();
  });

  it("shows on one header line the key, the title, the Linear status, the run count, the heartbeat, the start date and the PR", async () => {
    const latestRun = run({
      kind: "dev",
      status: "running",
      lastHeartbeatAt: new Date().toISOString(),
    });
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ runCount: 5, doneRuns: 3, latestRun, prUrl: "https://github.com/buzdyk/watchtower/pull/7" }),
        ],
      }),
      "/watches/dev",
    );
    const card = await v.findByRole("article");
    const header = card.querySelector(".card-meta") as HTMLElement;
    expect(card.querySelectorAll(".card-meta")).toHaveLength(1);
    expect(card.querySelector(".card-title")).toBeNull();
    expect(within(header).getByRole("link", { name: "WT-12" })).toBeInTheDocument();
    const title = within(header).getByRole("heading", { level: 2 });
    expect(title).toHaveClass("row-title");
    expect(within(title).getByRole("link")).toHaveAttribute("href", "/watches/w1");
    expect(header).toHaveTextContent(/^WT-12WT-12: .+Linear status In Progress/);
    expect(header).toHaveTextContent("Linear status In Progress");
    expect(within(header).getByText("3/5")).toHaveAttribute("aria-hidden", "true");
    expect(within(header).getByText("3 of 5 runs done, latest run running")).toHaveClass("visually-hidden");
    expect(header.querySelector(".run-count")).toHaveClass("run-count-running");
    expect(within(header).getByRole("img", { name: /^Healthy, last heartbeat/ })).toBeInTheDocument();
    expect(header.querySelector("time")).toHaveAttribute("dateTime", inProgressWatch().createdAt);
    const pr = within(header).getByRole("link", { name: "Pull request #7" });
    expect(pr).toHaveAttribute("href", "https://github.com/buzdyk/watchtower/pull/7");
    expect(pr).toHaveTextContent(/^#7$/);
    // No run kind and no run status badge.
    expect(card).not.toHaveTextContent("dev");
    expect(card.querySelector(".badge-running")).toBeNull();
    expect(card).not.toHaveTextContent(/\d+ runs?\b(?! done)/);
  });

  it.each([
    ["running", "run-count-running", "lucide-circle-play"],
    ["waiting", "run-count-waiting", "lucide-circle-question-mark"],
    ["failed", "run-count-failed", "lucide-circle-x"],
    ["done", "run-count-done", "lucide-circle-check"],
    ["queued", "run-count-queued", "lucide-circle-dashed"],
    ["interrupted", "run-count-interrupted", "lucide-circle-pause"],
  ] as const)("colors the run count and gives it the icon of the status of the newest run: %s", async (status, className, icon) => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ latestRun: run({ status }) })] }), "/watches");
    const card = await v.findByRole("article");
    expect(card.querySelector(".run-count")).toHaveClass(className);
    const svg = card.querySelector(`.run-count svg.run-status-icon-${status}`);
    expect(svg).toHaveClass(icon);
    expect(svg).toHaveAttribute("aria-hidden", "true");
  });

  it("shows no run count for a watch with no run", async () => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ runCount: 0, latestRun: null })] }), "/watches");
    const card = await v.findByRole("article");
    expect(card.querySelector(".run-count")).toBeNull();
    expect(card).not.toHaveTextContent(/runs done/);
  });

  it("shows the error of a failed newest run", async () => {
    const latestRun = run({ status: "failed", error: "no worktree" });
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ runCount: 1, doneRuns: 0, latestRun })] }), "/watches");
    const card = await v.findByRole("article");
    expect(card).toHaveTextContent("0 of 1 runs done, latest run failed");
    expect(card).toHaveTextContent("no worktree");
    expect(within(card).queryByRole("img")).not.toBeInTheDocument();
  });

  it("shows what the watch waits for: open questions, unfiled extractions and a waiting message", async () => {
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ id: "w1", openQuestions: 2, unfiledExtractions: 1, messageWaits: true }),
          inProgressWatch({ id: "w2", issue: "WT-2" }),
        ],
      }),
      "/watches",
    );
    const [waiting, idle] = (await v.findAllByRole("article")) as [HTMLElement, HTMLElement];
    expect(waiting).toHaveTextContent("2 open questions");
    expect(waiting).toHaveTextContent("1 unfiled extraction");
    expect(waiting).toHaveTextContent("message waits for the agent");
    expect(idle).not.toHaveTextContent(/open question|unfiled|message waits/);
    // The badges are on the header line.
    expect(waiting.querySelectorAll(".card-meta .badge")).toHaveLength(3);
  });

  it("shows PR merged after the PR link of a watch whose PR merged, also after a reopen, and not on an open PR", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/7";
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ id: "w1", prUrl: pr, prMergedAt: "2026-10-20T11:00:00.000Z" }),
          inProgressWatch({ id: "w2", issue: "WT-2", prUrl: pr }),
          // The merge closed the watch and the user reopened it.
          inProgressWatch({ id: "w3", issue: "WT-3", prUrl: pr, prMergedAt: "2026-10-20T11:00:00.000Z", mergeDoneAt: "2026-10-20T11:00:00.000Z" }),
        ],
      }),
      "/watches",
    );
    const [merged, open, reopened] = (await v.findAllByRole("article")) as [HTMLElement, HTMLElement, HTMLElement];
    for (const card of [merged, reopened]) {
      const header = card.querySelector(".card-meta") as HTMLElement;
      const badge = within(header).getByText("PR merged");
      expect(within(header).getByRole("link", { name: "Pull request #7" }).nextElementSibling).toBe(badge);
      expect(badge).toHaveClass("badge-merged");
    }
    expect(open).not.toHaveTextContent("PR merged");
  });

  it("loads again on a change of a table it reads, and not on another one", async () => {
    const client = fakeClient({ inProgress: async () => [inProgressWatch()] });
    const v = view(client, "/watches");
    await v.findByRole("article");
    expect(client.inProgress.list).toHaveBeenCalledTimes(1);

    await act(async () => changes.change("disk_report", "sightings"));
    expect(client.inProgress.list).toHaveBeenCalledTimes(1);
    await act(async () => changes.change("runs"));
    expect(client.inProgress.list).toHaveBeenCalledTimes(2);
    await act(async () => changes.ready());
    expect(client.inProgress.list).toHaveBeenCalledTimes(3);
  });

  it("shows the error state", async () => {
    const v = view(fakeClient({ inProgress: () => Promise.reject(new Error("HTTP 500")) }), "/watches");
    expect(await v.findByText("Could not load: HTTP 500")).toBeInTheDocument();
  });

  describe("the primary checkout", () => {
    const checkout = async () => ({
      report: {
        status: "skipped" as const,
        base: "main",
        commit: "abc1234def5678",
        behind: 3,
        reason: "the checkout has uncommitted changes",
        reportedAt: new Date().toISOString(),
      },
    });
    const behind = "Checkout behind origin/main by 3 commits: not updated: the checkout has uncommitted changes.";

    it("shows the state of the checkout on the Scoping page, under the title", async () => {
      const v = view(fakeClient({ checkout }), "/watches/scoping");
      const page = v.getByRole("region", { name: "Scoping" });
      expect(await within(page).findByText(/^Checkout behind/)).toHaveTextContent(behind);
    });

    it("shows the state of the checkout on the Chats page", async () => {
      const v = view(fakeClient({ checkout }), "/chats");
      const page = v.getByRole("region", { name: "Chats" });
      expect(await within(page).findByText(/^Checkout behind/)).toHaveTextContent(behind);
    });

    it("does not show the checkout on the Dev and Handoff pages, which run in worktrees", async () => {
      for (const stage of ["dev", "handoff"]) {
        const client = fakeClient({ checkout, inProgress: async () => [inProgressWatch()] });
        const { container, unmount } = renderApp(client, `/watches/${stage}`);
        const v = within(container);
        await v.findByText(`No watches in ${stage}.`);
        expect(v.queryByText(/Checkout/)).not.toBeInTheDocument();
        expect(client.checkout.get).not.toHaveBeenCalled();
        unmount();
      }
    });
  });
});

describe("done list", () => {
  const issueRow = (over: Partial<DoneIssue> = {}): DoneRow => {
    const { key, title, status, prs, closedAt, updatedAt } = issue(over);
    return { kind: "issue", issue: { key, title, status, prs, closedAt, updatedAt } };
  };
  const watchRow = (over: Parameters<typeof doneWatch>[0], title: { issueTitle?: string | null } = {}): DoneRow => ({
    kind: "watch",
    watch: doneWatch({ issueTitle: null, ...over, ...title }),
  });

  it("shows the rows of the API in its order: done watches and closed issues", async () => {
    const client = fakeClient({
      done: async () => [
        issueRow({ key: "WT-50", status: "Done", closedAt: "2026-10-20T14:00:00.000Z" }),
        watchRow({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z" }),
        issueRow({ key: "WT-51", status: "Canceled", closedAt: "2026-10-20T09:00:00.000Z" }),
      ],
    });
    const v = view(client, "/watches/done");
    expect(v.getByRole("heading", { level: 1, name: "Done" })).toBeInTheDocument();
    const cards = await v.findAllByRole("article");
    expect(cardLabels(cards)).toEqual(["WT-50", "WT-2: Not synced from Linear yet", "WT-51"]);
    expect(client.done.list).toHaveBeenCalledWith({ limit: DONE_LIMIT });
    expect(client.watches.list).not.toHaveBeenCalled();

    const [, doneWatch] = cards as HTMLElement[];
    expect(within(doneWatch!).getByRole("link", { name: "WT-2" })).toHaveAttribute("href", "/issues/WT-2");
    expect(within(doneWatch!).getByRole("link", { name: "WT-2: Not synced from Linear yet" })).toHaveAttribute("href", "/watches/w2");
    expect(v.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("shows the key, the done date and the title of a done watch, with the title one time", async () => {
    const v = view(
      fakeClient({
        done: async () => [
          watchRow({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z" }, { issueTitle: "Store the runs" }),
        ],
        issues: async () => [issue({ key: "WT-2", title: "Store the runs" })],
      }),
      "/watches/done",
    );
    const [withIssue] = (await v.findAllByRole("article")) as [HTMLElement];
    const header = withIssue.querySelector(".card-meta") as HTMLElement;
    expect(header).toHaveTextContent(/^WT-2WT-2: Store the runsLinear status Done3 runsDone /);
    expect(header.querySelector("time")).toHaveAttribute("dateTime", "2026-10-20T12:00:00.000Z");
    expect(within(withIssue).getByRole("link", { name: "WT-2: Store the runs" })).toHaveAttribute("href", "/watches/w2");
    expect(within(withIssue).getAllByText("Store the runs")).toHaveLength(1);
  });

  it("shows Closed on merge after the done time only when the merge set doneAt", async () => {
    const at = "2026-10-20T12:00:00.000Z";
    const merged = "2026-10-20T11:00:00.000Z";
    const v = view(
      fakeClient({
        done: async () => [
          watchRow({ id: "w1", issue: "WT-1", doneAt: at, prMergedAt: at, mergeDoneAt: at }),
          // The user reopened the watch after the merge closed it, and marked it done later.
          watchRow({ id: "w2", issue: "WT-2", doneAt: at, prMergedAt: merged, mergeDoneAt: merged }),
          // The user marked the watch done.
          watchRow({ id: "w3", issue: "WT-3", doneAt: at, prMergedAt: merged }),
          watchRow({ id: "w4", issue: "WT-4", doneAt: at }),
        ],
      }),
      "/watches/done",
    );
    const [onMerge, reopened, marked, plain] = (await v.findAllByRole("article")) as HTMLElement[];
    const header = onMerge!.querySelector(".card-meta") as HTMLElement;
    expect(header).toHaveTextContent(/^WT-1WT-1: .+Linear status Done\d+ runs?Done .+Closed on merge/);
    expect(within(header).getByText("Closed on merge")).toHaveClass("badge-merged");
    expect(onMerge).not.toHaveTextContent("Marked done");
    for (const card of [reopened, marked, plain]) {
      expect(card).not.toHaveTextContent("Closed on merge");
      expect(within(card!).getByText("Marked done")).toHaveClass("badge-watch-done");
    }
    // A done watch shows no PR merged badge.
    for (const card of [onMerge, reopened, marked]) expect(card).not.toHaveTextContent("PR merged");
  });

  it("shows an issue watch row: the issue title, the Linear status, the duration, the run count and the PR", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/12";
    const v = view(
      fakeClient({
        done: async () => [
          {
            kind: "watch",
            watch: doneWatch({
              id: "w1",
              issue: "WT-1",
              issueTitle: "Store the runs",
              issueStatus: "Done",
              createdAt: "2026-10-20T10:00:00.000Z",
              doneAt: "2026-10-20T12:05:00.000Z",
              runCount: 3,
              prUrl: pr,
              prOpenedAt: "2026-10-20T11:00:00.000Z",
            }),
          },
          { kind: "watch", watch: doneWatch({ id: "w2", issue: "WT-2", issueTitle: null, issueStatus: null, runCount: 1 }) },
        ],
      }),
      "/watches/done",
    );
    const [full, unsynced] = (await v.findAllByRole("article")) as [HTMLElement, HTMLElement];
    expect(within(full).getByRole("link", { name: "WT-1: Store the runs" })).toHaveAttribute("href", "/watches/w1");
    expect(full).toHaveTextContent("Linear status Done");
    expect(full).toHaveTextContent("Took 2h 5m");
    // A duration is not a time: it is not a <time>, and the done date is the only time on the row.
    expect(within(full).getByText("Took 2h 5m").tagName).toBe("SPAN");
    expect(full.querySelectorAll("time")).toHaveLength(1);
    expect(full).toHaveTextContent("3 runs");
    expect(within(full).getByRole("link", { name: "Pull request #12" })).toHaveAttribute("href", pr);
    for (const badge of ["Chat", "Ops", "Check"]) expect(within(full).queryByText(badge)).not.toBeInTheDocument();

    expect(within(unsynced).getByRole("link", { name: "WT-2: Not synced from Linear yet" })).toBeInTheDocument();
    expect(unsynced).not.toHaveTextContent("Linear status");
    expect(unsynced).toHaveTextContent("1 run");
  });

  it("shows an ops row as one line: the action label, the status of the op, the done date and a link to the watch", async () => {
    const at = "2026-10-20T12:00:00.000Z";
    const ops = (id: string, action: "release" | "runner", status: "done" | "failed", tag: string | null): DoneRow => ({
      kind: "watch",
      watch: doneWatch({ id, issue: null, issueTitle: null, issueStatus: null, firstRunKind: "ops", ops: { action, status, tag }, doneAt: at }),
    });
    const v = view(
      fakeClient({ done: async () => [ops("w1", "release", "done", "release-12"), ops("w2", "runner", "failed", null), ops("w3", "release", "failed", null)] }),
      "/watches/done",
    );
    const cards = await v.findAllByRole("article");
    expect(cardLabels(cards)).toEqual(["Release release-12", "Restart the runner", "Release"].map((title) => `${title}, done ${formatDate(at)}`));
    const [release, restart] = cards as [HTMLElement, HTMLElement];
    for (const card of cards) expect(within(card).queryByRole("heading")).not.toBeInTheDocument();
    expect(within(release).getByText("Ops")).toBeInTheDocument();
    expect(within(release).getByRole("link", { name: "Release release-12" })).toHaveAttribute("href", "/watches/w1");
    expect(within(release).getByText("done")).toHaveTextContent("Status done");
    expect(release.querySelector("time")).toHaveAttribute("dateTime", at);
    expect(within(restart).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", "/watches/w2");
    expect(within(restart).getByText("failed")).toHaveTextContent("Status failed");
    for (const card of cards) expect(card).not.toHaveTextContent(/No prompt|No issue|Took|runs?\b|messages?\b/);
  });

  it("names each done ops row with its done date, so two rows with the same title have different names", async () => {
    const restart = (id: string, doneAt: string): DoneRow => ({
      kind: "watch",
      watch: doneWatch({ id, issue: null, issueTitle: null, issueStatus: null, firstRunKind: "ops", ops: { action: "runner", status: "done", tag: null }, doneAt }),
    });
    const first = "2026-10-20T12:00:00.000Z";
    const second = "2026-10-21T09:30:00.000Z";
    const v = view(fakeClient({ done: async () => [restart("w1", second), restart("w2", first)] }), "/watches/done");
    const newer = await v.findByRole("article", { name: `Restart the runner, done ${formatDate(second)}` });
    const older = v.getByRole("article", { name: `Restart the runner, done ${formatDate(first)}` });
    expect(within(newer).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", "/watches/w1");
    expect(within(older).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", "/watches/w2");
  });

  it("shows a check row as one line: Release check, a Check badge, the done date and a link to the watch", async () => {
    const at = "2026-10-20T12:00:00.000Z";
    const v = view(
      fakeClient({ done: async () => [{ kind: "watch", watch: doneWatch({ id: "w1", issue: null, issueTitle: null, issueStatus: null, firstRunKind: "check", doneAt: at }) }] }),
      "/watches/done",
    );
    const card = await v.findByRole("article", { name: `Release check, done ${formatDate(at)}` });
    expect(within(card).queryByRole("heading")).not.toBeInTheDocument();
    expect(within(card).getByText("Check")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Release check" })).toHaveAttribute("href", "/watches/w1");
    expect(card.querySelector("time")).toHaveAttribute("dateTime", at);
    expect(card).not.toHaveTextContent(/No prompt|No issue|Took/);
  });

  it("titles a done watch with no run kind from its issue", async () => {
    const v = view(
      fakeClient({
        done: async () => [
          // A watch from before the kind of a run was stored.
          { kind: "watch", watch: doneWatch({ id: "w2", issue: "WT-2", issueTitle: "Store the runs", firstRunKind: null, runCount: 2 }) },
          // An ops watch whose run has no action.
          { kind: "watch", watch: doneWatch({ id: "w3", issue: null, firstRunKind: "ops", ops: null }) },
        ],
      }),
      "/watches/done",
    );
    const withIssue = await v.findByRole("article", { name: "WT-2: Store the runs" });
    expect(within(withIssue).getByRole("link", { name: "WT-2" })).toHaveAttribute("href", "/issues/WT-2");
    expect(withIssue).toHaveTextContent("Linear status Done");
    expect(withIssue).toHaveTextContent("Marked done");
    expect(withIssue).toHaveTextContent("2 runs");
    for (const badge of ["Ops", "Check"]) expect(within(withIssue).queryByText(badge)).not.toBeInTheDocument();

    const op = v.getByRole("article", { name: /^Op, done / });
    expect(within(op).getByText("Ops")).toBeInTheDocument();
    expect(within(op).getByRole("link", { name: "Op" })).toHaveAttribute("href", "/watches/w3");
    expect(within(op).queryByRole("heading")).not.toBeInTheDocument();
  });

  it("shows the PR of a done watch as its number", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/12";
    const v = view(
      fakeClient({
        done: async () => [
          watchRow({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z", prUrl: pr, prOpenedAt: "2026-10-20T11:00:00.000Z" }),
          watchRow({ id: "w3", issue: "WT-3", doneAt: "2026-10-20T10:00:00.000Z" }),
        ],
      }),
      "/watches/done",
    );
    const [withPr, withoutPr] = (await v.findAllByRole("article")) as HTMLElement[];
    const link = within(withPr!).getByRole("link", { name: "Pull request #12" });
    expect(link).toHaveAttribute("href", pr);
    expect(link).toHaveAttribute("target", "_blank");
    expect(within(withoutPr!).queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
  });

  it("shows the key, the title, the Linear status and the PR links of a closed issue", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      done: async () => [
        issueRow({
          key: "WT-50",
          title: "Sync the issues",
          prs: [
            { url: "https://github.com/acme/repo/pull/14", title: "WT-50: Sync the issues" },
            { url: "https://github.com/acme/repo/pull/15", title: "WT-50: Fix the cursor" },
          ],
        }),
      ],
    });
    const v = view(client, "/watches/done");
    const card = await v.findByRole("article", { name: "WT-50" });
    expect(within(card).getByText("Sync the issues")).toBeInTheDocument();
    expect(within(card).getByText("Done")).toHaveTextContent("Linear status Done");
    const prs = within(card).getAllByRole("link", { name: /^WT-50: / });
    expect(prs.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/acme/repo/pull/14",
      "https://github.com/acme/repo/pull/15",
    ]);
    expect(prs[0]).toHaveAttribute("target", "_blank");

    const key = within(card).getByRole("link", { name: "WT-50" });
    expect(key).toHaveAttribute("href", "/issues/WT-50");
    await user.click(key);
    expect(await v.findByRole("heading", { level: 1, name: "WT-50" })).toBeInTheDocument();
  });

  it("shows the URL of a PR with an empty title", async () => {
    const url = "https://github.com/acme/repo/pull/16";
    const v = view(fakeClient({ done: async () => [issueRow({ key: "WT-50", prs: [{ url, title: "" }] })] }), "/watches/done");
    const card = await v.findByRole("article", { name: "WT-50" });
    expect(within(card).getByRole("link", { name: url })).toHaveAttribute("href", url);
  });

  // The fake sends `limit` rows while the list has `total` rows.
  const rowsOf = (total: number) => async (params: { limit?: number } = {}) =>
    Array.from({ length: Math.min(params.limit ?? DONE_LIMIT, total) }, (_, n) => issueRow({ key: `WT-${n + 1}` }));

  it("shows more rows on Show more, and hides the button when the list has no more", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ done: rowsOf(DONE_LIMIT + 10) });
    const v = view(client, "/watches/done");
    expect(await v.findAllByRole("article")).toHaveLength(DONE_LIMIT);
    await user.click(v.getByRole("button", { name: "Show more" }));
    expect(client.done.list).toHaveBeenLastCalledWith({ limit: 2 * DONE_LIMIT });
    expect(await v.findAllByRole("article")).toHaveLength(DONE_LIMIT + 10);
    expect(v.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("keeps the raised limit in the next load", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const client = fakeClient({ done: rowsOf(3 * DONE_LIMIT) });
    const v = view(client, "/watches/done");
    await user.click(await v.findByRole("button", { name: "Show more" }));
    expect(await v.findAllByRole("article")).toHaveLength(2 * DONE_LIMIT);
    await act(async () => changes.change("watches"));
    expect(client.done.list).toHaveBeenLastCalledWith({ limit: 2 * DONE_LIMIT });
    expect(v.getAllByRole("article")).toHaveLength(2 * DONE_LIMIT);
  });

  it("keeps the rows and the limit when Show more fails", async ({ signal }) => {
    const user = setupUser(signal);
    let fail = false;
    const rows = rowsOf(3 * DONE_LIMIT);
    const client = fakeClient({ done: (params) => (fail ? Promise.reject(new Error("HTTP 500")) : rows(params)) });
    const v = view(client, "/watches/done");
    const button = await v.findByRole("button", { name: "Show more" });
    fail = true;
    await user.click(button);
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load more: HTTP 500");
    expect(v.getAllByRole("article")).toHaveLength(DONE_LIMIT);
    fail = false;
    await user.click(v.getByRole("button", { name: "Show more" }));
    expect(await v.findAllByRole("article")).toHaveLength(2 * DONE_LIMIT);
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  // A release gets its tag after its watch is done, and the message count of a row reads the messages.
  it("loads again on a change of the watches, the issues, the releases or the messages, and not on a stack", async () => {
    const client = fakeClient({ done: async () => [issueRow()] });
    const v = view(client, "/watches/done");
    await v.findByRole("article");
    expect(client.done.list).toHaveBeenCalledTimes(1);

    await act(async () => changes.change("run_stacks"));
    expect(client.done.list).toHaveBeenCalledTimes(1);
    for (const [n, topic] of (["watches", "issues", "releases", "messages"] as const).entries()) {
      await act(async () => changes.change(topic));
      expect(client.done.list).toHaveBeenCalledTimes(n + 2);
    }
  });

  describe("stacks of done watches still up", () => {
    const at = "2026-10-20T12:00:00.000Z";
    const doneUp = (project: string) =>
      stackRow({ project, run: stackRun({ watchDone: true, status: "done" }) });
    const link = (v: View) => v.queryByRole("link", { name: /still up$/ });
    // Waits until the load of the stacks settles, so that a check that the line is absent does not pass before the load.
    const stacksLoaded = async (client: ReturnType<typeof fakeClient>) => {
      await waitFor(() => expect(client.stacks.get).toHaveBeenCalled());
      await act(async () => {
        await client.stacks.get.mock.results[0]!.value;
      });
    };

    it("links to the Stacks tab with the count of the stacks of done watches that have a running service", async () => {
      const client = fakeClient({
        done: async () => [watchRow({ id: "w2", issue: "WT-2", doneAt: at })],
        stacks: async () =>
          stacks({
            stacks: [
              doneUp("wt-1"),
              doneUp("wt-2"),
              // Not counted: a stack of an open watch, a stack with no run, a down stack of a done watch, and a stack
              // that the runner could not read.
              stackRow({ project: "wt-3", run: stackRun() }),
              stackRow({ project: "wt-4" }),
              stackRow({ project: "wt-5", run: stackRun({ watchDone: true }), services: [{ name: "api", state: "exited", health: null }] }),
              stackRow({ project: "wt-6", run: stackRun({ watchDone: true }), services: null, error: "docker failed" }),
            ],
          }),
      });
      const v = view(client, "/watches/done");
      const to = await v.findByRole("link", { name: "2 stacks of done watches still up" });
      expect(to).toHaveAttribute("href", "/ops?tab=stacks");
      // The line is above the done watches, and the page has no list of the stacks.
      const card = await v.findByRole("article", { name: "WT-2: Not synced from Linear yet" });
      expect(to.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(v.queryByText("Stacks still up")).not.toBeInTheDocument();
      expect(client.stacks.get).toHaveBeenCalled();
    });

    it("says stack for one stack", async () => {
      const v = view(fakeClient({ stacks: async () => stacks({ stacks: [doneUp("wt-1")] }) }), "/watches/done");
      expect(await v.findByRole("link", { name: "1 stack of done watches still up" })).toBeInTheDocument();
    });

    it("shows no line when no stack of a done watch is up", async () => {
      const client = fakeClient({
        done: async () => [issueRow({ key: "WT-50" })],
        stacks: async () => stacks({ stacks: [stackRow({ run: stackRun() })] }),
      });
      const v = view(client, "/watches/done");
      await v.findByRole("article", { name: "WT-50" });
      await stacksLoaded(client);
      expect(link(v)).not.toBeInTheDocument();
    });

    it("shows no line when the report is old", async () => {
      const old = new Date(Date.now() - STACK_REPORT_LIMIT_MS - 1000).toISOString();
      const client = fakeClient({
        done: async () => [issueRow({ key: "WT-50" })],
        stacks: async () => stacks({ reportedAt: old, stacks: [doneUp("wt-1")] }),
      });
      const v = view(client, "/watches/done");
      await v.findByRole("article", { name: "WT-50" });
      await stacksLoaded(client);
      expect(link(v)).not.toBeInTheDocument();
    });

    it("removes the line when the report gets old while the page shows", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const snapshot = stacks({ stacks: [doneUp("wt-1")] });
      const v = view(fakeClient({ stacks: async () => snapshot }), "/watches/done");
      expect(await v.findByRole("link", { name: "1 stack of done watches still up" })).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(STACK_REPORT_LIMIT_MS + 5_000));
      expect(link(v)).not.toBeInTheDocument();
    });

    it("shows no line when there is no report yet", async () => {
      const client = fakeClient({ done: async () => [issueRow({ key: "WT-50" })] });
      const v = view(client, "/watches/done");
      await v.findByRole("article", { name: "WT-50" });
      await stacksLoaded(client);
      expect(link(v)).not.toBeInTheDocument();
    });

    it("shows the line also when nothing is done", async () => {
      const v = view(fakeClient({ stacks: async () => stacks({ stacks: [doneUp("wt-1")] }) }), "/watches/done");
      expect(await v.findByRole("link", { name: "1 stack of done watches still up" })).toBeInTheDocument();
      expect(v.getByText("Nothing is done yet.")).toBeInTheDocument();
    });

    it("loads only the stacks again when the snapshot changes", async () => {
      let snapshot = stacks({ stacks: [doneUp("wt-1")] });
      const client = fakeClient({ done: async () => [issueRow()], stacks: async () => snapshot });
      const v = view(client, "/watches/done");
      await v.findByRole("link", { name: "1 stack of done watches still up" });
      expect(client.done.list).toHaveBeenCalledTimes(1);
      expect(client.stacks.get).toHaveBeenCalledTimes(1);
      snapshot = stacks();
      await act(async () => changes.change("stacks_report"));
      expect(client.stacks.get).toHaveBeenCalledTimes(2);
      expect(client.done.list).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(link(v)).not.toBeInTheDocument());
    });

    it("still shows the done list, and says it could not read the stacks, when the stacks could not load", async () => {
      const v = view(
        fakeClient({ done: async () => [issueRow({ key: "WT-50" })], stacks: () => Promise.reject(new Error("HTTP 500")) }),
        "/watches/done",
      );
      expect(await v.findByRole("article", { name: "WT-50" })).toBeInTheDocument();
      const to = await v.findByRole("link", { name: "Could not read the stacks" });
      expect(to).toHaveAttribute("href", "/ops?tab=stacks");
      expect(link(v)).not.toBeInTheDocument();
      // A plain line, not an alert: the done list loaded.
      expect(v.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("says it could not read the stacks when a fresh snapshot has an error", async () => {
      const client = fakeClient({
        done: async () => [issueRow({ key: "WT-50" })],
        stacks: async () => stacks({ error: "docker compose ls failed" }),
      });
      const v = view(client, "/watches/done");
      const to = await v.findByRole("link", { name: "Could not read the stacks" });
      expect(to).toHaveAttribute("href", "/ops?tab=stacks");
      expect(link(v)).not.toBeInTheDocument();
    });
  });

  it("says so when nothing is done", async () => {
    const v = view(fakeClient(), "/watches/done");
    expect(await v.findByText("Nothing is done yet.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    const v = view(fakeClient({ done: () => Promise.reject(new Error("HTTP 500")) }), "/watches/done");
    expect(await v.findByText("Could not load: HTTP 500")).toBeInTheDocument();
  });
});

describe("bulk actions", () => {
  const scoping = () => [
    inProgressWatch({ id: "w1", issue: "WT-1", latestRun: run({ kind: "scoping" }) }),
    inProgressWatch({ id: "w2", issue: "WT-2", latestRun: run({ kind: "scoping" }) }),
    inProgressWatch({ id: "w3", issue: "WT-3", latestRun: run({ kind: "scoping" }) }),
  ];

  it("shows the actions only when a watch is selected", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ inProgress: async () => scoping() }), "/watches/scoping");
    await user.click(await v.findByRole("checkbox", { name: "Select WT-2" }));
    expect(v.getByText("1 selected")).toBeInTheDocument();
    expect(v.getByRole("button", { name: "Start dev" })).toBeEnabled();
    expect(v.getByRole("button", { name: "Mark done" })).toBeEnabled();
    await user.click(v.getByRole("checkbox", { name: "Select WT-2" }));
    expect(v.queryByRole("button", { name: "Start dev" })).not.toBeInTheDocument();
  });

  it("starts dev on all selected watches, drops them from the page, and keeps a failed one selected", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ inProgress: async () => scoping() });
    client.watches.startRun.mockImplementation(async (id) => {
      if (id === "w2") throw new ApiRequestError(409, { error: "issue WT-2 is Scoping: a dev run needs Todo or In Progress" });
      return run({ id: `r-${id}`, watchId: id, kind: "dev" });
    });
    const v = view(client, "/watches/scoping");
    await user.click(await v.findByRole("checkbox", { name: "Select all" }));
    expect(v.getByText("3 selected")).toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Start dev" }));

    for (const id of ["w1", "w2", "w3"]) {
      expect(client.watches.startRun).toHaveBeenCalledWith(id, { kind: "dev", prompt: "" });
    }
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent("Started dev on 2 watches.");
    expect(alert).toHaveTextContent("Failed: WT-2: issue WT-2 is Scoping: a dev run needs Todo or In Progress");
    expect(cardLabels(v.getAllByRole("article"))).toEqual(["WT-2: Sync the issues"]);
    expect(v.getByRole("checkbox", { name: "Select WT-2" })).toBeChecked();
    expect(v.getByText("1 selected")).toBeInTheDocument();
  });

  it("offers Mark done and no Start dev outside Scoping", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      inProgress: async () => [inProgressWatch({ id: "w5", issue: "WT-5", latestRun: run({ kind: "dev" }) })],
      doneWatch: async (id) => watch({ id, issue: "WT-5", doneAt: "2026-10-26T12:00:00.000Z" }),
    });
    const v = view(client, "/watches/dev");
    await user.click(await v.findByRole("checkbox", { name: "Select WT-5" }));
    expect(v.queryByRole("button", { name: "Start dev" })).not.toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Mark done" }));
    expect(client.watches.done).toHaveBeenCalledWith("w5");
    expect(await v.findByRole("status", { name: "" })).toHaveTextContent("Marked done 1 watch.");
  });

  it("takes a watch that the user marks done out of the nav count at once, with one load for the page and the count", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      inProgress: async () => [
        inProgressWatch({ id: "w5", issue: "WT-5", latestRun: run({ kind: "dev" }) }),
        inProgressWatch({ id: "w6", issue: "WT-6", latestRun: run({ kind: "dev" }) }),
      ],
      doneWatch: async (id) => watch({ id, issue: "WT-5", doneAt: "2026-10-26T12:00:00.000Z" }),
    });
    const v = view(client, "/watches/dev");
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Dev\s*2\s*open$/ })).toBeInTheDocument();
    expect(client.inProgress.list).toHaveBeenCalledTimes(1);
    await user.click(v.getByRole("checkbox", { name: "Select WT-5" }));
    await user.click(v.getByRole("button", { name: "Mark done" }));
    expect(await within(side).findByRole("link", { name: /^Dev\s*1\s*open$/ })).toBeInTheDocument();
    expect(v.queryByRole("checkbox", { name: "Select WT-5" })).not.toBeInTheDocument();
  });

  it("moves a watch that the user starts dev on to the Dev count, also when the runs change reloads first", async ({ signal }) => {
    const user = setupUser(signal);
    let started = false;
    const client = fakeClient({
      inProgress: async () => [
        inProgressWatch({ id: "w1", issue: "WT-1", latestRun: run({ watchId: "w1", kind: started ? "dev" : "scoping" }) }),
        inProgressWatch({ id: "d1", issue: "WT-9", latestRun: run({ watchId: "d1", kind: "dev" }) }),
      ],
    });
    client.watches.startRun.mockImplementation(async (id) => {
      started = true;
      act(() => changes.change("runs"));
      await new Promise((r) => setTimeout(r, 20));
      return run({ id: `r-${id}`, watchId: id, kind: "dev" });
    });
    const v = view(client, "/watches/scoping");
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Dev\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await v.findByRole("checkbox", { name: "Select WT-1" }));
    await user.click(v.getByRole("button", { name: "Start dev" }));
    expect(await v.findByText("Started dev on 1 watch.")).toBeInTheDocument();
    expect(v.queryByRole("checkbox", { name: "Select WT-1" })).not.toBeInTheDocument();
    expect(await within(side).findByRole("link", { name: /^Dev\s*2\s*open$/ })).toBeInTheDocument();
  });

  it("keeps the newer row of a runs change that reloads before Start dev returns", async ({ signal }) => {
    const user = setupUser(signal);
    let started = false;
    const devRun = run({ id: "r-w1", watchId: "w1", kind: "dev", status: "queued" });
    const client = fakeClient({
      inProgress: async () => [
        started
          ? inProgressWatch({ id: "w1", issue: "WT-1", runCount: 4, doneRuns: 3, openQuestions: 1, latestRun: devRun })
          : inProgressWatch({ id: "w1", issue: "WT-1", runCount: 3, doneRuns: 3, latestRun: run({ watchId: "w1", kind: "scoping", status: "done" }) }),
      ],
    });
    client.watches.startRun.mockImplementation(async () => {
      started = true;
      act(() => changes.change("runs"));
      await new Promise((r) => setTimeout(r, 20));
      return devRun;
    });
    const v = view(client, "/watches/scoping");
    await user.click(await v.findByRole("checkbox", { name: "Select WT-1" }));
    await user.click(v.getByRole("button", { name: "Start dev" }));
    expect(await v.findByText("Started dev on 1 watch.")).toBeInTheDocument();
    await user.click(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /^Dev/ }));
    const card = await v.findByRole("article", { name: "WT-1: Sync the issues" });
    expect(within(card).getByText("3 of 4 runs done, latest run queued")).toBeInTheDocument();
    expect(within(card).getByText("1 open question")).toBeInTheDocument();
  });

  it("counts the new run of a watch that Start dev moves before a load has it", async ({ signal }) => {
    const user = setupUser(signal);
    const devRun = run({ id: "r-w1", watchId: "w1", kind: "dev", status: "queued" });
    const client = fakeClient({
      inProgress: async () => [
        inProgressWatch({ id: "w1", issue: "WT-1", runCount: 3, doneRuns: 3, latestRun: run({ watchId: "w1", kind: "scoping", status: "done" }) }),
      ],
    });
    client.watches.startRun.mockResolvedValue(devRun);
    const v = view(client, "/watches/scoping");
    await user.click(await v.findByRole("checkbox", { name: "Select WT-1" }));
    await user.click(v.getByRole("button", { name: "Start dev" }));
    expect(await v.findByText("Started dev on 1 watch.")).toBeInTheDocument();
    await user.click(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /^Dev/ }));
    const card = await v.findByRole("article", { name: "WT-1: Sync the issues" });
    expect(within(card).getByText("3 of 4 runs done, latest run queued")).toBeInTheDocument();
  });
});
