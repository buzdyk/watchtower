import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Question } from "@watchtower/contract";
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
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// The open questions change when the test sets `list`.
function polled(initial: Question[]) {
  const state = { list: initial };
  return { state, client: fakeClient({ open: () => Promise.resolve(state.list) }) };
}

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
    await userEvent.click(await screen.findByRole("button", { name: "Notify me of new questions" }));
    expect(requestPermission).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Notify me of new questions" })).toBeNull());
  });

  it("shows no button when the user already decided", async () => {
    renderApp(fakeClient(), "/inbox/questions");
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Notify me of new questions" })).toBeNull();
  });

  it("shows no button and still counts in the title when the browser has no notifications", async () => {
    vi.unstubAllGlobals();
    expect("Notification" in window).toBe(false);
    renderApp(fakeClient({ open: () => Promise.resolve([question({ id: "q1" })]) }), "/inbox/questions");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    expect(screen.queryByRole("button", { name: "Notify me of new questions" })).toBeNull();
  });

  it("keeps the title count when the browser cannot make a notification", async () => {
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
    renderApp(client);
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q1" })];
    await tick();
    expect(document.title).toBe("(1) Watch Tower");
  });
});
