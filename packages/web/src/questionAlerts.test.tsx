import { act, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Question } from "@watchtower/contract";
import { resetDelivery } from "./questionAlerts.tsx";
import { question, runnerState } from "./test/fixtures.ts";
import { fakeClient, renderApp, reload, setupUser, view, viewAt, type View } from "./test/render.tsx";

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
function loaded(initial: Question[]) {
  const state = { list: initial, fail: false };
  const open = () => (state.fail ? Promise.reject(new Error("api down")) : Promise.resolve([...state.list]));
  return { state, client: fakeClient({ open }) };
}

const NOTIFY = { name: "Notify me of new questions" };
// The status of the notifications. The questions page also has the status of the disk hold, after this one.
// The live sign has a name, so the unnamed ones are the statuses of the page.
const unnamed = { name: "" };
const findNotice = async (v: View) => (await v.findAllByRole("status", unnamed))[0]!;
const getNotice = (v: View) => v.getAllByRole("status", unnamed)[0]!;

const tick = () => reload();

describe("question alerts", () => {
  it("shows the count of open questions in the document title, and the app name with none", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = loaded([question({ id: "q1" }), question({ id: "q2" })]);
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(2) Watch Tower"));
    state.list = [];
    await tick();
    expect(document.title).toBe("Watch Tower");
  });

  it("does not notify for the questions of the first load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { client } = loaded([question({ id: "q1" })]);
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    await tick();
    expect(shown).toEqual([]);
  });

  // The alerts are of the team of the context: a switch counts the questions of the new team, and its first load does
  // not notify.
  it("counts the questions of the team of the context, and does not notify for the first load after a switch", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const open = async () => [
      question({ id: "q1", team: "WT", issue: "WT-1" }),
      question({ id: "q2", team: "NS", issue: "NS-1" }),
      question({ id: "q3", team: "NS", issue: "NS-2" }),
    ];
    const v = view(fakeClient({ open, runners: async () => [runnerState("WT"), runnerState("NS")] }), "/wt/inbox/questions");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    const aside = within(v.getByRole("complementary"));
    await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
    await user.click(await within(aside.getByRole("dialog", { name: "Teams" })).findByRole("link", { name: /^NS,/ }));
    await waitFor(() => expect(document.title).toBe("(2) Watch Tower"));
    await tick();
    expect(shown).toEqual([]);
  });

  // After the switch back, the saved list of WT shows at once. The first load of WT after the switch is the list that
  // does not notify, not the saved list.
  it("does not notify for a question that came while another team showed, and notifies for a later question", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [
      question({ id: "q1", team: "WT", issue: "WT-1" }),
      question({ id: "q2", team: "NS", issue: "NS-1" }),
      question({ id: "q3", team: "NS", issue: "NS-2" }),
    ];
    const v = view(fakeClient({ open: async () => [...list], runners: async () => [runnerState("WT"), runnerState("NS")] }), "/wt/inbox/questions");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    const aside = within(v.getByRole("complementary"));
    const switchTo = async (team: string) => {
      await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
      await user.click(await within(aside.getByRole("dialog", { name: "Teams" })).findByRole("link", { name: new RegExp(`^${team},`) }));
    };
    await switchTo("NS");
    await waitFor(() => expect(document.title).toBe("(2) Watch Tower"));
    list = [...list, question({ id: "q4", team: "WT", issue: "WT-8" }), question({ id: "q5", team: "WT", issue: "WT-9" })];
    await switchTo("WT");
    await waitFor(() => expect(document.title).toBe("(3) Watch Tower"));
    await tick();
    expect(shown).toEqual([]);
    expect(v.getByRole("status", { name: "New questions" })).toBeEmptyDOMElement();

    list = [...list, question({ id: "q6", team: "WT", issue: "WT-10" })];
    await tick();
    expect(shown.map((n) => n.title)).toEqual(["WT-10 waits for an answer"]);
  });

  it("notifies once for a new open question, and a click opens the questions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = loaded([question({ id: "q1" })]);
    const v = view(client, "/watches/done");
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
    expect(await v.findByRole("heading", { name: "Questions" })).toBeInTheDocument();
  });

  // Team NS syncs the issues of Linear team DEV: the click opens the questions of the team of the question.
  it("opens the questions of the team of the question, not of the prefix of its key", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = { list: [] as Question[] };
    const client = fakeClient({ open: async () => [...state.list], runners: async () => [runnerState("WT"), runnerState("NS")] });
    const { v, at } = viewAt(client, "/ns/watches/done");
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q2", issue: "DEV-9", team: "NS", question: "Which channel first?" })];
    await tick();
    expect(shown.map((n) => n.title)).toEqual(["DEV-9 waits for an answer"]);
    vi.spyOn(window, "focus").mockImplementation(() => {});
    act(() => shown[0]!.onclick!());
    expect(await v.findByRole("heading", { name: "Questions" })).toBeInTheDocument();
    expect(at.current).toBe("/ns/inbox/questions");
  });

  it("names the watch for a new question without an issue, and a click opens the watch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = loaded([]);
    const { v, at } = viewAt(client, "/watches/done");
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q2", issue: null, watchId: "w9", question: "Which channel first?" })];
    await tick();
    expect(shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
      ["A watch waits for an answer", "Which channel first?", "q2"],
    ]);

    vi.spyOn(window, "focus").mockImplementation(() => {});
    const before = at.visited.length;
    act(() => shown[0]!.onclick!());
    expect(shown[0]!.close).toHaveBeenCalled();
    expect(await v.findByRole("heading", { level: 1, name: "Watch" })).toBeInTheDocument();
    // The question has no issue: the click opens the watch under the team of the question, with no redirect.
    expect(at.visited[before]).toBe("/wt/watches/w9");
  });

  it("does not notify without permission", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    permission = "denied";
    const { state, client } = loaded([]);
    renderApp(client);
    await waitFor(() => expect(client.questions.list).toHaveBeenCalled());
    state.list = [question({ id: "q1" })];
    await tick();
    expect(document.title).toBe("(1) Watch Tower");
    expect(shown).toEqual([]);
  });

  it("asks for permission from the questions page, then hides the button", async ({ signal }) => {
    permission = "default";
    const v = view(fakeClient(), "/inbox/questions");
    const user = setupUser(signal);
    await user.click(await v.findByRole("button", NOTIFY));
    expect(requestPermission).toHaveBeenCalled();
    await waitFor(() => expect(v.queryByRole("button", NOTIFY)).toBeNull());
  });

  it.each([
    ["granted", "Notifications are allowed."],
    ["denied", "Notifications are blocked in this browser."],
  ] as const)("shows no button and a status line when the user already chose %s", async (choice, text) => {
    permission = choice;
    const v = view(fakeClient(), "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent(text);
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
  });

  it.for([
    ["granted", "Notifications are allowed."],
    ["denied", "Notifications are blocked in this browser."],
  ] as const)("tells the user the answer %s in a status line after the prompt", async ([answer, text], { signal }) => {
    permission = "default";
    requestPermission.mockImplementationOnce(async () => (permission = answer));
    const v = view(fakeClient(), "/inbox/questions");
    const user = setupUser(signal);
    expect(await findNotice(v)).toBeEmptyDOMElement();
    await user.click(await v.findByRole("button", NOTIFY));
    await waitFor(() => expect(getNotice(v)).toHaveTextContent(text));
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("says notifications are allowed until one notification shows, then says they are on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = loaded([]);
    const v = view(client, "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent("Notifications are allowed.");
    state.list = [question({ id: "q1" })];
    await tick();
    expect(shown).toHaveLength(1);
    expect(getNotice(v)).toHaveTextContent("Notifications are on.");
  });

  it("shows the permission of the browser when the prompt rejects", async ({ signal }) => {
    permission = "default";
    requestPermission.mockImplementationOnce(async () => {
      permission = "denied";
      throw new Error("prompt failed");
    });
    const v = view(fakeClient(), "/inbox/questions");
    const user = setupUser(signal);
    await user.click(await v.findByRole("button", NOTIFY));
    await waitFor(() =>
      expect(getNotice(v)).toHaveTextContent("Notifications are blocked in this browser."),
    );
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("shows a change of the permission in the site settings after the next load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const v = view(fakeClient(), "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent("Notifications are allowed.");
    permission = "denied";
    await tick();
    expect(getNotice(v)).toHaveTextContent("Notifications are blocked in this browser.");
  });

  it("tells the user that notifications need a secure page", async () => {
    permission = "default";
    vi.stubGlobal("isSecureContext", false);
    const v = view(fakeClient(), "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent("Browser notifications need HTTPS or localhost.");
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("marks the title when the first load fails", async () => {
    const { state, client } = loaded([question({ id: "q1" })]);
    state.fail = true;
    renderApp(client);
    await waitFor(() => expect(document.title).toBe("(?) Watch Tower"));
  });

  it("marks the count of the last load in the title when a later load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, client } = loaded([question({ id: "q1" }), question({ id: "q2" })]);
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
    const v = view(fakeClient({ open: () => Promise.resolve([question({ id: "q1" })]) }), "/inbox/questions");
    await waitFor(() => expect(document.title).toBe("(1) Watch Tower"));
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
    expect(getNotice(v)).toHaveTextContent("This browser cannot show notifications from a page.");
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
    const { state, client } = loaded([]);
    const v = view(client, "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent("Notifications are allowed.");
    state.list = [question({ id: "q1" })];
    await tick();
    expect(document.title).toBe("(1) Watch Tower");
    expect(getNotice(v)).toHaveTextContent("This browser cannot show notifications from a page.");
    expect(v.queryByRole("button", NOTIFY)).toBeNull();
  });

  it("shows the granted status line in the test after the constructor threw", async () => {
    const v = view(fakeClient(), "/inbox/questions");
    expect(await findNotice(v)).toHaveTextContent("Notifications are allowed.");
  });
});
