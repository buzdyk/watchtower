import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extraction, feedEvent, inProgressWatch, issue, question, run, sighting, watch } from "../test/fixtures.ts";
import { changes, fakeClient, InTeam, reload, setupUser, view, type View } from "../test/render.tsx";
import { ClientProvider } from "../client.tsx";
import { IssueTitlesProvider } from "../issueTitles.tsx";
import { Blockers } from "./Blockers.tsx";
import { IssueIconLink } from "./IconLinks.tsx";
import { IssueLink } from "./IssueLink.tsx";
import { Markdown } from "./Markdown.tsx";

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

afterEach(() => {
  vi.useRealTimers();
});

// An open question is a card of the Questions page. Each issue gets its own question, so each card has its own name.
const asked = (issue = "WT-12") =>
  question({ id: `q-${issue}`, issue, question: issue === "WT-12" ? "Which store holds agent messages?" : `Which store for ${issue}?` });

const synced = [issue({ key: "WT-12", title: "Store the runs" })];

// The title shows right after the link of the key.
function expectTitle(card: HTMLElement, key: string, title: string) {
  const link = within(card).getByRole("link", { name: key });
  expect(link).toHaveAttribute("href", `/${key.slice(0, key.indexOf("-")).toLowerCase()}/issues/${key}`);
  expect(link.nextElementSibling).toBe(within(card).getByText(title));
}

// No title: the time of the card comes right after the key.
function expectNoTitle(key: HTMLElement) {
  expect(key.nextElementSibling?.tagName).toBe("TIME");
}

// A card of the Questions page shows "Store the runs" only through IssueLink. When it shows, the
// titles are on the page.
const anchor = (v: View) => v.findByRole("article", { name: "Which store holds agent messages?" });
async function titlesLanded(v: View) {
  expect(await within(await anchor(v)).findByText("Store the runs")).toBeInTheDocument();
}

// Loads the titles on the Questions page, then goes to the page through the main menu.
async function openAfterTitles(signal: AbortSignal, client: ReturnType<typeof fakeClient>, link: string) {
  const user = setupUser(signal);
  const v = view(client, "/inbox/questions");
  await titlesLanded(v);
  const menu = v.getAllByRole("navigation", { name: "Main" })[0]!;
  // The pages for a look back are under More, which is closed at the start.
  if (within(menu).queryByRole("link", { name: new RegExp(`^${link}`) }) === null) await user.click(within(menu).getByRole("button", { name: "More" }));
  await user.click(within(menu).getByRole("link", { name: new RegExp(`^${link}`) }));
  return v;
}

const answered = question({
  status: "answered",
  answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T11:00:00.000Z", via: null },
});

