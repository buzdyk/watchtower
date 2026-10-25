import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { issue, run, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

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
  client.watches.get.mockResolvedValue({ ...watch({ id: "w9", issue }), messageWaits: false, latestRunUnstarted: false, runs: [] });
}

describe("start form", () => {
  it("hides the issue key until the user clicks Advanced, and has no kind select", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient(), "/watches");
    await screen.findByText("No watches in progress.");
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
    renderApp(client, "/watches");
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
    renderApp(client, "/watches");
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
    renderApp(client, "/watches");
    await user.type(promptBox(), "Keep it small");
    await user.click(advanced());
    await user.type(keyField(), "WT-40");
    await user.click(start());
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "Keep it small", issue: "WT-40" });
  });

  it("shows an error on the prompt box without a prompt and an issue key, and sends nothing", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    renderApp(client, "/watches");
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
    renderApp(fakeClient({ createWatch: () => Promise.reject(error) }), "/watches");
    await user.type(promptBox(), "Look into it");
    await user.click(start());
    await waitFor(() => expect(promptBox()).toBeInvalid());
    expect(promptBox()).toHaveAccessibleDescription("write a prompt, or give an issue key");
    expect(promptBox()).toHaveFocus();
  });

  it("shows the message next to an invalid key and sends nothing", async () => {
    const user = userEvent.setup();
    const client = fakeClient();
    renderApp(client, "/watches");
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
    renderApp(client, "/watches");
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
      "/watches",
    );
    await user.click(advanced());
    await user.type(keyField(), "WT-12");
    await user.click(start());

    const form = screen.getByRole("form", { name: "Start a watch" });
    expect(await within(form).findByRole("alert")).toHaveTextContent(message);
    expect(keyField()).toHaveValue("WT-12");
  });
});

const cardLabels = (cards: HTMLElement[]) => cards.map((c) => c.getAttribute("aria-label"));
// The visible "No issue" of a card. The link of the watch has a hidden "No issue" too.
const noIssueText = (card: HTMLElement) => within(card).getByText("No issue", { ignore: ".visually-hidden" });

describe("in progress list", () => {
  it("shows the watches that are not done, with the issue and the status of the latest run", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      watches: async () => [
        watch({ id: "w3", issue: null, createdAt: "2026-10-20T12:00:00.000Z" }),
        watch({ id: "w2", issue: "WT-2", createdAt: "2026-10-20T11:00:00.000Z", doneAt: "2026-10-20T11:30:00.000Z" }),
        watch({ id: "w1", issue: "WT-1", createdAt: "2026-10-20T10:00:00.000Z" }),
      ],
      runs: async () => [
        // The older run first, so the newest run wins on its createdAt and not on its place in the list.
        run({ id: "r1", watchId: "w1", issue: "WT-1", status: "done", createdAt: "2026-10-20T10:00:00.000Z" }),
        run({ id: "r2", watchId: "w1", issue: "WT-1", status: "running", createdAt: "2026-10-20T10:30:00.000Z" }),
        run({ id: "r3", watchId: "w2", issue: "WT-2", status: "done" }),
      ],
      getWatch: async () => ({ ...watch({ id: "w1", issue: "WT-1" }), messageWaits: false, latestRunUnstarted: false, runs: [] }),
    });
    renderApp(client, "/watches");
    expect(screen.getByRole("heading", { level: 1, name: "In progress" })).toBeInTheDocument();
    const cards = await screen.findAllByRole("article");
    expect(cardLabels(cards)).toEqual(["No issue watch", "WT-1 watch"]);
    const [noIssue, withIssue] = cards as [HTMLElement, HTMLElement];

    expect(noIssueText(noIssue).closest("a")).toBeNull();
    // The runs read did not see a run of the watch: no badge.
    expect(within(noIssue).queryByText(/Latest run/)).not.toBeInTheDocument();
    expect(within(noIssue).queryByText("No runs")).not.toBeInTheDocument();
    expect(within(withIssue).getByRole("link", { name: "WT-1" })).toHaveAttribute("href", "/issues/WT-1");
    expect(within(withIssue).getByText("running")).toHaveTextContent("Latest run running");

    expect(within(noIssue).getByRole("link", { name: /^No issue watch started/i })).toHaveAttribute("href", "/watches/w3");
    const link = within(withIssue).getByRole("link", { name: /^WT-1 watch started/i });
    expect(link).toHaveAttribute("href", "/watches/w1");
    await user.click(link);
    expect(await screen.findByRole("heading", { name: "WT-1 watch" })).toBeInTheDocument();
  });

  it("refreshes every 5 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = fakeClient({ watches: async () => [watch()] });
    renderApp(client, "/watches");
    await screen.findByRole("article");
    expect(client.watches.list).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(client.watches.list).toHaveBeenCalledTimes(2);
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ watches: () => Promise.reject(new Error("HTTP 500")) }), "/watches");
    expect(await screen.findByText("Could not load: HTTP 500")).toBeInTheDocument();
  });
});

