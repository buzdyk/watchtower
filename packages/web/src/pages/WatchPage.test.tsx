import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router";
import { ACTIVITY_LIST_LIMIT, ApiRequestError, type Exchange, type ExchangeLabel, type Run, RunKind, type ScopingDraft, TEST_WATCH_FIRST_RUN, type WatchWithRuns } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { ClientProvider, type WebClient } from "../client.tsx";
import { activity, ask, check, draft, draftDoc, extraction, finding, findingAnswer, findingVerdict, inProgressWatch, issue, message, question, review, run, runDocument, runnerState, search, usage, watch } from "../test/fixtures.ts";
import { mockClipboard } from "../test/clipboard.ts";
import { headingFaults, mockOverflow } from "../test/a11y.ts";
import { changes, fakeClient, InTeam, reload, renderApp, setupUser, type View, view } from "../test/render.tsx";
import { formatRelative } from "../time.ts";
import { expectSmallIcons, expectWatchIcon } from "../test/iconLinks.ts";
import { actions, card, chat, css, inbox, openActions, openInbox, openRuns, rulesOf, started, type User, withRuns } from "../test/watchPage.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("watch messages", () => {
  it("shows the question with its issue, context and options", async () => {
    const { v } = chat(async () => [question()]);
    await openInbox(v);
    const q = await v.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(q).getByRole("link", { name: "WT-12" })).toHaveAttribute(
      "href",
      "/issues/WT-12",
    );
    expect(within(q).getByText(/resume sessions after a restart/)).toBeInTheDocument();
    expect(within(q).getByRole("radio", { name: /SQLite file/ })).toHaveAccessibleDescription(
      "One file next to the API.",
    );
    expect(within(q).getByRole("radio", { name: "Linear agent sessions" })).toBeInTheDocument();
  });

  it("marks the recommended option", async () => {
    const { v } = chat(async () => [question({ recommendation: "linear" })]);
    await openInbox(v);
    expect(v.getByRole("radio", { name: "Linear agent sessions Recommended" })).toBeInTheDocument();
    expect(v.getByRole("radio", { name: "SQLite file" })).toBeInTheDocument();
  });

  it("sends the chosen option only after confirm and keeps the answered question", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = chat(async () => [question()], {
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    await openInbox(v);
    const confirm = within(card(v)).getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.click(within(card(v)).getByRole("radio", { name: "Linear agent sessions" }));
    expect(client.questions.answer).not.toHaveBeenCalled();

    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "linear", text: null });
    await waitFor(() => expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument());
    expect(within(card(v)).getByText("answered")).toBeInTheDocument();
    expect(within(card(v)).getByText("Linear agent sessions")).toBeInTheDocument();
    expect(card(v)).toHaveFocus();
  });

  it("removes the answered question from the open count at once", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = chat(async () => [question()], {
      open: async () => [question()],
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    const nav = v.getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByRole("link", { name: /^Questions\s*1\s*that waits for the overseer$/ })).toBeInTheDocument();
    await openInbox(v);
    await user.click(v.getByRole("radio", { name: /SQLite file/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument());
    expect(within(nav).getByRole("link", { name: /^Questions$/ })).toBeInTheDocument();
  });

  it("does not move the focus to an answered question on load", async () => {
    const { v } = chat(async () => [
      question({
        status: "answered",
        answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
      }),
    ]);
    await openInbox(v);
    expect(card(v)).not.toHaveFocus();
  });

  it("sends a free-text answer", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = chat(async () => [question()], {
      answer: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    await openInbox(v);
    await user.click(v.getByRole("radio", { name: "Write my own answer" }));
    const confirm = v.getByRole("button", { name: "Confirm answer" });
    expect(confirm).toBeDisabled();

    await user.type(v.getByRole("textbox", { name: "Free-text answer" }), "  Postgres  ");
    await user.click(confirm);
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: null, text: "Postgres" });
  });

  it("keeps the card and shows the error when the answer fails", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = chat(async () => [question()], {
      answer: () => Promise.reject(new ApiRequestError(500, { error: "database is locked" })),
    });
    await openInbox(v);
    await user.click(v.getByRole("radio", { name: /SQLite file/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    expect(await within(card(v)).findByRole("alert")).toHaveTextContent("database is locked");
    expect(client.questions.get).not.toHaveBeenCalled();
    expect(within(card(v)).getByRole("radio", { name: /SQLite file/ })).toBeEnabled();
    expect(within(card(v)).getByRole("button", { name: "Confirm answer" })).toBeEnabled();
  });

  it("shows the question as answered when the answer gets a 409", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = chat(async () => [question()], {
      open: async () => [question()],
      answer: () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" })),
      getQuestion: async () =>
        question({
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
        }),
    });
    const nav = v.getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByRole("link", { name: /^Questions\s*1\s*that waits for the overseer$/ })).toBeInTheDocument();
    await openInbox(v);
    await user.click(v.getByRole("radio", { name: /SQLite file/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument());
    expect(client.questions.get).toHaveBeenCalledWith("q1");
    expect(within(card(v)).getByText("answered")).toBeInTheDocument();
    expect(within(card(v)).getByText("Linear agent sessions")).toBeInTheDocument();
    expect(card(v)).toHaveFocus();
    expect(within(nav).getByRole("link", { name: /^Questions$/ })).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the card disabled with no alert when the answer gets a 409 and the get fails, until the next load shows it as answered", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let questions = [question()];
    const { client, v } = chat(async () => questions, {
      answer: () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" })),
      getQuestion: () => Promise.reject(new Error("network down")),
    });
    await openInbox(v);
    await user.click(v.getByRole("radio", { name: /SQLite file/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(client.questions.get).toHaveBeenCalledWith("q1"));
    await act(async () => {});
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(card(v)).getByRole("radio", { name: /SQLite file/ })).toBeDisabled();
    expect(within(card(v)).getByRole("button", { name: "Sending…" })).toBeDisabled();

    questions = [
      question({
        status: "answered",
        answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
      }),
    ];
    await reload();
    expect(within(card(v)).queryByRole("radio")).not.toBeInTheDocument();
    // An answer from another place: the question starts minimized, with the answer on its line.
    expect(within(card(v)).getByRole("button", { name: "Show" })).toHaveAttribute("aria-expanded", "false");
    const line = within(card(v)).getByText("answered").closest("p")!;
    expect(line).toBeVisible();
    expect(line).toHaveTextContent("Linear agent sessions");
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the messages newest first in the log, and the questions in the Inbox tab", async () => {
    const { client, v } = chat(async () => [question()], {
      messages: async () => [
        message({ id: "m1", text: "Reading the API routes." }),
        message({ id: "m2", text: "I have a question.", createdAt: "2026-10-20T10:01:00.000Z" }),
      ],
    });
    expect(await v.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w1");
    const log = await v.findByRole("log", { name: "Messages" });
    expect(within(log).getByRole("list")).toBeInTheDocument();
    const items = within(log).getAllByRole("article");
    const names = items.map((a) => a.getAttribute("aria-label") ?? a.querySelector("h2")?.textContent);
    expect(names).toEqual(["Agent message", "Agent message"]);
    expect(items[0]).toHaveTextContent("I have a question.");
    expect(items[1]).toHaveTextContent("Reading the API routes.");
    await openInbox(v);
    const questions = within(inbox(v).getByRole("region", { name: "Questions" })).getByRole("list", { name: "Questions" });
    expect(within(questions).getByRole("article", { name: "Which store holds agent messages?" })).toBeVisible();
    expect(client.watches.messages).toHaveBeenCalledWith("w1");
    expect(client.questions.list).toHaveBeenCalledWith({ runId: "r1" });
    expect(v.queryByRole("link", { name: "Chat" })).not.toBeInTheDocument();
  });

  it("shows the run and the empty state when the agent of the run has not started", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ getWatch: async () => withRuns(run()) });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByText("No messages yet.")).toBeInTheDocument();
    await openRuns(user, v);
    expect(v.getByRole("article", { name: "WT-12 scoping" })).toHaveTextContent("queued");
  });

  it("shows an open question of a run whose agent has not started", async () => {
    const client = fakeClient({ getWatch: async () => withRuns(run()), ofRun: async () => [question()] });
    const v = view(client, "/wt/watches/w1");
    await openInbox(v);
    expect(await v.findByRole("article", { name: "Which store holds agent messages?" })).toBeInTheDocument();
    expect(client.questions.list).toHaveBeenCalledWith({ runId: "r1" });
  });

  it("does not show the messages of the last watch after a move to another watch", async ({ signal }) => {
    const user = setupUser(signal);
    const second = { ...watch({ id: "w2", issue: "WT-13" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ id: "r2", watchId: "w2", issue: "WT-13", status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })] };
    const client = fakeClient({
      getWatch: async (id) => (id === "w1" ? withRuns(started) : second),
      messages: async (watchId) => (watchId === "w1" ? [message({ text: "A message of r1." })] : new Promise(() => {})),
    });
    function GoToW2() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/watches/w2")}>Go to w2</button>;
    }
    const v = within(
      render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={["/watches/w1"]}>
            <InTeam>
              <App />
              <GoToW2 />
            </InTeam>
          </MemoryRouter>
        </ClientProvider>,
      ).container,
    );
    expect(await v.findByText("A message of r1.")).toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Go to w2" }));
    expect(v.queryByText("A message of r1.")).not.toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w2");
  });

  it("keeps the same log from no messages to the first message", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let messages: ReturnType<typeof message>[] = [];
    const { v } = chat(async () => [], { messages: async () => messages });
    const log = await v.findByRole("log", { name: "Messages" });
    expect(log).toHaveTextContent("No messages yet.");

    messages = [message({ text: "Reading the API routes." })];
    await reload();
    expect(within(log).getByRole("article", { name: "Agent message" })).toHaveTextContent("Reading the API routes.");
    expect(v.getByRole("log", { name: "Messages" })).toBe(log);
  });

  it("shows the error state", async () => {
    const v = view(fakeClient({ getWatch: () => Promise.reject(new Error("watch not found")) }), "/wt/watches/w1");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: watch not found");
  });

  it("shows the error of the chat read when the watch is not found and the chat read fails", async () => {
    const client = fakeClient({
      getWatch: () => Promise.reject(new ApiRequestError(404, { error: "watch not found" })),
      getChat: () => Promise.reject(new ApiRequestError(500, { error: "the database is down" })),
    });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: the database is down.");
    expect(v.queryByText(/watch not found/)).not.toBeInTheDocument();
  });

  it("shows the prompt of each run as a user message, and the runs newest first in the Runs tab", async ({ signal }) => {
    const user = setupUser(signal);
    const scoping = run({
      issue: null,
      status: "done",
      lastHeartbeatAt: "2026-10-20T09:58:00.000Z",
      prompt: "Look into the runner logs.",
      createdAt: "2026-10-20T09:00:00.000Z",
    });
    const next = run({ id: "r2", issue: null, status: "queued", createdAt: "2026-10-20T11:00:00.000Z" });
    const client = fakeClient({
      getWatch: async () => ({ ...watch({ issue: null }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [scoping, next] }),
      messages: async () => [message({ text: "The runner logs each line twice." })],
    });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByRole("heading", { name: "Watch" })).toBeInTheDocument();
    const log = await v.findByRole("log", { name: "Messages" });
    const items = within(log).getAllByRole("article");
    expect(items.map((a) => a.getAttribute("aria-label"))).toEqual(["Agent message", "Your message"]);
    expect(items[1]).toHaveTextContent("Look into the runner logs.");
    expect(v.queryByRole("article", { name: "No issue scoping" })).not.toBeInTheDocument();
    await openRuns(user, v);
    // Both runs have the same label: the status tells them apart.
    const list = v.getByRole("list", { name: "Runs" });
    const shown = within(list)
      .getAllByRole("article", { name: "No issue scoping" })
      .map((a) => within(a).getByText(/^(done|queued)$/).textContent);
    expect(shown).toEqual(["queued", "done"]);
    expect(client.watches.messages).toHaveBeenCalledTimes(1);
  });

  // The watch of the test PR of the release checks (ADR 0027): its first run only holds the branch, and the api stops it
  // as failed. Nothing failed, so the card shows it in a neutral color. Each other failed run is a failure.
  it("shows the label and the line of the test watch, its first run as Holds the branch, and each other failed run as failed", async ({ signal }) => {
    const user = setupUser(signal);
    const holder = run({ id: "r1", kind: "handoff", status: "failed", error: TEST_WATCH_FIRST_RUN, createdAt: "2026-10-20T09:00:00.000Z" });
    const failed = run({ id: "r2", kind: "answer", status: "failed", error: "The agent crashed.", createdAt: "2026-10-20T10:00:00.000Z" });
    const client = fakeClient({ getWatch: async () => ({ ...withRuns(holder, failed), testPr: true }) });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByText(/When this watch is done, the runner makes a new watch\./)).toBeInTheDocument();
    expect(v.getAllByText("Release checks: test PR, keep open").length).toBeGreaterThan(0);
    await openRuns(user, v);
    const list = v.getByRole("list", { name: "Runs" });
    const [answer, handoff] = within(list).getAllByRole("article") as [HTMLElement, HTMLElement];
    const held = within(handoff).getByText("Holds the branch");
    expect(held).toHaveClass("badge");
    expect(held.className).not.toMatch(/badge-failed/);
    expect(within(handoff).queryByText("failed")).not.toBeInTheDocument();
    expect(within(handoff).getByText(TEST_WATCH_FIRST_RUN)).toHaveClass("run-reason");
    expect(within(handoff).queryByText(/Failed after/)).not.toBeInTheDocument();
    expect(within(answer).getByText("failed")).toHaveClass("badge-failed");
    expect(within(answer).getByText(/Failed after/)).toBeInTheDocument();
    expect(within(answer).queryByText("Holds the branch")).not.toBeInTheDocument();
  });

  it("shows the first run of a watch with no testPr as failed, also with the error of the test watch, and no line of the test watch", async ({ signal }) => {
    const user = setupUser(signal);
    const holder = run({ id: "r1", kind: "handoff", status: "failed", error: TEST_WATCH_FIRST_RUN });
    const v = view(fakeClient({ getWatch: async () => withRuns(holder) }), "/wt/watches/w1");
    await openRuns(user, v);
    const list = v.getByRole("list", { name: "Runs" });
    expect(await within(list).findByText("failed")).toHaveClass("badge-failed");
    expect(within(list).queryByText("Holds the branch")).not.toBeInTheDocument();
    expect(v.queryByText("Release checks: test PR, keep open")).not.toBeInTheDocument();
  });

  it("shows the stack of a run on its card, and loads again when a stack report changes", async ({ signal }) => {
    const user = setupUser(signal);
    const report = (state: string) => ({
      project: "wt-12",
      services: [{ name: "api", state, health: null }],
      worktreeRunnerPid: null,
      error: null,
      reportedAt: new Date().toISOString(),
    });
    let current = withRuns(run({ ...started, stack: report("running") }));
    const client = fakeClient({ getWatch: async () => current });
    const v = view(client, "/wt/watches/w1");
    await openRuns(user, v);
    const list = v.getByRole("list", { name: "Runs" });
    expect(await within(list).findByText(/^Stack up, reported/)).toBeInTheDocument();
    current = withRuns(run({ ...started, stack: report("exited") }));
    await act(async () => changes.change("run_stacks"));
    expect(await within(list).findByText(/^Stack down, reported/)).toBeInTheDocument();
  });

  // The run is healthy when the user leaves the page. The page knows nothing of the run for the time away.
  it("shows no heartbeat state and no state of the stack on the saved watch of an earlier mount, and shows them when the load ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const at = new Date().toISOString();
    const stack = { project: "wt-12", services: [{ name: "api", state: "running", health: null }], worktreeRunnerPid: null, error: null, reportedAt: at };
    const saved = withRuns(run({ ...started, lastHeartbeatAt: at, claimedAt: at, stack }));
    const first = renderApp(fakeClient({ getWatch: async () => saved }), "/wt/watches/w1");
    expect(await within(first.container).findByRole("img", { name: /^Healthy, last heartbeat/ })).toBeInTheDocument();
    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
    let end!: (loaded: typeof saved) => void;
    const v = view(fakeClient({ getWatch: () => new Promise((resolve) => void (end = resolve)) }), "/wt/watches/w1");
    const status = await v.findByRole("complementary", { name: "Agent status" });
    expect(within(status).queryByRole("img")).toBeNull();
    // The space of the icon stays, so the time next to it does not move when the icon comes.
    expect(status.querySelector(".working-heartbeat .heartbeat")).toHaveClass("heartbeat-space");
    expect(status).not.toHaveTextContent("No heartbeat");
    // The time of the last heartbeat stays: it is true also for old data.
    expect(status.querySelector(".working-heartbeat time")).toHaveAttribute("dateTime", at);
    fireEvent.click(v.getByRole("tab", { name: "Runs" }));
    const list = v.getByRole("list", { name: "Runs" });
    expect(within(list).queryByRole("img", { name: /last heartbeat/ })).toBeNull();
    expect(list.querySelector(".card-meta .heartbeat")).toHaveClass("heartbeat-space");
    expect(within(list).getByText(/^Last stack report/)).toBeInTheDocument();
    expect(within(list).queryByText(/Stack unknown|Stack up/)).toBeNull();
    // The load gives the same times: the run got no heartbeat and no stack report for more than the limits.
    await act(async () => end(saved));
    // The Runs tab shows, so the row of the agent status is hidden.
    expect(within(status).getByRole("img", { name: /^Unhealthy, last heartbeat/, hidden: true })).toBeInTheDocument();
    expect(status).toHaveTextContent("No heartbeat for more than 2 minutes.");
    expect(within(list).getByRole("img", { name: /^Unhealthy, last heartbeat/ })).toBeInTheDocument();
    expect(within(list).getByText(/^Stack unknown, last report/)).toBeInTheDocument();
    expect(status.querySelector(".heartbeat-space")).toBeNull();
    expect(list.querySelector(".heartbeat-space")).toBeNull();
  });

  // The api gives the stack only on the newest run of a worktree, over all watches (Run.stack). The page shows the
  // stack of each run that the api gives a report for, with no check of its own.
  it("shows the stack line only on the runs that the api gives a report for", async ({ signal }) => {
    const user = setupUser(signal);
    const report = (project: string) => ({
      project,
      services: [{ name: "api", state: "running", health: null }],
      worktreeRunnerPid: null,
      error: null,
      reportedAt: new Date().toISOString(),
    });
    // r1 and r2 are on wt-12, and each has a report. The api never gives that, but the page has no check of its own:
    // it shows both. r3 has no report.
    const r1 = run({ id: "r1", kind: "dev", status: "done", worktree: "wt-12", stack: report("wt-12") });
    const r2 = run({ id: "r2", kind: "review", status: "done", worktree: "wt-12", stack: report("wt-12") });
    const r3 = run({ ...started, id: "r3", kind: "answer", status: "done", worktree: "wt-13", stack: null });
    const v = view(fakeClient({ getWatch: async () => withRuns(r1, r2, r3) }), "/wt/watches/w1");
    await openRuns(user, v);
    const list = v.getByRole("list", { name: "Runs" });
    const card = (name: string) => within(list).getByRole("article", { name });
    await within(list).findByRole("article", { name: "WT-12 answer" });
    expect(card("WT-12 dev")).toHaveTextContent(/Stack up, reported/);
    expect(card("WT-12 review")).toHaveTextContent(/Stack up, reported/);
    expect(card("WT-12 answer")).not.toHaveTextContent(/stack/i);
    expect(v.queryByText(/Stack unknown/)).not.toBeInTheDocument();
  });

  it("sends a message and shows it in the messages", async ({ signal }) => {
    const user = setupUser(signal);
    const sent = message({ id: "m9", author: "user", runId: null, text: "Use SQLite.", createdAt: "2026-10-20T10:30:00.000Z" });
    const { client, v } = chat(async () => [], { addMessage: async () => sent });
    const box = await v.findByRole("textbox", { name: "Message" });
    await user.type(box, "Use SQLite.");
    await user.click(v.getByRole("button", { name: "Send" }));
    expect(client.watches.addMessage).toHaveBeenCalledWith("w1", { text: "Use SQLite." });
    const log = v.getByRole("log", { name: "Messages" });
    expect(await within(log).findByRole("article", { name: "Your message" })).toHaveTextContent("Use SQLite.");
    expect(box).toHaveValue("");
    await waitFor(() => expect(box).toHaveFocus());
  });

  it("puts the message box above the messages, and a sent message on top of the messages", async ({ signal }) => {
    const user = setupUser(signal);
    const sent = message({ id: "m9", author: "user", runId: null, text: "Use SQLite.", createdAt: "2026-10-20T10:30:00.000Z" });
    const { v } = chat(async () => [], {
      messages: async () => [message({ id: "m1", text: "Which store?", createdAt: "2026-10-20T10:01:00.000Z" })],
      addMessage: async () => sent,
    });
    const box = await v.findByRole("textbox", { name: "Message" });
    const log = v.getByRole("log", { name: "Messages" });
    expect(box.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await within(log).findByText("Which store?");
    await user.type(box, "Use SQLite.");
    await user.click(v.getByRole("button", { name: "Send" }));
    await within(log).findByText("Use SQLite.");
    expect(within(log).getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual(["Your message", "Agent message"]);
  });

  it("keeps the text on the page when the next load shows that the watch is done", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current = withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" }));
    const { v } = chat(async () => [], {
      getWatch: async () => current,
      addMessage: () => Promise.reject(new ApiRequestError(409, { error: "the watch is done" })),
    });
    await user.type(await v.findByRole("textbox", { name: "Message" }), "One more thing.");
    await user.click(v.getByRole("button", { name: "Send" }));
    await v.findByRole("alert");

    current = { ...current, doneAt: "2026-10-20T12:00:00.000Z" };
    await reload();
    const unsent = v.getByRole("region", { name: "The watch is done. This message did not go to the agent:" });
    expect(unsent).toHaveTextContent("One more thing.");
  });

  it.each([
    { latestRunUnstarted: true, note: "The latest run did not start, so no agent reads this message now. A new run reads it when it starts." },
    { latestRunUnstarted: false, note: "" },
  ])("tells the user that no agent reads the message only when the latest run did not start: latestRunUnstarted $latestRunUnstarted", async ({ latestRunUnstarted, note }) => {
    const { v } = chat(async () => [], { getWatch: async () => ({ ...withRuns(run({ status: "failed" })), latestRunUnstarted }) });
    expect(await v.findByRole("textbox", { name: "Message" })).toHaveAccessibleDescription(note);
  });

  it("shows no message box in a watch that is done", async () => {
    const client = fakeClient({
      getWatch: async () => ({ ...watch({ doneAt: "2026-10-20T12:00:00.000Z" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })] }),
      messages: async () => [message()],
    });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByText("Reading the API routes.")).toBeInTheDocument();
    expect(v.queryByRole("form", { name: "Send a message" })).not.toBeInTheDocument();
    expect(v.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
  });

  // The ops agent reads only the answers to its questions (ADR 0017).
  for (const doneAt of [null, "2026-10-20T12:00:00.000Z"]) {
    it(`shows no message box in an ops watch ${doneAt ? "that is done" : "that is open"}, and the log and the questions as before`, async () => {
      const opsRun = run({ issue: null, kind: "ops", opsAction: "pull", status: doneAt ? "done" : "running", sdkSessionId: "s1" });
      const { v } = chat(async () => [question({ issue: null })], {
        getWatch: async () => ({ ...withRuns(opsRun), issue: null, doneAt, latestRunUnstarted: true }),
        messages: async () => [message()],
      });
      expect(await v.findByText("Reading the API routes.")).toBeInTheDocument();
      expect(v.getByText("The ops agent reads only the answers to its questions, not messages.")).toBeInTheDocument();
      expect(v.queryByRole("form", { name: "Send a message" })).not.toBeInTheDocument();
      expect(v.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
      expect(v.queryByText(/A new run reads it when it starts/)).not.toBeInTheDocument();
      await openInbox(v);
      expect(inbox(v).getByRole("article", { name: "Which store holds agent messages?" })).toBeInTheDocument();
    });
  }

  it("shows the message box and no ops line in a watch that is not an ops watch", async () => {
    const { v } = chat(async () => []);
    expect(await v.findByRole("form", { name: "Send a message" })).toBeInTheDocument();
    expect(v.queryByText("The ops agent reads only the answers to its questions, not messages.")).not.toBeInTheDocument();
  });

  it("sends an old run link to the page of its watch", async () => {
    const client = fakeClient({ getRun: async () => started, getWatch: async () => withRuns(started) });
    const v = view(client, "/runs/r1");
    expect(await v.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    expect(client.runs.get).toHaveBeenCalledWith("r1");
    expect(client.watches.get).toHaveBeenCalledWith("w1");
  });

  it("sends the link of a run that is gone to the watches", async () => {
    const client = fakeClient({ getRun: () => Promise.reject(new ApiRequestError(404, { error: "run not found" })) });
    const v = view(client, "/runs/r1");
    expect(await v.findByRole("heading", { level: 1, name: "Scoping" })).toBeInTheDocument();
  });

  it("shows another error of the run read with a link to the watches", async () => {
    const v = view(fakeClient({ getRun: () => Promise.reject(new Error("HTTP 500")) }), "/runs/r1");
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load: HTTP 500");
    expect(within(alert).getByRole("link", { name: "Go to the watches" })).toHaveAttribute("href", "/wt/watches");
  });
});

