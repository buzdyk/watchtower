import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { question, run, watch } from "../test/fixtures.ts";
import { REFRESH_MS } from "../usePolling.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const part = (name: string) => screen.getByRole("region", { name });

const answered = question({
  id: "q2",
  issue: "WT-86",
  runId: "r2",
  question: "Which port?",
  status: "answered",
  answer: { optionKey: null, text: "Use 8100.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z" },
});

function issueClient() {
  return fakeClient({
    open: async () => [question({ issue: "WT-86" })],
    answered: async () => [answered],
    runs: async () => [
      run({ issue: "WT-86", status: "running", lastHeartbeatAt: new Date().toISOString() }),
      run({ id: "r2", watchId: "w2", issue: "WT-86", status: "done" }),
    ],
    watches: async () => [watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }), watch({ issue: "WT-86" })],
    answer: async () => question({ issue: "WT-86", status: "answered" }),
  });
}

describe("issue page", () => {
  it("shows the open and answered questions and the runs of the issue", async () => {
    const client = issueClient();
    renderApp(client, "/issues/WT-86");
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in Linear" })).toHaveAttribute(
      "href",
      "https://linear.app/vibegarage/issue/WT-86",
    );

    await screen.findByRole("region", { name: "Open questions" });
    expect(within(part("Open questions")).getByRole("article", { name: "Which store holds agent messages?" })).toBeInTheDocument();
    expect(within(part("Answered questions")).getByRole("article", { name: "Which port?" })).toHaveTextContent(
      "Use 8100.",
    );
    const card = within(part("Runs")).getAllByRole("article", { name: "WT-86 scoping" })[0]!;
    expect(card).toHaveTextContent("running");
    expect(within(card).getByRole("img", { name: /^Healthy, last heartbeat/ })).toBeInTheDocument();

    expect(client.questions.list).toHaveBeenCalledWith({ status: "open", issue: "WT-86" });
    expect(client.questions.list).toHaveBeenCalledWith({ status: "answered", issue: "WT-86" });
    expect(client.runs.list).toHaveBeenCalledWith({ issue: "WT-86" });
  });

  it("lists the watches of the issue, with links to their pages", async () => {
    const client = issueClient();
    renderApp(client, "/issues/WT-86");
    const watches = await screen.findByRole("region", { name: "Watches" });
    expect(within(watches).getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual([
      "/watches/w2",
      "/watches/w1",
    ]);
    expect(within(watches).getAllByRole("link")[0]).toHaveTextContent(/^Watch started /);
    expect(client.watches.list).toHaveBeenCalledWith({ issue: "WT-86" });
  });

  it("shows a done badge on a done watch", async () => {
    renderApp(
      fakeClient({
        watches: async () => [
          watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }),
          watch({ issue: "WT-86", doneAt: "2026-10-20T12:00:00.000Z" }),
        ],
      }),
      "/issues/WT-86",
    );
    const [open, done] = within(await screen.findByRole("region", { name: "Watches" })).getAllByRole("listitem");
    expect(open).not.toHaveTextContent(/done/);
    expect(done).toHaveTextContent(/^Watch started .+ done$/);
    // The badge is outside the link, so the underline of the link ends at the date. It describes the link.
    const link = within(done!).getByRole("link");
    expect(link).not.toHaveTextContent(/done/);
    expect(link).toHaveAccessibleDescription("done");
    expect(within(open!).getByRole("link")).not.toHaveAccessibleDescription();
  });

  it("starts a dev run in the newest watch of the issue and opens the watch", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.runs.create.mockResolvedValue(run({ id: "r9", watchId: "w2", issue: "WT-86", kind: "implementation" }));
    client.watches.get.mockResolvedValue({ ...watch({ id: "w2", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, suggestions: [], runs: [] });
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "implementation" });
    expect(client.watches.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w2");
  });

  it("starts a watch on the issue with a dev run when the issue has no watch", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "implementation" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, suggestions: [], runs: [] }),
    });
    renderApp(client, "/issues/WT-86");
    await screen.findByText("No watches on this issue.");
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.runs.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
  });

  it("starts a dev run in a new watch when the newest watch of the issue is done", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86", doneAt: "2026-10-22T10:00:00.000Z" })],
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "implementation" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, suggestions: [], runs: [] }),
    });
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.runs.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w9");
  });

  it("starts a dev run in a new watch when another tab marked the watch done after the list loaded", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86" })],
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "implementation" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, suggestions: [], runs: [] }),
    });
    client.runs.create.mockRejectedValue(new ApiRequestError(409, { error: "the watch is done" }));
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "implementation" });
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.watches.get).toHaveBeenCalledWith("w9");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the API message of a 409 that is not a done watch, and starts no new watch", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.runs.create.mockRejectedValue(
      new ApiRequestError(409, { error: "issue WT-86 already has a queued, running, waiting or interrupted run" }),
    );
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: issue WT-86 already has a queued, running, waiting or interrupted run",
    );
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the API message when the dev run does not start", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.runs.create.mockRejectedValue(new Error("the watch already has a queued, running, waiting or interrupted run"));
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: the watch already has a queued, running, waiting or interrupted run",
    );
    expect(screen.getByRole("button", { name: "Start dev run" })).toBeEnabled();
  });

  it("links an open question to the chat of its watch, with no form", async () => {
    renderApp(issueClient(), "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).getByRole("heading", { level: 3 })).toHaveTextContent("Which store holds agent messages?");
    expect(within(open).getAllByRole("link").map((l) => l.textContent)).toEqual(["Answer in the chat"]);
    expect(within(open).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
    expect(within(open).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(open).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(open).queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
  });

  it("opens the watch chat from an open question", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.watches.get.mockResolvedValue({ ...watch({ issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, suggestions: [], runs: [] });
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(open).getByRole("link", { name: "Answer in the chat" }));
    expect(await screen.findByRole("log", { name: "Chat" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Open questions" })).not.toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w1");
  });

  it("shows an answered question with its answer and a link to the chat of its watch", async () => {
    renderApp(issueClient(), "/issues/WT-86");
    const card = await within(await screen.findByRole("region", { name: "Answered questions" })).findByRole("article", {
      name: "Which port?",
    });
    expect(card).toHaveTextContent("Which port?");
    expect(card).toHaveTextContent("Use 8100.");
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/watches/w2");
  });

  it("links a question to the chat of a run on another issue key, by the ID of the run", async () => {
    // The issue moved to WT-86. Its questions moved, but its busy run r1 stayed on the old key.
    const client = fakeClient({
      open: async () => [question({ issue: "WT-86", runId: "r1" })],
      answered: async () => [{ ...answered, runId: "r1" }],
      getRun: async (id) => run({ id, watchId: "w1", issue: "WT-12", status: "running" }),
    });
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
    const card = screen.getByRole("article", { name: "Which port?" });
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/watches/w1");
    expect(client.runs.get).toHaveBeenCalledTimes(1);
    expect(client.runs.get).toHaveBeenCalledWith("r1");
    // The run is not a run of the issue, so the Runs part does not show it.
    expect(within(part("Runs")).getByText("No runs on this issue.")).toBeInTheDocument();
  });

  it("gives a question whose run is not found no chat link and no issue page link", async () => {
    renderApp(
      fakeClient({
        open: async () => [question({ issue: "WT-86", runId: "r-gone" })],
        answered: async () => [{ ...answered, runId: "r-gone" }],
      }),
      "/issues/WT-86",
    );
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).queryByRole("link")).not.toBeInTheDocument();
    const card = screen.getByRole("article", { name: "Which port?" });
    expect(within(card).queryByRole("link", { name: /chat|issue page/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("gets a run that is not found, or that is found, by its ID only once over two polls", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = fakeClient({
      open: async () => [question({ issue: "WT-86", runId: "r1" })],
      answered: async () => [{ ...answered, runId: "r-gone" }],
      getRun: async (id) => {
        if (id === "r-gone") throw new ApiRequestError(404, { error: "run not found" });
        return run({ id, watchId: "w1", issue: "WT-12", status: "running" });
      },
    });
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    // Two polls of the page, each with a list of the open and of the answered questions.
    expect(client.questions.list.mock.calls.filter(([p]) => p?.issue === "WT-86")).toHaveLength(4);
    expect(client.runs.get).toHaveBeenCalledTimes(2);
    expect(client.runs.get).toHaveBeenCalledWith("r1");
    expect(client.runs.get).toHaveBeenCalledWith("r-gone");
    expect(within(open).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
    const card = screen.getByRole("article", { name: "Which port?" });
    expect(within(card).queryByRole("link", { name: /chat/ })).not.toBeInTheDocument();
  });

  it("does not get by its ID a run of a question that is in the runs of the issue", async () => {
    const client = issueClient();
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).getByRole("link", { name: "Answer in the chat" })).toHaveAttribute("href", "/watches/w1");
    expect(client.runs.get).not.toHaveBeenCalled();
  });

  it("shows the error state when the run of a question does not load", async () => {
    renderApp(
      fakeClient({
        open: async () => [question({ issue: "WT-86", runId: "r1" })],
        getRun: () => Promise.reject(new Error("HTTP 500")),
      }),
      "/issues/WT-86",
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });

  it("shows the empty state of each part", async () => {
    renderApp(fakeClient(), "/issues/WT-86");
    expect(await screen.findByText("No open questions on this issue.")).toBeInTheDocument();
    expect(screen.getByText("No answered questions on this issue.")).toBeInTheDocument();
    expect(screen.getByText("No runs on this issue.")).toBeInTheDocument();
    expect(screen.getByText("No watches on this issue.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")) }), "/issues/WT-86");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });

  it("shows page not found for a key that is not an issue key", async () => {
    renderApp(fakeClient(), "/issues/nope");
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  });

  it("puts the question titles one level below the part titles", async () => {
    renderApp(issueClient(), "/issues/WT-86");
    await screen.findByRole("region", { name: "Runs" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Watches",
      "Open questions",
      "Answered questions",
      "Runs",
    ]);
    expect(
      within(part("Open questions")).getByRole("heading", { level: 3, name: "Which store holds agent messages?" }),
    ).toBeInTheDocument();
    expect(within(part("Answered questions")).getByRole("heading", { level: 3, name: "Which port?" })).toBeInTheDocument();
  });

  it("marks each issue link on the issue page as the current page", async () => {
    renderApp(issueClient(), "/issues/WT-86");
    await screen.findByRole("region", { name: "Runs" });
    const links = screen.getAllByRole("link", { name: "WT-86" });
    // The answered question and the two runs. The open question has no issue link.
    expect(links).toHaveLength(3);
    for (const link of links) expect(link).toHaveAttribute("aria-current", "page");
  });

  it("opens from the issue key of an inbox card", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient({ all: async () => [question({ issue: "WT-86" })] }), "/inbox/events");
    const card = await screen.findByRole("article", { name: "WT-86 Agent asks: Which store holds agent messages?" });
    const link = within(card).getByRole("link", { name: "WT-86" });
    expect(link).not.toHaveAttribute("aria-current");
    await user.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
  });
});

