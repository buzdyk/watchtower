import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { issue, question, run, sighting, sightingHint, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS } from "../usePolling.ts";

afterEach(() => {
  vi.useRealTimers();
});

const answer = (answeredBy: string) => ({
  optionKey: "sqlite",
  text: null,
  answeredBy,
  answeredAt: "2026-10-20T11:00:00.000Z",
});

describe("events", () => {
  it("shows open questions first, then the other events newest first", async () => {
    const runs = [
      run({ id: "r1", status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", claimedAt: "2026-10-20T09:00:00.000Z" }),
      run({
        id: "r2",
        issue: "WT-7",
        status: "done",
        lastHeartbeatAt: "2026-10-20T09:58:00.000Z",
        claimedAt: "2026-10-20T08:00:00.000Z",
        updatedAt: "2026-10-20T12:00:00.000Z",
        prUrl: "https://github.com/buzdyk/watchtower/pull/9",
      }),
    ];
    const questions = [
      question({ id: "q1", createdAt: "2026-10-20T10:00:00.000Z" }),
      question({ id: "q2", runId: "r2", issue: "WT-7", question: "Which port?", status: "answered", answer: answer("user") }),
    ];
    const watches = [
      watch({ id: "w7", issue: "WT-7", prUrl: "https://github.com/buzdyk/watchtower/pull/9", prOpenedAt: "2026-10-20T11:30:00.000Z" }),
    ];
    renderApp(fakeClient({ runs: async () => runs, all: async () => questions, watches: async () => watches }), "/inbox/events");

    const cards = await screen.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([
      "WT-12 Agent asks: Which store holds agent messages?",
      "WT-7 Run done.",
      "WT-7 Pull request opened.",
      "WT-7 Answered: Which port?",
      "WT-7 Agent asks: Which port?",
      "WT-12 Run started.",
      "WT-7 Run started.",
    ]);
    expect(within(cards[0]!).getByText("needs answer")).toBeInTheDocument();
    expect(within(cards[0]!).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
    expect(within(cards[1]!).queryByRole("link", { name: "Pull request" })).not.toBeInTheDocument();
    expect(within(cards[2]!).getByRole("link", { name: "Pull request" })).toHaveAttribute(
      "href",
      "https://github.com/buzdyk/watchtower/pull/9",
    );
    expect(within(cards[2]!).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/watches/w7");
  });

  it("shows a failed run with its error and an agent decision", async () => {
    const runs = [run({ status: "failed", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", error: "boom", updatedAt: "2026-10-20T12:00:00.000Z" })];
    const questions = [question({ status: "answered", answer: answer("agent") })];
    renderApp(fakeClient({ runs: async () => runs, all: async () => questions }), "/inbox/events");
    expect(await screen.findByRole("article", { name: "WT-12 Run failed: boom" })).toBeInTheDocument();
    const decided = screen.getByRole("article", { name: "WT-12 Agent decided: Which store holds agent messages?" });
    expect(within(decided).queryByText("needs answer")).not.toBeInTheDocument();
    expect(within(decided).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/watches/w1");
  });

  it("shows the pull request of a watch at the time the watch got it", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const at = "2026-10-20T09:30:00.000Z";
    renderApp(fakeClient({ watches: async () => [watch({ prUrl: pr, prOpenedAt: at }), watch({ id: "w2" })] }), "/inbox/events");
    const opened = await screen.findByRole("article", { name: "WT-12 Pull request opened." });
    expect(within(opened).getByRole("link", { name: "Pull request" })).toHaveAttribute("href", pr);
    expect(within(opened).getByRole("time")).toHaveAttribute("dateTime", at);
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("gives an open question whose run is not loaded no link: it has no chat and no issue page link", async () => {
    const orphan = question({ runId: "r-orphan" });
    renderApp(fakeClient({ open: async () => [orphan], all: async () => [orphan] }), "/inbox/events");
    const asked = await screen.findByRole("article", { name: "WT-12 Agent asks: Which store holds agent messages?" });
    expect(within(asked).getByText("needs answer")).toBeInTheDocument();
    expect(within(asked).queryByRole("button")).not.toBeInTheDocument();
    expect(within(asked).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(asked).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-12"]);
    expect(screen.queryByRole("link", { name: /issue page/ })).not.toBeInTheDocument();
  });

  it("gives an open question without a run no link: it has no chat and no issue page link", async () => {
    const orphan = question({ runId: null });
    renderApp(fakeClient({ runs: async () => [run()], open: async () => [orphan], all: async () => [orphan] }), "/inbox/events");
    const asked = await screen.findByRole("article", { name: "WT-12 Agent asks: Which store holds agent messages?" });
    expect(within(asked).getByText("needs answer")).toBeInTheDocument();
    expect(within(asked).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-12"]);
    expect(screen.queryByRole("link", { name: /issue page/ })).not.toBeInTheDocument();
  });

  it("puts the links at the bottom of each card", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    renderApp(fakeClient({ watches: async () => [watch({ prUrl: pr, prOpenedAt: "2026-10-20T09:30:00.000Z" })] }), "/inbox/events");
    const done = await screen.findByRole("article", { name: "WT-12 Pull request opened." });
    const last = done.lastElementChild!;
    expect(within(last as HTMLElement).getAllByRole("link").map((l) => l.textContent)).toEqual(["Open chat", "Pull request"]);
  });

  it("opens the watch chat from an event", async () => {
    const user = userEvent.setup();
    const r = run({ status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", claimedAt: "2026-10-20T09:00:00.000Z" });
    const client = fakeClient({
      runs: async () => [r],
      getWatch: async () => ({ ...watch(), messageWaits: false, latestRunUnstarted: false, issueStatus: null, suggestions: [], runs: [r] }),
      all: async () => [question()],
    });
    renderApp(client, "/inbox/events");
    const link = await screen.findByRole("link", { name: "Answer in the chat" });
    expect(link).toHaveAttribute("href", "/watches/w1");
    await user.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w1");
  });

  it("shows a run in a watch without an issue, with a link to its chat", async () => {
    const runs = [run({ issue: null, status: "done", updatedAt: "2026-10-20T12:00:00.000Z" })];
    renderApp(fakeClient({ runs: async () => runs }), "/inbox/events");
    const card = await screen.findByRole("article", { name: "No issue Run done." });
    expect(within(card).getByText("No issue")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/watches/w1");
  });

  it("shows a loading state, then the empty state", async () => {
    renderApp(fakeClient(), "/inbox/events");
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(await screen.findByText("Nothing happened yet.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")) }), "/inbox/events");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });
});

describe("questions", () => {
  const runs = [run({ id: "r1", status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];
  const card = (name = "Which store holds agent messages?") => screen.findByRole("article", { name });

  it("shows only the open questions, newest first, and asks for open questions only", async () => {
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question(), question({ id: "q2", issue: "WT-7", question: "Which port?", createdAt: "2026-10-20T10:30:00.000Z" })],
      answered: async () => [question({ id: "q3", question: "Which shell?", status: "answered", answer: answer("user") })],
      sightings: async () => [sighting()],
    });
    renderApp(client, "/inbox/questions");

    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
    const cards = await screen.findAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Which port?", "Which store holds agent messages?"]);
    expect(client.questions.list).toHaveBeenCalledWith({ status: "open" });
  });

  it("shows a closed card with the issue key, the time, the question and the options, the recommended one marked", async () => {
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question()] }), "/inbox/questions");
    const closed = await card();
    expect(within(closed).getByRole("link", { name: "WT-12" })).toBeInTheDocument();
    const at = "2026-10-20T10:00:00.000Z";
    expect(within(closed).getByText(formatDate(at))).toHaveAttribute("dateTime", at);
    expect(within(closed).getByRole("heading", { name: "Which store holds agent messages?" })).toBeInTheDocument();
    expect(within(closed).getByRole("radio", { name: "SQLite file Recommended" })).toBeInTheDocument();
    expect(within(closed).getByRole("radio", { name: "Linear agent sessions" })).toBeInTheDocument();
    expect(within(closed).getAllByText("Recommended")).toHaveLength(1);
    expect(within(closed).getByRole("button", { name: "Show details" })).toHaveAttribute("aria-expanded", "false");
    expect(within(closed).queryByText("The runner needs to resume sessions after a restart.")).not.toBeInTheDocument();
    expect(within(closed).queryByText("One file next to the API.")).not.toBeInTheDocument();
  });

  it("shows the context and the description of each option in an open card", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question()] }), "/inbox/questions");
    const opened = await card();
    await user.click(within(opened).getByRole("button", { name: "Show details" }));
    expect(within(opened).getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true");
    expect(within(opened).getByText("The runner needs to resume sessions after a restart.")).toBeInTheDocument();
    expect(within(opened).getByRole("radio", { name: "SQLite file Recommended" })).toHaveAccessibleDescription(
      "One file next to the API.",
    );
  });

  it("shows no details button for a question with no context and no option descriptions", async () => {
    const options = question().options.map((o) => ({ ...o, description: null }));
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question({ context: "", options })] }), "/inbox/questions");
    const plain = await card();
    expect(within(plain).getByRole("radio", { name: "SQLite file Recommended" })).toBeInTheDocument();
    expect(within(plain).queryByRole("button", { name: "Show details" })).not.toBeInTheDocument();
  });

  it("answers with an option, and the card leaves the page", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: async () => question({ status: "answered", answer: answer("user") }),
    });
    renderApp(client, "/inbox/questions");
    const open = await card();
    await user.click(within(open).getByRole("radio", { name: "SQLite file Recommended" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "sqlite", text: null });
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
  });

  it("answers with text, and the card leaves the page", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: async () => question({ status: "answered", answer: { ...answer("user"), optionKey: null, text: "Postgres" } }),
    });
    renderApp(client, "/inbox/questions");
    const open = await card();
    await user.click(within(open).getByRole("radio", { name: "Write my own answer" }));
    await user.type(within(open).getByRole("textbox", { name: "Free-text answer" }), "  Postgres ");
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: null, text: "Postgres" });
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
  });

  it("takes out a card on the next load when the user answered it in the chat first", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [question()];
    renderApp(fakeClient({ runs: async () => runs, open: async () => open }), "/inbox/questions");
    expect(await card()).toBeInTheDocument();
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
  });

  it("takes out the card on a 409 from the answer", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" })),
    });
    renderApp(client, "/inbox/questions");
    const open = await card();
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the card and shows the error when the answer fails for another reason", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: () => Promise.reject(new ApiRequestError(500, { error: "boom" })),
    });
    renderApp(client, "/inbox/questions");
    const open = await card();
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(await within(open).findByRole("alert")).toHaveTextContent("Could not send the answer");
    expect(screen.getByRole("article", { name: "Which store holds agent messages?" })).toBeInTheDocument();
  });

  const answers = [
    ["an answer", async (id: string) => question({ id, status: "answered", answer: answer("user") })],
    ["a 409", () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" }))],
  ] as const;

  it.each(answers)("takes the question out of the Questions count after %s", async (_, reply) => {
    const user = userEvent.setup();
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question()], answer: reply }), "/inbox/questions");
    const side = screen.getByRole("navigation", { name: "Main" });
    const count = within(side).getByRole("link", { name: /^Questions/ });
    await waitFor(() => expect(count).toHaveTextContent("1 open"));
    const open = await card();
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(count).not.toHaveTextContent("open"));
  });

  it.each(answers)("moves the focus to the next question after %s, and to the page title after the last", async (_, reply) => {
    const user = userEvent.setup();
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question(), question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T09:00:00.000Z" })],
      answer: reply,
    });
    renderApp(client, "/inbox/questions");

    const first = await card();
    await user.click(within(first).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(first).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(screen.getByRole("article", { name: "Which port?" })).toHaveFocus());

    await user.click(screen.getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(screen.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Questions" })).toHaveFocus());
  });

  it("keeps the focus in another card when the user went there while the answer was in flight", async () => {
    const user = userEvent.setup();
    let reply: (q: ReturnType<typeof question>) => void = () => {};
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question(), question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T09:00:00.000Z" })],
      answer: () => new Promise((resolve) => (reply = resolve)),
    });
    renderApp(client, "/inbox/questions");

    const first = await card();
    await user.click(within(first).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(first).getByRole("button", { name: "Confirm answer" }));
    const second = screen.getByRole("article", { name: "Which port?" });
    const show = within(second).getByRole("button", { name: "Show details" });
    show.focus();

    await act(async () => reply(question({ status: "answered", answer: answer("user") })));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Which store holds agent messages?" })).not.toBeInTheDocument());
    expect(show).toHaveFocus();
  });

  it("links a question with a watch to its chat", async () => {
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question()] }), "/inbox/questions");
    expect(within(await card()).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
  });

  it("gives a question without a run no chat link and no issue page link", async () => {
    renderApp(fakeClient({ runs: async () => runs, open: async () => [question({ runId: null })] }), "/inbox/questions");
    const orphan = await card();
    expect(within(orphan).queryByRole("link", { name: /chat/i })).not.toBeInTheDocument();
    expect(within(orphan).queryByRole("link", { name: /issue page/ })).not.toBeInTheDocument();
  });

  it("shows the empty state when no question is open", async () => {
    renderApp(fakeClient({ answered: async () => [question({ status: "answered", answer: answer("user") })] }), "/inbox/questions");
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
  });
});