describe("action boxes of the messages", () => {
  const key = "wt.chat.box.question.q1";
  const answeredQuestion = () =>
    question({
      status: "answered",
      answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:05:00.000Z", via: null },
    });
  const toggle = (v: View) => within(card(v)).getByRole("button", { name: /^(Minimize|Show)$/ });

  it("keeps a question that the user answers on the page open, with the focus on it", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = chat(async () => [question()], { answer: async () => answeredQuestion() });
    await openInbox(v);
    await user.click(await v.findByRole("radio", { name: /Linear agent sessions/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(within(card(v)).getByText("answered")).toBeInTheDocument());
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(within(card(v)).getByRole("heading", { name: "Which store holds agent messages?" })).toBeVisible();
    expect(toggle(v)).toHaveAccessibleDescription("Which store holds agent messages?");
    expect(card(v)).toHaveFocus();
  });

  it("opens a question that the user answers on the page when a load shows the answer before the answer returns", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let questions = [question()];
    const held = { resolve: () => {} };
    const { v } = chat(async () => questions, {
      answer: () =>
        new Promise((done) => {
          held.resolve = () => done(answeredQuestion());
        }),
    });
    await openInbox(v);
    await user.click(await v.findByRole("radio", { name: /Linear agent sessions/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));

    questions = [answeredQuestion()];
    await reload();
    expect(within(card(v)).getByText("answered")).toBeInTheDocument();

    await act(async () => held.resolve());
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName("Minimize"));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(within(card(v)).getByRole("heading", { name: "Which store holds agent messages?" })).toBeVisible();
    expect(card(v)).toHaveFocus();
  });

  it("shows the error of an answer that fails after the user minimized the question", async ({ signal }) => {
    const user = setupUser(signal);
    const held = { reject: (_err: Error) => {} };
    const { v } = chat(async () => [question()], {
      answer: () =>
        new Promise((_, fail) => {
          held.reject = fail;
        }),
    });
    await openInbox(v);
    await user.click(await v.findByRole("radio", { name: /Linear agent sessions/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await user.click(toggle(v));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");

    await act(async () => held.reject(new Error("network down")));
    expect(await v.findByRole("alert")).toHaveTextContent("Could not send the answer: network down");
    expect(v.getByRole("alert")).toBeVisible();
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    // The page opened the question, not the user, so the store keeps the choice of the user.
    expect(localStorage.getItem(key)).toBe("min");
  });

  it("keeps an answered question minimized when the answer of a minimized card fails after a load shows the answer", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let questions = [question()];
    const held = { reject: (_err: Error) => {} };
    const { v } = chat(async () => questions, {
      answer: () =>
        new Promise((_, fail) => {
          held.reject = fail;
        }),
    });
    await openInbox(v);
    await user.click(await v.findByRole("radio", { name: /Linear agent sessions/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await user.click(toggle(v));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");

    // An answer from another place: the card goes, and the answered question takes its box.
    questions = [answeredQuestion()];
    await reload();
    expect(within(card(v)).getByText("answered")).toBeInTheDocument();
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");

    await act(async () => held.reject(new ApiRequestError(500, { error: "database is locked" })));
    expect(toggle(v)).toHaveAccessibleName("Show");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("starts a question minimized when its answer fails in the open card and a load then shows the answer", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let questions = [question()];
    const { v } = chat(async () => questions, {
      answer: () => Promise.reject(new ApiRequestError(500, { error: "database is locked" })),
    });
    await openInbox(v);
    await user.click(await v.findByRole("radio", { name: /Linear agent sessions/ }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    expect(await v.findByRole("alert")).toHaveTextContent("database is locked");

    questions = [answeredQuestion()];
    await reload();
    expect(within(card(v)).getByText("answered")).toBeInTheDocument();
    expect(toggle(v)).toHaveAccessibleName("Show");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
  });

  it("opens a minimized question and moves the focus to it from the link of Mark done", async ({ signal }) => {
    const user = setupUser(signal);
    localStorage.setItem(key, "min");
    let { v } = chat(async () => [question()], {
      getWatch: async () => withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("link", { name: "Open the question" }));
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAttribute("aria-selected", "true");
    expect(toggle(v)).toHaveAccessibleName("Minimize");
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(card(v).closest("li")).toHaveFocus();
    // The link is not a choice of the user, so the store keeps the choice of the user.
    expect(localStorage.getItem(key)).toBe("min");
    cleanup();

    ({ v } = chat(async () => [answeredQuestion()]));
    await openInbox(v);
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName("Show"));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
  });

  it("does not store an open state for a question that the link of Mark done shows", async ({ signal }) => {
    const user = setupUser(signal);
    let { v } = chat(async () => [question()], {
      getWatch: async () => withRuns(run({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })),
    });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("link", { name: "Open the question" }));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(localStorage.getItem(key)).toBeNull();
    cleanup();

    ({ v } = chat(async () => [answeredQuestion()]));
    await openInbox(v);
    await waitFor(() => expect(toggle(v)).toHaveAccessibleName("Show"));
    expect(toggle(v)).toHaveAttribute("aria-expanded", "false");
  });
});

describe("watch extractions", () => {
  const tab = (v: View, name: string | RegExp) => v.getByRole("tab", { name });

  function extractions(list: () => Promise<ReturnType<typeof extraction>[]>, more: Parameters<typeof fakeClient>[0] = {}) {
    const client = fakeClient({ getWatch: async () => withRuns(started), extractions: list, ...more });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  it("shows the Messages tab first, and no count when the watch has no unfiled extractions", async () => {
    const { client, v } = extractions(async () => [
      extraction({ id: "e1", status: "filed", issue: "WT-200" }),
      extraction({ id: "e2", status: "dropped" }),
    ]);
    await v.findByRole("log", { name: "Messages" });
    await waitFor(() => expect(client.watches.extractions).toHaveBeenCalledWith("w1"));
    expect(v.getByRole("tab", { name: "Messages" })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: "Inbox" })).toHaveAttribute("aria-selected", "false");
    expect(v.getByRole("tabpanel", { name: "Messages" })).toBeVisible();
  });

  it("counts the unfiled extractions, and the count goes up when the agent records one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let list = [extraction({ id: "e1" }), extraction({ id: "e2", status: "filed", issue: "WT-200" })];
    const { v } = extractions(async () => list);
    expect(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ })).toBeInTheDocument();

    list = [...list, extraction({ id: "e3", title: "Second" })];
    await reload();
    expect(tab(v, /^Inbox/)).toHaveAccessibleName(/^Inbox\s*2\s*waiting$/);
  });

  it("marks the tab when the extractions could not load", async () => {
    const { v } = extractions(() => Promise.reject(new Error("the API is down")));
    expect(await v.findByRole("tab", { name: /^Inbox\s*could not load$/ })).toBeInTheDocument();
    expect(tab(v, /^Inbox/)).toHaveTextContent(/^Inbox\s*!could not load$/);
  });

  it("lists the extractions with their status and the issue of a filed one", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = extractions(async () => [
      extraction({ id: "e1" }),
      extraction({ id: "e2", title: "Filed one", status: "filed", issue: "WT-200" }),
    ]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    expect(tab(v, /^Inbox/)).toHaveAttribute("aria-selected", "true");
    expect(v.queryByRole("tabpanel", { name: "Messages" })).not.toBeInTheDocument();
    expect(v.getByRole("log", { name: "Messages", hidden: true })).not.toBeVisible();
    const list = within(v.getByRole("tabpanel", { name: /^Inbox/ })).getByRole("list", { name: "Extractions" });
    const [unfiled, filed] = within(list).getAllByRole("article");
    expect(unfiled).toHaveAccessibleName("Retry the Linear sync");
    expect(unfiled).toHaveTextContent("It stops after one error.");
    expect(within(unfiled!).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(unfiled!).getByRole("button", { name: "Drop" })).toBeInTheDocument();
    expect(within(filed!).getByText("filed")).toBeInTheDocument();
    expect(within(filed!).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
    expect(within(filed!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the time of the decision on a decided extraction, not the time of its creation", async ({ signal }) => {
    const user = setupUser(signal);
    const createdAt = "2026-10-20T08:00:00.000Z";
    const decidedAt = "2026-10-22T15:00:00.000Z";
    const { v } = extractions(async () => [extraction({ id: "e1", title: "Filed one", status: "filed", issue: "WT-200", createdAt, decidedAt })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const filed = await within(v.getByRole("tabpanel", { name: /^Inbox/ })).findByRole("article");
    expect(within(filed).getByText(formatRelative(decidedAt))).toHaveAttribute("dateTime", decidedAt);
    expect(within(filed).queryByText(formatRelative(createdAt))).toBeNull();
  });

  it("shows the body of an extraction as Markdown", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = extractions(async () => [extraction({ body: "It stops after **one** error." })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(card).toHaveTextContent("It stops after one error.");
    expect(card.querySelector(".message-markdown strong")).toHaveTextContent(/^one$/);
  });

  it("files with the title, body and team that the user changed, and shows it as filing", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = extractions(async () => [extraction()], {
      fileExtraction: async (_id, input) => extraction({ ...input, filing: true }),
      runners: async () => [runnerState("NS")],
    });
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "File" }));
    const title = v.getByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Retry the sync");
    await user.type(v.getByRole("textbox", { name: "Body" }), " Twice.");
    await user.selectOptions(v.getByRole("combobox", { name: "Team" }), "NS");
    expect(client.extractions.file).not.toHaveBeenCalled();

    await user.click(v.getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", {
      title: "Retry the sync",
      body: "It stops after one error. Twice.",
      team: "NS",
    });
    const card = await v.findByRole("article", { name: "Retry the sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(card).getByRole("heading", { name: "Retry the sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing.");
  });

  it("shows filed with the issue when the next load has the link, and filing no more", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    const { v } = extractions(async () => list, { fileExtraction: async (id) => extraction({ id, filing: true }) });
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();

    list = [extraction({ id: "e1", status: "filed", issue: "WT-200" })];
    await reload();
    expect(within(card).getByText("filed")).toHaveClass("badge-filed");
    expect(within(card).queryByText("filing")).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
  });

  it("shows an extraction that the runner files as filing, with no File or Drop", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = extractions(async () => [extraction({ id: "e1", filing: true })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "File" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Drop" })).not.toBeInTheDocument();
  });

  it("shows the error of a filing that failed for good, with File and Drop", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = extractions(async () => [extraction({ id: "e1", error: 'Linear team WT has no status "Backlog".' })], {
      fileExtraction: async (id) => extraction({ id, filing: true }),
    });
    await user.click(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("unfiled")).toBeInTheDocument();
    expect(within(card).getByText('The runner could not file it: Linear team WT has no status "Backlog".')).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Drop" })).toBeEnabled();
    // The error was there at the first load, so the status element does not announce it.
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
    await user.click(within(card).getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", expect.anything());
    expect(await within(card).findByText("filing")).toBeInTheDocument();
    expect(within(card).queryByText(/could not file it/)).not.toBeInTheDocument();
  });

  it("announces the error when the next load shows that the filing failed", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1", filing: true })];
    const { v } = extractions(async () => list);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
    list = [extraction({ id: "e1", error: "Linear could not look up the issue: forbidden" })];
    await reload();
    expect(within(card).getByRole("status")).toHaveTextContent(
      "The filing failed: Linear could not look up the issue: forbidden",
    );
    expect(within(card).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Drop" })).toBeInTheDocument();
  });

  describe("scope and dev", () => {
    it("shows Scope and Dev next to File and Drop on an unfiled extraction, also after a failed filing", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = extractions(async () => [
        extraction({ id: "e1" }),
        extraction({ id: "e2", title: "Failed one", error: "Linear is down." }),
        extraction({ id: "e3", title: "Filing one", filing: true }),
        extraction({ id: "e4", title: "Filed one", status: "filed", issue: "WT-200" }),
      ]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      for (const name of ["Retry the Linear sync", "Failed one"]) {
        const card = v.getByRole("article", { name });
        expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      }
      // Only Chat while the runner files it.
      expect(within(v.getByRole("article", { name: "Filing one" })).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
      expect(within(v.getByRole("article", { name: "Filed one" })).queryByRole("button")).not.toBeInTheDocument();
    });

    it.for([
      ["Scope", "File and scope", "scope"],
      ["Dev", "File and dev", "dev"],
    ] as const)("%s opens the file form and files with the changes of the user and then %s", async ([button, submit, then], { signal }) => {
      const user = setupUser(signal);
      const { client, v } = extractions(async () => [extraction()], {
        fileExtraction: async (_id, input) => extraction({ ...input, filing: true }),
        runners: async () => [runnerState("NS")],
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      await user.click(v.getByRole("button", { name: button }));
      const title = v.getByRole("textbox", { name: "Title" });
      await user.clear(title);
      await user.type(title, "Retry the sync");
      await user.type(v.getByRole("textbox", { name: "Body" }), " Twice.");
      await user.selectOptions(v.getByRole("combobox", { name: "Team" }), "NS");
      expect(v.queryByRole("button", { name: "File to Linear" })).not.toBeInTheDocument();
      expect(client.extractions.file).not.toHaveBeenCalled();

      await user.click(v.getByRole("button", { name: submit }));
      expect(client.extractions.file).toHaveBeenCalledWith("e1", {
        title: "Retry the sync",
        body: "It stops after one error. Twice.",
        team: "NS",
        then,
      });
      const card = await v.findByRole("article", { name: "Retry the sync" });
      expect(within(card).getByText("filing")).toBeInTheDocument();
      expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
      expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing.");
    });

    it("files with no then from File", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = extractions(async () => [extraction()], {
        fileExtraction: async (id) => extraction({ id, filing: true }),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      await user.click(v.getByRole("button", { name: "File" }));
      await user.click(v.getByRole("button", { name: "File to Linear" }));
      expect(client.extractions.file).toHaveBeenCalledWith("e1", expect.not.objectContaining({ then: expect.anything() }));
    });

    it("cancels the form of Dev without a request, and gives the focus back to Dev", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = extractions(async () => [extraction()]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      await user.click(v.getByRole("button", { name: "Dev" }));
      await user.click(v.getByRole("button", { name: "Cancel" }));
      expect(v.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
      expect(v.getByRole("button", { name: "Dev" })).toHaveFocus();
      expect(client.extractions.file).not.toHaveBeenCalled();
    });

    it("shows the issue and a link to the watch that Scope or Dev started on a filed extraction", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = extractions(async () => [
        extraction({ id: "e1", status: "filed", issue: "WT-200", startedWatchId: "w2" }),
        extraction({ id: "e2", title: "Filed one", status: "filed", issue: "WT-201" }),
      ]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const started = v.getByRole("article", { name: "Retry the Linear sync" });
      expect(within(started).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
      expectWatchIcon(started, "Open the watch of WT-200", "/watches/w2");
      const filed = v.getByRole("article", { name: "Filed one" });
      expect(within(filed).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-201"]);
    });
  });

  describe("fix here", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    // The latest run of the watch has a worktree.
    // A done dev run whose agent had a session.
    const inWorktree = run({ kind: "dev", status: "done", branch: "wt-12", worktree: "/wt/WT-12", sdkSessionId: "sdk-1" });

    function fixable(list: () => Promise<ReturnType<typeof extraction>[]>, more: Parameters<typeof fakeClient>[0] = {}) {
      return extractions(list, { getWatch: async () => withRuns(started, run({ ...inWorktree, id: "r2" })), ...more });
    }

    const buttons = (card: HTMLElement) => within(card).queryAllByRole("button").map((b) => b.textContent);

    it("shows Fix here next to File, Scope, Dev and Drop when the latest run has a worktree", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction()]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await waitFor(() => expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]));
    });

    it("shows Fix here disabled when the latest run has no worktree", async ({ signal }) => {
      const user = setupUser(signal);
      // The run with the worktree is not the latest run.
      const { v } = extractions(async () => [extraction()], { getWatch: async () => withRuns(run({ ...inWorktree, id: "r0" }), started) });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
    });

    it("shows Fix here disabled when the latest run is an answer run, which does not push", async ({ signal }) => {
      const user = setupUser(signal);
      const answer = run({ ...inWorktree, id: "r2", kind: "answer" });
      const { v } = extractions(async () => [extraction()], { getWatch: async () => withRuns(started, answer) });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
    });

    it("shows Fix here disabled when the latest run is stopped, which gets no wakeup", async ({ signal }) => {
      const user = setupUser(signal);
      const stopped = run({ ...inWorktree, id: "r2", status: "failed", stoppedAt: "2026-10-20T11:00:00.000Z" });
      const { v } = extractions(async () => [extraction()], { getWatch: async () => withRuns(started, stopped) });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
    });

    it("shows Fix here disabled after the merge of the PR of the watch", async ({ signal }) => {
      const user = setupUser(signal);
      const merged = { ...withRuns(started, run({ ...inWorktree, id: "r2" })), prMergedAt: "2026-10-20T11:00:00.000Z" };
      const { v } = extractions(async () => [extraction()], { getWatch: async () => merged });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
    });

    const note = "The latest run of the watch has no worktree yet. Fix here goes to the next run.";

    it("shows no note when the latest run has a worktree", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction()]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      expect(await within(card).findByRole("button", { name: "Fix here" })).not.toHaveAccessibleDescription();
      expect(within(card).queryByText(note)).toBeNull();
    });

    describe("when the latest run gets its worktree later", () => {
      // The dev run is done, and the runner queued the handoff at once.
      const handoff = run({ id: "r2", kind: "handoff" });

      it("shows Fix here with a note that the fix goes to the next run", async ({ signal }) => {
        const user = setupUser(signal);
        const { client, v } = extractions(async () => [extraction({ id: "e1" })], {
          getWatch: async () => withRuns(inWorktree, handoff),
          fixHere: async (id) => extraction({ id, status: "fixing" }),
        });
        await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
        const card = v.getByRole("article", { name: "Retry the Linear sync" });
        const fix = await within(card).findByRole("button", { name: "Fix here" });
        expect(fix).toHaveAccessibleDescription(note);
        expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
        await user.click(fix);
        expect(client.extractions.fixHere).toHaveBeenCalledWith("e1");
        expect(await within(card).findByText("fixing")).toBeInTheDocument();
        expect(within(card).queryByText(note)).toBeNull();
      });

      // Each kind of run, queued with no worktree: only a kind that the runner starts in the worktree of the issue
      // enables Fix here. A null kind gets its kind at the claim, so it disables Fix here.
      const shows: [RunKind | null, boolean][] = [
        ["dev", true],
        ["handoff", true],
        ["merge", true],
        ["answer", false],
        ["scoping", false],
        ["review", false],
        ["chat", false],
        ["ops", false],
        ["check", false],
        [null, false],
      ];
      it("has a row for each kind of run", () => {
        expect(new Set(shows.map(([kind]) => kind))).toEqual(new Set([...RunKind.options, null]));
      });

      const latestRuns: [string, Partial<Run>, boolean][] = [
        ...shows.map(([kind, show]): [string, Partial<Run>, boolean] => [`the latest run is a queued run of kind ${kind}`, { kind }, show]),
        // The runner claimed the handoff and does its setup steps: it writes the worktree after them.
        ["the runner sets up the claimed handoff", { kind: "handoff", status: "running" }, true],
        // The agent did not start, so no agent reads the message.
        ["the latest run ended before its agent started", { kind: "handoff", status: "failed", worktree: "/wt/WT-12" }, false],
      ];
      for (const [name, latest, show] of latestRuns) {
        it(`${show ? "shows Fix here with the note" : "shows Fix here disabled"} when ${name}`, async ({ signal }) => {
          const user = setupUser(signal);
          const { v } = extractions(async () => [extraction()], { getWatch: async () => withRuns(inWorktree, run({ id: "r2", ...latest })) });
          await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
          const card = v.getByRole("article", { name: "Retry the Linear sync" });
          // The watch with its runs has loaded.
          await v.findByRole("log", { name: "Messages", hidden: true });
          if (show) {
            expect(await within(card).findByRole("button", { name: "Fix here" })).toHaveAccessibleDescription(note);
          } else {
            expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
            expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
            expect(within(card).queryByText(note)).toBeNull();
          }
        });
      }

      it("shows Fix here disabled when the PR of the watch merged", async ({ signal }) => {
        const user = setupUser(signal);
        const watch = { ...withRuns(inWorktree, handoff), prMergedAt: "2026-10-20T11:00:00.000Z" };
        const { v } = extractions(async () => [extraction()], { getWatch: async () => watch });
        await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
        const card = v.getByRole("article", { name: "Retry the Linear sync" });
        // The watch with its runs has loaded.
        await v.findByRole("log", { name: "Messages", hidden: true });
        expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
        expect(within(card).getByRole("button", { name: "Fix here" })).toBeDisabled();
        expect(within(card).queryByText(note)).toBeNull();
      });
    });

    it("fixes here: the card shows fixing with Back to unfiled only, and the status element announces it", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = fixable(async () => [extraction({ id: "e1" })], {
        fixHere: async (id) => extraction({ id, status: "fixing" }),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await user.click(await within(card).findByRole("button", { name: "Fix here" }));
      expect(client.extractions.fixHere).toHaveBeenCalledWith("e1");
      expect(await within(card).findByText("fixing")).toHaveClass("badge-fixing");
      expect(buttons(card)).toEqual(["Back to unfiled"]);
      expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
      expect(within(card).getByRole("status")).toHaveTextContent("The extraction is fixing.");
    });

    it("disables Mark done after Fix here, before the next load: the message of Fix here waits for the agent", async ({ signal }) => {
      const user = setupUser(signal);
      let waits = false;
      const { v } = fixable(async () => [extraction({ id: "e1" })], {
        getWatch: async () => ({ ...withRuns(inWorktree), messageWaits: waits }),
        fixHere: async (id) => {
          waits = true;
          return extraction({ id, status: "fixing" });
        },
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await user.click(await within(card).findByRole("button", { name: "Fix here" }));
      await openActions(user, v);
      const markDone = actions(v).getByRole("button", { name: "Mark done" });
      await waitFor(() => expect(markDone).toHaveAccessibleDescription("Mark done waits for the reply to the message."));
      expect(markDone).toBeDisabled();
    });

    it("ends the wait of Mark done for the message after Back to unfiled, before the next load: the Fix here message is withdrawn (WT-438)", async ({ signal }) => {
      const user = setupUser(signal);
      let waits = true;
      const { v } = fixable(async () => [extraction({ id: "e1", status: "fixing" })], {
        getWatch: async () => ({ ...withRuns(inWorktree), messageWaits: waits }),
        unfix: async (id) => {
          waits = false;
          return extraction({ id, status: "unfiled" });
        },
      });
      await openActions(user, v);
      const markDone = actions(v).getByRole("button", { name: "Mark done" });
      await waitFor(() => expect(markDone).toHaveAccessibleDescription("Mark done waits for the reply to the message."));
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await user.click(await within(card).findByRole("button", { name: "Back to unfiled" }));
      // The unfiled extraction blocks Mark done for its own reason.
      await waitFor(() =>
        expect(markDone).toHaveAccessibleDescription("Mark done waits for 1 unfiled extraction to be filed or dropped."),
      );
    });

    it("shows the error when Fix here fails, and keeps the actions", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction({ id: "e1" })], {
        fixHere: () => Promise.reject(new Error("the latest run of the watch has no worktree")),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await user.click(await within(card).findByRole("button", { name: "Fix here" }));
      expect(await within(card).findByRole("alert")).toHaveTextContent(
        "Could not change the extraction: the latest run of the watch has no worktree",
      );
      expect(within(card).getByText("unfiled")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Fix here" })).toBeEnabled();
    });

    it("shows a fixing extraction with its badge and Back to unfiled only", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction({ status: "fixing" })]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(within(card).getByText("fixing")).toHaveClass("badge-fixing");
      expect(buttons(card)).toEqual(["Back to unfiled"]);
    });

    it("shows no Back to unfiled on a fixing extraction of a done watch: the api gives 409 there", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction({ status: "fixing" })], {
        getWatch: async () => ({ ...withRuns(inWorktree), doneAt: "2026-10-20T12:00:00.000Z" }),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The done watch has loaded.
      await v.findByRole("button", { name: "Resume", hidden: true });
      expect(within(card).getByText("fixing")).toHaveClass("badge-fixing");
      expect(buttons(card)).toEqual([]);
    });

    it("sets a fixing extraction back to unfiled: the card shows the unfiled actions, and the status element announces it", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = fixable(async () => [extraction({ id: "e1", status: "fixing" })], {
        unfix: async (id) => extraction({ id, status: "unfiled" }),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      await user.click(within(card).getByRole("button", { name: "Back to unfiled" }));
      expect(client.extractions.unfix).toHaveBeenCalledWith("e1");
      expect(await within(card).findByText("unfiled")).toHaveClass("badge-unfiled");
      expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
      expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
      expect(within(card).getByRole("status")).toHaveTextContent("The extraction is unfiled.");
    });

    it("shows the error when Back to unfiled fails, and keeps the button", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction({ id: "e1", status: "fixing" })], {
        unfix: () => Promise.reject(new Error("extraction is fixed, not fixing")),
      });
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      await user.click(await within(card).findByRole("button", { name: "Back to unfiled" }));
      expect(await within(card).findByRole("alert")).toHaveTextContent(
        "Could not change the extraction: extraction is fixed, not fixing",
      );
      expect(within(card).getByText("fixing")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Back to unfiled" })).toBeEnabled();
    });

    it("shows a fixed extraction with its badge, the short sha with its copy button, and no action", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = fixable(async () => [extraction({ status: "fixed", sha })]);
      await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
      const card = v.getByRole("article", { name: "Retry the Linear sync" });
      // The watch with its runs has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(within(card).getByText("fixed")).toHaveClass("badge-fixed");
      expect(within(card).getByText("0123456")).toHaveAttribute("title", sha);
      // The only button copies the full sha.
      expect(within(card).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy SHA"]);
      const writeText = mockClipboard();
      expectSmallIcons(card);
      await user.click(within(card).getByRole("button", { name: "Copy SHA" }));
      expect(writeText).toHaveBeenCalledWith(sha);
    });
  });

  it("cancels the file form without a request, and gives the focus back to File", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = extractions(async () => [extraction()]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "Cancel" }));
    expect(v.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(client.extractions.file).not.toHaveBeenCalled();
    expect(v.getByRole("button", { name: "File" })).toHaveFocus();
  });

  it("closes the file form when the next load shows the extraction as filing", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    const { v } = extractions(async () => list);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "File" }));
    expect(v.getByRole("button", { name: "File to Linear" })).toBeInTheDocument();

    list = [extraction({ id: "e1", filing: true })];
    await reload();
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing in another tab.");

    // The extraction is unfiled again. The form does not open by itself.
    list = [extraction({ id: "e1" })];
    await reload();
    expect(within(card).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "File to Linear" })).not.toBeInTheDocument();
  });

  // With WATCHTOWER_EXTRACTION_AUTO=1, Jev can drop or file the extraction while the form is open.
  it("closes the scope form when the next load shows that Jev dropped or filed the extraction, and names Jev", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    const { v } = extractions(async () => list);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    for (const [changed, state] of [
      [{ status: "dropped", decidedBy: "jev" }, "dropped"],
      [{ filing: true, decidedBy: "jev" }, "filing"],
    ] as const) {
      list = [extraction({ id: "e1" })];
      await reload();
      await user.click(within(card).getByRole("button", { name: "Scope" }));
      expect(within(card).getByRole("textbox", { name: "Title" })).toBeInTheDocument();

      list = [extraction({ id: "e1", ...changed })];
      await reload();
      expect(within(card).getByText(state)).toBeInTheDocument();
      expect(within(card).queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
      expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
      expect(within(card).getByRole("status")).toHaveTextContent(`The extraction is ${state} by Jev.`);
    }
  });

  // The runner files a leftover extraction when the PR merges (ADR 0016). No other tab filed it.
  it("closes the file form when the next load shows the merge filing, and names Watch Tower", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    const { v } = extractions(async () => list);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "File" }));
    list = [extraction({ id: "e1", filing: true, decidedBy: "watchtower" })];
    await reload();
    expect(within(card).queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing by Watch Tower.");
  });

  it("keeps the file form open on a dropped extraction when no load changes it", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const list = [extraction({ id: "e1", status: "dropped", decidedBy: "jev" })];
    const { v } = extractions(async () => list);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "File" }));
    await reload();
    expect(within(card).getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
  });

  it("closes the file form on a dropped extraction and says that the watch is done when a load shows the watch done", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const list = [extraction({ id: "e1", status: "dropped", decidedBy: "jev" })];
    let current: WatchWithRuns = withRuns(started);
    const { v } = extractions(async () => list, { getWatch: async () => current });
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "File" }));

    // Another tab marks the watch done. The extraction does not change.
    current = { ...current, doneAt: "2026-10-21T12:00:00.000Z" };
    await reload();
    await waitFor(() => expect(within(card).queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument());
    expect(within(card).getByRole("status")).toHaveTextContent(/^The watch is done\.$/);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
  });

  it("does not name another tab when a load shows the extraction as filing while this tab files it", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list = [extraction({ id: "e1" })];
    let answer: (value: ReturnType<typeof extraction>) => void = () => {};
    const { v } = extractions(async () => list, {
      fileExtraction: () => new Promise((resolve) => (answer = resolve)),
    });
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });

    list = [extraction({ id: "e1", filing: true })];
    await reload();
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();

    await act(async () => answer(extraction({ id: "e1", filing: true })));
    expect(within(card).getByRole("status")).toHaveTextContent(/^The extraction is filing\.$/);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
  });

  it("drops an extraction: the count goes down by one", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = extractions(async () => [extraction({ id: "e1" }), extraction({ id: "e2", title: "Second" })], {
      dropExtraction: async (id) => extraction({ id, status: "dropped" }),
    });
    await user.click(await v.findByRole("tab", { name: /^Inbox\s*2\s*waiting$/ }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Drop" }));
    expect(client.extractions.drop).toHaveBeenCalledWith("e1");
    await waitFor(() => expect(tab(v, /^Inbox/)).toHaveAccessibleName(/^Inbox\s*1\s*waiting$/));
    expect(within(card).getByText("dropped")).toBeInTheDocument();
    // File undoes the drop: it is the only action of a dropped extraction.
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["File"]);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is dropped.");
  });

  it("shows the error when a drop fails and keeps the buttons", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = extractions(async () => [extraction()], { dropExtraction: () => Promise.reject(new Error("extraction is already filed")) });
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    await user.click(v.getByRole("button", { name: "Drop" }));
    expect(await v.findByRole("alert")).toHaveTextContent("extraction is already filed");
    expect(v.getByRole("button", { name: "Drop" })).toBeEnabled();
    expect(within(v.getByRole("article", { name: "Retry the Linear sync" })).getByRole("status")).toBeEmptyDOMElement();
  });

  it("moves between the tabs with the arrow keys", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = extractions(async () => []);
    await v.findByRole("log", { name: "Messages" });
    await user.click(v.getByRole("tab", { name: "Messages" }));
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Runs")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Path")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, /^Inbox/)).toHaveFocus();
    expect(tab(v, /^Inbox/)).toHaveAttribute("aria-selected", "true");
    expect(v.getByText("No questions.")).toBeVisible();
    expect(v.getByText("No extractions yet.")).toBeVisible();
    expect(v.getByText("No asks yet.")).toBeVisible();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Activity")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Draft")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Actions")).toHaveFocus();
    expect(tab(v, "Actions")).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tabpanel", { name: "Actions" })).toBeVisible();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Messages")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(tab(v, "Actions")).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowLeft}");
    expect(tab(v, "Draft")).toHaveAttribute("aria-selected", "true");
  });
});

