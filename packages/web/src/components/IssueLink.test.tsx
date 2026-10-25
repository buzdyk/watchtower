import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extraction, inProgressWatch, issue, question, run, sighting, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";
import { REFRESH_MS } from "../usePolling.ts";

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

afterEach(() => {
  vi.useRealTimers();
});

// A done run is an event of the Events page.
const done = (issue: string | null = "WT-12") => run({ issue, status: "done", updatedAt: "2026-10-20T12:00:00.000Z" });

const synced = [issue({ key: "WT-12", title: "Store the runs" })];

// The title shows right after the link of the key.
function expectTitle(card: HTMLElement, key: string, title: string) {
  const link = within(card).getByRole("link", { name: key });
  expect(link).toHaveAttribute("href", `/issues/${key}`);
  expect(link.nextElementSibling).toHaveTextContent(title);
  expect(link.nextElementSibling).toHaveClass("issue-title");
}

const answered = question({
  status: "answered",
  answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T11:00:00.000Z" },
});

describe("issue title next to the key", () => {
  it("shows the title on the run and the question events of the Events page", async () => {
    renderApp(
      fakeClient({ runs: async () => [done()], all: async () => [question()], issues: async () => synced }),
      "/inbox/events",
    );
    const cards = await screen.findAllByRole("article");
    expect(cards).toHaveLength(2);
    await screen.findAllByText("Store the runs");
    for (const card of cards) expectTitle(card, "WT-12", "Store the runs");
  });

  it("shows the title on the run card and the question card of the watch chat", async () => {
    renderApp(
      fakeClient({
        getWatch: async () => ({ ...watch(), messageWaits: false, latestRunUnstarted: false, runs: [run()] }),
        ofRun: async () => [question()],
        issues: async () => synced,
      }),
      "/watches/w1",
    );
    const questionCard = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    const runCard = screen.getByRole("article", { name: "WT-12 scoping" });
    await within(runCard).findByText("Store the runs");
    expectTitle(runCard, "WT-12", "Store the runs");
    expectTitle(questionCard, "WT-12", "Store the runs");
  });

  it("shows the title on a decision", async () => {
    renderApp(fakeClient({ answered: async () => [answered], issues: async () => synced }), "/issues/WT-12");
    const decision = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await within(decision).findByText("Store the runs");
    expectTitle(decision, "WT-12", "Store the runs");
  });

  it("shows the title of the issue of a filed extraction", async () => {
    const user = userEvent.setup();
    renderApp(
      fakeClient({
        getWatch: async () => ({ ...watch(), messageWaits: false, latestRunUnstarted: false, runs: [run()] }),
        extractions: async () => [extraction({ status: "filed", issue: "WT-200" })],
        issues: async () => [issue({ key: "WT-200", title: "Retry the sync" })],
      }),
      "/watches/w1",
    );
    await user.click(await screen.findByRole("tab", { name: /^Extractions/ }));
    const card = within(screen.getByRole("tabpanel", { name: /^Extractions/ })).getByRole("article");
    await within(card).findByText("Retry the sync");
    expectTitle(card, "WT-200", "Retry the sync");
  });

  it("shows only the key when the store has no row for the issue", async () => {
    const client = fakeClient({ runs: async () => [done("WT-99")], issues: async () => synced });
    renderApp(client, "/inbox/events");
    const card = await screen.findByRole("article");
    await vi.waitFor(() => expect(client.issues.list).toHaveBeenCalled());
    expect(within(card).getByRole("link", { name: "WT-99" }).nextElementSibling).not.toHaveClass("issue-title");
    expect(card.querySelector(".issue-title")).toBeNull();
  });

  it("shows No issue and no title for a run of a watch without an issue", async () => {
    const client = fakeClient({ runs: async () => [done(null)], issues: async () => synced });
    renderApp(client, "/inbox/events");
    const card = await screen.findByRole("article");
    await vi.waitFor(() => expect(client.issues.list).toHaveBeenCalled());
    expect(within(card).getByText("No issue")).toBeInTheDocument();
    expect(card.querySelector(".issue-title")).toBeNull();
  });

  it("wraps a long title, so the page does not scroll to the side at phone width", async () => {
    const long = "A".repeat(300);
    renderApp(fakeClient({ runs: async () => [done()], issues: async () => [issue({ key: "WT-12", title: long })] }), "/inbox/events");
    const title = await screen.findByText(long);
    expect(title).toHaveClass("issue-title");
    // jsdom does no layout: the rule of the class is what wraps a word longer than the card.
    const rule = /\.issue-title\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule).toMatch(/min-width:\s*0/);
    expect(css).toMatch(/\.card-meta\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it("shows the new title after the next poll when the title changes in Linear", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let title = "Store the runs";
    renderApp(
      fakeClient({ runs: async () => [done()], issues: async () => [issue({ key: "WT-12", title })] }),
      "/inbox/events",
    );
    const card = await screen.findByRole("article");
    await within(card).findByText("Store the runs");

    title = "Store the runs in SQLite";
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expectTitle(card, "WT-12", "Store the runs in SQLite");
    expect(within(card).queryByText("Store the runs")).not.toBeInTheDocument();
  });

  it("shows the title one time on a sighting and on an In progress watch", async () => {
    const issues = async () => [
      issue({ key: "WT-30", title: "Show the new issues in the inbox" }),
      issue({ key: "WT-12", title: "Sync the issues" }),
    ];
    const client = fakeClient({ sightings: async () => [sighting()], inProgress: async () => [inProgressWatch()], issues });
    const { unmount } = renderApp(client, "/inbox/routing");
    const card = await screen.findByRole("article", { name: "WT-30 New issue" });
    await vi.waitFor(() => expect(client.issues.list).toHaveBeenCalled());
    expect(within(card).getAllByText("Show the new issues in the inbox")).toHaveLength(1);
    unmount();

    renderApp(client, "/watches");
    const watchCard = await screen.findByRole("article", { name: "WT-12 watch" });
    expect(within(watchCard).getAllByText("Sync the issues")).toHaveLength(1);
  });
});
