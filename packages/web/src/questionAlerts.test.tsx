import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Question } from "@watchtower/contract";
import { resetDelivery } from "./questionAlerts.tsx";
import { question } from "./test/fixtures.ts";
import { fakeClient, renderApp } from "./test/render.tsx";
import { REFRESH_MS } from "./usePolling.ts";

// A fake of the browser API. Each notification goes in `shown`.
type Shown = { title: string; options: NotificationOptions; onclick: (() => void) | null; close: () => void };
let shown: Shown[];
let permission: NotificationPermission;
const requestPermission = vi.fn(async () => (permission = "granted"));

class FakeNotification {
  static get permission() {
    return permission;
  }
  static requestPermission = requestPermission;
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(title: string, options: NotificationOptions = {}) {
    const entry = { title, options, onclick: null as (() => void) | null, close: this.close };
    shown.push(entry);
    // The app sets onclick after the constructor, so the entry reads it through a getter.
    Object.defineProperty(entry, "onclick", { get: () => this.onclick });
  }
}

beforeEach(() => {
  shown = [];
  permission = "granted";
  requestPermission.mockClear();
  resetDelivery();
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// The open questions change when the test sets `list`. Each load gives a new array, as the api does.
// A load fails while `fail` is true.
function polled(initial: Question[]) {
  const state = { list: initial, fail: false };
  const open = () => (state.fail ? Promise.reject(new Error("api down")) : Promise.resolve([...state.list]));
  return { state, client: fakeClient({ open }) };
}

const NOTIFY = { name: "Notify me of new questions" };
// The status of the notifications. The questions page also has the status of the disk hold, after this one.
const findNotice = async () => (await screen.findAllByRole("status"))[0]!;
const getNotice = () => screen.getAllByRole("status")[0]!;

const tick = () => act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));