describe("watch activity", () => {
  it("shows the tool calls and the subagents of the run, newest first, in the Activity tab", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(started),
      activity: async () => [
        activity({ id: "a3", kind: "stop", tool: null, summary: "", status: null, durationMs: null, at: "2026-10-20T10:00:09.000Z" }),
        activity({
          id: "a2",
          tool: "Read",
          summary: "/repo/missing.ts",
          status: "error",
          durationMs: 40,
          agent: { id: "agent-1", type: "Explore" },
          at: "2026-10-20T10:00:07.000Z",
        }),
        activity({ id: "a1" }),
      ],
    });
    const v = view(client, "/wt/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Activity" }));

    const table = await v.findByRole("table", { name: "Activity" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell").slice(1).map((c) => c.textContent))).toEqual([
      ["Main", "Turn ended", "", ""],
      ["Explore", "Read /repo/missing.ts", "Failed", "40ms"],
      ["Main", "Bash pnpm test", "OK", "1.2s"],
    ]);
    // One run: no Run column.
    expect(within(table).queryByRole("columnheader", { name: "Run" })).not.toBeInTheDocument();
    expect(client.watches.activity).toHaveBeenCalledWith("w1");
  });

  it("shows a tool call that the gate denied as Denied, not as OK", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(started),
        activity: async () => [activity({ summary: "git push origin main", status: "denied", durationMs: null })],
      }),
      "/wt/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const row = within(table).getAllByRole("row")[1]!;
    expect(within(row).getAllByRole("cell").slice(1).map((c) => c.textContent)).toEqual([
      "Main",
      "Bash git push origin main",
      "Denied",
      "",
    ]);
    expect(row).toHaveClass("activity-denied");
  });

  // The table can be wider than a phone screen. Its box scrolls, so a keyboard user must be able to focus it.
  // The table has the name "Activity", so the region has a different name: a screen reader reads each name one time.
  it("puts the box of the activity table in the tab order as a named region", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => withRuns(started), activity: async () => [activity()] }), "/wt/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const box = await v.findByRole("region", { name: "Activity table" });
    expect(box).toHaveAttribute("tabindex", "0");
    expect(within(box).getByRole("table", { name: "Activity" })).toBeInTheDocument();
  });

  it("shows a new tool call on the next load", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let list: ReturnType<typeof activity>[] = [];
    const v = view(fakeClient({ getWatch: async () => withRuns(started), activity: async () => list }), "/wt/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    expect(await v.findByText("No activity yet.")).toBeInTheDocument();

    list = [activity({ tool: "Edit", summary: "/repo/a.ts" })];
    await reload();
    expect(await v.findByText("/repo/a.ts")).toBeInTheDocument();
  });

  it("stops a run from its card after a confirm and shows it failed", async ({ signal }) => {
    const user = setupUser(signal);
    let current = run({ kind: "dev", status: "running" });
    const client = fakeClient({
      getWatch: async () => withRuns(current),
      stopRun: async () => {
        current = { ...current, status: "failed", error: "Stopped by the user.", stoppedAt: current.updatedAt };
        return current;
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openRuns(user, v);
    const runCard = await v.findByRole("article", { name: "WT-12 dev" });
    await user.click(within(runCard).getByRole("button", { name: "Stop" }));
    await user.click(within(runCard).getByRole("button", { name: "Confirm" }));
    expect(await within(runCard).findByText("Stopped by the user.")).toBeInTheDocument();
    expect(within(runCard).getByText("failed")).toBeInTheDocument();
    expect(within(runCard).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(client.runs.stop).toHaveBeenCalledExactlyOnceWith("r1");
  });

  // The load after the stop never ends, so the card shows the run that the stop gave back.
  it("shows the stopped run at once and loads the watch again", async ({ signal }) => {
    const user = setupUser(signal);
    const current = run({ kind: "dev", status: "running" });
    let loads = 0;
    const client = fakeClient({
      getWatch: () => (++loads === 1 ? Promise.resolve(withRuns(current)) : new Promise(() => {})),
      stopRun: async () => ({ ...current, status: "failed", error: "Stopped by the user.", stoppedAt: current.updatedAt }),
    });
    const v = view(client, "/wt/watches/w1");
    await openRuns(user, v);
    const runCard = await v.findByRole("article", { name: "WT-12 dev" });
    await user.click(within(runCard).getByRole("button", { name: "Stop" }));
    await user.click(within(runCard).getByRole("button", { name: "Confirm" }));
    expect(await within(runCard).findByText("Stopped by the user.")).toBeInTheDocument();
    expect(within(runCard).getByText("failed")).toBeInTheDocument();
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
  });

  it("tells the run of each row when the watch has more than one run", async ({ signal }) => {
    const user = setupUser(signal);
    const second = run({ id: "r2", kind: "dev", status: "running" });
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(run({ status: "done" }), second),
        activity: async () => [activity({ id: "a2", runId: "r2" }), activity({ id: "a1", runId: "r1" })],
      }),
      "/wt/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const runs = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[1]!.textContent);
    expect(runs).toEqual(["2. dev", "1. scoping"]);
  });

  it("labels a run with no kind as the run card does", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(run({ status: "done", kind: null }), run({ id: "r2", kind: "dev" })),
        activity: async () => [activity({ id: "a2", runId: "r2" }), activity({ id: "a1", runId: "r1" })],
      }),
      "/wt/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const runs = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[1]!.textContent);
    expect(runs).toEqual(["2. dev", "1. from status"]);
  });

  it("labels a row of a run that the watch does not list yet", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(run({ status: "done" })),
        activity: async () => [activity({ id: "a2", runId: "r2" }), activity({ id: "a1", runId: "r1" })],
      }),
      "/wt/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const runs = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[1]!.textContent);
    expect(runs).toEqual(["New run r2", "1. scoping"]);
  });

  it("does not label a row as a new run when the watch does not load", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => Promise.reject(new Error("HTTP 500")),
        activity: async () => [activity({ id: "a2", runId: "r2" }), activity({ id: "a1", runId: "r1" })],
      }),
      "/wt/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const runs = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[1]!.textContent);
    expect(runs).toEqual(["Run r2", "Run r1"]);
  });

  it("shows the date of a row that is not from today", async ({ signal }) => {
    // Noon in the time zone of the test, so that each time falls on its day in each time zone.
    const noon = (day: number) => new Date(2026, 9, day, 12).toISOString();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date"] });
    vi.setSystemTime(noon(21));
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(started),
        activity: async () => [
          activity({ id: "a3", at: noon(21) }),
          activity({ id: "a2", at: noon(20) }),
          activity({ id: "a1", at: noon(19) }),
        ],
      }),
      "/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    const table = await v.findByRole("table", { name: "Activity" });
    const times = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!.textContent);
    expect(times[0]).not.toMatch(/Oct/);
    expect(times[1]).toMatch(/^Oct 20, 2026, /);
    expect(times[2]).toMatch(/^Oct 19, 2026, /);
  });

  it("says that the list shows only the newest events when it is full", async ({ signal }) => {
    const user = setupUser(signal);
    const list = Array.from({ length: ACTIVITY_LIST_LIMIT }, (_, i) => activity({ id: `a${i}` }));
    const v = view(fakeClient({ getWatch: async () => withRuns(started), activity: async () => list }), "/wt/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Activity" }));
    expect(await v.findByText(`The newest ${ACTIVITY_LIST_LIMIT} events.`)).toBeInTheDocument();
  });

  it("marks the tab when the activity does not load", async ({ signal }) => {
    const v = view(
      fakeClient({ getWatch: async () => withRuns(started), activity: async () => Promise.reject(new Error("HTTP 500")) }),
      "/wt/watches/w1",
    );
    const user = setupUser(signal);
    const tab = await v.findByRole("tab", { name: "Activity could not load" });
    await user.click(tab);
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });
});