describe("ADR of a decision", () => {
  const adrFile = "https://github.com/buzdyk/watchtower/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md";
  const adrPr = "https://github.com/buzdyk/watchtower/pull/12";

  function adrClient(adr: string | null) {
    let current = { ...answered, adr };
    return fakeClient({
      answered: async () => [current],
      update: async (id, input) => {
        current = { ...current, id, adr: input.adr };
        return current;
      },
    });
  }

  const decisionCard = async () => screen.findByRole("article", { name: "Which port?" });

  it("shows the ADR as a link that opens in a new tab, with the URL as href", async () => {
    renderApp(adrClient(adrFile), "/issues/WT-86");
    const link = within(await decisionCard()).getByRole("link", { name: "0005-watch-tower-is-full-typescript.md" });
    expect(link).toHaveAttribute("href", adrFile);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
  });

  it("shows a PR link as owner/repo and its number", async () => {
    renderApp(adrClient(adrPr), "/issues/WT-86");
    const link = within(await decisionCard()).getByRole("link", { name: "buzdyk/watchtower#12" });
    expect(link).toHaveAttribute("href", adrPr);
  });

  it("shows a PR of a second repo with its own owner/repo", async () => {
    const url = "https://github.com/buzdyk/rental-ledger/pull/12";
    renderApp(adrClient(url), "/issues/WT-86");
    const link = within(await decisionCard()).getByRole("link", { name: "buzdyk/rental-ledger#12" });
    expect(link).toHaveAttribute("href", url);
  });

  it("shows a URL that is not on GitHub as the full URL", async () => {
    const url = "https://example.com/adr/5";
    renderApp(adrClient(url), "/issues/WT-86");
    expect(within(await decisionCard()).getByRole("link", { name: url })).toHaveAttribute("href", url);
  });

  it("shows a decision whose ADR URL has a bad percent escape", async () => {
    const url = "https://github.com/a/b/blob/main/docs/adrs/100%.md";
    renderApp(adrClient(url), "/issues/WT-86");
    const link = within(await decisionCard()).getByRole("link", { name: "100%.md" });
    expect(link).toHaveAttribute("href", url);
  });

  it("gives the focus back to the button and announces the result after Cancel, Save and Remove", async () => {
    const user = userEvent.setup();
    renderApp(adrClient(adrFile), "/issues/WT-86");
    const card = await decisionCard();
    await user.click(within(card).getByRole("button", { name: "Change" }));
    await user.click(within(card).getByRole("button", { name: "Cancel" }));
    expect(within(card).getByRole("button", { name: "Change" })).toHaveFocus();

    await user.click(within(card).getByRole("button", { name: "Change" }));
    const field = within(card).getByRole("textbox", { name: "ADR URL" });
    await user.clear(field);
    await user.type(field, adrPr);
    await user.click(within(card).getByRole("button", { name: "Save" }));
    expect(await within(card).findByRole("button", { name: "Change" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("ADR linked.");

    await user.click(within(card).getByRole("button", { name: "Change" }));
    await user.click(within(card).getByRole("button", { name: "Remove" }));
    expect(await within(card).findByRole("button", { name: "Link ADR" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("ADR removed.");
  });

  it("announces a second link again: the status is empty while the form is open", async () => {
    const user = userEvent.setup();
    renderApp(adrClient(null), "/issues/WT-86");
    const card = await decisionCard();
    for (const adr of [adrFile, adrPr]) {
      await user.click(within(card).getByRole("button", { name: /^(Link ADR|Change)$/ }));
      expect(within(card).getByRole("status")).toHaveTextContent(/^$/);
      const field = within(card).getByRole("textbox", { name: "ADR URL" });
      await user.clear(field);
      await user.type(field, adr);
      await user.click(within(card).getByRole("button", { name: "Save" }));
      await within(card).findByRole("button", { name: "Change" });
      expect(within(card).getByRole("status")).toHaveTextContent("ADR linked.");
    }
  });

  it("sets the ADR of a decision without one", async () => {
    const user = userEvent.setup();
    const client = adrClient(null);
    renderApp(client, "/issues/WT-86");
    const card = await decisionCard();
    expect(card).toHaveTextContent("ADRNone");
    await user.click(within(card).getByRole("button", { name: "Link ADR" }));
    await user.type(within(card).getByRole("textbox", { name: "ADR URL" }), adrPr);
    await user.click(within(card).getByRole("button", { name: "Save" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: adrPr });
    expect(await within(card).findByRole("link", { name: "buzdyk/watchtower#12" })).toHaveAttribute("href", adrPr);
    expect(within(card).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("changes the ADR", async () => {
    const user = userEvent.setup();
    const client = adrClient(adrFile);
    renderApp(client, "/issues/WT-86");
    const card = await decisionCard();
    await user.click(within(card).getByRole("button", { name: "Change" }));
    const field = within(card).getByRole("textbox", { name: "ADR URL" });
    expect(field).toHaveValue(adrFile);
    await user.clear(field);
    await user.type(field, adrPr);
    await user.click(within(card).getByRole("button", { name: "Save" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: adrPr });
    expect(await within(card).findByRole("link", { name: "buzdyk/watchtower#12" })).toBeInTheDocument();
  });

  it("clears the ADR", async () => {
    const user = userEvent.setup();
    const client = adrClient(adrFile);
    renderApp(client, "/issues/WT-86");
    const card = await decisionCard();
    await user.click(within(card).getByRole("button", { name: "Change" }));
    await user.click(within(card).getByRole("button", { name: "Remove" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: null });
    expect(await within(card).findByRole("button", { name: "Link ADR" })).toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: /0005/ })).not.toBeInTheDocument();
  });

  it("shows the 400 error and keeps the field open", async () => {
    const user = userEvent.setup();
    const client = adrClient(null);
    client.questions.update.mockRejectedValue(
      new ApiRequestError(400, { error: "validation failed", issues: [{ path: "adr", message: "an http or https URL" }] }),
    );
    renderApp(client, "/issues/WT-86");
    const card = await decisionCard();
    await user.click(within(card).getByRole("button", { name: "Link ADR" }));
    const field = within(card).getByRole("textbox", { name: "ADR URL" });
    await user.type(field, "0005");
    await user.click(within(card).getByRole("button", { name: "Save" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: "0005" });
    expect(await within(card).findByRole("alert")).toHaveTextContent("Could not save the ADR: adr: an http or https URL");
    expect(field).toHaveValue("0005");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(within(card).getByRole("button", { name: "Save" })).toBeEnabled();
  });
});