describe("issue title next to the key", () => {
  it("loads the titles from GET /issues/titles, not from GET /issues, on mount and on each change of the issues", async () => {
    const client = fakeClient({ open: async () => [asked()], issues: async () => synced });
    const v = view(client, "/inbox/questions");
    await titlesLanded(v);
    const calls = client.issues.titles.mock.calls.length;
    await act(async () => changes.change("issues"));
    await waitFor(() => expect(client.issues.titles.mock.calls.length).toBeGreaterThan(calls));
    expect(client.issues.list).not.toHaveBeenCalled();
  });

  it("does not load the titles again on a change of the blockers only", async () => {
    const client = fakeClient({ open: async () => [asked()], issues: async () => synced });
    const v = view(client, "/inbox/questions");
    await titlesLanded(v);
    const calls = client.issues.titles.mock.calls.length;
    await act(async () => changes.change("issue_blockers"));
    // A load starts in the listener of the change. The empty act gives a pending load time to run.
    await act(async () => {});
    expect(client.issues.titles).toHaveBeenCalledTimes(calls);
  });

  it("shows the key and no issue title on an event of the Events page: the event shows the title of its watch", async () => {
    const client = fakeClient({ feed: async () => ({ events: [feedEvent({ watchTitle: "Store the runs" })], next: null }), issues: async () => synced });
    const v = view(client, "/events");
    const card = await v.findByRole("article");
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    await act(async () => {});
    expect(within(card).getAllByText("Store the runs")).toHaveLength(1);
    expect(within(card).getByRole("link", { name: "Store the runs" })).toHaveAttribute("href", "/watches/w1");
    expectNoTitle(within(card).getByRole("link", { name: "WT-12" }));
  });

  it("shows the title on the run card and the question card of the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => ({ ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run()] }),
        ofRun: async () => [question()],
        issues: async () => synced,
      }),
      "/watches/w1",
    );
    // The questions are in the Inbox tab.
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const questionCard = await v.findByRole("article", { name: "Which store holds agent messages?" });
    await within(questionCard).findByText("Store the runs");
    expectTitle(questionCard, "WT-12", "Store the runs");
    await user.click(v.getByRole("tab", { name: "Runs" }));
    const runCard = v.getByRole("article", { name: "WT-12 scoping" });
    expectTitle(runCard, "WT-12", "Store the runs");
  });

  it("shows the title in the heading of the issue page, not on its decisions", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      answered: async () => [answered],
      runs: async () => [run()],
      issues: async () => synced,
      getIssue: async () => issue({ key: "WT-12", title: "Store the runs" }),
    });
    const v = view(client, "/wt/issues/WT-12");
    expect(await v.findByRole("heading", { level: 1, name: /Store the runs/ })).toBeInTheDocument();
    // The answered questions are in the Answers tab.
    await user.click(await v.findByRole("tab", { name: "Answers" }));
    const decision = await v.findByRole("article", { name: "Which store holds agent messages?" });
    // The titles are loaded, so a title would show by now.
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    await act(async () => {});
    expectNoTitle(within(decision).getByRole("link", { name: "WT-12" }));
    expect(within(decision).queryByText("Store the runs")).not.toBeInTheDocument();
  });

  // The extraction has the title "Retry the Linear sync".
  async function extractionCard(signal: AbortSignal, issueTitle: string) {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => ({ ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run()] }),
        extractions: async () => [extraction({ status: "filed", issue: "WT-200" })],
        issues: async () => [issue({ key: "WT-200", title: issueTitle }), ...synced],
      }),
      "/watches/w1",
    );
    // The issue titles have loaded.
    await v.findAllByText("Store the runs");
    await user.click(v.getByRole("tab", { name: /^Inbox/ }));
    return within(v.getByRole("tabpanel", { name: /^Inbox/ })).getByRole("article");
  }

  it("shows the title of the issue of a filed extraction when the issue has a new title", async ({ signal }) => {
    const card = await extractionCard(signal, "Retry the sync");
    expectTitle(card, "WT-200", "Retry the sync");
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toBeInTheDocument();
  });

  it("shows the title one time on a filed extraction when the issue has the same title", async ({ signal }) => {
    const card = await extractionCard(signal, " Retry the Linear sync ");
    expect(within(card).getAllByText("Retry the Linear sync")).toHaveLength(1);
    expect(within(card).getByRole("link", { name: "WT-200" }).nextElementSibling?.tagName).toBe("TIME");
  });

  it("shows only the key when the store has no row for the issue", async () => {
    const v = view(fakeClient({ open: async () => [asked("WT-99"), asked()], issues: async () => synced }), "/inbox/questions");
    await titlesLanded(v);
    const card = v.getByRole("article", { name: "Which store for WT-99?" });
    expectNoTitle(within(card).getByRole("link", { name: "WT-99" }));
  });

  it("shows No issue and no title for a run of a watch without an issue", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => ({ ...watch({ issue: null }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ issue: null })] }),
      issues: async () => synced,
    });
    const v = view(client, "/watches/w1");
    await user.click(await v.findByRole("tab", { name: "Runs" }));
    const card = v.getByRole("article", { name: "No issue scoping" });
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    await act(async () => {});
    // No title: the kind of the run comes right after "No issue". expectNoTitle does not fit: a run card has no time there.
    expect(within(card).getByText("No issue").nextElementSibling).toBe(within(card).getByText("scoping"));
  });

  it("gives the title the rule that wraps a long word", async () => {
    const long = "A".repeat(300);
    const v = view(fakeClient({ open: async () => [asked()], issues: async () => [issue({ key: "WT-12", title: long })] }), "/inbox/questions");
    const title = await v.findByText(long);
    expect(title).toHaveClass("issue-title");
    // jsdom does no layout: the rule of the class is what wraps a word longer than the card.
    const rule = /\.issue-title\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule).toMatch(/min-width:\s*0/);
    expect(css).toMatch(/\.card-meta\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it("shows the new title after the next load when the title changes in Linear", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let title = "Store the runs";
    const v = view(
      fakeClient({ open: async () => [asked()], issues: async () => [issue({ key: "WT-12", title })] }),
      "/inbox/questions",
    );
    const card = await anchor(v);
    await within(card).findByText("Store the runs");

    title = "Store the runs in SQLite";
    await reload();
    await within(card).findByText("Store the runs in SQLite");
    expectTitle(card, "WT-12", "Store the runs in SQLite");
    expect(within(card).queryByText("Store the runs")).not.toBeInTheDocument();
  });

  describe("on a card that shows the title itself", () => {
    // The watch in progress is for WT-13, so its title is not the title of the anchor card.
    const issues = async () => [
      ...synced,
      issue({ key: "WT-30", title: "Show the new issues in the inbox" }),
      issue({ key: "WT-13", title: "Sync the issues" }),
      issue({ key: "WT-40", title: "Show the done issues" }),
    ];
    const client = () =>
      fakeClient({
        open: async () => [asked()],
        sightings: async () => [sighting()],
        inProgress: async () => [inProgressWatch({ issue: "WT-13" })],
        done: async () => [{ kind: "issue", issue: { ...issue(), prs: [] } }],
        issues,
      });

    it("shows the title one time on a sighting", async ({ signal }) => {
      const v = await openAfterTitles(signal, client(), "Routing");
      const card = await v.findByRole("article", { name: "WT-30 New issue" });
      expect(within(card).getAllByText("Show the new issues in the inbox")).toHaveLength(1);
    });

    it("shows the title one time on a watch in progress", async ({ signal }) => {
      const v = await openAfterTitles(signal, client(), "Scoping");
      const card = await v.findByRole("article", { name: "WT-13: Sync the issues" });
      expect(within(card).getAllByText("Sync the issues")).toHaveLength(1);
    });

    it("shows the title one time on a closed issue of the Done page", async ({ signal }) => {
      const v = await openAfterTitles(signal, client(), "Done");
      const card = await v.findByRole("article", { name: "WT-40" });
      expect(within(card).getAllByText("Show the done issues")).toHaveLength(1);
    });
  });
});