describe("watch draft", () => {
  const tab = (v: View, name: string | RegExp) => v.getByRole("tab", { name });

  function drafted(more: Parameters<typeof fakeClient>[0] = {}) {
    const client = fakeClient({ getWatch: async () => withRuns(started), ...more });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  const epic = draft({
    members: [
      { key: "WT-12", updatedAt: "2026-10-20T09:00:00.000Z", textHash: null },
      { key: "WT-13", updatedAt: "2026-10-20T09:00:00.000Z", textHash: null },
    ],
    docs: [
      draftDoc({
        ref: "WT-12",
        title: "Store the runs",
        previous: "## What\nStore runs.",
        markdown: "## What\nStore the runs.",
      }),
      draftDoc({
        ref: "new-retry",
        action: "create",
        title: "Retry the sync",
        markdown: "## What\nRetry.",
        blockedBy: ["WT-12"],
        problems: ['The spec has no "## Scope" section.'],
        linearUpdatedAt: null,
      }),
      draftDoc({ ref: "WT-13", action: "cancel", title: "Old child", markdown: "", linearUpdatedAt: null }),
    ],
  });

  it("shows the parent, each child with its action, the blockers, the problems and the open questions", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = drafted({
      getDraft: async () => epic,
      ofIssue: async () => [
        question({ question: "Which store holds agent messages?" }),
        question({ id: "q2", runId: "r9", question: "Who owns the sync?", createdAt: "2026-10-20T08:00:00.000Z" }),
      ],
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    await within(panel).findByRole("region", { name: "Parent" });
    expect(client.drafts.get).toHaveBeenCalledWith("WT-12");
    expect(client.questions.list).toHaveBeenCalledWith({ issue: "WT-12", status: "open" });

    const parent = within(panel).getByRole("region", { name: "Parent" });
    expect(within(parent).getByRole("article", { name: "Store the runs" })).toHaveTextContent("update");

    const children = within(within(panel).getByRole("region", { name: "Children" })).getAllByRole("article");
    expect(children).toHaveLength(2);
    const [created, canceled] = children as [HTMLElement, HTMLElement];
    expect(within(created).getByRole("heading", { name: "Retry the sync" })).toBeInTheDocument();
    expect(within(created).getByText("create")).toBeInTheDocument();
    expect(within(created).getByText("new-retry")).toBeInTheDocument();
    expect(within(created).getByText("Blocked by").nextElementSibling).toHaveTextContent("WT-12");
    expect(within(within(created).getByRole("list", { name: "Problems" })).getByRole("listitem")).toHaveTextContent(
      'The spec has no "## Scope" section.',
    );
    expect(within(canceled).getByText("cancel")).toBeInTheDocument();
    expect(within(canceled).getByRole("heading", { name: "Old child" })).toBeInTheDocument();

    const questions = within(panel).getByRole("region", { name: "Open questions" });
    expect(within(questions).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Who owns the sync?",
      "Which store holds agent messages?",
    ]);
  });

  it("fetches the questions one time for each load, by the issue only", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { client, v } = drafted({ getDraft: async () => epic, ofIssue: async () => [] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    await within(v.getByRole("tabpanel", { name: "Draft" })).findByRole("region", { name: "Parent" });
    // The lists of the draft. The messages list the questions of the run with no status, and the app lists all open questions.
    const ofDraft = () =>
      client.questions.list.mock.calls
        .map(([params]) => params ?? {})
        .filter((params) => params.status === "open" && (params.issue !== undefined || params.runId !== undefined));
    const before = ofDraft().length;
    expect(before).toBeGreaterThan(0);
    expect(client.drafts.get.mock.calls.length).toBe(before);

    await reload();
    expect(client.drafts.get.mock.calls.length).toBe(before + 1);
    expect(ofDraft()).toHaveLength(before + 1);
    expect(ofDraft().every((params) => params.issue === "WT-12" && params.runId === undefined)).toBe(true);
  });

  it("shows an open question of the issue from an earlier run", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({
      getDraft: async () => epic,
      ofIssue: async () => [question({ id: "q0", runId: "r0", question: "Which queue holds the retries?" })],
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    const questions = await within(panel).findByRole("region", { name: "Open questions" });
    expect(within(questions).getByRole("listitem")).toHaveTextContent("Which queue holds the retries?");
  });

  it("names each section by its heading only", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({ getDraft: async () => epic });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    for (const name of ["Open questions", "Parent", "Children"]) {
      const region = await within(panel).findByRole("region", { name });
      expect(region).not.toHaveAttribute("aria-label");
      expect(within(region).getByRole("heading", { level: 2 }).id).toBe(region.getAttribute("aria-labelledby"));
      expect(within(region).queryByRole("list", { name })).toBeNull();
    }
  });

  // The draft without the problems of new-retry.
  const ready = draft({
    ...epic,
    docs: epic.docs.map((d) => ({ ...d, problems: [] })),
  });
  const publishButton = async (v: View) =>
    within(v.getByRole("tabpanel", { name: "Draft" })).findByRole("button", { name: /Scoping complete|Publishing/ });

  it("sums up the publish: the counts of updated, created and canceled docs", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({
      getDraft: async () =>
        draft({ ...ready, docs: [...ready.docs, draftDoc({ ref: "WT-14", title: "Another" })] }),
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toHaveAccessibleDescription(
      "Scoping complete publishes the epic to Linear: 2 updated, 1 created, 1 canceled. Then Linear holds the epic.",
    );
  });

  it("counts only the docs that no earlier publish moved", async ({ signal }) => {
    const user = setupUser(signal);
    const moved = "2026-10-20T10:00:00.000Z";
    const { v } = drafted({
      getDraft: async () =>
        draft({ ...ready, docs: ready.docs.map((d) => (d.ref === "WT-12" ? d : { ...d, publishedAt: moved })) }),
      ofIssue: async () => [],
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toHaveAccessibleDescription(
      "Scoping complete publishes the epic to Linear: 1 updated, 0 created, 0 canceled. Then Linear holds the epic.",
    );
  });

  it("shows why an out-of-date draft cannot publish, with no Scoping complete", async ({ signal }) => {
    const user = setupUser(signal);
    const outdated = "a dev run on WT-12 started after the scoping run";
    const { v } = drafted({ getDraft: async () => draft({ ...ready, outdated, publishFailure: null }) });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(
      await within(panel).findByText(
        `This draft is not published, and it cannot be: ${outdated}. A new scoping run on WT-12 writes a new draft.`,
      ),
    ).toBeInTheDocument();
    expect(within(panel).getByText("out of date")).toBeInTheDocument();
    expect(within(panel).queryByText("in progress")).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /Scoping complete/ })).not.toBeInTheDocument();
    // The docs still show.
    expect(within(panel).getByRole("region", { name: "Parent" })).toBeInTheDocument();
  });

  it("disables Scoping complete with the reasons while a doc has problems or a question is open", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = drafted({ getDraft: async () => epic, ofIssue: async () => [question()] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining("Scoping complete waits: fix the problems of new-retry; answer 1 open question."),
    );
    await user.click(button);
    expect(client.drafts.complete).not.toHaveBeenCalled();
  });

  it("disables Scoping complete with one reason: a question is open", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({ getDraft: async () => ready, ofIssue: async () => [question(), question({ id: "q2" })] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(expect.stringContaining("Scoping complete waits: answer 2 open questions."));
  });

  it("disables Scoping complete with the reason while the draft has no spec of the root", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = drafted({
      getDraft: async () => draft({ ...ready, docs: ready.docs.filter((d) => d.ref !== "WT-12") }),
      ofIssue: async () => [],
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(expect.stringContaining("Scoping complete waits: ask the agent for the spec of WT-12."));
    await user.click(button);
    expect(client.drafts.complete).not.toHaveBeenCalled();
  });

  it("publishes the draft on a click of the enabled button, then shows that the runner publishes", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = drafted({
      getDraft: async () => ready,
      ofIssue: async () => [],
      completeDraft: async () => ({ ...ready, publishing: true }),
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const button = await publishButton(v);
    expect(button).toBeEnabled();
    expect(button).not.toHaveAccessibleDescription(expect.stringContaining("waits"));
    await user.click(button);
    expect(client.drafts.complete).toHaveBeenCalledWith("WT-12");
    expect(await publishButton(v)).toHaveTextContent("Publishing…");
    expect(await publishButton(v)).toBeDisabled();
    expect(within(v.getByRole("tabpanel", { name: "Draft" })).getByText("The runner publishes the epic to Linear.")).toHaveAttribute("role", "status");
  });

  it("shows the error of a refused publish with the refs and their problems", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({
      getDraft: async () => ready,
      ofIssue: async () => [],
      completeDraft: () =>
        Promise.reject(
          new ApiRequestError(409, {
            error: "fix the problems of WT-12",
            issues: [{ path: "WT-12", message: "The spec has no Done when section." }],
          }),
        ),
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    await user.click(await publishButton(v));
    expect(await v.findByRole("alert")).toHaveTextContent(
      "Could not publish the draft: fix the problems of WT-12. WT-12: The spec has no Done when section.",
    );
  });

  it("drops the error of the last click when a load shows a publish that waits", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current = ready;
    const { v } = drafted({
      getDraft: async () => current,
      ofIssue: async () => [],
      completeDraft: () => Promise.reject(new ApiRequestError(409, { error: "a publish of the draft waits for the runner" })),
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    await user.click(await publishButton(v));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(await within(panel).findByRole("alert")).toHaveTextContent("a publish of the draft waits for the runner");

    current = draft({ ...ready, publishing: true });
    await reload();
    expect(await publishButton(v)).toHaveTextContent("Publishing…");
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("shows the issues that changed in Linear, and the step and the error of a failed publish", async ({ signal }) => {
    const user = setupUser(signal);
    let failure: ScopingDraft["publishFailure"] = { step: "check", ref: null, error: "x", changed: ["WT-13", "WT-14"] };
    let { v } = drafted({ getDraft: async () => draft({ ...ready, publishFailure: failure }), ofIssue: async () => [] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(
      await within(panel).findByText(
        "The publish wrote nothing: WT-13 and WT-14 changed in Linear after the run read the epic. The agent reads the changes with your next message.",
      ),
    ).toBeVisible();

    cleanup();
    failure = { step: "check", ref: null, error: "WT-12 has an open question.", changed: [] };
    ({ v } = drafted({ getDraft: async () => draft({ ...ready, publishFailure: failure }), ofIssue: async () => [] }));
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    expect(
      await within(v.getByRole("tabpanel", { name: "Draft" })).findByText(
        "The publish wrote nothing: WT-12 has an open question.",
      ),
    ).toBeVisible();

    cleanup();
    failure = { step: "relate", ref: "new-retry", error: "Linear is down.", changed: [] };
    ({ v } = drafted({ getDraft: async () => draft({ ...ready, publishFailure: failure }), ofIssue: async () => [] }));
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    expect(
      await within(v.getByRole("tabpanel", { name: "Draft" })).findByText(
        "The publish stopped at step 3, set the blockers of new-retry: Linear is down. Scoping complete goes on from that step.",
      ),
    ).toBeVisible();
    expect(await publishButton(v)).toBeEnabled();
  });

  it("reads out the failure of a publish that a load shows", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let current = draft({ ...ready, publishing: true });
    const { v } = drafted({ getDraft: async () => current, ofIssue: async () => [] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(await within(panel).findByRole("status")).toHaveTextContent("The runner publishes the epic to Linear.");

    current = draft({ ...ready, publishFailure: { step: "write", ref: "WT-12", error: "Linear is down.", changed: [] } });
    await reload();
    expect(within(panel).getByRole("status")).toHaveTextContent(
      "The publish stopped at step 2, write the description of WT-12: Linear is down.",
    );
  });

  it("has no Scoping complete button when the draft is published", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({ getDraft: async () => draft({ ...ready, completedAt: "2026-10-20T11:00:00.000Z" }), ofIssue: async () => [] });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    await within(panel).findByText("scoping done");
    expect(within(panel).queryByRole("button", { name: /Scoping complete|Publishing/ })).toBeNull();
  });

  it("says scoping done when the draft is complete", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({ getDraft: async () => draft({ completedAt: "2026-10-20T11:00:00.000Z" }) });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(await within(panel).findByText("scoping done")).toBeVisible();
    expect(within(panel).queryByText("complete")).toBeNull();
  });

  it("shows the diff from previous to markdown, and the markdown of a new doc rendered", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted({ getDraft: async () => epic });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    const parent = await within(panel).findByRole("region", { name: "Parent" });
    const diff = within(parent).getByRole("figure", { name: "Changes in the last turn" });
    expect(within(diff).getByText("Changes in the last turn")).toBeVisible();
    expect(within(diff).getByRole("deletion")).toHaveTextContent("- Store runs.");
    expect(within(diff).getByRole("insertion")).toHaveTextContent("+ Store the runs.");
    expect(diff).toHaveTextContent("## What");

    const created = within(panel).getByRole("article", { name: "Retry the sync" });
    expect(within(created).queryByRole("figure")).toBeNull();
    // The headings of the spec start below the card title (h3).
    expect(within(created).getByRole("heading", { level: 4, name: "What" })).toBeVisible();
    expect(within(created).getByText("Retry.")).toBeVisible();
    expect(created.querySelector(".spec-markdown")).not.toHaveTextContent("##");
    // jsdom has no layout, so no box is wider than its content, and no box is a tab stop.
    expect(within(diff).queryByRole("group")).toBeNull();
    expect(panel.querySelectorAll("pre.spec[tabindex]")).toHaveLength(0);
  });

  // .spec wraps its lines, so only a long word, for example a URL, makes the box scroll to the side.
  // A keyboard user can then focus the box of the diff, and scroll it.
  it("puts the box of the diff in the tab order only while the content is wider than the box", async ({ signal }) => {
    const layout = mockOverflow({ scrollWidth: 300, clientWidth: 300 });
    try {
      const user = setupUser(signal);
      const { v } = drafted({ getDraft: async () => epic });
      await user.click(await v.findByRole("tab", { name: "Draft" }));
      const panel = v.getByRole("tabpanel", { name: "Draft" });
      const diff = within(await within(panel).findByRole("region", { name: "Parent" })).getByRole("figure", { name: "Changes in the last turn" });
      const boxes = [diff.querySelector("pre.spec")!];
      for (const box of boxes) {
        expect(box).not.toHaveAttribute("tabindex");
        expect(box).not.toHaveAttribute("role");
        expect(box).not.toHaveAttribute("aria-label");
      }

      act(() => layout.resize({ scrollWidth: 600, clientWidth: 300 }));
      expect(within(diff).getByRole("group", { name: "Changes" })).toBe(boxes[0]);
      for (const box of boxes) expect(box).toHaveAttribute("tabindex", "0");

      act(() => layout.resize({ scrollWidth: 300, clientWidth: 300 }));
      for (const box of boxes) {
        expect(box).not.toHaveAttribute("tabindex");
        expect(box).not.toHaveAttribute("role");
        expect(box).not.toHaveAttribute("aria-label");
      }
    } finally {
      layout.restore();
    }
  });

  it("shows no diff when only a newline at the end changed", async ({ signal }) => {
    const user = setupUser(signal);
    const doc = draftDoc({ previous: "## What\nStore the runs.\n", markdown: "## What\nStore the runs." });
    const { v } = drafted({ getDraft: async () => draft({ docs: [doc] }) });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const parent = await within(v.getByRole("tabpanel", { name: "Draft" })).findByRole("region", { name: "Parent" });
    expect(within(parent).queryByRole("figure")).toBeNull();
    expect(within(parent).getByRole("heading", { level: 4, name: "What" })).toBeVisible();
    expect(within(parent).getByText("Store the runs.")).toBeVisible();
  });

  it("marks the tab when the draft could not load", async () => {
    const { v } = drafted({ getDraft: () => Promise.reject(new Error("the API is down")) });
    expect(await v.findByRole("tab", { name: /^Draft\s*could not load$/ })).toBeInTheDocument();
  });

  it("keeps showing no draft when a refresh fails", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { v } = drafted({
      getDraft: () =>
        fail
          ? Promise.reject(new Error("the API is down"))
          : Promise.reject(new ApiRequestError(404, { error: "draft not found" })),
    });
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    const panel = v.getByRole("tabpanel", { name: "Draft" });
    expect(await within(panel).findByText("No draft yet. A scoping run on the issue writes it.")).toBeVisible();
    fail = true;
    await reload();
    expect(within(panel).getByRole("alert")).toHaveTextContent("Could not refresh. Showing the last data.");
    expect(within(panel).getByText("No draft yet. A scoping run on the issue writes it.")).toBeVisible();
    expect(tab(v, "Draft")).toHaveAccessibleName("Draft");
  });

  it("shows the tabs Messages, Runs, Path, Inbox, Activity, Draft and Actions, with Messages selected, and no tab, panel or log named Chat", async () => {
    const { v } = drafted();
    await v.findByRole("tab", { name: "Draft" });
    expect(v.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Messages", "Runs", "Path", "Inbox", "Activity", "Draft", "Actions"]);
    expect(tab(v, "Messages")).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tabpanel", { name: "Messages" })).toBeVisible();
    expect(v.getByRole("log", { name: "Messages" })).toBeVisible();
    // The key of the tab is messages, also in the IDs of the tab and its panel.
    expect(tab(v, "Messages").id).toMatch(/-messages-tab$/);
    expect(v.getByRole("tabpanel", { name: "Messages" }).id).toMatch(/-messages$/);
    for (const role of ["tab", "tabpanel", "log"]) {
      expect(v.queryByRole(role, { name: "Chat", hidden: true })).not.toBeInTheDocument();
    }
  });

  it("says when the issue has no draft yet", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = drafted();
    await user.click(await v.findByRole("tab", { name: "Draft" }));
    expect(await v.findByText("No draft yet. A scoping run on the issue writes it.")).toBeVisible();
  });

  it("has no Draft tab in a watch without an issue", async () => {
    const client = fakeClient({ getWatch: async () => ({ ...watch({ issue: null }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [started] }) });
    const v = view(client, "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    expect(tab(v, "Messages")).toBeInTheDocument();
    expect(v.queryByRole("tab", { name: "Draft" })).not.toBeInTheDocument();
    expect(client.drafts.get).not.toHaveBeenCalled();
  });

  it("moves between Messages, Runs, Path, Inbox, Activity and Actions with the arrow keys in a watch without an issue", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => ({ ...watch({ issue: null }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [started] }) }), "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    await user.click(tab(v, "Messages"));
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Runs")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Path")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, /^Inbox/)).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Activity")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Actions")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab(v, "Messages")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(tab(v, "Actions")).toHaveAttribute("aria-selected", "true");
  });
});

describe("watch header", () => {
  // The Linear status line by its visible text. The hidden label splits the text into more than one element.
  const status = (v: View) => v.queryByText((_, el) => el?.tagName === "P" && /^Linear status /.test(el.textContent ?? ""));
  const usageLine = (v: View) => v.queryByText(/^Tokens of all runs:/)?.closest("p") ?? null;

  it("shows the tokens and the estimated cost of all the runs of the watch", async () => {
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(started), usage: usage() }) }), "/wt/watches/w1");
    await waitFor(() => expect(usageLine(v)).not.toBeNull());
    expect(usageLine(v)!.closest("header")).not.toBeNull();
    expect(usageLine(v)).toHaveTextContent("Tokens of all runs: 1.2M input, 45.6K output, 3.4M cache≈ $4.10 at API prices");
  });

  // The watch w1 is on WT-12. The open watches of the team give the issue of the watch before the load of the watch ends.
  const titled = issue({ key: "WT-12", title: "Store the agent messages" });
  it.each([
    ["the header of its issue for a watch of the open watches", "w1", "Store the agent messages"],
    ["Watch for another watch", "w2", "Watch"],
  ])("shows %s, while the load of the watch does not end", async (_, listed, name) => {
    const client = fakeClient({
      inProgress: async () => [inProgressWatch({ id: listed })],
      issues: async () => [titled],
      getIssue: () => new Promise<never>(() => {}),
      getWatch: () => new Promise<never>(() => {}),
    });
    const v = view(client, "/wt/watches/w1");
    await waitFor(() => expect(client.inProgress.list).toHaveBeenCalled());
    const heading = await v.findByRole("heading", { level: 1, name });
    expect(heading).toHaveAttribute("id", "page-title");
  });

  it("keeps the text of the heading of an open watch when the load of the watch ends", async () => {
    const loaded = withRuns(started);
    let end = (_: typeof loaded) => {};
    const client = fakeClient({
      inProgress: async () => [inProgressWatch()],
      issues: async () => [titled],
      getIssue: async () => titled,
      getWatch: () => new Promise((resolve) => (end = resolve)),
    });
    const v = view(client, "/wt/watches/w1");
    const before = (await v.findByRole("heading", { level: 1, name: "Store the agent messages" })).textContent;
    await act(async () => end(loaded));
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(v.getByRole("heading", { level: 1 }).textContent).toBe(before);
  });

  it("shows the usage line on a watch with no issue", async () => {
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(started), issue: null, usage: usage({ costUsd: 0.5 }) }) }), "/wt/watches/w1");
    await waitFor(() => expect(usageLine(v)).not.toBeNull());
    expect(usageLine(v)!.closest("header")).not.toBeNull();
    expect(usageLine(v)).toHaveTextContent("≈ $0.50 at API prices");
  });

  it("shows no usage line when no run of the watch has usage", async () => {
    const v = view(fakeClient({ getWatch: async () => withRuns(started) }), "/wt/watches/w1");
    expect(await v.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    await act(async () => {});
    expect(usageLine(v)).toBeNull();
    expect(v.queryByText(/at API prices/)).not.toBeInTheDocument();
  });

  it("changes the usage lines of the header and of the run card with the next read of the watch", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal);
    let current: WatchWithRuns = withRuns(started);
    const v = view(fakeClient({ getWatch: async () => current }), "/wt/watches/w1");
    await openRuns(user, v);
    const runCard = () => v.getByRole("article", { name: /^WT-12 / });
    await waitFor(() => expect(runCard()).toBeInTheDocument());
    expect(usageLine(v)).toBeNull();
    expect(within(runCard()).queryByText(/^Tokens:/)).not.toBeInTheDocument();

    const used = usage({ inputTokens: 2_000_000, costUsd: 7.25 });
    current = { ...withRuns({ ...started, usage: used }), usage: used };
    await reload();
    expect(usageLine(v)).toHaveTextContent("Tokens of all runs: 2M input");
    expect(usageLine(v)).toHaveTextContent("≈ $7.25 at API prices");
    expect(within(runCard()).getByText(/^Tokens:/).closest("p")).toHaveTextContent("Tokens: 2M input, 45.6K output, 3.4M cache≈ $7.25 at API prices");
  });

  it("shows the PR of the watch as an icon link after the issue icon link, and the run cards show no PR", async ({ signal }) => {
    const user = setupUser(signal);
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const v = view(
      fakeClient({
        getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done", prUrl: pr })), prUrl: pr, prOpenedAt: started.createdAt }),
        getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }),
      }),
      "/wt/watches/w1",
    );
    const link = await v.findByRole("link", { name: "Pull request #9" });
    expect(link).toHaveTextContent(/^$/);
    expect(link.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(link).toHaveAttribute("href", pr);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    // The title line is not a .card-meta, so the icon is 16 px.
    expect(link.querySelector("svg")).toHaveAttribute("width", "16");
    // One line: the title, the issue icon link, the PR icon link.
    const heading = await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    const line = heading.parentElement!;
    expect(line.closest("header")).not.toBeNull();
    expect(within(line).getAllByRole("link").map((a) => a.getAttribute("aria-label"))).toEqual(["Issue WT-12", "Pull request #9"]);
    expect(line.firstElementChild).toBe(heading);
    await openRuns(user, v);
    const card = v.getByRole("article", { name: "WT-12 handoff" });
    expect(within(card).queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
  });

  it("copies the issue ID and the branch from the header", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(
      fakeClient({
        getWatch: async () =>
          withRuns(
            run({ id: "r1", kind: "dev", status: "done", branch: "buzdykgregory/wt-12-old" }),
            run({ id: "r2", kind: "handoff", status: "done", branch: "buzdykgregory/wt-12-store" }),
            run({ id: "r3", kind: "answer", status: "done", branch: null }),
          ),
        getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }),
      }),
      "/watches/w1",
    );
    const heading = await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    const header = heading.closest("header")!;
    await user.click(within(heading.parentElement!).getByRole("button", { name: "Copy issue ID" }));
    expect(writeText).toHaveBeenLastCalledWith("WT-12");
    // The branch of the latest run that has one.
    expect(await within(header).findByText("buzdykgregory/wt-12-store")).toBeInTheDocument();
    expectSmallIcons(header);
    await user.click(within(header).getByRole("button", { name: "Copy branch" }));
    expect(writeText).toHaveBeenLastCalledWith("buzdykgregory/wt-12-store");
  });

  it("copies the branch of a watch without an issue, and shows no branch line with no branch", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(run({ branch: "wt-chat" })), issue: null }) }), "/wt/watches/w1");
    const header = (await v.findByRole("heading", { level: 1, name: "Watch" })).closest("header")!;
    await user.click(await within(header).findByRole("button", { name: "Copy branch" }));
    expect(writeText).toHaveBeenLastCalledWith("wt-chat");
    cleanup();
    const w = view(fakeClient({ getWatch: async () => ({ ...withRuns(started), issue: null }) }), "/wt/watches/w1");
    const none = (await w.findByRole("heading", { level: 1, name: "Watch" })).closest("header")!;
    expect(await within(none).findByText(/^Started/)).toBeInTheDocument();
    expect(within(none).queryByRole("button", { name: "Copy branch" })).not.toBeInTheDocument();
  });

  it("shows the PR of a watch without an issue", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(started), issue: null, prUrl: pr }) }), "/wt/watches/w1");
    const link = await v.findByRole("link", { name: "Pull request #9" });
    expect(link).toHaveAttribute("target", "_blank");
    const heading = v.getByRole("heading", { level: 1, name: "Watch" });
    expect(link.parentElement).toBe(heading.parentElement);
    expect(v.queryByRole("link", { name: /^Issue / })).not.toBeInTheDocument();
  });

  it("shows no PR link when the watch has no PR", async () => {
    const v = view(fakeClient({ getWatch: async () => withRuns(started) }), "/wt/watches/w1");
    await v.findByRole("heading", { level: 1, name: "WT-12" });
    expect(v.queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
  });

  it("shows the title, an issue icon link and the Linear status of the issue", async () => {
    const client = fakeClient({
      getWatch: async () => withRuns(started),
      getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" }),
    });
    const v = view(client, "/wt/watches/w1");
    const heading = await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    expect(within(heading).queryByRole("link")).not.toBeInTheDocument();
    const link = v.getByRole("link", { name: "Issue WT-12" });
    expect(link).toHaveAttribute("href", "/wt/issues/WT-12");
    expect(link).not.toHaveAttribute("target");
    expect(link).toHaveTextContent(/^$/);
    expect(status(v)).toHaveTextContent(/^Linear status In Progress$/);
    expect(client.issues.get).toHaveBeenCalledWith("WT-12");
  });

  it("shows the blockers of the issue with the status of each: open, Done or Canceled", async () => {
    const blockers = [
      { key: "NS-4", title: null, status: "Done", closedAt: "2026-10-20T08:00:00.000Z" },
      { key: "OPS-2", title: null, status: "Canceled", closedAt: "2026-10-20T09:00:00.000Z" },
      { key: "WT-11", title: null, status: "In Progress", closedAt: null },
    ];
    const client = fakeClient({ getWatch: async () => withRuns(started), getIssue: async () => issue({ key: "WT-12", blockers }) });
    const v = view(client, "/wt/watches/w1");
    const list = await v.findByRole("list", { name: "Blocked by" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["NS-4 Done", "OPS-2 Canceled", "WT-11 open"]);
    expect(within(list).getByRole("link", { name: "OPS-2" })).toHaveAttribute("href", "/issues/OPS-2");
  });

  it("shows a closed blocker with no status name as closed, and one with a status name by that name", async () => {
    const blockers = [
      { key: "NS-5", title: null, status: "", closedAt: "2026-10-20T08:00:00.000Z" },
      { key: "NS-6", title: null, status: "Shipped", closedAt: "2026-10-20T09:00:00.000Z" },
    ];
    const client = fakeClient({ getWatch: async () => withRuns(started), getIssue: async () => issue({ key: "WT-12", blockers }) });
    const v = view(client, "/wt/watches/w1");
    const list = await v.findByRole("list", { name: "Blocked by" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["NS-5 closed", "NS-6 Shipped"]);
  });

  it("links a blocker with a digit in the team key to its issue page, with its status", async () => {
    const blockers = [{ key: "AB2-3", title: null, status: "In Progress", closedAt: null }];
    const client = fakeClient({ getWatch: async () => withRuns(started), getIssue: async () => issue({ key: "WT-12", blockers }) });
    const v = view(client, "/wt/watches/w1");
    const list = await v.findByRole("list", { name: "Blocked by" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["AB2-3 open"]);
    expect(within(list).getByRole("link", { name: "AB2-3" })).toHaveAttribute("href", "/issues/AB2-3");
  });

  it("shows no blockers line when the issue has no blocker", async () => {
    const client = fakeClient({ getWatch: async () => withRuns(started), getIssue: async () => issue({ key: "WT-12" }) });
    const v = view(client, "/wt/watches/w1");
    await v.findByRole("heading", { level: 1, name: "Show the done issues" });
    expect(v.queryByRole("list", { name: "Blocked by" })).not.toBeInTheDocument();
  });

  it("shows only the key when the issue is not synced", async () => {
    const client = fakeClient({ getWatch: async () => withRuns(started) });
    const v = view(client, "/wt/watches/w1");
    await waitFor(() => expect(client.issues.get).toHaveBeenCalledWith("WT-12"));
    // The 404 settles before the checks, so a failed mark would show.
    await act(async () => {
      await client.issues.get.mock.results[0]!.value.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const heading = await v.findByRole("heading", { level: 1, name: "WT-12" });
    expect(heading).toHaveTextContent(/^WT-12$/);
    expect(v.getByRole("link", { name: "Issue WT-12" })).toHaveAttribute("href", "/issues/WT-12");
    expect(status(v)).not.toBeInTheDocument();
    expect(v.queryByText("could not load")).not.toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["the key", [], "WT-12 could not load"],
    ["the title of the issue titles", [titled], "Store the agent messages could not load"],
  ])("marks %s when the issue does not load", async (_, listed, name) => {
    const client = fakeClient({
      getWatch: async () => withRuns(started),
      issues: async () => listed,
      getIssue: () => Promise.reject(new ApiRequestError(500, { error: "the store is down" })),
    });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByRole("heading", { level: 1, name })).toBeInTheDocument();
    expect(status(v)).not.toBeInTheDocument();
  });

  it("keeps the last issue when a later load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(started),
        getIssue: async () => {
          if (fail) throw new ApiRequestError(500, { error: "the store is down" });
          return issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" });
        },
      }),
      "/watches/w1",
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    fail = true;
    await reload();
    expect(v.getByRole("heading", { level: 1, name: "Store the agent messages" })).toBeInTheDocument();
    expect(status(v)).toHaveTextContent(/^Linear status In Progress$/);
  });

  it("shows only the key when a later load answers 404", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let synced = true;
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(started),
        getIssue: async () => {
          if (!synced) throw new ApiRequestError(404, { error: "issue not found" });
          return issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" });
        },
      }),
      "/watches/w1",
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    synced = false;
    await reload();
    expect(v.getByRole("heading", { level: 1 })).toHaveTextContent(/^WT-12$/);
    expect(status(v)).not.toBeInTheDocument();
  });

  it("shows Watch and the date the watch started for a watch without an issue", async () => {
    const client = fakeClient({ getWatch: async () => ({ ...withRuns(run({ issue: null })), issue: null }) });
    const v = view(client, "/wt/watches/w1");
    expect(await v.findByRole("heading", { level: 1, name: "Watch" })).toBeInTheDocument();
    const date = await v.findByText(formatRelative("2026-10-20T10:00:00.000Z"));
    expect(date).toHaveAttribute("dateTime", "2026-10-20T10:00:00.000Z");
    expect(
      v.getByText((_, el) => el?.tagName === "P" && /^Started /.test(el.textContent ?? "")),
    ).toHaveTextContent(`Started ${formatRelative("2026-10-20T10:00:00.000Z")}`);
    expect(client.issues.get).not.toHaveBeenCalled();
  });

  // The start line in the header, by its visible text.
  const startLine = (v: View) =>
    within(v.getByRole("heading", { level: 1 }).closest("header")!).queryByText(
      (_, el) => el?.tagName === "P" && /^Started /.test(el.textContent ?? ""),
    );

  it.each([
    ["user", "Started by the user"],
    ["agent", "Started by an agent"],
    ["watchtower", "Started by Watchtower"],
    ["overseer", "Started by the overseer"],
  ] as const)("says in the header of a watch with an issue who started it: %s", async (startedBy, text) => {
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(started), startedBy, startedVia: startedBy === "overseer" ? "overseer" : null }), getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }) }),
      "/wt/watches/w1",
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    await waitFor(() => expect(startLine(v)).toHaveTextContent(new RegExp(`^${text}$`)));
  });

  it("says in the header of a watch that the overseer started on behalf of the user: by the user, via the overseer", async () => {
    const v = view(
      fakeClient({
        getWatch: async () => ({ ...withRuns(started), startedBy: "user", startedVia: "overseer" }),
        getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }),
      }),
      "/wt/watches/w1",
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    await waitFor(() => expect(startLine(v)).toHaveTextContent(/^Started by the user, via the overseer$/));
  });

  it("says in the header of a watch without an issue who started it, with the time", async () => {
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(run({ issue: null })), issue: null, startedBy: "watchtower" }) }), "/wt/watches/w1");
    await v.findByRole("heading", { level: 1, name: "Watch" });
    await waitFor(() => expect(startLine(v)).toHaveTextContent(`Started by Watchtower ${formatRelative("2026-10-20T10:00:00.000Z")}`));
  });

  it("shows no start actor in the header of a watch with startedBy null", async () => {
    const v = view(
      fakeClient({ getWatch: async () => withRuns(started), getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }) }),
      "/wt/watches/w1",
    );
    await v.findByRole("heading", { level: 1, name: "Store the agent messages" });
    await v.findByText((_, el) => el?.tagName === "P" && /^Linear status /.test(el.textContent ?? ""));
    expect(startLine(v)).toBeNull();
    expect(v.queryByText(/Started by/)).not.toBeInTheDocument();
  });

  // The done line in the header, by its visible text. The badge splits the text into more than one element.
  const headerDone = (v: View) =>
    within(v.getByRole("heading", { level: 1 }).closest("header")!).queryByText(
      (_, el) => el?.tagName === "P" && /^Watch done /.test(el.textContent ?? ""),
    );

  it.for([
    ["with an issue", {}],
    ["with no issue", { issue: null }],
  ] as const)("shows in the header of a watch %s that it is done, with the date, on every tab", async ([_, base], { signal }) => {
    const user = setupUser(signal);
    const doneAt = "2026-10-21T12:00:00.000Z";
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(run({ status: "done" })), ...base, doneAt }) }), "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    await waitFor(() => expect(headerDone(v)).toHaveTextContent(`Watch done ${formatRelative(doneAt)}`));
    expect(within(headerDone(v) as HTMLElement).getByText(formatRelative(doneAt))).toHaveAttribute("dateTime", doneAt);
    expect(within(headerDone(v) as HTMLElement).getByText("done")).toHaveClass("badge-watch-done");
    for (const tab of v.getAllByRole("tab")) {
      await user.click(tab);
      expect(tab).toHaveAttribute("aria-selected", "true");
      expect(headerDone(v)).toBeVisible();
    }
  });

  it.each([
    ["with an issue", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }],
    ["with no issue", { issue: null, prUrl: "https://github.com/buzdyk/watchtower/pull/9" }],
  ] as const)("shows the done line of a watch %s directly under the title line", async (_, base) => {
    const doneAt = "2026-10-21T12:00:00.000Z";
    const v = view(
      fakeClient({
        getWatch: async () => ({ ...withRuns(run({ status: "done" })), ...base, doneAt }),
        getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" }),
      }),
      "/wt/watches/w1",
    );
    const heading = await v.findByRole("heading", { level: 1, name: "issue" in base ? "Watch" : "Store the agent messages" });
    await waitFor(() => expect(headerDone(v)).not.toBeNull());
    // The title line holds the heading and the PR icon link. The done line is the next element after it.
    const line = heading.parentElement!;
    expect(line.firstElementChild).toBe(heading);
    expect(within(line).getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
    expect(line.nextElementSibling).toBe(headerDone(v));
  });

  it.each([
    ["with an issue", {}],
    ["with no issue", { issue: null }],
  ] as const)("shows PR merged after the PR link of an open watch %s, and not on an open PR or a done watch", async (_, base) => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const merged = "2026-10-21T11:00:00.000Z";
    let current = {
      ...withRuns(run({ status: "done" })),
      ...base,
      prUrl: pr,
      prMergedAt: merged as string | null,
      mergeDoneAt: null as string | null,
      mergeVerdict: null,
      startedBy: null,
      fullHandoff: false,
      testPr: false,
      doneAt: null as string | null,
    };
    const client = fakeClient({
      getWatch: async () => current,
      getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages" }),
    });
    let v = view(client, "/wt/watches/w1");
    const heading = await v.findByRole("heading", { level: 1, name: "issue" in base ? "Watch" : "Store the agent messages" });
    const link = await v.findByRole("link", { name: "Pull request #9" });
    const badge = await v.findByText("PR merged");
    expect(link.nextElementSibling).toBe(badge);
    expect(badge).toHaveClass("badge-merged");
    expect(badge.parentElement).toBe(heading.parentElement);
    cleanup();

    // The merge closed the watch and the user reopened it: the badge shows.
    current = { ...current, mergeDoneAt: merged };
    v = view(client, "/wt/watches/w1");
    const reopened = await v.findByRole("link", { name: "Pull request #9" });
    expect(reopened.nextElementSibling).toBe(await v.findByText("PR merged"));
    expect(headerDone(v)).toBeNull();
    cleanup();

    // The user marked the watch done after the merge: the done line shows instead.
    current = { ...current, mergeDoneAt: null, doneAt: merged };
    v = view(client, "/wt/watches/w1");
    await waitFor(() => expect(headerDone(v)).not.toBeNull());
    expect(v.queryByText("PR merged")).not.toBeInTheDocument();
    cleanup();

    // The PR is open.
    current = { ...current, prMergedAt: null, doneAt: null };
    v = view(client, "/wt/watches/w1");
    await v.findByRole("link", { name: "Pull request #9" });
    expect(v.queryByText("PR merged")).not.toBeInTheDocument();
    cleanup();

    // The merge closed the watch: the done line shows instead.
    current = { ...current, prMergedAt: merged, mergeDoneAt: merged, doneAt: merged };
    v = view(client, "/wt/watches/w1");
    await waitFor(() => expect(headerDone(v)).not.toBeNull());
    expect(v.queryByText("PR merged")).not.toBeInTheDocument();
  });

  it("keeps PR merged on one line next to a long title", async () => {
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(run()), prUrl: "https://github.com/buzdyk/watchtower/pull/9", prMergedAt: "2026-10-21T11:00:00.000Z", doneAt: null }) }), "/wt/watches/w1");
    const badge = await v.findByText("PR merged");
    const line = badge.parentElement!;
    // jsdom does no layout. In a flex line with no wrap, a badge that can shrink breaks its text onto two lines.
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*)\{([^{}]*)\}/g)]
      .filter(([, selectors = ""]) => selectors.split(",").some((s) => s.trim() === `.${line.className} .badge`))
      .map(([, , body]) => body)
      .join(";");
    expect(rules).toMatch(/flex-shrink:\s*0/);
    expect(rules).toMatch(/white-space:\s*nowrap/);
  });

  it("shows no done line in the header of an open watch, and drops it after Resume", async ({ signal }) => {
    const user = setupUser(signal);
    const done = { ...withRuns(run({ status: "done" })), doneAt: "2026-10-21T12:00:00.000Z" as string | null };
    let current = done;
    const v = view(
      fakeClient({
        getWatch: async () => current,
        reopenWatch: async () => {
          current = { ...done, doneAt: null };
          return watch({ doneAt: null });
        },
      }),
      "/watches/w1",
    );
    await waitFor(() => expect(headerDone(v)).not.toBeNull());
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(headerDone(v)).toBeNull());
  });

  it("shows no run card in the header", async () => {
    const v = view(fakeClient({ getWatch: async () => withRuns(started) }), "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    expect(v.queryByRole("article", { name: /^WT-12 / })).not.toBeInTheDocument();
  });

  it("shows the runs newest first in the Runs tab", async ({ signal }) => {
    const user = setupUser(signal);
    const runs = [
      run({ id: "r1", kind: "scoping", status: "done" }),
      run({ id: "r2", kind: "dev", status: "failed", createdAt: "2026-10-20T10:05:00.000Z" }),
      run({ id: "r3", kind: "handoff", status: "running", createdAt: "2026-10-20T10:10:00.000Z" }),
    ];
    const v = view(fakeClient({ getWatch: async () => withRuns(...runs) }), "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    await openRuns(user, v);
    const list = await v.findByRole("list", { name: "Runs" });
    const names = within(list).getAllByRole("article").map((a) => a.getAttribute("aria-label"));
    expect(names).toEqual(["WT-12 handoff", "WT-12 dev", "WT-12 scoping"]);
  });

  it("tells in the Runs tab that the reply rounds could not load, so the runs do not look as runs with no round", async ({ signal }) => {
    const user = setupUser(signal);
    const runs = [run({ id: "r1", kind: "answer", status: "done" })];
    const replyRounds = async () => {
      throw new Error("HTTP 500");
    };
    const v = view(fakeClient({ getWatch: async () => withRuns(...runs), replyRounds }), "/wt/watches/w1");
    await v.findByRole("log", { name: "Messages" });
    await user.click(await v.findByRole("tab", { name: "Runs could not load" }));
    const panel = within(v.getByRole("tabpanel", { name: /^Runs/ }));
    expect(await panel.findByRole("alert")).toHaveTextContent("Could not load the replies: HTTP 500");
    expect(panel.getByRole("article", { name: "WT-12 answer" })).toBeInTheDocument();
  });
});

