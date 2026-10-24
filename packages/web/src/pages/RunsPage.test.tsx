import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { question, run, session, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const promptBox = () => screen.getByRole("textbox", { name: "Prompt" });
const keyField = () => screen.getByRole("textbox", { name: "Issue key" });
const advanced = () => screen.getByRole("button", { name: "Advanced ›" });
const start = () => screen.getByRole("button", { name: "Start watch" });
const started = (issue: string | null, prompt = "") => ({
  watch: watch({ id: "w9", issue }),
  run: run({ id: "r9", watchId: "w9", issue, prompt }),
});

// The page of the new watch.
function onWatchPage(client: ReturnType<typeof fakeClient>, issue: string | null) {
  client.watches.get.mockResolvedValue({ ...watch({ id: "w9", issue }), messageWaits: false, runs: [] });
}

describe("start form", () => {
  it("hides the issue key until the user clicks Advanced, and has no kind select", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient(), "/runs");
    await screen.findByText("No runs yet.");
    expect(promptBox()).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Issue key" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(advanced()).toHaveAttribute("aria-expanded", "false");

    await user.click(advanced());
    expect(advanced()).toHaveAttribute("aria-expanded", "true");
    expect(keyField()).toBeVisible();
  });

  it("starts a watch without an issue from a prompt and opens its page", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createWatch: async () => started(null, "Look into the logs") });
    onWatchPage(client, null);
    renderApp(client, "/runs");
    await user.type(promptBox(), "Look into the logs");
    await user.click(start());

    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Look into the logs", issue: null });
    expect(await screen.findByRole("heading", { name: "Watch" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w9");
  });

  it("starts a watch on an issue without a prompt, with the key trimmed and upper-cased", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createWatch: async () => started("WT-40") });
    onWatchPage(client, "WT-40");
    renderApp(client, "/runs");
    await user.click(advanced());
    await user.type(keyField(), "  wt-40 ");
    await user.click(start());

    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "", issue: "WT-40" });
    expect(await screen.findByRole("heading", { name: "WT-40 watch" })).toBeInTheDocument();
  });

  it("starts a watch on an issue with a prompt", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createWatch: async () => started("WT-40", "Keep it small") });
    onWatchPage(client, "WT-40");
    renderApp(client, "/runs");
    await user.type(promptBox(), "Keep it small");
    await user.click(advanced());
    await user.type(keyField(), "WT-40");
    await user.click(start());
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Keep it small", issue: "WT-40" });
  });

  it("shows an error on the prompt box without a prompt and an issue key, and sends nothing", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    renderApp(client, "/runs");
    await user.type(promptBox(), "   ");
    await user.click(start());

    expect(promptBox()).toBeInvalid();
    expect(promptBox()).toHaveAccessibleDescription("write a prompt, or give an issue key");
    expect(promptBox()).toHaveFocus();
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the 400 of the API on the prompt box", async () => {
    const user = userEvent.setup();
    const error = new ApiRequestError(400, {
      error: "validation failed",
      issues: [{ path: "prompt", message: "write a prompt, or give an issue key" }],
    });
    renderApp(fakeClient({ createWatch: () => Promise.reject(error) }), "/runs");
    await user.type(promptBox(), "Look into it");
    await user.click(start());
    await waitFor(() => expect(promptBox()).toBeInvalid());
    expect(promptBox()).toHaveAccessibleDescription("write a prompt, or give an issue key");
    expect(promptBox()).toHaveFocus();
  });

  it("shows the message next to an invalid key and sends nothing", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    renderApp(client, "/runs");
    await user.click(advanced());
    await user.type(keyField(), "WT 12");
    await user.click(start());

    expect(keyField()).toBeInvalid();
    expect(keyField()).toHaveAccessibleDescription("Linear issue key, for example WT-12");
    expect(keyField()).toHaveFocus();
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("sends no issue key when the user closes Advanced", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createWatch: async () => started(null, "Look into the logs") });
    onWatchPage(client, null);
    renderApp(client, "/runs");
    await user.click(advanced());
    await user.type(keyField(), "WT-12");
    await user.click(advanced());
    await user.type(promptBox(), "Look into the logs");
    await user.click(start());
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Look into the logs", issue: null });
  });

  it("shows the API message on a 409 and keeps the key", async () => {
    const user = userEvent.setup();
    const message = "issue WT-12 already has a queued or running run";
    renderApp(
      fakeClient({ createWatch: () => Promise.reject(new ApiRequestError(409, { error: message })) }),
      "/runs",
    );
    await user.click(advanced());
    await user.type(keyField(), "WT-12");
    await user.click(start());

    const form = screen.getByRole("form", { name: "Start a watch" });
    expect(await within(form).findByRole("alert")).toHaveTextContent(message);
    expect(keyField()).toHaveValue("WT-12");
  });
});