describe("routing", () => {
  it("shows when the last issue sync ended with no error", async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const client = fakeClient({ syncStatus: async () => ({ lastSyncAt: at }) });
    renderApp(client, "/inbox/routing");

    const line = await screen.findByText(/Last issue sync:/);
    expect(line).toHaveTextContent("Last issue sync: 5 minutes ago.");
    expect(within(line).getByText("5 minutes ago")).toHaveAttribute("dateTime", at);
    expect(within(line).getByText("5 minutes ago")).toHaveAttribute("title", formatDate(at));
  });

  it("updates the age of the last issue sync when the loads do not end", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    // The first load of each list ends. The later loads do not end.
    let syncLoads = 0;
    let sightingLoads = 0;
    const client = fakeClient({
      syncStatus: () => (syncLoads++ === 0 ? Promise.resolve({ lastSyncAt: at }) : new Promise(() => {})),
      sightings: () => (sightingLoads++ === 0 ? Promise.resolve([sighting()]) : new Promise(() => {})),
    });
    renderApp(client, "/inbox/routing");
    expect(await screen.findByText(/Last issue sync:/)).toHaveTextContent("Last issue sync: 5 minutes ago.");

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(screen.getByText(/Last issue sync:/)).toHaveTextContent("Last issue sync: 15 minutes ago.");
  });

  it("keeps the time of the last issue sync when a later load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    let loads = 0;
    const client = fakeClient({
      syncStatus: () => (loads++ === 0 ? Promise.resolve({ lastSyncAt: at }) : Promise.reject(new Error("HTTP 500"))),
    });
    renderApp(client, "/inbox/routing");
    expect(await screen.findByText(/Last issue sync:/)).toHaveTextContent("Last issue sync: 5 minutes ago.");

    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS + 1));
    expect(client.issues.syncStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Last issue sync:/)).toHaveTextContent("Last issue sync: 5 minutes ago.");
    expect(screen.queryByText("Could not load the time of the last issue sync.")).not.toBeInTheDocument();
  });

  it("does not give an age in the future when the clock stops before a load ends", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    let end: (status: { lastSyncAt: string }) => void = () => {};
    let loads = 0;
    const client = fakeClient({
      syncStatus: () =>
        loads++ === 0 ? Promise.resolve({ lastSyncAt: null }) : new Promise((resolve) => (end = resolve)),
    });
    renderApp(client, "/inbox/routing");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("No successful issue sync recorded yet.")).toBeInTheDocument();

    // The second load starts with the tick of the clock. The clock does not tick again before the load ends.
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    vi.setSystemTime(new Date("2026-10-20T12:01:05.000Z"));
    await act(async () => end({ lastSyncAt: new Date().toISOString() }));
    expect(screen.getByText(/Last issue sync:/)).toHaveTextContent("Last issue sync: just now.");
  });

  it("says that no successful issue sync is recorded yet", async () => {
    renderApp(fakeClient({}), "/inbox/routing");
    expect(await screen.findByText("No successful issue sync recorded yet.")).toBeInTheDocument();
  });

  it("says that it could not load the time of the last issue sync", async () => {
    const client = fakeClient({ syncStatus: () => Promise.reject(new Error("HTTP 500")), sightings: async () => [sighting()] });
    renderApp(client, "/inbox/routing");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the time of the last issue sync.");
    expect(await screen.findByRole("article", { name: "WT-30 New issue" })).toBeInTheDocument();
  });

  it("shows only the open sightings, closed: key, title, status, time, why it is here, a reply box and two actions", async () => {
    const runs = [run({ status: "done", updatedAt: "2026-10-20T12:00:00.000Z" })];
    const client = fakeClient({ sightings: async () => [sighting()], runs: async () => runs, open: async () => [question()] });
    renderApp(client, "/inbox/routing");

    const cards = await screen.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["WT-30 New issue"]);
    const card = cards[0]!;
    expect(within(card).queryByText("needs decision")).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "WT-30" })).toHaveAttribute("href", "/issues/WT-30");
    expect(within(card).getByText("Show the new issues in the inbox")).toBeInTheDocument();
    expect(within(card).getByText("Todo")).toBeInTheDocument();
    expect(within(card).getByText(formatDate(sighting().createdAt))).toHaveAttribute("dateTime", sighting().createdAt);
    expect(within(card).getByText("New issue, not in a watch")).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("");
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Show the issue", "Dismiss", "Reply"]);
    expect(within(card).getByRole("button", { name: "Show the issue" })).toHaveAttribute("aria-expanded", "false");
    expect(within(card).queryByRole("region", { name: "Description of WT-30" })).not.toBeInTheDocument();
    expect(within(card).queryByText(/hint|dev \d|scoping \d/i)).not.toBeInTheDocument();
    expect(client.sightings.list).toHaveBeenCalledWith({ status: "open" });
    expect(client.issues.get).not.toHaveBeenCalled();
  });

  it("shows the blockers of the issue on the card, with the status of each", async () => {
    const issueBlockers = [
      { key: "WT-29", status: "Todo", closedAt: null },
      { key: "NS-8", status: "Done", closedAt: "2026-10-20T08:00:00.000Z" },
    ];
    renderApp(fakeClient({ sightings: async () => [sighting({ issueBlockers })] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const list = within(card).getByRole("list", { name: "Blocked by" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["WT-29 open", "NS-8 Done"]);
  });

  it("sends a reply with the message and takes the sighting out of the page", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: async () => sighting({ status: "watched", message: "Look at the API." }),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look at the API.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));

    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "reply", message: "Look at the API." });
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("does not send a reply with no message", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "watched" }) });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getByRole("button", { name: "Reply" })).toBeDisabled();
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "   ");
    expect(within(card).getByRole("button", { name: "Reply" })).toBeDisabled();
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    expect(client.sightings.decide).not.toHaveBeenCalled();
  });

  it("says why Reply is disabled through the description of the box and of the Reply button", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient({ sightings: async () => [sighting()] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const box = within(card).getByRole("textbox", { name: "Reply" });
    expect(box).toHaveAccessibleDescription(/write a message to reply/i);
    expect(within(card).getByRole("button", { name: "Reply" })).toHaveAccessibleDescription(/write a message to reply/i);

    await user.type(box, "Look.");
    expect(within(card).queryByText(/write a message to reply/i)).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Reply" })).toBeEnabled();
  });

  it("dismisses with the message as the reason, and takes the sighting out of the page", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Not now.");
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "dismiss", message: "Not now." });
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("dismisses with no message when the box is empty", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) });
    renderApp(client, "/inbox/routing");

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "dismiss", message: null });
  });

  it("opens the card and shows the description of the issue as Markdown, and closes it again", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting()],
      getIssue: async () => issue({ key: "WT-30", description: "## What\n\nShow the **new** issues." }),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    const region = within(card).getByRole("region", { name: "Description of WT-30" });
    expect(await within(region).findByRole("heading", { name: "What" })).toBeInTheDocument();
    expect(within(region).getByText("new").tagName).toBe("STRONG");
    expect(client.issues.get).toHaveBeenCalledWith("WT-30");
    expect(within(card).getByRole("button", { name: "Hide the issue" })).toHaveAttribute("aria-expanded", "true");

    await user.click(within(card).getByRole("button", { name: "Hide the issue" }));
    expect(within(card).queryByRole("region", { name: "Description of WT-30" })).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Show the issue" })).toHaveAttribute("aria-expanded", "false");
  });

  it("says that the issue has no description", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ sightings: async () => [sighting()], getIssue: async () => issue({ key: "WT-30", description: " " }) });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    expect(await within(card).findByText("The issue has no description.")).toBeInTheDocument();
  });

  it("shows the error when the read of the issue fails, and Reply and Dismiss still work", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      getIssue: () => Promise.reject(new ApiRequestError(404, { error: "issue not found" })),
      decide: async (id) => sighting({ id, status: id === "si1" ? "watched" : "dismissed" }),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Show the issue" }));
    expect(await within(first).findByRole("alert")).toHaveTextContent("Could not load the issue: issue not found");
    await user.type(within(first).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(first).getByRole("button", { name: "Reply" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "reply", message: "Look." });

    const second = screen.getByRole("article", { name: "WT-31 New issue" });
    await user.click(within(second).getByRole("button", { name: "Show the issue" }));
    expect(await within(second).findByRole("alert")).toHaveTextContent("Could not load the issue: issue not found");
    await user.click(within(second).getByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si2", { action: "dismiss", message: null });
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("reads the description each time the card opens", async () => {
    const user = userEvent.setup();
    const descriptions = ["A", "B"];
    const client = fakeClient({
      sightings: async () => [sighting()],
      getIssue: async () => issue({ key: "WT-30", description: descriptions.shift()! }),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    expect(await within(card).findByText("A")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Hide the issue" }));
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    expect(await within(card).findByText("B")).toBeInTheDocument();
    expect(within(card).queryByText("A")).not.toBeInTheDocument();
    expect(client.issues.get).toHaveBeenCalledTimes(2);
  });

  it("shows the second read when the first read of the description ends late", async () => {
    const user = userEvent.setup();
    const reads: ((description: string) => void)[] = [];
    const client = fakeClient({
      sightings: async () => [sighting()],
      getIssue: () => new Promise((resolve) => reads.push((description) => resolve(issue({ key: "WT-30", description })))),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    await user.click(within(card).getByRole("button", { name: "Hide the issue" }));
    await user.click(within(card).getByRole("button", { name: "Show the issue" }));
    expect(reads).toHaveLength(2);
    await act(async () => reads[1]!("Second"));
    expect(await within(card).findByText("Second")).toBeInTheDocument();
    await act(async () => reads[0]!("First"));
    expect(within(card).getByText("Second")).toBeInTheDocument();
    expect(within(card).queryByText("First")).not.toBeInTheDocument();
  });

  it("shows the error when the read of the issue fails with a network error, and Reply and Dismiss still work", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      getIssue: () => Promise.reject(new Error("Failed to fetch")),
      decide: async (id) => sighting({ id, status: id === "si1" ? "watched" : "dismissed" }),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Show the issue" }));
    expect(await within(first).findByRole("alert")).toHaveTextContent("Could not load the issue: Failed to fetch");
    await user.type(within(first).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(first).getByRole("button", { name: "Reply" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "reply", message: "Look." });

    const second = screen.getByRole("article", { name: "WT-31 New issue" });
    await user.click(within(second).getByRole("button", { name: "Show the issue" }));
    expect(await within(second).findByRole("alert")).toHaveTextContent("Could not load the issue: Failed to fetch");
    await user.click(within(second).getByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si2", { action: "dismiss", message: null });
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps the sighting and shows the error when the decision fails", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: () => Promise.reject(new ApiRequestError(500, { error: "the store is locked" })),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Go.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("Could not decide: the store is locked");
    expect(within(card).getByRole("button", { name: "Reply" })).toBeEnabled();
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("Go.");
  });

  it.each([
    [409, "the sighting is already dismissed"],
    [404, "sighting not found"],
  ])("takes the sighting out with no error when the api answers %i to a decision with no message", async (status, error) => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: () => Promise.reject(new ApiRequestError(status, { error })),
    });
    renderApp(client, "/inbox/routing");

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    [404, "Reply", "sighting not found", "WT-30 does not wait for a decision anymore"],
    [409, "Reply", "the sighting is already dismissed", "WT-30 has a decision already"],
    [404, "Dismiss", "sighting not found", "WT-30 does not wait for a decision anymore"],
    [409, "Dismiss", "the sighting is already dismissed", "WT-30 has a decision already"],
  ])("keeps the card and the message, and says why it was not sent, when the api answers %i to %s", async (status, action, error, why) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(status, { error })),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(card).getByRole("button", { name: action }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(`Your message was not sent: ${why}.`);
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("Look.");
    expect(within(card).queryByRole("button", { name: /reply|dismiss/i })).not.toBeInTheDocument();

    // The next load does not have the sighting. The card stays until the user closes it.
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Look.");
    await user.click(within(card).getByRole("button", { name: "Close" }));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
    expect(client.sightings.decide).toHaveBeenCalledTimes(1);
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: action.toLowerCase(), message: "Look." });
  });

  it("does not show the card again when a load took it out before the api answered 409 to a reply", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    let refuse: (err: unknown) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((_, reject) => (refuse = reject)),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();

    await act(async () => refuse(new ApiRequestError(409, { error: "the sighting is already watched" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(screen.getByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps a kept card in its place among the sightings with the same time when a load does not have it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // The three sightings have the same createdAt. The api gives them in this order.
    let open = [sighting({ id: "si2", issue: "WT-31" }), sighting(), sighting({ id: "si3", issue: "WT-32" })];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(409, { error: "the sighting is already dismissed" })),
    });
    renderApp(client, "/inbox/routing");
    const names = () => screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"));

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    await within(card).findByRole("alert");

    // The next load does not have WT-30. Its card stays between WT-31 and WT-32.
    open = [open[0]!, open[2]!];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("Look.");
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
  });

  it("keeps the card and the message, and says that the issue does not wait, when a load does not have the sighting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({ sightings: async () => open });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    // The issue moved to Done, or a decision in another tab came first.
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(within(card).getByRole("alert")).toHaveTextContent(
      "WT-30 does not wait for a decision anymore. Copy the message if you need it.",
    );
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("Look.");
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveAttribute("readonly");
    expect(within(card).queryByRole("button", { name: /reply|dismiss/i })).not.toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "Close" }));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
    expect(client.sightings.decide).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty box", ""],
    ["a blank box", "  "],
  ])("takes the card out with no notice when a load does not have the sighting and the card has %s", async (_, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    renderApp(fakeClient({ sightings: async () => open }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    if (text) await user.type(within(card).getByRole("textbox", { name: "Reply" }), text);
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("takes the card out when the user clears the box before a load does not have the sighting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    renderApp(fakeClient({ sightings: async () => open }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const box = within(card).getByRole("textbox", { name: "Reply" });
    await user.type(box, "Look.");
    await user.clear(box);
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps a card with a message in its place among the sightings with the same time when a load does not have it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // The three sightings have the same createdAt. The api gives them in this order.
    let open = [sighting({ id: "si2", issue: "WT-31" }), sighting(), sighting({ id: "si3", issue: "WT-32" })];
    renderApp(fakeClient({ sightings: async () => open }), "/inbox/routing");
    const names = () => screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"));

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");

    // The next load does not have WT-30. Its card stays between WT-31 and WT-32.
    open = [open[0]!, open[2]!];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(within(card).getByRole("alert")).toHaveTextContent("WT-30 does not wait for a decision anymore.");
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
  });

  it("does not show the card again when a load took it out before the decision failed for another reason", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    let refuse: (err: unknown) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((_, reject) => (refuse = reject)),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(await screen.findByText("No open sightings.")).toBeInTheDocument();

    await act(async () => refuse(new ApiRequestError(500, { error: "the store is locked" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(screen.getByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps the card with its message when a decision failed and a later load does not have the sighting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(500, { error: "the store is locked" })),
    });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    await within(card).findByText("Could not decide: the store is locked");
    open = [];
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(within(card).getByText(/WT-30 does not wait for a decision anymore/)).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: "Reply" })).toHaveValue("Look.");
  });

  it("names the action in flight and disables the card until the api answers", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ sightings: async () => [sighting()], decide: () => new Promise(() => {}) });
    renderApp(client, "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Reply" }), "Go.");
    await user.click(within(card).getByRole("button", { name: "Reply" }));
    expect(within(card).getByRole("button", { name: "Replying…" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Dismiss" })).toBeDisabled();
    expect(within(card).getByRole("textbox", { name: "Reply" })).toBeDisabled();
  });

  it.each([
    [sightingHint(), "dev 0.94"],
    [sightingHint({ pDev: 0.42, answer: "scoping" }), "scoping 0.42"],
    // Rounded down, so a scoping answer does not show the 0.9 of a dev answer.
    [sightingHint({ pDev: 0.899, answer: "scoping" }), "scoping 0.89"],
    [sightingHint({ pDev: 0.8999999, answer: "scoping" }), "scoping 0.89"],
    // 0.29 * 100 is 28.999999999999996 in floating point. The hint shows 0.29, not 0.28.
    [sightingHint({ pDev: 0.29, answer: "scoping" }), "scoping 0.29"],
    [sightingHint({ pDev: 0.57, answer: "scoping" }), "scoping 0.57"],
  ])("shows the Jev hint of the sighting with the answer and pDev, %#", async (hint, text) => {
    renderApp(fakeClient({ sightings: async () => [sighting({ hint })] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const meta = card.firstElementChild as HTMLElement;
    expect(meta).toHaveTextContent(`Jev hint: ${text}`);
  });

  it("tells the cutoff in the text of the hint badge, not in a title tooltip", async () => {
    renderApp(fakeClient({ sightings: async () => [sighting({ hint: sightingHint() })] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const badge = card.querySelector(".sighting-hint");
    expect(badge).toHaveTextContent("Jev hint: dev 0.94 (dev only when P(dev) is 0.9 or more)");
    expect(badge).not.toHaveAttribute("title");
    expect(within(badge as HTMLElement).getByText("(dev only when P(dev) is 0.9 or more)", { exact: false })).toHaveClass("visually-hidden");
  });

  it("shows no Jev hint when the sighting has no hint", async () => {
    renderApp(fakeClient({ sightings: async () => [sighting({ hint: null })] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    expect(card).not.toHaveTextContent("Jev hint");
    expect(card.querySelector(".sighting-hint")).toBeNull();
  });

  it("shows only the issue key when the sighting has no issue title and status", async () => {
    renderApp(fakeClient({ sightings: async () => [sighting({ issueTitle: null, issueStatus: null })] }), "/inbox/routing");

    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    const meta = card.firstElementChild as HTMLElement;
    expect(within(meta).getByRole("link", { name: "WT-30" })).toBeInTheDocument();
    expect(meta).not.toHaveTextContent("Show the new issues in the inbox");
    expect(meta).not.toHaveTextContent("Todo");
  });

  it("names the actions with the issue key through the group of the card", async () => {
    renderApp(fakeClient({ sightings: async () => [sighting()] }), "/inbox/routing");

    const group = await screen.findByRole("group", { name: "Decide on WT-30" });
    expect(within(group).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Reply"]);
  });

  it("moves the focus to the next sighting after a decision, and to the page title after the last", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      decide: async (id) => sighting({ id, status: "dismissed" }),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getByRole("article", { name: "WT-31 New issue" })).toHaveFocus());

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Routing" })).toHaveFocus());
  });

  it("moves the focus to the same sighting again when a second decision picks it", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      sightings: async () => [
        sighting(),
        sighting({ id: "si2", issue: "WT-31" }),
        sighting({ id: "si3", issue: "WT-32" }),
      ],
      decide: async (id) => sighting({ id, status: "dismissed" }),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    const middle = screen.getByRole("article", { name: "WT-31 New issue" });
    await waitFor(() => expect(middle).toHaveFocus());

    // The last card has no card after it, so the focus goes back to the card before it.
    const last = screen.getByRole("article", { name: "WT-32 New issue" });
    await user.click(within(last).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "WT-32 New issue" })).not.toBeInTheDocument());
    await waitFor(() => expect(middle).toHaveFocus());
  });

  it("keeps the focus in another card when the user went there while the decision was in flight", async () => {
    const user = userEvent.setup();
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    const second = screen.getByRole("article", { name: "WT-31 New issue" });
    const box = within(second).getByRole("textbox", { name: "Reply" });
    await user.click(box);
    expect(box).toHaveFocus();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await waitFor(() => expect(screen.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument());
    expect(box).toHaveFocus();
  });

  it("does not move the focus when a load took the decided card out during the decision", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const a = sighting();
    const b = sighting({ id: "si2", issue: "WT-31" });
    let open = [a, b];
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [b];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(document.body).toHaveFocus();
  });

  it("moves the focus to a sighting of the latest list when a load changed it during the decision", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const a = sighting();
    const b = sighting({ id: "si2", issue: "WT-31" });
    const c = sighting({ id: "si3", issue: "WT-32" });
    let open = [a, b, c];
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    renderApp(client, "/inbox/routing");

    const first = await screen.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    // A decision in another tab takes WT-31 out before this decision ends.
    open = [a, c];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.queryByRole("article", { name: "WT-31 New issue" })).not.toBeInTheDocument();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await waitFor(() => expect(screen.getByRole("article", { name: "WT-32 New issue" })).toHaveFocus());
  });
});