describe("the Actions tab", () => {
  const controls = [/^Set PR$/, /^Hand off/, /^Merge main/, /^Answer review/, /^Mark done/, /^Start dev run/];

  it("shows the controls of the watch only in the Actions panel", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "scoping", status: "done" })), issueStatus: "Todo" }) }),
      "/wt/watches/w1",
    );
    await v.findByRole("log", { name: "Messages" });
    for (const name of controls) expect(v.queryByRole("button", { name })).not.toBeInTheDocument();
    expect(v.queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument();

    await user.click(v.getByRole("tab", { name: "Actions" }));
    expect(v.getByRole("tab", { name: "Actions" })).toHaveAttribute("aria-selected", "true");
    for (const name of controls) expect(actions(v).getByRole("button", { name })).toBeInTheDocument();
    expect(actions(v).getByRole("form", { name: "Start dev run" })).toBeInTheDocument();
    expect(v.queryByRole("log", { name: "Messages" })).not.toBeInTheDocument();
  });

  it("gives the PR form the width of the panel", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(run({ issue: null })), issue: null }) }), "/wt/watches/w1");
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
    const controls = actions(v).getByRole("form", { name: "Set the PR" }).parentElement!;
    // jsdom does no layout. A grid that sets justify-items shrinks its forms to the default width of a text field.
    const rules = rulesOf(controls.className);
    expect(rules.join(";")).toMatch(/display:\s*grid/);
    for (const rule of rules) expect(rule).not.toMatch(/justify-items/);
  });

  it("wraps the tabs, so the Actions tab stays in a narrow page", async () => {
    const v = view(fakeClient({ getWatch: async () => withRuns(run()) }), "/wt/watches/w1");
    const list = await v.findByRole("tablist", { name: "Watch" });
    // jsdom does no layout. On one row, the tabs are wider than a phone and the last tab, Actions, is off the page.
    // Each flex-wrap of the tabs wraps, also in a media query: one nowrap puts the tabs on one row again.
    const wraps = rulesOf(list.className).flatMap((rule) => [...(rule ?? "").matchAll(/flex-wrap:\s*([^;]+)/g)].map(([, value = ""]) => value.trim()));
    expect(wraps.length).toBeGreaterThan(0);
    for (const value of wraps) expect(value).toBe("wrap");
  });
});

