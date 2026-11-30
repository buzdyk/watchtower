import { act, cleanup, waitFor, within } from "@testing-library/react";
import { ApiRequestError } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draft, extraction, message, question, run, watch } from "../../test/fixtures.ts";
import { changes, fakeClient, reload, setupUser, type View, view } from "../../test/render.tsx";
import { formatRelative } from "../../time.ts";
import { actions, card, inbox, openActions, openInbox, openRuns, withRuns } from "../../test/watchPage.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("mark a watch done", () => {
  const markDone = (v: View) => actions(v).getByRole("button", { name: /^Mark done/ });
  const doneAt = "2026-10-21T12:00:00.000Z";
  // The done lines by their visible text. The badge splits the text into more than one element.
  const isDoneLine = (_: string, el: Element | null) => el?.tagName === "P" && /^Watch done /.test(el.textContent ?? "");
  // The done line is in the header, on every tab.
  const findDoneLine = (v: View) =>
    within(v.getByRole("heading", { level: 1 }).closest("header")!).findByText(isDoneLine);
  // The line of the reasons, which gets the focus. Its sentence and its links are more than one element.
  const reasonsLine = (v: View) =>
    actions(v).getByText((_, el) => el?.tagName === "P" && /^Mark done waits for /.test(el.textContent ?? ""));

  function page(more: Parameters<typeof fakeClient>[0] = {}) {
    const client = fakeClient({ getWatch: async () => withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), ...more });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  it.for([
    ["with an issue", {}],
    ["with no issue", { issue: null }],
  ] as const)("asks to confirm, then marks a watch %s done: the button goes away and the header shows when it was done", async ([_, base], { signal }) => {
    const user = setupUser(signal);
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), ...base }),
      extractions: async () => [extraction({ status: "filed", issue: "WT-200" })],
      doneWatch: async () => watch({ ...base, doneAt }),
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    expect(client.watches.done).not.toHaveBeenCalled();
    expect(actions(v).getByRole("group", { name: "Mark this watch done? Resume opens it again." })).toBeInTheDocument();
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(client.watches.done).toHaveBeenCalledWith("w1");

    // The focused element reads as a whole: "Watch done" and the time. The page shows it once.
    const done = await findDoneLine(v);
    expect(done).toHaveFocus();
    expect(v.getAllByText(isDoneLine)).toEqual([done]);
    expect(done).toHaveTextContent(`Watch done ${formatRelative(doneAt)}`);
    expect(within(done).getByText(formatRelative(doneAt))).toHaveAttribute("dateTime", doneAt);
    expect(actions(v).queryByRole("button", { name: /^Mark done/ })).not.toBeInTheDocument();
    expect(actions(v).queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    // The run status does not change.
    await openRuns(user, v);
    expect(within(v.getByRole("article", { name: /^WT-12 / })).getByText("done")).toBeVisible();
  });

  it("moves the focus to Confirm, and Cancel moves it back to Mark done without a request", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = page();
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    expect(actions(v).getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.click(actions(v).getByRole("button", { name: "Cancel" }));
    expect(actions(v).queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(markDone(v)).toHaveFocus();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("closes the confirm group when a load shows a queued run, and moves the focus to the reasons", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];
    const { client, v } = page({ getWatch: async () => withRuns(...runs) });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    expect(actions(v).getByRole("button", { name: "Confirm" })).toHaveFocus();

    runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" }), run({ id: "r2", status: "queued" })];
    await reload();
    expect(actions(v).queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(markDone(v)).toBeDisabled();
    expect(reasonsLine(v)).toHaveTextContent(/^Mark done waits for a run to end\.$/);
    expect(reasonsLine(v)).toHaveFocus();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("enables Mark done when the only active run waits for the publish of its draft, and not for another waiting run", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const waiting = run({ kind: "scoping", status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" });
    let current = { ...withRuns(waiting), draftWaitRunId: waiting.id as string | null };
    const { client, v } = page({ getWatch: async () => current });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    expect(actions(v).queryByText(/^Mark done waits for /)).not.toBeInTheDocument();

    current = { ...current, draftWaitRunId: null };
    await reload();
    expect(markDone(v)).toBeDisabled();
    expect(reasonsLine(v)).toHaveTextContent(/^Mark done waits for a run to end\.$/);
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("moves the focus to the reasons when a load disables Mark done while it has the focus", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];
    const { client, v } = page({ getWatch: async () => withRuns(...runs) });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    act(() => markDone(v).focus());
    expect(markDone(v)).toHaveFocus();

    runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" }), run({ id: "r2", status: "queued" })];
    await reload();
    expect(markDone(v)).toBeDisabled();
    expect(reasonsLine(v)).toHaveTextContent(/^Mark done waits for a run to end\.$/);
    expect(reasonsLine(v)).toHaveFocus();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("shows the error of a failed Mark done and keeps the button enabled", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ doneWatch: () => Promise.reject(new Error("the watch has a queued, running, waiting or interrupted run")) });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent(
      "Could not mark the watch done: the watch has a queued, running, waiting or interrupted run",
    );
    expect(markDone(v)).toBeEnabled();
    expect(markDone(v)).toHaveFocus();
  });

  it("removes the error of a failed Mark done when a load shows that the condition changed", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The API has a queued run that the page did not load yet.
    let runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];
    const { v } = page({
      getWatch: async () => withRuns(...runs),
      doneWatch: () => Promise.reject(new Error("the watch has a queued, running, waiting or interrupted run")),
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("the watch has a queued, running, waiting or interrupted run");

    runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" }), run({ id: "r2", status: "queued" })];
    await reload();
    expect(actions(v).queryByText(/^Could not mark the watch done/)).not.toBeInTheDocument();
    expect(markDone(v)).toBeDisabled();

    runs = [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" }), run({ id: "r2", status: "done" })];
    await reload();
    expect(markDone(v)).toBeEnabled();
    expect(actions(v).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disables the button while a run of the watch is queued, running, waiting or interrupted, and tells why", async ({ signal }) => {
    const user = setupUser(signal);
    for (const status of ["queued", "running", "waiting", "interrupted"] as const) {
      const { client, v } = page({ getWatch: async () => withRuns(run({ status, lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })) });
      await openActions(user, v);
      await waitFor(() =>
        expect(markDone(v)).toHaveAccessibleDescription(
          "Mark done waits for a run to end.",
        ),
      );
      expect(markDone(v)).toBeDisabled();
      expect(client.watches.done).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("names every reason on one line, and links to the open question", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), messageWaits: true }),
      ofRun: async () => [question()],
      extractions: async () => [extraction({ id: "e1" })],
    });
    await openActions(user, v);
    const line =
      "Mark done waits for a run to end, an answer to the open question, the reply to the message and " +
      "1 unfiled extraction to be filed or dropped.";
    await waitFor(() => expect(markDone(v)).toHaveAccessibleDescription(line));
    expect(actions(v).getAllByText(/^Mark done waits for/)).toHaveLength(1);

    await user.click(actions(v).getByRole("link", { name: "Open the question" }));
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAttribute("aria-selected", "true");
    expect(card(v).closest("li")).toHaveFocus();
  });

  it("keeps the button enabled when only the draft shows an open question of the issue", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = page({
      getDraft: async () => draft(),
      ofIssue: async () => [question({ id: "q0", runId: "r0", question: "Which queue holds the retries?" })],
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    await within(panel).findByRole("region", { name: "Open questions" });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    expect(markDone(v)).not.toHaveAccessibleDescription();
    expect(client.questions.list).toHaveBeenCalledWith({ issue: "WT-12", status: "open" });
  });

  it("disables the button while a question is open, tells why, and enables it when the user answers", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = page({
      ofRun: async () => [question()],
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    await openActions(user, v);
    const reason = "Mark done waits for an answer to the open question.";
    await waitFor(() => expect(markDone(v)).toHaveAccessibleDescription(reason));
    expect(markDone(v)).toBeDisabled();

    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    await user.click(within(card(v)).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card(v)).getByRole("button", { name: "Confirm answer" }));
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    expect(actions(v).queryByText(/^Mark done waits for/)).not.toBeInTheDocument();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("enables the button while the open question is of a stopped run: its answer resumes no run", async ({ signal }) => {
    const user = setupUser(signal);
    const stoppedAt = "2026-10-20T10:00:00.000Z";
    const { v } = page({
      getWatch: async () => withRuns(run({ status: "failed", error: "Stopped by the user.", stoppedAt })),
      ofRun: async () => [question({ waits: false })],
    });
    // The open question shows on the page, and stays open.
    await openInbox(v);
    await v.findByRole("article", { name: "Which store holds agent messages?" });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    expect(markDone(v)).not.toHaveAccessibleDescription();
  });

  it("shows no answer form and no Inbox count for an open question of a stopped run: it does not wait", async () => {
    const stoppedAt = "2026-10-20T10:00:00.000Z";
    const { v } = page({
      getWatch: async () => withRuns(run({ status: "failed", error: "Stopped by the user.", stoppedAt })),
      ofRun: async () => [question({ waits: false })],
    });
    await openInbox(v);
    const row = await inbox(v).findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(row).getByText("The run stopped: no answer is needed.")).toBeInTheDocument();
    expect(within(row).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAccessibleName("Inbox");
  });

  it("shows no answer form for an open question of a done watch", async () => {
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done" })), doneAt: "2026-10-21T12:00:00.000Z" }),
      ofRun: async () => [question({ waits: false })],
    });
    await openInbox(v);
    const row = await inbox(v).findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(row).getByText("The watch is done: no answer is needed.")).toBeInTheDocument();
    expect(within(row).queryByRole("radio")).not.toBeInTheDocument();
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAccessibleName("Inbox");
  });

  // The page can be older than the waits value: the text names no stop and no done watch that the page does not show.
  it("shows a neutral text for an open question that does not wait, of a run that is not stopped, on a watch that is not done", async () => {
    const { v } = page({
      getWatch: async () => withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
      ofRun: async () => [question({ waits: false })],
    });
    await openInbox(v);
    const row = await inbox(v).findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(row).getByText("No answer is needed.")).toBeInTheDocument();
    expect(within(row).queryByText(/The watch is done|The run stopped/)).not.toBeInTheDocument();
    expect(within(row).queryByRole("radio")).not.toBeInTheDocument();
  });

  // A load swaps the answer form for the text: a screen reader reads the text, and the focus does not drop to the body.
  // The text mounts with the row, so the live region of the page that is there before the load reads it.
  it("reads the text in the live region of the page when a load swaps the answer form of the run that stops, and keeps the focus in the row", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal);
    let stopped = false;
    const stoppedAt = "2026-10-20T10:00:00.000Z";
    const { v } = page({
      getWatch: async () =>
        withRuns(stopped ? run({ status: "failed", error: "Stopped by the user.", stoppedAt }) : run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
      ofRun: async () => [question({ waits: !stopped })],
    });
    await openInbox(v);
    const row = await inbox(v).findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(row).getByRole("radio", { name: "Linear agent sessions" }));
    expect(within(row).getByRole("radio", { name: "Linear agent sessions" })).toHaveFocus();
    const news = v.getByRole("status", { name: "New messages" });
    expect(news).toBeEmptyDOMElement();

    stopped = true;
    await reload();
    await waitFor(() =>
      expect(news).toHaveTextContent("The run stopped: no answer is needed. Question: Which store holds agent messages?"),
    );
    expect(within(row).getByText("The run stopped: no answer is needed.")).toBeInTheDocument();
    // The live region reads the text once: the row has no status of its own.
    expect(within(row).queryByRole("status")).not.toBeInTheDocument();
    expect(within(row).queryByRole("radio")).not.toBeInTheDocument();
    await waitFor(() => expect(row).toHaveFocus());
  });

  it("counts a question that waits in the Inbox badge, with its answer form", async () => {
    const { v } = page({
      getWatch: async () => withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
      ofRun: async () => [question()],
    });
    expect(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ })).toBeInTheDocument();
    await openInbox(v);
    const row = await inbox(v).findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(row).getByRole("button", { name: "Confirm answer" })).toBeInTheDocument();
  });

  it("loads the watch after the user answers, so Mark done waits for the run to read the answer", async ({ signal }) => {
    const user = setupUser(signal);
    // Each load after the answer has the answer that waits.
    let answered = false;
    const { v } = page({
      getWatch: async () => ({
        ...withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
        answerWaits: answered,
      }),
      ofRun: async () => [question()],
      answer: async () => {
        answered = true;
        return question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        });
      },
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end and an answer to the open question."),
    );

    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    await user.click(within(card(v)).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card(v)).getByRole("button", { name: "Confirm answer" }));
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end and the run to read the answer."),
    );
    expect(markDone(v)).toBeDisabled();
  });

  it("drops the load after the answer when it ends after a newer load, so the older watch does not show", async ({ signal }) => {
    const user = setupUser(signal);
    // The load after the answer is slow. It reads the answer that waits, but the runner acks the wakeup and
    // the page loads the watch again before it ends.
    let finishSlow: () => void = () => {};
    const slow = new Promise<void>((resolve) => (finishSlow = resolve));
    const waiting = (answerWaits: boolean) => ({
      ...withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
      answerWaits,
    });
    const answer = question({
      status: "answered",
      answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
    });
    let answered = false;
    let loads = 0;
    const { client, v } = page({
      getWatch: async () => {
        loads += 1;
        if (loads !== 2) return waiting(false);
        await slow;
        return waiting(true);
      },
      ofRun: async () => [answered ? answer : question()],
      answer: async () => {
        answered = true;
        return answer;
      },
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end and an answer to the open question."),
    );

    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    await user.click(within(card(v)).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card(v)).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
    // The runner acked the wakeup. The page loads the watch again, and this load ends first.
    act(() => changes.change("wakeups"));
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(3));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => finishSlow());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    await openActions(user, v);
    expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end.");
  });

  it("loads the watch after the answer gets a 409, so Mark done waits for the run to read the answer", async ({ signal }) => {
    const user = setupUser(signal);
    // The answer of another place is in the api before the 409. Each load after the 409 has the answer that waits.
    let answered = false;
    const { v } = page({
      getWatch: async () => ({
        ...withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
        answerWaits: answered,
      }),
      ofRun: async () => [question()],
      answer: () => {
        answered = true;
        return Promise.reject(new ApiRequestError(409, { error: "question is already answered" }));
      },
      getQuestion: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end and an answer to the open question."),
    );

    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    await user.click(within(card(v)).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card(v)).getByRole("button", { name: "Confirm answer" }));
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a run to end and the run to read the answer."),
    );
    expect(markDone(v)).toBeDisabled();
  });

  it("disables the button while a message waits for the agent, tells why, and enables it after the reply", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let waits = true;
    const { client, v } = page({ getWatch: async () => ({ ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), messageWaits: waits }) });
    await openActions(user, v);
    const reason = "Mark done waits for the reply to the message.";
    await waitFor(() => expect(markDone(v)).toHaveAccessibleDescription(reason));
    expect(markDone(v)).toBeDisabled();

    waits = false;
    await reload();
    expect(markDone(v)).toBeEnabled();
    expect(actions(v).queryByText(/^Mark done waits for/)).not.toBeInTheDocument();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("disables Mark done while an answer waits for its run", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The user answered a question, and the page did not load the wait yet.
    let waits = false;
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), answerWaits: waits }),
      doneWatch: () => Promise.reject(new Error("an answer waits for its run")),
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not mark the watch done: an answer waits for its run");

    waits = true;
    await reload();
    expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for the run to read the answer.");
    expect(markDone(v)).toBeDisabled();
    expect(actions(v).queryByRole("alert")).not.toBeInTheDocument();

    // The runner acked the wakeup.
    waits = false;
    await reload();
    expect(markDone(v)).toBeEnabled();
    expect(actions(v).queryByText(/^Mark done waits for/)).not.toBeInTheDocument();
    expect(client.watches.done).toHaveBeenCalledTimes(1);
  });

  it.for([
    ["answerWaits", "an answer waits for its run"],
    ["messageWaits", "a message waits for the agent"],
  ] as const)("clears the 409 of %s when a load after it shows that the wait is over", async ([flag, text], { signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The page did not load the wait, and the wait ends before the next load. The reasons do not change.
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), [flag]: false }),
      doneWatch: () => Promise.reject(new ApiRequestError(409, { error: text })),
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent(`Could not mark the watch done: ${text}`);

    await reload();
    expect(actions(v).queryByRole("alert")).not.toBeInTheDocument();
    expect(markDone(v)).toBeEnabled();
    expect(client.watches.done).toHaveBeenCalledTimes(1);
  });

  it("keeps the error of another 409 of Mark done after a load", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { v } = page({ doneWatch: () => Promise.reject(new ApiRequestError(409, { error: "a run of the watch has an open question" })) });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    const error = "Could not mark the watch done: a run of the watch has an open question";
    expect(await actions(v).findByRole("alert")).toHaveTextContent(error);

    await reload();
    expect(actions(v).getByRole("alert")).toHaveTextContent(error);
  });

  it("disables the button while a message waits for a new run because the latest run did not start", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "failed" })), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for a new run to read the message."),
    );
    expect(markDone(v)).toBeDisabled();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("starts the run again with its kind and prompt when a message waits for a new run", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ issue: null, kind: "scoping", prompt: "Look into the logs", status: "failed" });
    const next = run({ id: "r2", issue: null, kind: "scoping", prompt: "Look into the logs", createdAt: "2026-10-20T10:10:00.000Z" });
    let current = { ...watch({ issue: null }), messageWaits: true, answerWaits: false, latestRunUnstarted: true, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [failed] };
    const { client, v } = page({
      getWatch: async () => current,
      createRun: async () => {
        current = { ...current, latestRunUnstarted: false, draftWaitRunId: null, runs: [failed, next] };
        return next;
      },
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "scoping", prompt: "Look into the logs" });
    // The new run is queued, so Mark done waits for it, and the button goes away.
    await waitFor(() => expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument());
    expect(markDone(v)).toHaveAccessibleDescription(
      "Mark done waits for a run to end and the reply to the message.",
    );
  });

  it("starts a dev run again as a dev run", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ kind: "dev", status: "failed" });
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(failed), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
      createRun: async () => run({ id: "r2", kind: "dev" }),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "dev", prompt: "" });
  });

  it("starts a handoff run again as a handoff run", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ kind: "handoff", prompt: "Hand it off", status: "failed" });
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(failed), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
      createRun: async () => run({ id: "r2", kind: "handoff" }),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "handoff", prompt: "Hand it off" });
  });

  it("starts a run with no kind and a branch again as a dev run, as the runner does", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ kind: null, branch: "wt-12-retry", status: "failed" });
    const { client, v } = page({
      getWatch: async () => ({ ...withRuns(failed), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
      createRun: async () => run({ id: "r2", kind: "dev" }),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "dev", prompt: "" });
  });

  it("shows no Run again button for a run of a kind that the page cannot start, and tells so", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ kind: "review", status: "failed" })), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription(
        "Mark done waits for a new run to read the message. This page cannot start a review run again.",
      ),
    );
    expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
  });

  it("shows no Run again button while a run of the watch is active", async ({ signal }) => {
    const user = setupUser(signal);
    // An earlier run waits for an answer. The latest run failed before its agent started.
    const waiting = run({ id: "r0", status: "waiting", sdkSessionId: "sdk-0", createdAt: "2026-10-20T09:00:00.000Z" });
    const { v } = page({
      getWatch: async () => ({ ...withRuns(waiting, run({ status: "failed" })), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
    });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription(
        "Mark done waits for a run to end and a new run to read the message.",
      ),
    );
    expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
  });

  it("keeps the focus in the page after Run again", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ status: "failed" });
    const next = run({ id: "r2", createdAt: "2026-10-20T10:10:00.000Z" });
    let current = { ...withRuns(failed), messageWaits: true, answerWaits: false, latestRunUnstarted: true };
    const { v } = page({
      getWatch: async () => current,
      createRun: async () => {
        current = { ...current, latestRunUnstarted: false, draftWaitRunId: null, runs: [failed, next] };
        return next;
      },
    });
    await openActions(user, v);
    const button = await actions(v).findByRole("button", { name: "Run again" });
    button.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(reasonsLine(v)).toHaveFocus(),
    );
  });

  it("tells why the run did not start again", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "failed" })), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
      createRun: async () => {
        throw new ApiRequestError(409, { error: "the watch is done" });
      },
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not start the run: the watch is done");
    expect(actions(v).getByRole("button", { name: "Run again" })).toBeEnabled();
  });

  it("shows no Run again button while a message waits for the agent of the latest run", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ getWatch: async () => ({ ...withRuns(run({ status: "done", sdkSessionId: "sdk-1" })), messageWaits: true }) });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for the reply to the message."));
    expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
  });

  it("disables the button when a sent message waits for the agent, before the next load", async ({ signal }) => {
    const user = setupUser(signal);
    let waits = false;
    const sent = message({ id: "m9", author: "user", runId: null, text: "Use SQLite.", createdAt: "2026-10-20T10:30:00.000Z" });
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), messageWaits: waits }),
      addMessage: async () => {
        waits = true;
        return sent;
      },
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(v.getByRole("tab", { name: "Messages" }));
    await user.type(v.getByRole("textbox", { name: "Message" }), "Use SQLite.");
    await user.click(v.getByRole("button", { name: "Send" }));
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for the reply to the message."),
    );
    expect(markDone(v)).toBeDisabled();
  });

  it("disables the button while extractions are unfiled, with the count and a link to the Inbox tab", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = page({
      extractions: async () => [extraction({ id: "e1" }), extraction({ id: "e2" }), extraction({ id: "e3", status: "dropped" })],
    });
    await openActions(user, v);
    const link = await actions(v).findByRole("link", { name: "Open the Inbox tab" });
    expect(markDone(v)).toBeDisabled();
    expect(markDone(v)).toHaveAccessibleDescription(
      "Mark done waits for 2 unfiled extractions to be filed or dropped.",
    );
    await user.click(link);
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveFocus();
    expect(client.watches.done).not.toHaveBeenCalled();
  });

  it("tells that an extraction the user filed waits for the runner, not for File or drop", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ extractions: async () => [extraction({ id: "e1", filing: true })] });
    await openActions(user, v);
    await actions(v).findByRole("link", { name: "Open the Inbox tab" });
    expect(markDone(v)).toBeDisabled();
    expect(markDone(v)).toHaveAccessibleDescription(
      "Mark done waits for the runner to file 1 extraction.",
    );
  });

  it("tells both counts when one extraction is unfiled and one waits for the runner", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ extractions: async () => [extraction({ id: "e1" }), extraction({ id: "e2", filing: true })] });
    await openActions(user, v);
    await actions(v).findByRole("link", { name: "Open the Inbox tab" });
    expect(markDone(v)).toHaveAccessibleDescription(
      "Mark done waits for 1 unfiled extraction to be filed or dropped and the runner to file 1 extraction.",
    );
  });

  it("enables the button when a load shows the last extraction as filed", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    const { v } = page({ extractions: async () => list });
    await openActions(user, v);
    expect(await actions(v).findByText(/^Mark done waits for 1 unfiled extraction to be filed or dropped\./)).toBeInTheDocument();
    expect(markDone(v)).toBeDisabled();

    list = [extraction({ id: "e1", status: "filed", issue: "WT-200" })];
    await reload();
    expect(markDone(v)).toBeEnabled();
    expect(actions(v).queryByRole("link", { name: "Open the Inbox tab" })).not.toBeInTheDocument();
  });

  it("disables the button and tells why while the extractions load", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ extractions: () => new Promise(() => {}) });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription("Mark done waits for the extractions to load."),
    );
    expect(markDone(v)).toBeDisabled();
  });

  it("disables the button and tells why when the extractions do not load", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ extractions: () => Promise.reject(new Error("HTTP 500")) });
    await openActions(user, v);
    await waitFor(() =>
      expect(markDone(v)).toHaveAccessibleDescription(
        "Mark done waits for the extractions to load. The last load of the extractions failed.",
      ),
    );
    expect(markDone(v)).toBeDisabled();
  });

  it("shows Mark done and the question again when a load shows that a question opened the done watch again", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current = { ...watch({ doneAt }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })] };
    let questions: ReturnType<typeof question>[] = [];
    const { v } = page({ getWatch: async () => current, ofRun: async () => questions });
    await openActions(user, v);
    await findDoneLine(v);
    expect(actions(v).queryByRole("button", { name: /^Mark done/ })).not.toBeInTheDocument();

    current = { ...current, doneAt: null };
    questions = [question()];
    await reload();
    expect(markDone(v)).toBeDisabled();
    expect(markDone(v)).toHaveAccessibleDescription(
      "Mark done waits for an answer to the open question.",
    );
    expect(v.queryByText(isDoneLine)).toBeNull();
    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    expect(card(v)).toBeInTheDocument();
  });

  it("opens a done watch again with Resume: Mark done, Hand off and the message box come back", async ({ signal }) => {
    const user = setupUser(signal);
    const done = { ...watch({ doneAt }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "done" })] };
    let current = done;
    const { client, v } = page({
      getWatch: async () => current,
      reopenWatch: async () => {
        current = { ...done, doneAt: null };
        return watch({ doneAt: null });
      },
    });
    await openActions(user, v);
    await findDoneLine(v);
    expect(actions(v).queryByRole("button", { name: /^Hand off/ })).not.toBeInTheDocument();
    await user.click(actions(v).getByRole("button", { name: "Resume" }));
    expect(client.watches.reopen).toHaveBeenCalledWith("w1");

    await waitFor(() => expect(markDone(v)).toHaveFocus());
    expect(actions(v).queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
    expect(actions(v).getByRole("button", { name: /^Hand off/ })).toBeInTheDocument();
    expect(v.queryByText(isDoneLine)).toBeNull();
    await user.click(v.getByRole("tab", { name: "Messages" }));
    expect(v.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
  });

  it("shows Mark done with the focus and no confirm group after Mark done, Confirm and Resume", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({
      doneWatch: async () => watch({ doneAt }),
      reopenWatch: async () => watch({ doneAt: null }),
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    await findDoneLine(v);
    await user.click(actions(v).getByRole("button", { name: "Resume" }));

    await waitFor(() => expect(markDone(v)).toHaveFocus());
    expect(actions(v).queryByRole("group")).not.toBeInTheDocument();
  });

  it("closes the confirm group when a poll shows the watch done, so Resume shows Mark done with the focus", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current: string | null = null;
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done" })), doneAt: current }),
      reopenWatch: async () => {
        current = null;
        return watch({ doneAt: null });
      },
    });
    await openActions(user, v);
    await waitFor(() => expect(markDone(v)).toBeEnabled());
    await user.click(markDone(v));
    expect(actions(v).getByRole("group")).toBeInTheDocument();
    // Another tab marks the watch done. The focus stays where it was, not on the done line.
    current = doneAt;
    await reload();
    expect(await findDoneLine(v)).not.toHaveFocus();
    await user.click(await actions(v).findByRole("button", { name: "Resume" }));

    await waitFor(() => expect(markDone(v)).toHaveFocus());
    expect(actions(v).queryByRole("group")).not.toBeInTheDocument();
  });

  it("drops the error of a failed Resume when a load shows the watch open", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current: string | null = doneAt;
    const { v } = page({
      getWatch: async () => ({ ...withRuns(run({ status: "done" })), doneAt: current }),
      reopenWatch: async () => Promise.reject(new Error("busy")),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Resume" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not resume the watch: busy");
    // Another tab opens the watch again.
    current = null;
    await reload();

    await waitFor(() => expect(markDone(v)).toBeEnabled());
    expect(actions(v).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the error of a failed Resume and keeps the watch done", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({
      getWatch: async () => ({ ...watch({ doneAt }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "done" })] }),
      reopenWatch: async () => Promise.reject(new Error("offline")),
    });
    await openActions(user, v);
    await findDoneLine(v);
    await user.click(actions(v).getByRole("button", { name: "Resume" }));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not resume the watch: offline");
    expect(actions(v).getByRole("button", { name: "Resume" })).toBeEnabled();
    expect(actions(v).queryByRole("button", { name: /^Mark done/ })).not.toBeInTheDocument();
  });

  it("shows no Mark done button on a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ getWatch: async () => ({ ...watch({ doneAt }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "done" })] }) });
    await openActions(user, v);
    const doneLine = await findDoneLine(v);
    expect(doneLine).toHaveTextContent(`Watch done ${formatRelative(doneAt)}`);
    expect(within(doneLine).getByText(formatRelative(doneAt))).toHaveAttribute("dateTime", doneAt);
    expect(actions(v).queryByRole("button", { name: /^Mark done/ })).not.toBeInTheDocument();
    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    expect(v.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