describe("the disk hold on the questions page", () => {
  const GIB = 1024 ** 3;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const disks = [
    { path: "/var/lib/docker", free: GIB, size: 100 * GIB, error: null },
    { path: "/", free: 2 * GIB, size: 100 * GIB, error: null },
  ];
  const held = (over: { held?: boolean; reportedAt?: string } = {}) => ({
    report: { minFree: 5 * GIB, disks, held: true, reportedAt: ago(60_000), ...over },
  });
  const hold = () => screen.queryByText(/Disk space is low/);
  const page = async (more: Parameters<typeof fakeClient>[0]) => {
    renderApp(fakeClient({ runs: async () => [run()], open: async () => [question()], ...more }), "/inbox/questions");
    await screen.findByRole("article", { name: "Which store holds agent messages?" });
  };

  it("names the low disks, says that an answer waits, and links to the Dashboard", async () => {
    await page({ disk: async () => held() });
    const line = (await screen.findByText(/Disk space is low/)).closest("p")!;
    expect(line).toHaveTextContent(
      "Disk space is low: /var/lib/docker and / have less than 5.0 GiB free. No run starts or resumes, so a sent message or an answer waits until there is space again. See the Dashboard.",
    );
    expect(line.closest("[role=status]")).not.toBeNull();
    expect(within(line).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/");
  });

  it("shows no line when the runner does not hold the runs", async () => {
    const disk = vi.fn(async () => held({ held: false }));
    await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold()).toBeNull();
  });

  it("shows no line for an old report", async () => {
    const disk = vi.fn(async () => held({ reportedAt: ago(10 * 60_000) }));
    await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold()).toBeNull();
  });

  it("shows no line when the load fails", async () => {
    const disk = vi.fn(async (): Promise<never> => {
      throw new Error("down");
    });
    await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(hold()).toBeNull();
  });

  it("polls no disk report and shows no line with no open questions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    renderApp(fakeClient({ runs: async () => [run()], open: async () => [], disk }), "/inbox/questions");
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(disk).not.toHaveBeenCalled();
    expect(hold()).toBeNull();
  });

  it("shows the line in a status that is in the page before the hold starts", async () => {
    let resolve: (value: ReturnType<typeof held>) => void = () => {};
    await page({ disk: () => new Promise((r) => (resolve = r)) });
    const before = screen.queryAllByRole("status");
    await act(async () => resolve(held()));
    const line = (await screen.findByText(/Disk space is low/)).closest("p")!;
    expect(before).toContain(line.closest("[role=status]"));
  });

  it("removes the line when a poll clears the hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = held();
    await page({ disk: async () => state });
    expect(await screen.findByText(/Disk space is low/)).toBeInTheDocument();
    state = held({ held: false });
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(hold()).toBeNull();
  });
});