describe("watch asks", () => {
  const tab = (v: View, name: string | RegExp) => v.getByRole("tab", { name });
  const panel = (v: View) => within(v.getByRole("tabpanel", { name: /^Inbox/ }));

  function asks(list: () => Promise<ReturnType<typeof ask>[]>, more: Parameters<typeof fakeClient>[0] = {}) {
    const client = fakeClient({ getWatch: async () => withRuns(started), asks: list, ...more });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  it("counts the open asks of the watch, and the count goes up when the agent records one", async () => {
    let list = [ask({ id: "k1" }), ask({ id: "k2", status: "done", closedAt: "2026-10-20T11:00:00.000Z" })];
    const { client, v } = asks(async () => list);
    expect(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ })).toBeInTheDocument();
    expect(client.watches.asks).toHaveBeenCalledWith("w1");
    list = [...list, ask({ id: "k3", title: "Set LINEAR_TOKEN" })];
    await act(async () => changes.change("asks"));
    expect(await v.findByRole("tab", { name: /^Inbox\s*2\s*waiting$/ })).toBeInTheDocument();
  });

  it("shows no count when the watch has no open asks, and marks the tab when the asks could not load", async ({ signal }) => {
    let { v } = asks(() => Promise.reject(new Error("the API is down")));
    expect(await v.findByRole("tab", { name: /^Inbox\s*could not load$/ })).toBeInTheDocument();
    cleanup();
    const user = setupUser(signal);
    ({ v } = asks(async () => [ask({ status: "dismissed", closedAt: "2026-10-20T11:00:00.000Z" })]));
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    // The list shows the dismissed ask, so the load is done before the check of the name.
    expect(await panel(v).findByRole("article", { name: "Merge PR #12" })).toBeInTheDocument();
    expect(tab(v, /^Inbox/)).toHaveAccessibleName("Inbox");
  });

  it("lists the asks oldest first: an open one has Done and Dismiss, a closed one shows its status", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = asks(async () => [ask({ id: "k1" }), ask({ id: "k2", title: "Log in to Fly", status: "dismissed", closedAt: "2026-10-20T11:00:00.000Z" })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const [open, closed] = panel(v).getAllByRole("article");
    expect(open).toHaveAccessibleName("Merge PR #12");
    expect(open).toHaveTextContent("The checks pass. Only you can merge it.");
    expect(within(open!).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Chat", "Done"]);
    expect(within(closed!).getByText("dismissed")).toBeInTheDocument();
    expect(within(closed!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the action link and the kind of the run that asked, with no link to the same watch", async ({ signal }) => {
    const user = setupUser(signal);
    const url = "https://github.com/buzdyk/watchtower/pull/12";
    const { v } = asks(async () => [ask({ id: "k1", url, urlLabel: "PR #12", runKind: "handoff" }), ask({ id: "k2", title: "No kind", runKind: null })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = await panel(v).findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["PR #12", url]]);
    expect(within(card).getByText("Asked in the handoff run")).toBeInTheDocument();
    expect(within(card).queryByText(/^Asked by/)).not.toBeInTheDocument();
    const noKind = panel(v).getByRole("article", { name: "No kind" });
    expect(within(noKind).queryByRole("link")).not.toBeInTheDocument();
    expect(within(noKind).queryByText(/^Asked/)).not.toBeInTheDocument();
  });

  it.for(["done", "dismissed"] as const)("shows the body of a %s ask as Markdown", async (status, { signal }) => {
    const user = setupUser(signal);
    const { v } = asks(async () => [ask({ status, closedAt: "2026-10-20T11:00:00.000Z", body: "1. **Merge** the PR.\n2. Run `make up`." })]);
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = await panel(v).findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Merge the PR.", "Run make up."]);
    expect(card.querySelector("ol strong")).toHaveTextContent(/^Merge$/);
    expect(card.querySelector("ol code")).toHaveTextContent(/^make up$/);
  });

  it("marks an ask done: the card shows it, and the tab count and the nav count go down at once", async ({ signal }) => {
    const user = setupUser(signal);
    const open = ask({ id: "k1" });
    const done = { ...open, status: "done" as const, closedAt: "2026-10-20T11:00:00.000Z" };
    const { client, v } = asks(async () => [open], { allAsks: async () => [open], doneAsk: async () => done });
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Asks\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ }));
    const card = panel(v).getByRole("article", { name: "Merge PR #12" });
    await user.click(within(card).getByRole("button", { name: "Done" }));
    expect(client.asks.done).toHaveBeenCalledWith("k1");
    expect(await within(card).findByText("done")).toHaveClass("badge-done");
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    expect(within(card).getByRole("heading", { name: "Merge PR #12" })).toHaveFocus();
    expect(tab(v, /^Inbox/)).toHaveAccessibleName("Inbox");
    expect(within(side).getByRole("link", { name: "Asks" })).toBeInTheDocument();
  });

  it("does not block Mark done with an open ask", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = asks(async () => [ask()], { getWatch: async () => withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })) });
    expect(await v.findByRole("tab", { name: /^Inbox\s*1\s*waiting$/ })).toBeInTheDocument();
    await openActions(user, v);
    await waitFor(() => expect(actions(v).getByRole("button", { name: /^Mark done/ })).toBeEnabled());
  });
});

describe("no link of an issue", () => {
  it("shows no link form in a chat, in a watch without an issue, in a watch with an issue or in a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const noIssue = (over: Partial<ReturnType<typeof watch>> = {}, kind: Run["kind"] = "chat") => ({
      ...watch({ issue: null, ...over }),
      messageWaits: false,
      answerWaits: false,
      latestRunUnstarted: false, draftWaitRunId: null,
      issueStatus: null,
      suggestions: [], searches: [], usage: null,
      runs: [run({ issue: null, kind, status: "done" })],
    });
    for (const loaded of [noIssue(), noIssue({}, "scoping"), withRuns(started), noIssue({ doneAt: "2026-10-20T11:00:00.000Z" })]) {
      const v = view(fakeClient({ getWatch: async () => loaded }), "/wt/watches/w1");
      await openActions(user, v);
      // The watch has loaded.
      await v.findByRole("log", { name: "Messages", hidden: true });
      expect(actions(v).queryByRole("form", { name: "Link an issue" })).not.toBeInTheDocument();
      expect(actions(v).queryByLabelText("Issue key")).not.toBeInTheDocument();
      cleanup();
    }
  });
});

describe("a load of the watch that ends after a write of the page", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const doneAt = "2026-10-21T12:00:00.000Z";
  const onIssue = () => ({
    ...watch({ issue: "WT-7" }),
    messageWaits: false,
    answerWaits: false,
    latestRunUnstarted: false, draftWaitRunId: null,
    issueStatus: null,
    suggestions: [], searches: [], usage: null,
    runs: [run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })],
  });
  // The second load is the load after a sent message. It is held open until the test ends it with the watch from
  // before the next write. The loads after it do not end.
  const page = (more: Parameters<typeof fakeClient>[0] = {}, first = onIssue, second = onIssue) => {
    const held = { resolve: () => {} };
    let calls = 0;
    const client = fakeClient({
      getWatch: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(first());
        if (calls === 2) return new Promise((done) => (held.resolve = () => done(second())));
        return new Promise(() => {});
      },
      addMessage: async () => message({ id: "m9", author: "user", runId: null, text: "Go on." }),
      getIssue: async () => issue({ key: "WT-7", title: "Retry the sync" }),
      extractions: async () => [],
      ...more,
    });
    const v = view(client, "/wt/watches/w1");
    return { client, held, v };
  };
  // A sent message starts the second load.
  const send = async (user: User, v: View) => {
    await v.findByRole("heading", { level: 1, name: "Retry the sync" });
    await user.type(await v.findByRole("textbox", { name: "Message" }), "Go on.");
    await user.click(v.getByRole("button", { name: "Send" }));
    await openActions(user, v);
  };
  const header = (v: View) => v.getByRole("heading", { level: 1 }).closest("header")!;

  it("keeps the new PR in the header when the load after a sent message ends with no PR", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, held, v } = page({ setWatchPr: async (_id, input) => watch({ issue: "WT-7", prUrl: input.prUrl }) });
    await send(user, v);
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
    await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
    await user.type(within(actions(v).getByRole("form", { name: "Set the PR" })).getByLabelText("Pull request URL"), pr);
    await user.click(within(actions(v).getByRole("form", { name: "Set the PR" })).getByRole("button", { name: "Save" }));
    expect(await within(header(v)).findByRole("link", { name: "Pull request #9" })).toBeInTheDocument();

    await act(async () => held.resolve());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(within(header(v)).getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
  });

  it("keeps the done line in the header when the load after a sent message ends with the watch open", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, held, v } = page({ doneWatch: async () => watch({ issue: "WT-7", doneAt }) });
    await send(user, v);
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
    const markDone = actions(v).getByRole("button", { name: /^Mark done/ });
    await waitFor(() => expect(markDone).toBeEnabled());
    await user.click(markDone);
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    expect(await within(header(v)).findByText(`${formatRelative(doneAt)}`)).toBeInTheDocument();

    await act(async () => held.resolve());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(within(header(v)).getByText(formatRelative(doneAt))).toHaveAttribute("dateTime", doneAt);
    expect(actions(v).queryByRole("button", { name: /^Mark done/ })).not.toBeInTheDocument();
  });

  it("keeps the merge run when the load after a sent message ends without it", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, held, v } = page({ createRun: async () => run({ id: "r2", issue: "WT-7", kind: "merge", status: "queued" }) });
    await send(user, v);
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
    const mergeMain = (v: View) => actions(v).getByRole("button", { name: /^Merge main/ });
    await waitFor(() => expect(mergeMain(v)).toBeEnabled());
    await user.click(mergeMain(v));
    await waitFor(() => expect(mergeMain(v)).toBeDisabled());

    await act(async () => held.resolve());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(mergeMain(v)).toBeDisabled();
  });

  // The saved entries of an earlier mount show at once (useLive). The first load of the mount is the list that
  // announces nothing, not the saved list.
  it("announces no message for the difference between the saved entries and the first load of a later mount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let messages = [message()];
    const client = () => fakeClient({ getWatch: async () => withRuns(started), messages: async () => [...messages] });
    const first = renderApp(client(), "/wt/watches/w1");
    await within(first.container).findByRole("log", { name: "Messages" });
    first.unmount();

    messages = [message({ id: "m2", text: "Sent while the page was closed.", createdAt: "2026-10-20T10:05:00.000Z" }), ...messages];
    const v = view(client(), "/wt/watches/w1");
    await waitFor(() => expect(v.getByRole("log", { name: "Messages" })).toHaveTextContent("Sent while the page was closed."));
    const status = v.getByRole("status", { name: "New messages" });
    expect(status).toBeEmptyDOMElement();

    messages = [message({ id: "m3", text: "Sent now.", createdAt: "2026-10-20T10:06:00.000Z" }), ...messages];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent(/^Agent: Sent now\.$/));
  });

  // The saved watch of the first mount has the number of its third load. The number of a load on the second mount is
  // higher, so the load after a sent message is not dropped as older than the saved watch.
  it("takes the load after a sent message on a second mount, while the load of the page does not end", async ({ signal }) => {
    const user = setupUser(signal);
    const more = { getIssue: async () => issue({ key: "WT-7", title: "Retry the sync" }), extractions: async () => [] };
    const first = fakeClient({ getWatch: async () => onIssue(), ...more });
    const { unmount } = renderApp(first, "/wt/watches/w1");
    for (const loads of [1, 2, 3]) {
      await waitFor(() => expect(first.watches.get).toHaveBeenCalledTimes(loads));
      await act(async () => changes.ready());
    }
    unmount();

    let calls = 0;
    const client = fakeClient({
      getWatch: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve({ ...onIssue(), messageWaits: true })),
      addMessage: async () => message({ id: "m9", author: "user", runId: null, text: "Go on." }),
      ...more,
    });
    const v = view(client, "/wt/watches/w1");
    await send(user, v);
    const markDone = actions(v).getByRole("button", { name: /^Mark done/ });
    await waitFor(() => expect(markDone).toHaveAccessibleDescription("Mark done waits for the reply to the message."));
    expect(client.watches.get).toHaveBeenCalledTimes(2);
  });

  // The load after Run again does not end, so the page has no newer load when the load after a sent message ends.
  it("keeps the new run when the load after a sent message ends without it", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ status: "failed" });
    const waits = () => ({ ...onIssue(), messageWaits: true, latestRunUnstarted: true, draftWaitRunId: null, runs: [failed] });
    const { client, held, v } = page(
      { createRun: async () => run({ id: "r2", issue: "WT-7", createdAt: "2026-10-20T10:10:00.000Z" }) },
      waits,
      waits,
    );
    await send(user, v);
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledTimes(2));
    await user.click(await actions(v).findByRole("button", { name: "Run again" }));
    await waitFor(() => expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument());
    expect(client.watches.get).toHaveBeenCalledTimes(3);

    await act(async () => held.resolve());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(actions(v).queryByRole("button", { name: "Run again" })).not.toBeInTheDocument();
    await openRuns(user, v);
    expect(v.getByRole("article", { name: "WT-7 scoping" })).toBeVisible();
  });
});

describe("the disk hold on the watch page", () => {
  const GIB = 1024 ** 3;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const disks = [
    { path: "/var/lib/docker", free: GIB, size: 100 * GIB, error: null },
    { path: "/", free: 2 * GIB, size: 100 * GIB, error: null },
  ];
  const held = (over: { held?: boolean; reportedAt?: string } = {}) => ({
    report: { minFree: 5 * GIB, disks, held: true, reportedAt: ago(60_000), ...over },
  });
  const hold = (v: View) => v.queryByText(/Disk space is low/);
  const render = (more: Parameters<typeof fakeClient>[0]) =>
    view(fakeClient({ getWatch: async () => withRuns(started), ofRun: async () => [], ...more }), "/wt/watches/w1");
  const page = async (more: Parameters<typeof fakeClient>[0]) => {
    const v = render(more);
    await v.findByRole("log", { name: "Messages" });
    return v;
  };

  it("names the low disks and the limit, says that the runs wait, and links to the Ops page of the team", async () => {
    const v = await page({ disk: async () => held() });
    const line = (await v.findByText(/Disk space is low/)).closest("p")!;
    expect(line).toHaveTextContent(
      "Disk space is low: /var/lib/docker and / have less than 5.0 GiB free. No run starts or resumes, so a sent message or an answer waits until there is space again. See Ops.",
    );
    expect(line.closest("[role=status]")).not.toBeNull();
    expect(within(line).getByRole("link", { name: "Ops" })).toHaveAttribute("href", "/wt/ops?tab=runners");
  });

  it("shows no line when the runner does not hold the runs", async () => {
    const disk = vi.fn(async () => held({ held: false }));
    const v = await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold(v)).toBeNull();
  });

  it("shows no line for an old report", async () => {
    const disk = vi.fn(async () => held({ reportedAt: ago(10 * 60_000) }));
    const v = await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold(v)).toBeNull();
  });

  it("shows no line when the load fails", async () => {
    const disk = vi.fn(async (): Promise<never> => {
      throw new Error("down");
    });
    const v = await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold(v)).toBeNull();
  });

  it("keeps the line when a load fails after a held report", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const v = await page({
      disk: async () => {
        if (fail) throw new Error("down");
        return held();
      },
    });
    expect(await v.findByText(/Disk space is low/)).toBeInTheDocument();
    fail = true;
    await reload();
    expect(hold(v)).toBeInTheDocument();
  });

  it("loads no disk report and shows no line before the watch loads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    const v = render({ disk, getWatch: () => new Promise<never>(() => {}) });
    await reload();
    expect(disk).not.toHaveBeenCalled();
    expect(hold(v)).toBeNull();
  });

  it("loads no disk report and shows no line when the watch does not load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    const v = render({ disk, getWatch: () => Promise.reject(new Error("watch not found")) });
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: watch not found");
    await reload();
    expect(disk).not.toHaveBeenCalled();
    expect(hold(v)).toBeNull();
  });

  it("loads no disk report and shows no line on a done watch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    const v = await page({
      disk,
      getWatch: async () => ({ ...withRuns(run({ status: "done" })), doneAt: "2026-10-20T12:00:00.000Z" }),
    });
    await v.findByText((_, el) => el?.tagName === "P" && /^Watch done /.test(el.textContent ?? ""));
    await reload();
    expect(disk).not.toHaveBeenCalled();
    expect(hold(v)).toBeNull();
  });

  it("shows the line in a status that is in the page before the hold starts", async () => {
    // The hold loads the disks in an effect, which can run after the page shows the log. So the test waits for the
    // load before it answers. It answers each load: a load that starts after the first one also waits.
    const loads: ((value: ReturnType<typeof held>) => void)[] = [];
    const v = await page({ disk: () => new Promise((r) => loads.push(r)) });
    await waitFor(() => expect(loads.length).toBeGreaterThan(0));
    const before = v.queryAllByRole("status");
    await act(async () => loads.forEach((r) => r(held())));
    const line = (await v.findByText(/Disk space is low/)).closest("p")!;
    expect(before).toContain(line.closest("[role=status]"));
  });

  it("removes the line when a load clears the hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = held();
    const v = await page({ disk: async () => state });
    expect(await v.findByText(/Disk space is low/)).toBeInTheDocument();
    state = held({ held: false });
    await reload();
    expect(hold(v)).toBeNull();
  });
});