// Team NS syncs the issues of Linear team DEV: a link to an issue goes under the team of its row in the titles, not
// under the prefix of its key. Before the titles load, and for a key with no row, the link has no team.
describe("the team of an issue link", () => {
  const links = (client: ReturnType<typeof fakeClient>) =>
    render(
      <ClientProvider client={client}>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam team="NS">
              <IssueLink issue="DEV-4" />
              <IssueIconLink issue="DEV-4" />
              <Markdown text="See https://linear.app/vibegarage/issue/DEV-4/sync" />
              <Blockers blockers={[{ key: "DEV-4", title: null, status: "Todo", closedAt: null }]} />
              <IssueLink issue="DEV-9" />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </ClientProvider>,
    );
  const hrefs = () => screen.getAllByRole("link").map((a) => [a.textContent || a.getAttribute("aria-label"), a.getAttribute("href")]);

  it("goes under the team of the row, and has no team with no row or before the titles load", async () => {
    let release = () => {};
    const loaded = new Promise<void>((resolve) => (release = resolve));
    const client = fakeClient({ issues: async () => (await loaded, [issue({ key: "DEV-4", team: "NS" })]) });
    links(client);
    expect(hrefs()).toEqual([
      ["DEV-4", "/issues/DEV-4"],
      ["Issue DEV-4", "/issues/DEV-4"],
      ["https://linear.app/vibegarage/issue/DEV-4/sync", "/issues/DEV-4"],
      ["DEV-4", "/issues/DEV-4"],
      ["DEV-9", "/issues/DEV-9"],
    ]);
    await act(async () => release());
    await waitFor(() =>
      expect(hrefs()).toEqual([
        ["DEV-4", "/ns/issues/DEV-4"],
        ["Issue DEV-4", "/ns/issues/DEV-4"],
        ["https://linear.app/vibegarage/issue/DEV-4/sync", "/ns/issues/DEV-4"],
        ["DEV-4", "/ns/issues/DEV-4"],
        ["DEV-9", "/issues/DEV-9"],
      ]),
    );
    expect(hrefs().some(([, href]) => href?.startsWith("/dev/"))).toBe(false);
  });
});