describe("runs list", () => {
  it("shows each status with its time, links and error, newest first", async () => {
    const sessionId = "s7";
    renderApp(
      fakeClient({
        runs: async () => [
          run({ id: "q", issue: "WT-1", createdAt: minutesAgo(2) }),
          run({
            id: "r",
            issue: "WT-2",
            kind: "implementation",
            status: "running",
            sessionId,
            createdAt: minutesAgo(10),
            claimedAt: minutesAgo(3),
          }),
          run({
            id: "d",
            issue: "WT-3",
            kind: null,
            status: "done",
            sessionId: "s8",
            prUrl: "https://github.com/acme/repo/pull/5",
            createdAt: "2026-10-20T09:00:00.000Z",
            claimedAt: "2026-10-20T10:00:00.000Z",
            updatedAt: "2026-10-20T10:42:00.000Z",
          }),
          run({
            id: "f",
            issue: "WT-4",
            status: "failed",
            error: "worktree already exists",
            createdAt: "2026-10-19T09:00:00.000Z",
            claimedAt: "2026-10-19T09:00:00.000Z",
            updatedAt: "2026-10-19T09:00:30.000Z",
          }),
        ],
      }),
      "/runs",
    );

    const cards = await screen.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([
      "WT-1 scoping",
      "WT-2 implementation",
      "WT-3 from status",
      "WT-4 scoping",
    ]);
    const [queued, running, done, failed] = cards as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];

    expect(within(queued).getByText("queued")).toBeInTheDocument();
    expect(within(queued).getByText(/^Queued for 2m/)).toBeInTheDocument();
    expect(within(queued).getByRole("link", { name: "WT-1" })).toHaveAttribute(
      "href",
      "/issues/WT-1",
    );

    expect(within(running).getByText("running")).toBeInTheDocument();
    expect(within(running).getByText(/^Running for 3m/)).toBeInTheDocument();

    expect(within(done).getByText("done")).toBeInTheDocument();
    expect(within(done).getByText("Ran for 42m 0s")).toBeInTheDocument();
    const pr = within(done).getByRole("link", { name: "Pull request" });
    expect(pr).toHaveAttribute("href", "https://github.com/acme/repo/pull/5");
    expect(pr).toHaveAttribute("target", "_blank");

    expect(within(failed).getByText("failed")).toBeInTheDocument();
    expect(within(failed).getByText("Failed after 30s")).toBeInTheDocument();
    expect(within(failed).getByText("worktree already exists")).toBeInTheDocument();
  });

  it("shows the session summary, the last heartbeat and the decisions of a run", async () => {
    const answered = { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T11:00:00.000Z" };
    renderApp(
      fakeClient({
        runs: async () => [
          run({ status: "running", sessionId: "s1", createdAt: minutesAgo(6), claimedAt: minutesAgo(5) }),
          run({ id: "r2", issue: "WT-2", createdAt: minutesAgo(10) }),
        ],
        sessions: async () => [session({ summary: "Writing the spec.", lastHeartbeatAt: minutesAgo(1) })],
        answered: async () => [
          question({ id: "q1", status: "answered", answer: answered }),
          question({ id: "q2", status: "answered", answer: answered }),
          question({ id: "q3", sessionId: "other", status: "answered", answer: answered }),
        ],
      }),
      "/runs",
    );
    const [withSession, queued] = (await screen.findAllByRole("article")) as [HTMLElement, HTMLElement];
    expect(within(withSession).getByText("Writing the spec.")).toBeInTheDocument();
    expect(within(withSession).getByText(/^Running for 5m/)).toHaveTextContent(
      /^Running for 5m \d+s · last heartbeat 1 minute ago · 2 decisions$/,
    );
    expect(within(queued).queryByText(/heartbeat|decision/)).not.toBeInTheDocument();
  });

  it("shows no heartbeat once the run is done", async () => {
    renderApp(
      fakeClient({
        runs: async () => [run({ status: "done", sessionId: "s1", claimedAt: minutesAgo(5), updatedAt: minutesAgo(1) })],
        sessions: async () => [session()],
      }),
      "/runs",
    );
    const card = await screen.findByRole("article");
    expect(within(card).getByText(/^Ran for/)).toHaveTextContent(/^Ran for 4m 0s$/);
  });

  it("opens the chat on the page of the watch", async () => {
    const user = userEvent.setup();
    const r = run();
    const client = fakeClient({ runs: async () => [r], getWatch: async () => ({ ...watch(), messageWaits: false, runs: [r] }) });
    renderApp(client, "/runs");
    const link = await screen.findByRole("link", { name: "Open chat" });
    expect(link).toHaveAttribute("href", "/watches/w1");
    await user.click(link);
    expect(await screen.findByRole("heading", { name: "WT-12 watch" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w1");
    expect(screen.getByText("No messages yet.")).toBeInTheDocument();
  });

  it("refreshes every 5 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = fakeClient({ runs: async () => [run()] });
    renderApp(client, "/runs");
    await screen.findByRole("article");
    expect(client.runs.list).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(client.runs.list).toHaveBeenCalledTimes(2);
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")) }), "/runs");
    expect(await screen.findByText("Could not load: HTTP 500")).toBeInTheDocument();
  });
});