describe("done list", () => {
  const closed = [
    issue({ key: "WT-50", title: "Sync the issues", status: "Done", closedAt: "2026-10-20T14:00:00.000Z" }),
    issue({ key: "WT-51", title: "Old idea", status: "Canceled", closedAt: "2026-10-20T09:00:00.000Z" }),
    // It has no closedAt, so it sorts by its updatedAt.
    issue({ key: "NS-3", team: "NS", status: "Duplicate", closedAt: null, updatedAt: "2026-10-20T11:00:00.000Z" }),
    // It has a watch, so the watch shows and the issue does not.
    issue({ key: "WT-2", status: "Done", closedAt: "2026-10-20T15:00:00.000Z" }),
    // Its watch w3 is in progress, so neither the watch nor the issue shows.
    issue({ key: "WT-3", status: "Done", closedAt: "2026-10-20T16:00:00.000Z" }),
    // A custom completed status: its closedAt makes it closed.
    issue({ key: "WT-53", status: "Released", closedAt: "2026-10-20T13:00:00.000Z" }),
    // Not closed, so it does not show.
    issue({ key: "WT-52", status: "In Progress", closedAt: null }),
  ];
  const doneClient = () =>
    fakeClient({
      watches: async () => [
        watch({ id: "w3", issue: "WT-3" }),
        watch({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z" }),
        watch({ id: "w1", issue: null, doneAt: "2026-10-20T10:00:00.000Z" }),
      ],
      runs: async () => [run({ id: "r2", watchId: "w2", issue: "WT-2", status: "done" })],
      issues: async () => closed,
    });

  it("shows the done watches and the closed issues with no watch, newest first", async () => {
    const client = doneClient();
    renderApp(client, "/watches/done");
    expect(screen.getByRole("heading", { level: 1, name: "Done" })).toBeInTheDocument();
    const cards = await screen.findAllByRole("article");
    expect(cardLabels(cards)).toEqual(["WT-50", "WT-53", "WT-2 watch", "NS-3", "No issue watch", "WT-51"]);
    expect(screen.queryByRole("article", { name: "WT-52" })).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "WT-3" })).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "WT-3 watch" })).not.toBeInTheDocument();

    const [, , doneWatch, , noIssue] = cards as HTMLElement[];
    expect(within(doneWatch!).getByRole("link", { name: "WT-2" })).toHaveAttribute("href", "/issues/WT-2");
    expect(within(doneWatch!).getByText("done")).toHaveTextContent("Latest run done");
    expect(within(doneWatch!).getByRole("link", { name: /^WT-2 watch started/i })).toHaveAttribute("href", "/watches/w2");
    expect(noIssueText(noIssue!).closest("a")).toBeNull();
  });

  it("shows an issue once when its status changes between two reads", async () => {
    // The first read sees WT-60 as Done, a later read as Canceled. A read per status would list it twice.
    let reads = 0;
    const client = fakeClient({
      issues: async (status) => {
        reads += 1;
        const moved = issue({ key: "WT-60", status: reads === 1 ? "Done" : "Canceled" });
        return [moved].filter((i) => status === undefined || i.status === status);
      },
    });
    renderApp(client, "/watches/done");
    expect(await screen.findAllByRole("article", { name: "WT-60" })).toHaveLength(1);
    expect(client.issues.list.mock.calls.map(([p]) => p?.status)).toEqual([undefined]);
  });

  it("shows the key, the title, the Linear status and the PR links of a closed issue", async () => {
    const user = userEvent.setup();
    const client = fakeClient({
      issues: async () => [
        issue({
          key: "WT-50",
          title: "Sync the issues",
          prs: [
            { url: "https://github.com/acme/repo/pull/14", title: "WT-50: Sync the issues" },
            { url: "https://github.com/acme/repo/pull/15", title: "WT-50: Fix the cursor" },
          ],
        }),
      ],
    });
    renderApp(client, "/watches/done");
    const card = await screen.findByRole("article", { name: "WT-50" });
    expect(within(card).getByText("Sync the issues")).toBeInTheDocument();
    expect(within(card).getByText("Done")).toHaveTextContent("Linear status Done");
    const prs = within(card).getAllByRole("link", { name: /^WT-50: / });
    expect(prs.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/acme/repo/pull/14",
      "https://github.com/acme/repo/pull/15",
    ]);
    expect(prs[0]).toHaveAttribute("target", "_blank");

    const key = within(card).getByRole("link", { name: "WT-50" });
    expect(key).toHaveAttribute("href", "/issues/WT-50");
    await user.click(key);
    expect(await screen.findByRole("heading", { level: 1, name: "WT-50" })).toBeInTheDocument();
  });

  it("shows the URL of a PR with an empty title", async () => {
    const url = "https://github.com/acme/repo/pull/16";
    renderApp(fakeClient({ issues: async () => [issue({ key: "WT-50", prs: [{ url, title: "" }] })] }), "/watches/done");
    const card = await screen.findByRole("article", { name: "WT-50" });
    expect(within(card).getByRole("link", { name: url })).toHaveAttribute("href", url);
  });

  it("says so when nothing is done", async () => {
    renderApp(fakeClient({ watches: async () => [watch()] }), "/watches/done");
    expect(await screen.findByText("Nothing is done yet.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ issues: () => Promise.reject(new Error("HTTP 500")) }), "/watches/done");
    expect(await screen.findByText("Could not load: HTTP 500")).toBeInTheDocument();
  });
});
