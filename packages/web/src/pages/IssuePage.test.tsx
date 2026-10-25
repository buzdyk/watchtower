import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { question, run, session, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const part = (name: string) => screen.getByRole("region", { name });

const answered = question({
  id: "q2",
  issue: "WT-86",
  sessionId: null,
  question: "Which port?",
  status: "answered",
  answer: { optionKey: null, text: "Use 8100.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z" },
});

function issueClient() {
  return fakeClient({
    open: async () => [question({ issue: "WT-86", sessionId: null })],
    answered: async () => [answered],
    sessions: async () => [
      session({ issue: "WT-86", summary: "Reading the API routes" }),
      session({ id: "s9", issue: "WT-86", kind: "review", status: "done", summary: "Reviewed PR 7" }),
    ],
    runs: async () => [run({ issue: "WT-86", status: "running", sessionId: "s1" })],
    watches: async () => [watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }), watch({ issue: "WT-86" })],
    answer: async () => question({ issue: "WT-86", status: "answered" }),
  });
}

describe("issue page", () => {
  it("shows the open and answered questions and the runs of the issue, each run with its session", async () => {
    const client = issueClient();
    renderApp(client, "/issues/WT-86");
    expect(await screen.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in Linear" })).toHaveAttribute(
      "href",
      "https://linear.app/vibegarage/issue/WT-86",
    );

    await within(part("Open questions")).findByRole("radio", { name: /SQLite file/ });
    expect(within(part("Answered questions")).getByRole("article", { name: "Which port?" })).toHaveTextContent(
      "Use 8100.",
    );
    // One card for the run and its session, then the session that has no run.
    const cards = within(part("Runs")).getAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["WT-86 scoping", "WT-86 review"]);
    expect(cards[0]).toHaveTextContent("Reading the API routes");
    expect(within(cards[0]!).getByRole("img", { name: /^Unhealthy, last heartbeat/ })).toBeInTheDocument();
    expect(cards[1]).toHaveTextContent("Reviewed PR 7");
    expect(screen.queryByRole("region", { name: "Sessions" })).not.toBeInTheDocument();

    expect(client.questions.list).toHaveBeenCalledWith({ status: "open", issue: "WT-86" });
    expect(client.questions.list).toHaveBeenCalledWith({ status: "answered", issue: "WT-86" });
    expect(client.sessions.list).toHaveBeenCalledWith({ issue: "WT-86" });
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
    client.watches.get.mockResolvedValue({ ...watch({ id: "w2", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, runs: [] });
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "implementation" });
    expect(client.watches.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "WT-86 watch" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w2");
  });

  it("starts a watch on the issue with a dev run when the issue has no watch", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "implementation" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, runs: [] }),
    });
    renderApp(client, "/issues/WT-86");
    await screen.findByText("No watches on this issue.");
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.runs.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "WT-86 watch" })).toBeInTheDocument();
  });

  it("starts a dev run in a new watch when the newest watch of the issue is done", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86", doneAt: "2026-10-22T10:00:00.000Z" })],
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "implementation" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, runs: [] }),
    });
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.runs.create).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "WT-86 watch" })).toBeInTheDocument();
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
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, latestRunUnstarted: false, runs: [] }),
    });
    client.runs.create.mockRejectedValue(new ApiRequestError(409, { error: "the watch is done" }));
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "implementation" });
    expect(await screen.findByRole("heading", { name: "WT-86 watch" })).toBeInTheDocument();
    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "implementation" });
    expect(client.watches.get).toHaveBeenCalledWith("w9");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the API message of a 409 that is not a done watch, and starts no new watch", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.runs.create.mockRejectedValue(
      new ApiRequestError(409, { error: "issue WT-86 already has a queued or running run" }),
    );
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: issue WT-86 already has a queued or running run",
    );
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the API message when the dev run does not start", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    client.runs.create.mockRejectedValue(new Error("the watch already has a queued or running run"));
    renderApp(client, "/issues/WT-86");
    await screen.findByRole("region", { name: "Watches" });
    await user.click(screen.getByRole("button", { name: "Start dev run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: the watch already has a queued or running run",
    );
    expect(screen.getByRole("button", { name: "Start dev run" })).toBeEnabled();
  });

  it("answers an open question and takes it out of the open list", async () => {
    const user = userEvent.setup();
    const client = issueClient();
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "linear", text: null });
    await waitFor(() =>
      expect(within(part("Open questions")).getByText("No open questions on this issue.")).toBeInTheDocument(),
    );
  });

  it("shows the answered question in the answered list before the next poll", async () => {
    const user = userEvent.setup();
    // After the answer, a poll does not resolve, so only the answer can fill the answered list.
    let sent = false;
    const load = <T,>(value: T) => (sent ? new Promise<T>(() => {}) : Promise.resolve(value));
    const client = fakeClient({
      open: () => load([question({ issue: "WT-86", sessionId: null })]),
      answered: () => load([answered]),
      answer: async () => {
        sent = true;
        return question({
          issue: "WT-86",
          sessionId: null,
          status: "answered",
          answer: { optionKey: "linear", text: null, answeredBy: "user", answeredAt: "2026-10-22T10:00:00.000Z" },
        });
      },
    });
    renderApp(client, "/issues/WT-86");
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    const card = await within(part("Answered questions")).findByRole("article", {
      name: "Which store holds agent messages?",
    });
    expect(card).toHaveTextContent("Linear agent sessions");
    expect(within(part("Answered questions")).getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual([
      "Which store holds agent messages?",
      "Which port?",
    ]);
  });

  it("takes the answered question out of the Questions count", async () => {
    const user = userEvent.setup();
    renderApp(issueClient(), "/issues/WT-86");
    const questions = screen.getByRole("link", { name: /^Questions/ });
    await waitFor(() => expect(questions).toHaveTextContent("1 open"));
    const open = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(questions).not.toHaveTextContent("open"));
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
    expect(links).toHaveLength(4);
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
