import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { question, run, session } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const keyField = () => screen.getByRole("textbox", { name: "Issue key" });
const start = () => screen.getByRole("button", { name: "Start run" });

describe("runs form", () => {
  it("trims and upper-cases the key, sends the run, clears the key and shows the run at once", async () => {
    const user = userEvent.setup();
    const created = run({ id: "r9", issue: "WT-40", kind: null, mode: "interactive" });
    const client = fakeClient({ createRun: async () => created });
    renderApp(client, "/runs");
    await screen.findByText("No runs yet.");

    await user.type(keyField(), "  wt-40 ");
    await user.selectOptions(screen.getByRole("combobox", { name: "Mode" }), "Interactive");
    expect(screen.getByRole("combobox", { name: "Kind" })).toHaveDisplayValue("From status");
    await user.click(start());

    expect(client.runs.create).toHaveBeenCalledWith({ issue: "WT-40", kind: null, mode: "interactive" });
    expect(await screen.findByRole("article", { name: "WT-40 from status" })).toBeInTheDocument();
    expect(keyField()).toHaveValue("");
    expect(client.runs.list).toHaveBeenCalledTimes(1);
  });

  it("sends the autonomous mode when chosen", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createRun: async () => run() });
    renderApp(client, "/runs");
    await user.type(keyField(), "WT-12");
    await user.selectOptions(screen.getByRole("combobox", { name: "Mode" }), "Autonomous");
    await user.click(start());
    expect(client.runs.create).toHaveBeenCalledWith({ issue: "WT-12", kind: null, mode: "autonomous" });
  });

  it("sends the chosen kind with the mode from the kind by default", async () => {
    const user = userEvent.setup();
    const client = fakeClient({ createRun: async () => run() });
    renderApp(client, "/runs");
    await user.type(keyField(), "WT-12");
    expect(screen.getByRole("combobox", { name: "Mode" })).toHaveDisplayValue("From kind");
    await user.selectOptions(screen.getByRole("combobox", { name: "Kind" }), "Implementation");
    await user.click(start());
    expect(client.runs.create).toHaveBeenCalledWith({ issue: "WT-12", kind: "implementation", mode: null });
  });

  it("shows the message next to an invalid key and sends nothing", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    renderApp(client, "/runs");
    await user.type(keyField(), "WT 12");
    await user.click(start());

    expect(keyField()).toBeInvalid();
    expect(keyField()).toHaveAccessibleDescription("Linear issue key, for example WT-12");
    expect(client.runs.create).not.toHaveBeenCalled();
  });

  it("shows the API message on a 409 and keeps the key", async () => {
    const user = userEvent.setup();
    const message = "issue WT-12 already has a queued or running run";
    renderApp(
      fakeClient({ createRun: () => Promise.reject(new ApiRequestError(409, { error: message })) }),
      "/runs",
    );
    await user.type(keyField(), "WT-12");
    await user.click(start());

    const form = screen.getByRole("form", { name: "Start a run" });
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
          run({ id: "q", issue: "WT-1", mode: null, createdAt: minutesAgo(2) }),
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
            mode: "interactive",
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
    expect(within(queued).getByText("from kind")).toBeInTheDocument();
    expect(within(running).getByText("autonomous")).toBeInTheDocument();
    expect(within(queued).getByText(/^Queued for 2m/)).toBeInTheDocument();
    expect(within(queued).getByRole("link", { name: "WT-1" })).toHaveAttribute(
      "href",
      "/issues/WT-1",
    );

    expect(within(running).getByText("running")).toBeInTheDocument();
    expect(within(running).getByText(/^Running for 3m/)).toBeInTheDocument();

    expect(within(done).getByText("done")).toBeInTheDocument();
    expect(within(done).getByText("interactive")).toBeInTheDocument();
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

  it("opens the run chat", async () => {
    const user = userEvent.setup();
    const r = run();
    const client = fakeClient({ runs: async () => [r], getRun: async () => r });
    renderApp(client, "/runs");
    const link = await screen.findByRole("link", { name: "Open chat" });
    expect(link).toHaveAttribute("href", "/runs/r1");
    await user.click(link);
    expect(await screen.findByRole("heading", { name: "WT-12 run" })).toBeInTheDocument();
    expect(client.runs.get).toHaveBeenCalledWith("r1");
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