describe("question alerts", () => {
  it("shows the count of open questions in the document title, and the app name with none", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = polled([question({ id: "q1" }), question({ id: "q2" })]);
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(2) Watch Tower"));
    state.list = [];
    await tick();
    expect(document.title).toBe("Watch Tower");
  });

  it("does not notify for the questions of the first load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { client } = polled([question({ id: "q1" })]);
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    await tick();
    expect(shown).toEqual([]);
  });

  it("notifies once for a new open question, and a click opens the questions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = polled([question({ id: "q1" })]);
    renderApp(client, "/watches/done");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    state.list = [question({ id: "q1" }), question({ id: "q2", issue: "WT-9", question: "Which channel first?" })];
    await tick();
    expect(shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
      ["WT-9 waits for an answer", "Which channel first?", "q2"],
    ]);
    await tick();
    expect(shown).toHaveLength(1);

    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    act(() => shown[0]!.onclick!());
    expect(focus).toHaveBeenCalled();
    expect(shown[0]!.close).toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Questions" })).toBeInTheDocument();
  });

  // WT-444: a question in a watch without an issue names the watch, and a click opens the watch.
  it("names the watch for a new question without an issue, and a click opens the watch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = polled([]);
    renderApp(client, "/watches/done");
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q2", issue: null, watchId: "w9", question: "Which channel first?" })];
    await tick();
    expect(shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
      ["A watch waits for an answer", "Which channel first?", "q2"],
    ]);

    vi.spyOn(window, "focus").mockImplementation(() => {});
    act(() => shown[0]!.onclick!());
    expect(shown[0]!.close).toHaveBeenCalled();
    expect(await screen.findByRole("heading", { level: 1, name: "Watch" })).toBeInTheDocument();
  });

  it("does not notify without permission", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    permission = "denied";
    const { state, client } = polled([]);
    renderApp(client);
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q1" })];
    await tick();
    expect(document.title).toBe("(1) Watch Tower");
    expect(shown).toEqual([]);
  });

  it("asks for permission from the questions page, then hides the button", async () => {
    permission = "default";
    renderApp(fakeClient(), "/inbox/questions");
    await userEvent.click(await screen.findByRole("button", NOTIFY));
    expect(requestPermission).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("button", NOTIFY)).toBeNull());
  });

  it.each([
    ["granted", "Notifications are allowed."],
    ["denied", "Notifications are blocked in this browser."],
  ] as const)("shows no button and a status line when the user already chose %s", async (choice, text) => {
    permission = choice;
    renderApp(fakeClient(), "/inbox/questions");
    expect(await findNotice()).toHaveTextContent(text);
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
  });

  it.each([
    ["granted", "Notifications are allowed."],
    ["denied", "Notifications are blocked in this browser."],
  ] as const)("tells the user the answer %s in a status line after the prompt", async (answer, text) => {
    permission = "default";
    requestPermission.mockImplementationOnce(async () => (permission = answer));
    renderApp(fakeClient(), "/inbox/questions");
    expect(await findNotice()).toBeEmptyDOMElement();
    await userEvent.click(await screen.findByRole("button", NOTIFY));
    await waitFor(() => expect(getNotice()).toHaveTextContent(text));
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("says notifications are allowed until one notification shows, then says they are on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = polled([]);
    renderApp(client, "/inbox/questions");
    expect(await findNotice()).toHaveTextContent("Notifications are allowed.");
    state.list = [question({ id: "q1" })];
    await tick();
    expect(shown).toHaveLength(1);
    expect(getNotice()).toHaveTextContent("Notifications are on.");
  });

  it("shows the permission of the browser when the prompt rejects", async () => {
    permission = "default";
    requestPermission.mockImplementationOnce(async () => {
      permission = "denied";
      throw new Error("prompt failed");
    });
    renderApp(fakeClient(), "/inbox/questions");
    await userEvent.click(await screen.findByRole("button", NOTIFY));
    await waitFor(() =>
      expect(getNotice()).toHaveTextContent("Notifications are blocked in this browser."),
    );
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("shows a change of the permission in the site settings after the next load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp(fakeClient(), "/inbox/questions");
    expect(await findNotice()).toHaveTextContent("Notifications are allowed.");
    permission = "denied";
    await tick();
    expect(getNotice()).toHaveTextContent("Notifications are blocked in this browser.");
  });

  it("tells the user that notifications need a secure page", async () => {
    permission = "default";
    vi.stubGlobal("isSecureContext", false);
    renderApp(fakeClient(), "/inbox/questions");
    expect(await findNotice()).toHaveTextContent("Browser notifications need HTTPS or localhost.");
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("marks the title when the first load fails", async () => {
    const { state, client } = polled([question({ id: "q1" })]);
    state.fail = true;
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(?) Watch Tower"));
  });

  it("marks the count of the last load in the title when a later load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = polled([question({ id: "q1" }), question({ id: "q2" })]);
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(2) Watch Tower"));
    state.fail = true;
    await tick();
    expect(document.title).toBe("(2?) Watch Tower");
    state.fail = false;
    await tick();
    expect(document.title).toBe("(2) Watch Tower");
  });

  it("sets the title back to the app name on unmount", async () => {
    const { unmount } = renderApp(fakeClient({ open: () => Promise.resolve([question({ id: "q1" })]) }));
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    unmount();
    expect(document.title).toBe("Watch Tower");
  });

  it("shows no button and still counts in the title when the browser has no notifications", async () => {
    vi.unstubAllGlobals();
    expect("Notification" in window).toBe(false);
    renderApp(fakeClient({ open: () => Promise.resolve([question({ id: "q1" })]) }), "/inbox/questions");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
    expect(getNotice()).toHaveTextContent("This browser cannot show notifications from a page.");
  });

  it("keeps the title count and tells the user when the browser cannot make a notification", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal(
      "Notification",
      class extends FakeNotification {
        constructor() {
          super("");
          throw new TypeError("Illegal constructor");
        }
      },
    );
    const { state, client } = polled([]);
    renderApp(client, "/inbox/questions");
    expect(await findNotice()).toHaveTextContent("Notifications are allowed.");
    state.list = [question({ id: "q1" })];
    await tick();
    expect(document.title).toBe("(1) Watch Tower");
    expect(getNotice()).toHaveTextContent("This browser cannot show notifications from a page.");
    expect(screen.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("shows the granted status line in the test after the constructor threw", async () => {
    renderApp(fakeClient(), "/inbox/questions");
    expect(await findNotice()).toHaveTextContent("Notifications are allowed.");
  });
});