describe("the merge verdict on the watch page", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const at = "2026-10-31T10:00:00.000Z";
  const reasons = ["the PR touches hold paths: Makefile", "checks failed: test (failure)"];
  const verdictOf = (decision: "merge" | "wait" | "hold", why: string[]) => ({ decision, reasons: why, headSha: "c".repeat(40), at });

  it("shows a hold with each of its reasons, on each tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done" })), prUrl: pr, mergeVerdict: verdictOf("hold", reasons) }) }),
      "/wt/watches/w1",
    );
    const section = await v.findByRole("region", { name: "Merge verdict" });
    expect(within(section).getByText("hold")).toBeInTheDocument();
    expect(section).toHaveTextContent(`Merge verdict hold at ccccccc, set ${formatRelative(at)}`);
    expectSmallIcons(section);
    // The decision is a live region: the verdict changes over the change stream. The time is outside it, so the
    // region does not change on each tick of the clock.
    expect(within(section).getAllByRole("status")[0]).toHaveTextContent(/^Merge verdict hold at ccccccc$/);
    expect(within(section).getByText(formatRelative(at))).toHaveAttribute("dateTime", at);
    expect(section).toHaveTextContent("The runner does not merge the PR. A person merges it, or a change to the PR removes the reasons.");
    expect(within(section).getAllByRole("listitem").map((li) => li.textContent)).toEqual(reasons);
    await openRuns(user, v);
    expect(v.getByRole("region", { name: "Merge verdict" })).toBeVisible();
  });

  it("shows a wait with its reason and a merge with no reasons", async () => {
    let current = { ...withRuns(run({ kind: "handoff", status: "done" })), prUrl: pr, mergeVerdict: verdictOf("wait", ["checks pending: test"]) };
    const client = fakeClient({ getWatch: async () => current });
    const v = view(client, "/wt/watches/w1");
    const section = await v.findByRole("region", { name: "Merge verdict" });
    expect(within(section).getByText("wait")).toBeInTheDocument();
    expect(within(section).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["checks pending: test"]);
    current = { ...current, mergeVerdict: verdictOf("merge", []) };
    await act(async () => changes.ready());
    await waitFor(() => expect(within(v.getByRole("region", { name: "Merge verdict" })).getAllByRole("status")[0]).toHaveTextContent("Merge verdict merge at ccccccc"));
    expect(within(v.getByRole("region", { name: "Merge verdict" })).queryByRole("list")).not.toBeInTheDocument();
  });

  it("shows each SHA of a reason short, with a link to the commit, and the range with a link to the compare view", async () => {
    const covers = "b2d3e0a4".padEnd(40, "1");
    const head = "071ebcd7".padEnd(40, "2");
    const why = [`pushed after review: ${covers} → ${head}`, `the merge failed: the head is not ${head}`];
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done" })), prUrl: pr, mergeVerdict: verdictOf("hold", why) }) }),
      "/wt/watches/w1",
    );
    const section = await v.findByRole("region", { name: "Merge verdict" });
    const [pushed, failed] = within(section).getAllByRole("listitem");
    expect(pushed).toHaveTextContent(/^pushed after review: b2d3e0a → 071ebcd$/);
    const repo = "https://github.com/buzdyk/watchtower";
    expect(within(pushed!).getByRole("link", { name: "Commit b2d3e0a" })).toHaveAttribute("href", `${repo}/commit/${covers}`);
    expect(within(pushed!).getByRole("link", { name: "Commit 071ebcd" })).toHaveAttribute("href", `${repo}/commit/${head}`);
    // Two dots: the compare view gives the change from the reviewed head to the PR head, also after a force push.
    expect(within(pushed!).getByRole("link", { name: "Compare b2d3e0a with 071ebcd" })).toHaveAttribute("href", `${repo}/compare/${covers}..${head}`);
    expect(within(pushed!).getByText("b2d3e0a")).toHaveAttribute("title", covers);
    expect(failed).toHaveTextContent(/^the merge failed: the head is not 071ebcd$/);
    expect(within(failed!).getByRole("link", { name: "Commit 071ebcd" })).toHaveAttribute("href", `${repo}/commit/${head}`);
  });

  it("shows each SHA of a reason short, with no links, for a PR that is not on GitHub", async () => {
    const covers = "b2d3e0a4".padEnd(40, "1");
    const head = "071ebcd7".padEnd(40, "2");
    const why = [`pushed after review: ${covers} → ${head}`];
    const v = view(
      fakeClient({
        getWatch: async () => ({
          ...withRuns(run({ kind: "handoff", status: "done" })),
          prUrl: "https://gitlab.example.com/acme/product/-/merge_requests/9",
          mergeVerdict: verdictOf("hold", why),
        }),
      }),
      "/watches/w1",
    );
    const section = await v.findByRole("region", { name: "Merge verdict" });
    const [pushed] = within(section).getAllByRole("listitem");
    expect(pushed).toHaveTextContent(/^pushed after review: b2d3e0a → 071ebcd$/);
    expect(within(pushed!).queryAllByRole("link")).toEqual([]);
    expect(within(pushed!).getByText("071ebcd")).toHaveAttribute("title", head);
  });

  // The copy button is outside the live region, so a copy does not change the text of the verdict.
  it("copies the full head SHA of the verdict", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done" })), prUrl: pr, mergeVerdict: verdictOf("hold", reasons) }) }),
      "/wt/watches/w1",
    );
    const section = await v.findByRole("region", { name: "Merge verdict" });
    expect(within(section).getByText("ccccccc")).toHaveAttribute("title", "c".repeat(40));
    await user.click(within(section).getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith("c".repeat(40));
    const [verdict, copied] = within(section).getAllByRole("status");
    expect(copied).toHaveTextContent("Copied");
    expect(verdict).toHaveTextContent(/^Merge verdict hold at ccccccc$/);
    expect(verdict).not.toHaveTextContent("Copied");
  });

  it("says that the check waits for the end of an active run", async () => {
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "running" })), prUrl: pr, mergeVerdict: verdictOf("merge", []) }) }),
      "/wt/watches/w1",
    );
    const section = await v.findByRole("region", { name: "Merge verdict" });
    expect(section).toHaveTextContent("A run is active. The runner checks the PR again when the run ends.");
    expect(section).not.toHaveTextContent("The runner merges the PR.");
  });

  it("shows no verdict for a watch with no verdict, a merged PR or a done watch", async () => {
    for (const over of [{ mergeVerdict: null }, { prMergedAt: at }, { doneAt: at }]) {
      const v = view(
        fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done" })), prUrl: pr, mergeVerdict: verdictOf("hold", reasons), ...over }) }),
        "/wt/watches/w1",
      );
      await v.findByRole("heading", { level: 1 });
      expect(v.queryByRole("region", { name: "Merge verdict" })).not.toBeInTheDocument();
      cleanup();
    }
  });
});

// ADR 0024: the release checks of a watch, and of the watch of a check run.
describe("watch checks", () => {
  const panel = (v: View) => within(v.getByRole("tabpanel", { name: /^Checks/ }));

  function checks(list: () => Promise<ReturnType<typeof check>[]>) {
    const client = fakeClient({ getWatch: async () => withRuns(started), checks: list });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  // Each team has its release checks and check runs (ADR 0033): a watch of a project shows them as a watch of WT does.
  it("loads and shows the checks and the check runs on a watch of a project team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getWatch: async () => ({ ...withRuns(run({ ...started, issue: "NS-1" })), team: "NS", issue: "NS-1" }),
      checks: async () => [check({ id: "c1", watchId: "w9", status: "running", releaseId: "rel1", checkRunId: "r1" })],
    });
    const v = view(client, "/ns/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    expect(client.watches.checks).toHaveBeenCalledWith("w1");
    const card = panel(v).getByRole("article", { name: "The Asks page lists the asks" });
    expect(within(card).getByText("running")).toBeInTheDocument();
    expectWatchIcon(card, "Open the watch of the check", "/watches/w9");
  });

  // A release of a project is a record of main in its repo, not a release of Watch Tower or a deploy (ADR 0033).
  it.for([
    ["waiting", "/wt/watches/w1", "WT", "Waits for a release of Watch Tower that brings the PR of the watch, or that starts after its merge."],
    ["waiting", "/ns/watches/w1", "NS", "Waits for a release of NS that brings the PR of the watch, or that starts after its merge."],
    ["passed", "/wt/watches/w1", "WT", "The check passed on the live stack."],
    ["passed", "/ns/watches/w1", "NS", "The check passed on the SHA of main of the release of NS."],
  ] as const)("names the release of the team in the text of a %s check on %s", async ([status, path, team, text], { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getWatch: async () => ({ ...withRuns(run({ ...started, issue: `${team}-1` })), team, issue: `${team}-1` }),
      checks: async () => [check({ id: "c1", status })],
    });
    const v = view(client, path);
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    expect(panel(v).getByRole("article", { name: "The Asks page lists the asks" })).toHaveTextContent(text);
  });

  it("has no Checks tab when the watch has no release checks", async () => {
    const { client, v } = checks(async () => []);
    await v.findByRole("log", { name: "Messages" });
    await waitFor(() => expect(client.watches.checks).toHaveBeenCalledWith("w1"));
    expect(v.queryByRole("tab", { name: /^Checks/ })).not.toBeInTheDocument();
  });

  it("shows the checks of the watch with their status, and the result when the check run gave one", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = checks(async () => [
      check({ id: "c1" }),
      check({ id: "c2", title: "The release list shows the sha", status: "failed", resultBody: "GET /releases gave **500**.", doneAt: "2026-10-21T10:00:00.000Z" }),
    ]);
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    const [waiting, failed] = panel(v).getAllByRole("article");
    expect(waiting).toHaveAccessibleName("The Asks page lists the asks");
    expect(within(waiting!).getByText("waiting")).toBeInTheDocument();
    expect(waiting).toHaveTextContent("Waits for a release of Watch Tower that brings the PR of the watch, or that starts after its merge.");
    expect(waiting).toHaveTextContent("GET /asks gives 200 with a list.");
    expect(within(waiting!).queryByRole("region", { name: "Result" })).not.toBeInTheDocument();
    expect(within(failed!).getByText("failed")).toBeInTheDocument();
    expect(within(failed!).getByRole("region", { name: "Result" })).toHaveTextContent("GET /releases gave 500.");
    // The checks of this watch need no link.
    expect(within(waiting!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("links each check on the watch of a check run to the watch that recorded it, and updates on a change", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [check({ watchId: "w9", status: "running", releaseId: "rel1", checkRunId: "r1" })];
    const { v } = checks(async () => list);
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    const card = await panel(v).findByRole("article", { name: "The Asks page lists the asks" });
    expectWatchIcon(card, "Open the watch of the check", "/watches/w9");
    list = [{ ...list[0]!, status: "passed", resultBody: "It gave 200.", doneAt: "2026-10-21T10:00:00.000Z" }];
    await act(async () => changes.change("checks"));
    expect(await panel(v).findByText("passed")).toBeInTheDocument();
    expect(panel(v).getByText("The check passed on the live stack.")).toBeInTheDocument();
  });

  it("shows why a check was dropped, and the reason of an older dropped check with none (WT-656)", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = checks(async () => [
      check({ id: "c1", status: "dropped", resultBody: "The PR of the watch closed without a merge, so no release brings it.", doneAt: "2026-10-21T10:00:00.000Z" }),
      check({ id: "c2", title: "Older", status: "dropped", doneAt: "2026-10-21T10:00:00.000Z" }),
    ]);
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    const [closed, older] = panel(v).getAllByRole("article");
    expect(closed).toHaveTextContent("No release runs the check.");
    expect(within(closed!).getByRole("region", { name: "Reason" })).toHaveTextContent(
      "Why the check was droppedThe PR of the watch closed without a merge, so no release brings it.",
    );
    expect(within(closed!).queryByRole("region", { name: "Result" })).not.toBeInTheDocument();
    expect(within(older!).getByRole("region", { name: "Reason" })).toHaveTextContent("The watch closed with no PR, so no release brings it.");
  });
});

describe("the headings of a check", () => {
  it("puts the headings of a result and of a reason below the heading of their section, with no gap", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(started),
      checks: async () => [
        check({ id: "c1", status: "passed", resultBody: "# Seen\n\nIt gave 200.", doneAt: "2026-10-21T10:00:00.000Z" }),
        check({ id: "c2", title: "Older", status: "dropped", resultBody: "# Why\n\nThe PR closed.", doneAt: "2026-10-21T10:00:00.000Z" }),
      ],
    });
    const v = view(client, "/wt/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Checks" }));
    const [passed, dropped] = within(v.getByRole("tabpanel", { name: /^Checks/ })).getAllByRole("article");
    const result = within(passed!).getByRole("region", { name: "Result" });
    expect(within(result).getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "What the check run saw"],
      ["H4", "Seen"],
    ]);
    const reason = within(dropped!).getByRole("region", { name: "Reason" });
    expect(within(reason).getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "Why the check was dropped"],
      ["H4", "Why"],
    ]);
    expect(headingFaults(document.body)).toEqual([]);
  });
});

// The Linear documents that the runs of a watch saved show under the header on each tab.
describe("watch documents", () => {
  const block = (v: View) => within(v.getByRole("region", { name: "Documents" }));

  function documents(list: () => Promise<ReturnType<typeof runDocument>[]>) {
    const client = fakeClient({ getWatch: async () => withRuns(started), documents: list });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }

  it("lists each document with its title as a link, its action and the time of its last save, newest first", async () => {
    const { v } = documents(async () => [
      runDocument({ documentId: "d2", title: "Spec", url: "https://linear.app/wt/document/spec-d2", action: "updated", updatedAt: "2026-10-20T11:00:00.000Z" }),
      runDocument({ documentId: "d1", title: "Plan", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    await v.findByRole("region", { name: "Documents" });
    const [spec, plan] = block(v).getAllByRole("listitem");
    expect(within(spec!).getByRole("link", { name: "Spec" })).toHaveAttribute("href", "https://linear.app/wt/document/spec-d2");
    expect(spec).toHaveTextContent(`Specupdated${formatRelative("2026-10-20T11:00:00.000Z")}`);
    expect(within(spec!).getByText(formatRelative("2026-10-20T11:00:00.000Z"))).toHaveAttribute("dateTime", "2026-10-20T11:00:00.000Z");
    expect(within(plan!).getByRole("link", { name: "Plan" })).toHaveAttribute("href", "https://linear.app/wt/document/plan-d1");
    expect(plan).toHaveTextContent(`Plancreated${formatRelative("2026-10-20T10:05:00.000Z")}`);
    expect(within(plan!).getByText(formatRelative("2026-10-20T10:05:00.000Z"))).toHaveAttribute("dateTime", "2026-10-20T10:05:00.000Z");
  });

  it("shows the block on each tab", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = documents(async () => [runDocument()]);
    await v.findByRole("region", { name: "Documents" });
    await user.click(v.getByRole("tab", { name: "Actions" }));
    expect(v.getByRole("region", { name: "Documents" })).toBeVisible();
  });

  it("shows a document that two runs saved on one line, with the last save, created when a run created it", async () => {
    const { v } = documents(async () => [
      runDocument({ runId: "r2", title: "Plan b", url: "https://linear.app/wt/document/plan-b", action: "updated", updatedAt: "2026-10-20T12:00:00.000Z" }),
      runDocument({ runId: "r1", title: "Plan", action: "created", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    await v.findByRole("region", { name: "Documents" });
    const items = block(v).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(within(items[0]!).getByRole("link", { name: "Plan b" })).toHaveAttribute("href", "https://linear.app/wt/document/plan-b");
    expect(items[0]).toHaveTextContent(`Plan bcreated${formatRelative("2026-10-20T12:00:00.000Z")}`);
    expect(within(items[0]!).getByText(formatRelative("2026-10-20T12:00:00.000Z"))).toHaveAttribute("dateTime", "2026-10-20T12:00:00.000Z");
  });

  it("has no Documents block when the watch has no run documents", async () => {
    const { client, v } = documents(async () => []);
    await v.findByRole("log", { name: "Messages" });
    await waitFor(() => expect(client.watches.documents).toHaveBeenCalledWith("w1"));
    expect(v.queryByRole("region", { name: "Documents" })).not.toBeInTheDocument();
  });

  it("shows a document that a run saves while the page is open after the next change of run_documents", async () => {
    let list: ReturnType<typeof runDocument>[] = [];
    const { client, v } = documents(async () => list);
    await waitFor(() => expect(client.watches.documents).toHaveBeenCalledTimes(1));
    expect(v.queryByRole("region", { name: "Documents" })).not.toBeInTheDocument();
    list = [runDocument({ title: "Plan" })];
    await act(async () => changes.change("run_documents"));
    const region = await v.findByRole("region", { name: "Documents" });
    expect(within(region).getByRole("link", { name: "Plan" })).toBeInTheDocument();
  });

  it("shows the error when the documents do not load", async () => {
    const { v } = documents(() => Promise.reject(new Error("HTTP 500")));
    expect(await v.findByText("Could not load the documents: HTTP 500")).toBeInTheDocument();
  });

  it("shows only the error of the watch when the watch does not load", async () => {
    const notFound = () => Promise.reject(new ApiRequestError(404, { error: "watch not found" }));
    const client = fakeClient({ getWatch: notFound, documents: notFound });
    const v = view(client, "/wt/watches/w1");
    await waitFor(() => expect(client.watches.documents).toHaveBeenCalledWith("w1"));
    await v.findAllByRole("alert");
    await act(async () => {});
    const alerts = v.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("Could not load: watch not found");
  });

  it("keeps the list and shows no error when a later load fails", async () => {
    let fail = false;
    const { client, v } = documents(() => (fail ? Promise.reject(new Error("HTTP 500")) : Promise.resolve([runDocument()])));
    await v.findByRole("region", { name: "Documents" });
    fail = true;
    await act(async () => changes.change("run_documents"));
    await waitFor(() => expect(client.watches.documents).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(v.queryByText(/Could not load the documents/)).not.toBeInTheDocument();
    expect(block(v).getByRole("link", { name: "Plan" })).toBeInTheDocument();
  });

  it("shows updated for a document that each run only updated", async () => {
    const { v } = documents(async () => [
      runDocument({ runId: "r2", action: "updated", updatedAt: "2026-10-20T12:00:00.000Z" }),
      runDocument({ runId: "r1", action: "updated", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    await v.findByRole("region", { name: "Documents" });
    const items = block(v).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent(`Planupdated${formatRelative("2026-10-20T12:00:00.000Z")}`);
    expect(within(items[0]!).getByText(formatRelative("2026-10-20T12:00:00.000Z"))).toHaveAttribute("dateTime", "2026-10-20T12:00:00.000Z");
  });
});

// The searches of the web of a watch. They come in the read of the watch, with no load of their own.
describe("watch searches", () => {
  const panel = (v: View) => within(v.getByRole("tabpanel", { name: "Searches" }));
  const page = (searches: ReturnType<typeof search>[]) =>
    view(fakeClient({ getWatch: async () => ({ ...withRuns(started), searches }) }), "/wt/watches/w1");

  it("has no Searches tab when the watch has no searches", async () => {
    const v = page([]);
    await v.findByRole("log", { name: "Messages" });
    await v.findByRole("tab", { name: "Actions" });
    expect(v.queryByRole("tab", { name: "Searches" })).not.toBeInTheDocument();
  });

  it("shows one card for each search: the question, the summary, the sources as links, and the queries and fetched URLs folded", async ({ signal }) => {
    const user = setupUser(signal);
    const v = page([
      search(),
      search({
        id: "se2",
        question: "When is the next Postgres release?",
        status: "failed",
        summary: null,
        sources: [],
        queries: ["postgres next release"],
        fetched: [],
        error: "The search tool timed out.",
      }),
    ]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const [done, failed] = panel(v).getAllByRole("article");
    expect(done).toHaveAccessibleName("Does zod 4 keep .strict() on objects?");
    expect(within(done!).getByText("done")).toBeInTheDocument();
    expect(within(done!).getByText("From the web: not checked")).toBeInTheDocument();
    expect(done).toHaveTextContent("Yes. A strict object still refuses unknown keys.");
    const sources = within(done!).getByRole("region", { name: "Sources" });
    expect(within(sources).getByRole("link", { name: "Zod API" })).toHaveAttribute("href", "https://zod.dev/api");
    expect(sources).toHaveTextContent("The page lists .strict() on objects.");
    const folded = done!.querySelector("details")!;
    expect(folded).not.toHaveAttribute("open");
    expect(within(folded).getByText("1 query, 2 fetched URLs")).toBeInTheDocument();
    expect(folded).toHaveTextContent("zod 4 strict object");
    expect(within(folded).getByRole("link", { name: "https://zod.dev/v4", hidden: true })).toHaveAttribute("href", "https://zod.dev/v4");
    expect(failed).toHaveAccessibleName("When is the next Postgres release?");
    expect(within(failed!).getByText("failed")).toBeInTheDocument();
    expect(within(failed!).getByText("From the web: not checked")).toBeInTheDocument();
    expect(failed).toHaveTextContent("The search tool timed out.");
    expect(within(failed!).queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("shows the Searches tab when a change of the searches brings the first search", async () => {
    let list: ReturnType<typeof search>[] = [];
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(started), searches: list }) }), "/wt/watches/w1");
    await v.findByRole("tab", { name: "Actions" });
    await act(async () => changes.ready());
    expect(v.queryByRole("tab", { name: "Searches" })).not.toBeInTheDocument();
    list = [search()];
    await act(async () => changes.change("searches"));
    expect(await v.findByRole("tab", { name: "Searches" })).toBeInTheDocument();
  });

  it("shows the summary as plain text with no Markdown, and the url of a source with no title", async ({ signal }) => {
    const user = setupUser(signal);
    const v = page([
      search({
        summary: "See [this](https://evil.example) **now**",
        sources: [{ url: "https://zod.dev/api", title: "", overview: "" }],
      }),
    ]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const card = panel(v).getByRole("article");
    expect(card).toHaveTextContent("See [this](https://evil.example) **now**");
    expect(within(card).queryByRole("link", { name: "this" })).not.toBeInTheDocument();
    const sources = within(card).getByRole("region", { name: "Sources" });
    expect(within(sources).getByRole("link", { name: "https://zod.dev/api" })).toHaveAttribute("href", "https://zod.dev/api");
  });

  it("warns on a search with flagged pages, and names them as text", async ({ signal }) => {
    const user = setupUser(signal);
    const v = page([
      search({ injection: { model: "jev-latest@1.14.0", max: 0.91, flagged: ["https://zod.dev/v4"], unscored: [] } }),
      search({ id: "se2", injection: { model: "jev-latest@1.14.0", max: 0.1, flagged: [], unscored: [] } }),
    ]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const [flagged, clean] = panel(v).getAllByRole("article");
    const warning = within(flagged!).getByRole("note", { name: "Injection warning" });
    expect(warning).toHaveTextContent("1 fetched page likely holds instructions for an agent.");
    expect(warning).toHaveTextContent("https://zod.dev/v4");
    expect(within(warning).queryByRole("link")).not.toBeInTheDocument();
    expect(within(clean!).queryByRole("note", { name: "Injection warning" })).not.toBeInTheDocument();
    expect(panel(v).queryByRole("note", { name: "Unscored pages" })).not.toBeInTheDocument();
  });

  it("warns in the plural on a search with two flagged pages, and names both as text", async ({ signal }) => {
    const user = setupUser(signal);
    const flagged = ["https://zod.dev/v4", "https://example.com/blog/zod"];
    const v = page([search({ fetched: flagged, injection: { model: "jev-latest@1.14.0", max: 0.8, flagged, unscored: [] } })]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const warning = within(panel(v).getByRole("article")).getByRole("note", { name: "Injection warning" });
    expect(warning).toHaveTextContent("2 fetched pages likely hold instructions for an agent. Read the findings from them with care.");
    expect(within(warning).getAllByRole("listitem").map((li) => li.textContent)).toEqual(flagged);
    expect(within(warning).queryByRole("link")).not.toBeInTheDocument();
  });

  it("notes the unscored page of a search, names it as text, and gives no injection warning", async ({ signal }) => {
    const user = setupUser(signal);
    const v = page([search({ injection: { model: "jev-latest@1.14.0", max: 0.1, flagged: [], unscored: ["https://zod.dev/v4"] } })]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const card = within(panel(v).getByRole("article"));
    const note = card.getByRole("note", { name: "Unscored pages" });
    expect(note).toHaveTextContent("Jev did not score 1 fetched page, so nobody checked it for instructions to an agent.");
    expect(within(note).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["https://zod.dev/v4"]);
    expect(within(note).queryByRole("link")).not.toBeInTheDocument();
    expect(card.queryByRole("note", { name: "Injection warning" })).not.toBeInTheDocument();
  });

  it("notes in the plural a search with no score, where Jev scored no fetched page", async ({ signal }) => {
    const user = setupUser(signal);
    const fetched = ["https://zod.dev/api", "https://zod.dev/v4"];
    const v = page([search({ fetched, injection: { model: null, max: null, flagged: [], unscored: fetched } })]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const note = within(panel(v).getByRole("article")).getByRole("note", { name: "Unscored pages" });
    expect(note).toHaveTextContent("Jev did not score 2 fetched pages, so nobody checked them for instructions to an agent.");
    expect(within(note).getAllByRole("listitem").map((li) => li.textContent)).toEqual(fetched);
    expect(within(note).queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows a fetched URL that is not http or https as text, not as a link", async ({ signal }) => {
    const user = setupUser(signal);
    const v = page([search({ sources: [], fetched: ["javascript:alert(1)"] })]);
    await user.click(await v.findByRole("tab", { name: "Searches" }));
    const folded = panel(v).getByRole("article").querySelector("details")!;
    expect(folded).toHaveTextContent("javascript:alert(1)");
    expect(within(folded).queryByRole("link", { hidden: true })).not.toBeInTheDocument();
  });
});

describe("watch review", () => {
  const PR = "https://github.com/buzdyk/watchtower/pull/9";
  const SHA = "c".repeat(40);
  const panel = (v: View) => within(v.getByRole("tabpanel", { name: /^Review/ }));
  // A light review from a sure Jev answer.
  const shape = {
    proof: "output" as const,
    proofReason: "jev" as const,
    review: "light" as const,
    reviewReason: "jev" as const,
    model: "jev-latest@1.14.0",
    pOutput: 0.9,
    pLight: 0.9,
    outputThreshold: 0.8,
    lightThreshold: 0.8,
    skimMaxLines: 50,
    reviewPaths: null,
    maxRounds: 2,
    codeLines: null,
    testLines: null,
  };
  const reviewer = run({ id: "r1", kind: "handoff", status: "done", claimedAt: "2026-10-20T09:58:00.000Z", handoffShape: shape });

  function reviews(list: WebClient["reviews"]["list"], runs = [reviewer], prUrl: string | null = PR) {
    const client = fakeClient({ getWatch: async () => ({ ...withRuns(...runs), prUrl }), reviews: list });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  }
  const openReview = async (user: User, v: View) => user.click(await v.findByRole("tab", { name: /^Review/ }));

  it("has no Review tab and reads no rounds on a watch with no PR", async () => {
    const { client, v } = reviews(async () => [review()], [reviewer], null);
    await v.findByRole("log", { name: "Messages" });
    await act(async () => {});
    expect(v.queryByRole("tab", { name: /^Review/ })).not.toBeInTheDocument();
    expect(client.reviews.list).not.toHaveBeenCalled();
  });

  it("has no Review tab when the PR has no round", async () => {
    const { client, v } = reviews(async () => []);
    await v.findByRole("log", { name: "Messages" });
    await waitFor(() => expect(client.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/watchtower", pr: 9 }));
    await act(async () => {});
    expect(v.queryByRole("tab", { name: /^Review/ })).not.toBeInTheDocument();
  });

  it("shows the tab with the failed mark and the error when the list does not load", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = reviews(async () => {
      throw new Error("api down");
    });
    expect(await v.findByRole("tab", { name: "Review could not load" })).toBeInTheDocument();
    await openReview(user, v);
    expect(panel(v).getByRole("alert")).toHaveTextContent("Could not load: api down");
  });

  it("shows each round newest first, with its reviewer run, shape, head, covers and state", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = reviews(async () => [
      review({ id: "rv2", headSha: SHA }),
      review({ id: "rv1", coversSha: "b".repeat(40) }),
    ]);
    await openReview(user, v);
    const [open, closed] = panel(v).getAllByRole("article", { name: /^Round/ });
    expect(open).toHaveAccessibleName("Round 2");
    expect(open).toHaveTextContent("Open");
    expect(open).toHaveTextContent("Shape light");
    expect(open).toHaveTextContent(`Reviewer handoff ${formatRelative("2026-10-20T09:58:00.000Z", Date.now())}`);
    expect(within(open!).getByRole("link", { name: "Commit ccccccc" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${SHA}`);
    expect(open).not.toHaveTextContent("Covers");
    expect(closed).toHaveAccessibleName("Round 1");
    expect(closed).toHaveTextContent("Closed");
    expect(within(closed!).getByRole("link", { name: "Commit bbbbbbb" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${"b".repeat(40)}`);
  });

  it("shows the shape as unknown when the reviewer run is not on the watch or has no shape", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = reviews(
      async () => [review({ id: "rv2", reviewerRunId: "r9" }), review({ id: "rv1", reviewerRunId: "r2" })],
      [reviewer, run({ id: "r2", kind: "handoff", status: "done" })],
    );
    await openReview(user, v);
    const other = await panel(v).findByRole("article", { name: "Round 2" });
    expect(other).toHaveTextContent("Shape unknown");
    expect(other).toHaveTextContent("Reviewer run r9");
    expect(panel(v).getByRole("article", { name: "Round 1" })).toHaveTextContent("Shape unknown");
  });

  it("shows a finding with its label, severity, place, scenario, fix, pinning test and status", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = reviews(async () => [
      review({
        findings: [
          finding({ pinningTest: "app.test.ts: gives a 409" }),
          finding({ id: "f2", label: "N1", severity: "non-blocking", status: "accepted", endLine: null, line: 4 }),
        ],
      }),
    ]);
    await openReview(user, v);
    const b1 = panel(v).getByRole("article", { name: "B1" });
    expect(within(b1).getByText("blocking")).toBeInTheDocument();
    expect(within(b1).getByText("open")).toBeInTheDocument();
    expect(within(b1).getByRole("region", { name: "Scenario" })).toHaveTextContent("A run with no PR gets a 500.");
    expect(within(b1).getByRole("region", { name: "Fix" })).toHaveTextContent("Give a 409 with the reason.");
    expect(b1).toHaveTextContent("Pinning test app.test.ts: gives a 409");
    expect(within(b1).getByRole("link", { name: "packages/api/src/app.ts:10-12" })).toHaveAttribute(
      "href",
      `https://github.com/buzdyk/watchtower/blob/${"a".repeat(40)}/packages/api/src/app.ts#L10-L12`,
    );
    const n1 = panel(v).getByRole("article", { name: "N1" });
    expect(within(n1).getByText("non-blocking")).toBeInTheDocument();
    expect(within(n1).getByText("accepted")).toBeInTheDocument();
    expect(n1).not.toHaveTextContent("Pinning test");
    expect(within(n1).getByRole("link", { name: "packages/api/src/app.ts:4" })).toHaveAttribute(
      "href",
      `https://github.com/buzdyk/watchtower/blob/${"a".repeat(40)}/packages/api/src/app.ts#L4`,
    );
  });

  it("gives no link to a finding on a line of the base", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = reviews(async () => [review({ findings: [finding({ side: "LEFT" })] })]);
    await openReview(user, v);
    const b1 = panel(v).getByRole("article", { name: "B1" });
    expect(b1).toHaveTextContent("packages/api/src/app.ts:10-12 (base)");
    expect(within(b1).queryByRole("link", { name: /app\.ts/ })).not.toBeInTheDocument();
  });

  it("shows the thread of a finding oldest first: a fix, an answer, a filed finding and the verdicts", async ({ signal }) => {
    const user = setupUser(signal);
    const fixedIn = "d".repeat(40);
    const { v } = reviews(async () => [
      review({
        findings: [
          finding({
            status: "accepted",
            answers: [
              findingAnswer({ id: "a1", body: "The route gives a 409 now.", createdAt: "2026-10-20T10:12:00.000Z" }),
              findingAnswer({
                id: "a2",
                triage: "fix",
                body: "Fixed the route.",
                fixedIn,
                pinningTest: "app.test.ts: gives a 409",
                createdAt: "2026-10-20T10:14:00.000Z",
              }),
            ],
            verdicts: [
              findingVerdict({ id: "v2", verdict: "accepted", body: "Good.", createdAt: "2026-10-20T10:15:00.000Z" }),
              findingVerdict({ id: "v1", verdict: "disputed", body: "It still gives a 500.", createdAt: "2026-10-20T10:13:00.000Z" }),
            ],
          }),
          finding({
            id: "f2",
            label: "N1",
            severity: "non-blocking",
            status: "answered",
            answers: [findingAnswer({ id: "a3", triage: "file", body: "Out of scope.", linkedIssue: "WT-99" })],
          }),
          finding({
            id: "f3",
            label: "N2",
            severity: "non-blocking",
            status: "answered",
            answers: [findingAnswer({ id: "a4", triage: "file", body: "Later.", extractionId: "e1", extractionStatus: "unfiled" })],
          }),
        ],
      }),
    ]);
    await openReview(user, v);
    const thread = panel(v).getByRole("list", { name: "Thread of B1" });
    const posts = within(thread).getAllByRole("region");
    expect(posts.map((p) => p.getAttribute("aria-label"))).toEqual(["Answer", "Disputed", "Fix", "Accepted"]);
    expect(posts[0]).toHaveTextContent("The route gives a 409 now.");
    expect(posts[1]).toHaveTextContent("It still gives a 500.");
    expect(posts[2]).toHaveTextContent("Fixed the route.");
    expect(posts[2]).toHaveTextContent("Pinning test app.test.ts: gives a 409");
    expect(within(posts[2]!).getByRole("link", { name: "Commit ddddddd" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${fixedIn}`);
    expect(posts[3]).toHaveTextContent("Good.");

    const issueFiled = within(panel(v).getByRole("list", { name: "Thread of N1" })).getByRole("region", { name: "Filed" });
    expect(issueFiled).toHaveTextContent("Out of scope.");
    expect(within(issueFiled).getByRole("link", { name: "WT-99" })).toHaveAttribute("href", "/issues/WT-99");

    const extractionFiled = within(panel(v).getByRole("list", { name: "Thread of N2" })).getByRole("region", { name: "Filed" });
    expect(extractionFiled).toHaveTextContent("Later.");
    expect(within(extractionFiled).getByText("unfiled")).toBeInTheDocument();
    await user.click(within(extractionFiled).getByRole("link", { name: "Open the Inbox tab" }));
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: /^Inbox/ })).toHaveFocus();
  });

  it("counts the open blocking findings of all rounds in the tab title", async () => {
    const { v } = reviews(async () => [
      review({ id: "rv2", findings: [finding(), finding({ id: "f2", label: "N1", severity: "non-blocking" })] }),
      review({ id: "rv1", findings: [finding({ id: "f3" }), finding({ id: "f4", label: "B2", status: "answered" })] }),
    ]);
    expect(await v.findByRole("tab", { name: /^Review\s*2\s*open blocking$/ })).toBeInTheDocument();
  });

  it("shows no count when no blocking finding is open, and loads again on a change of a finding", async () => {
    let list = [review({ findings: [finding({ status: "accepted" })] })];
    const { v } = reviews(async () => list);
    expect(await v.findByRole("tab", { name: "Review" })).toBeInTheDocument();
    list = [review({ findings: [finding()] })];
    await act(async () => changes.change("findings"));
    expect(await v.findByRole("tab", { name: /^Review\s*1\s*open blocking$/ })).toBeInTheDocument();
  });

  it("keeps the rounds and shows no failed mark when a reload fails after a list loaded", async ({ signal }) => {
    const user = setupUser(signal);
    let fail = false;
    const { client, v } = reviews(async () => {
      if (fail) throw new Error("api down");
      return [review({ findings: [finding()] })];
    });
    expect(await v.findByRole("tab", { name: /^Review\s*1\s*open blocking$/ })).toBeInTheDocument();
    fail = true;
    await act(async () => changes.change("findings"));
    await waitFor(() => expect(client.reviews.list).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(v.getByRole("tab", { name: /^Review\s*1\s*open blocking$/ })).toBeInTheDocument();
    expect(v.queryByRole("tab", { name: /could not load/ })).not.toBeInTheDocument();
    await openReview(user, v);
    expect(panel(v).getByRole("article", { name: "Round 1" })).toBeInTheDocument();
  });
});

describe("the mark control of a turn", () => {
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
  const mark = (value: "right" | "missed", exchangeId = "x1"): ExchangeLabel => ({
    id: `l-${exchangeId}`,
    exchangeId,
    runId: "r1",
    source: "mark",
    value,
    findingId: null,
    createdAt: "2026-10-20T10:01:00.000Z",
  });
  // The messages of r1: two of the main agent and one of a subagent in the time of x1, and one after it.
  const messages = [
    message({ id: "m1", text: "First.", createdAt: "2026-10-20T09:58:30.000Z" }),
    message({ id: "m2", text: "Second.", createdAt: "2026-10-20T09:59:00.000Z" }),
    message({ id: "m3", text: "Of the subagent.", createdAt: "2026-10-20T09:59:30.000Z", subagent: { id: "t1", label: "Explore" } }),
    message({ id: "m4", text: "Later.", createdAt: "2026-10-20T10:02:00.000Z" }),
  ];
  const groups = (v: View) => within(v.getByRole("log", { name: "Messages" })).queryAllByRole("group", { name: "Mark the turn" });
  const itemOf = async (v: View, text: string) => (await within(await v.findByRole("log", { name: "Messages" })).findByText(text)).closest("li")!;

  function watchView(more: Parameters<typeof fakeClient>[0] = {}) {
    const client = fakeClient({ getWatch: async () => withRuns(started), messages: async () => messages, ...more });
    return { client, v: view(client, "/wt/watches/w1") };
  }

  it("shows one control after the last main-agent message in the time of the closed exchange, with its mark", async () => {
    const { client, v } = watchView({ exchanges: async () => [exchange()], labels: async () => [mark("missed")] });
    await within(await itemOf(v, "Second.")).findByRole("group", { name: "Mark the turn" });
    expect(groups(v)).toHaveLength(1);
    const group = within(await itemOf(v, "Second."));
    expect(group.getByRole("button", { name: "Right" })).toHaveAttribute("aria-pressed", "false");
    expect(group.getByRole("button", { name: "Missed" })).toHaveAttribute("aria-pressed", "true");
    expect(client.runs.exchanges).toHaveBeenCalledWith("r1");
    expect(client.runs.labels).toHaveBeenCalledWith("r1");
  });

  it("a press on the other value puts it, and a press on the current value clears the mark", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = watchView({
      exchanges: async () => [exchange()],
      putMark: async (id, { value }) => mark(value, id),
      clearMark: async () => undefined,
    });
    const right = await within(await itemOf(v, "Second.")).findByRole("button", { name: "Right" });
    expect(right).toHaveAttribute("aria-pressed", "false");
    await user.click(right);
    expect(client.exchanges.putMark).toHaveBeenCalledWith("x1", { value: "right" });
    await waitFor(() => expect(right).toHaveAttribute("aria-pressed", "true"));
    const missed = within(await itemOf(v, "Second.")).getByRole("button", { name: "Missed" });
    await user.click(missed);
    expect(client.exchanges.putMark).toHaveBeenLastCalledWith("x1", { value: "missed" });
    await waitFor(() => expect(missed).toHaveAttribute("aria-pressed", "true"));
    expect(right).toHaveAttribute("aria-pressed", "false");
    await user.click(missed);
    expect(client.exchanges.clearMark).toHaveBeenCalledWith("x1");
    await waitFor(() => expect(missed).toHaveAttribute("aria-pressed", "false"));
    expect(right).toHaveAttribute("aria-pressed", "false");
  });

  it("shows the error of a failed load of the marks, and no control", async () => {
    const { client, v } = watchView({ exchanges: async () => [exchange()], labels: async () => Promise.reject(new Error("the API is down")) });
    expect(await v.findByText("Could not load the marks: the API is down")).toHaveAttribute("role", "alert");
    await v.findByText("Second.");
    expect(client.runs.labels).toHaveBeenCalled();
    expect(groups(v)).toEqual([]);
  });
});
