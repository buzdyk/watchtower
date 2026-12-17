import { CLOCK_MS } from "../useLive.ts";
import { act, cleanup, waitFor, within } from "@testing-library/react";
import { headingFaults, mockOverflow, watchAdditions, watchChanges } from "../test/a11y.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ApiRequestError, type FeedPage } from "@watchtower/contract";
import type { WebClient } from "../client.tsx";
import { ask, extraction, feedEvent, issue, question, run, runnerState, sighting, sightingHint, watch } from "../test/fixtures.ts";
import { changes, fakeClient, reload, renderApp, setupUser, view, type View } from "../test/render.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { expectWatchIcon } from "../test/iconLinks.ts";

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

afterEach(() => {
  vi.useRealTimers();
});

const answer = (answeredBy: string) => ({
  optionKey: "sqlite",
  text: null,
  answeredBy,
  answeredAt: "2026-10-20T11:00:00.000Z",
  via: null,
});

describe("events", () => {
  // The pages of the feed, by the cursor of the page. "" is page 1.
  function pagedFeed(pages: Record<string, FeedPage>) {
    return vi.fn<WebClient["feed"]>(async ({ before } = {}) => pages[before ?? ""] ?? { events: [], next: null });
  }

  it("loads the first page of the feed in the order of the api, with the open question on top", async () => {
    const events = [
      feedEvent({ id: "question:q1-asked", kind: "question-asked", waiting: true, text: "Asked: Which store?", at: "2026-10-20T09:00:00.000Z" }),
      feedEvent({ id: "run:r2-done", text: "Dev run done in 4 min." }),
      feedEvent({ id: "run:r1-started", kind: "run-started", text: "Scoping run started.", at: "2026-10-20T08:00:00.000Z" }),
    ];
    const client = fakeClient({ feed: async () => ({ events, next: null }) });
    const v = view(client, "/events");
    const cards = await v.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([
      "Store the runs: Asked: Which store?",
      "Store the runs: Dev run done in 4 min.",
      "Store the runs: Scoping run started.",
    ]);
    expect(within(cards[0]!).getByText("needs answer")).toBeInTheDocument();
    expect(within(cards[0]!).getByRole("link", { name: "Answer in the watch" })).toHaveAttribute("href", "/watches/w1");
    expect(within(cards[1]!).queryByText("needs answer")).not.toBeInTheDocument();
    expect(client.feed).toHaveBeenCalledWith({ before: undefined, actor: undefined, team: "WT" });
    expect(client.runs.list).not.toHaveBeenCalled();
    expect(client.watches.list).not.toHaveBeenCalled();
  });

  it("does not show needs answer for an open question that does not wait", async () => {
    // The run of the question stopped, or its watch is done: the api gives waiting false, and the question is open.
    const events = [
      feedEvent({ id: "run:r2-done", text: "Dev run done in 4 min." }),
      feedEvent({ id: "question:q1-asked", kind: "question-asked", waiting: false, text: "Asked: Which store?" }),
    ];
    const v = view(fakeClient({ open: async () => [question({ id: "q1" })], feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Store the runs: Asked: Which store?" });
    // The nav shows the question that waits, so the page had the questions that wait.
    expect((await v.findAllByRole("link", { name: /^Questions\s*1\s*that waits for the overseer$/ })).length).toBeGreaterThan(0);
    expect(within(card).queryByText("needs answer")).not.toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: "Answer in the watch" })).not.toBeInTheDocument();
  });

  it("goes to the older page by the cursor of the feed, and back to the newer page", async ({ signal }) => {
    const user = setupUser(signal);
    const feed = pagedFeed({
      "": { events: [feedEvent({ id: "a", text: "First." })], next: "c2" },
      c2: { events: [feedEvent({ id: "b", text: "Second." })], next: "c3" },
      c3: { events: [feedEvent({ id: "c", text: "Third." })], next: null },
    });
    const v = view(fakeClient({ feed }), "/events");
    expect(await v.findByRole("article", { name: "Store the runs: First." })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Newer" })).not.toBeInTheDocument();

    await user.click(v.getByRole("button", { name: "Older" }));
    expect(await v.findByRole("article", { name: "Store the runs: Second." })).toBeInTheDocument();
    expect(v.queryByRole("article", { name: "Store the runs: First." })).not.toBeInTheDocument();
    expect(feed).toHaveBeenLastCalledWith({ before: "c2", actor: undefined, team: "WT" });
    expect(v.getByRole("heading", { level: 1, name: "Events" })).toHaveFocus();

    await user.click(v.getByRole("button", { name: "Older" }));
    expect(await v.findByRole("article", { name: "Store the runs: Third." })).toBeInTheDocument();
    expect(feed).toHaveBeenLastCalledWith({ before: "c3", actor: undefined, team: "WT" });
    expect(v.queryByRole("button", { name: "Older" })).not.toBeInTheDocument();

    await user.click(v.getByRole("button", { name: "Newer" }));
    expect(await v.findByRole("article", { name: "Store the runs: Second." })).toBeInTheDocument();
    await user.click(v.getByRole("button", { name: "Newer" }));
    expect(await v.findByRole("article", { name: "Store the runs: First." })).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Newer" })).not.toBeInTheDocument();
  });

  it("keeps the filter and the page in the URL, so a link opens that page", async () => {
    const feed = pagedFeed({ c3: { events: [feedEvent({ id: "c", text: "Third." })], next: null } });
    const v = view(fakeClient({ feed }), "/events?actor=user&before=c2&before=c3");
    expect(await v.findByRole("article", { name: "Store the runs: Third." })).toBeInTheDocument();
    expect(feed).toHaveBeenCalledWith({ before: "c3", actor: "user", team: "WT" });
    expect(v.getByRole("button", { name: "User" })).toHaveAttribute("aria-pressed", "true");
    expect(v.getByRole("button", { name: "Newer" })).toBeInTheDocument();
  });

  it("shows an event of an earlier page one time: a later page and a page itself do not show it again", async ({ signal }) => {
    const user = setupUser(signal);
    const asked = feedEvent({ id: "question:q1-asked", kind: "question-asked", text: "Asked: Which store?" });
    const feed = pagedFeed({
      "": { events: [asked, feedEvent({ id: "a", text: "First." })], next: "c2" },
      // The question got an answer between the two loads: it is on page 2 too.
      c2: { events: [feedEvent({ id: "b", text: "Second." }), asked, feedEvent({ id: "b", text: "Second." })], next: null },
    });
    const v = view(fakeClient({ feed }), "/events");
    await v.findByRole("article", { name: "Store the runs: First." });
    await user.click(v.getByRole("button", { name: "Older" }));
    await v.findByRole("article", { name: "Store the runs: Second." });
    expect(v.getAllByRole("article").map((c) => c.getAttribute("aria-label"))).toEqual(["Store the runs: Second."]);
  });

  it("loads the first page again on a change of the feed", async () => {
    let text = "First.";
    const client = fakeClient({ feed: async () => ({ events: [feedEvent({ id: "a", text })], next: null }) });
    const v = view(client, "/events");
    await v.findByRole("article", { name: "Store the runs: First." });
    text = "Again.";
    await act(async () => changes.change("questions"));
    expect(await v.findByRole("article", { name: "Store the runs: Again." })).toBeInTheDocument();
  });

  it.for([
    ["User", "user"],
    ["Agent", "agent"],
    ["Watchtower", "watchtower"],
    ["Overseer", "overseer"],
  ] as const)("filters the feed by the actor %s, from the first page", async ([label, actor], { signal }) => {
    const user = setupUser(signal);
    const feed = pagedFeed({
      "": { events: [feedEvent({ id: "a", text: "First." })], next: "c2" },
      c2: { events: [feedEvent({ id: "b", text: "Second." })], next: null },
    });
    const v = view(fakeClient({ feed }), "/events");
    await v.findByRole("article", { name: "Store the runs: First." });
    await user.click(v.getByRole("button", { name: "Older" }));
    await v.findByRole("article", { name: "Store the runs: Second." });

    await user.click(v.getByRole("button", { name: label }));
    expect(await v.findByRole("article", { name: "Store the runs: First." })).toBeInTheDocument();
    expect(feed).toHaveBeenLastCalledWith({ before: undefined, actor, team: "WT" });
    expect(v.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "true");
    expect(v.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "false");
    expect(v.queryByRole("button", { name: "Newer" })).not.toBeInTheDocument();

    await user.click(v.getByRole("button", { name: "All" }));
    await waitFor(() => expect(feed).toHaveBeenLastCalledWith({ before: undefined, actor: undefined, team: "WT" }));
    expect(v.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows a badge with the actor of an event, and no badge for an event with no actor", async () => {
    const events = [
      feedEvent({ id: "message:m1-message", actor: "user", kind: "message", text: "Wrote: Use SQLite." }),
      feedEvent({ id: "run:r1-done", actor: "agent", text: "Dev run done." }),
      feedEvent({ id: "release:l1-done", actor: "watchtower", kind: "release-done", text: "Release v1.2.0 done." }),
      feedEvent({ id: "watch:w1-started", actor: null, kind: "watch-started", text: "Started the watch." }),
    ];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const cards = await v.findAllByRole("article");
    // A screen reader reads "Actor" before the actor: the word is hidden from the eye.
    for (const [at, actor] of ["User", "Agent", "Watchtower"].entries()) {
      expect(within(cards[at]!).getByText(actor).parentElement).toHaveTextContent(`Actor ${actor}`);
    }
    expect(cards[3]!).not.toHaveTextContent(/Actor|User|Agent|Watchtower/);
  });

  it("shows the badge Overseer for a write of the overseer, and via the overseer for a write on behalf of the user (ADR 0040)", async () => {
    const events = [
      feedEvent({ id: "question:q1-answered", actor: "overseer", via: "overseer", kind: "question-answered", text: "Answered: Which store?" }),
      feedEvent({ id: "question:q2-answered", actor: "user", via: "overseer", kind: "question-answered", text: "Answered: Which port?" }),
      feedEvent({ id: "question:q3-answered", actor: "user", via: null, kind: "question-answered", text: "Answered: Which shell?" }),
    ];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const [overseer, onBehalf, own] = await v.findAllByRole("article");
    expect(within(overseer!).getByText("Overseer").parentElement).toHaveTextContent("Actor Overseer");
    expect(overseer!).not.toHaveTextContent(/via the overseer/);
    expect(within(onBehalf!).getByText("User").parentElement).toHaveTextContent("Actor User");
    expect(within(onBehalf!).getByText("via the overseer")).toBeInTheDocument();
    expect(own!).not.toHaveTextContent(/overseer/i);
  });

  it("shows the detail under the text, cut to a few lines", async () => {
    const detail = "Line one.\nLine two.\nLine three.\nLine four.";
    const events = [feedEvent({ id: "a", text: "Dev run done.", detail }), feedEvent({ id: "b", text: "Opened.", detail: null })];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Store the runs: Dev run done." });
    const shown = within(card).getByText(/Line one\./);
    expect(shown).toHaveClass("event-detail");
    expect(shown.textContent).toBe(detail);
    expect(within(card).getByText("Dev run done.").nextElementSibling).toBe(shown);
    // jsdom does no layout: the rule of the class is what cuts the detail.
    expect(/\.event-detail\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/-webkit-line-clamp:\s*3/);
    const other = v.getByRole("article", { name: "Store the runs: Opened." });
    expect(other.querySelector(".event-detail")).toBeNull();
  });

  it("links to the watch with the watch title", async ({ signal }) => {
    const user = setupUser(signal);
    const events = [feedEvent({ id: "a", watchId: "w7", watchTitle: "Fix the sync", text: "Done." })];
    const client = fakeClient({
      feed: async () => ({ events, next: null }),
      getWatch: async () => ({ ...watch({ id: "w7" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] }),
    });
    const v = view(client, "/events");
    const card = await v.findByRole("article", { name: "Fix the sync: Done." });
    const link = within(card).getByRole("link", { name: "Fix the sync" });
    // An event has no team: the path with no team loads the watch.
    expect(link).toHaveAttribute("href", "/watches/w7");
    expect(within(card).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/issues/WT-12");
    await user.click(link);
    expect(await v.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    expect(client.watches.get).toHaveBeenCalledWith("w7");
  });

  it("shows no empty heading for an event with no watch", async () => {
    // The api gives an empty watchTitle for an event with no watch: here an extraction of no watch.
    const events = [
      feedEvent({ id: "extraction:e1-dropped", actor: "user", kind: "extraction-dropped", watchId: null, watchTitle: "", issue: null, text: "Dropped: Clean the logs" }),
    ];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Dropped: Clean the logs" });
    expect(within(card).queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expect(within(card).queryByRole("link")).not.toBeInTheDocument();
  });

  it("links an open question of an ops watch, with no issue, to its watch", async () => {
    const events = [
      feedEvent({ id: "question:q1-asked", kind: "question-asked", waiting: true, issue: null, watchTitle: "Ops: pull", text: "Asked: Which store?" }),
    ];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Ops: pull: Asked: Which store?" });
    expect(within(card).getByRole("link", { name: "Answer in the watch" })).toHaveAttribute("href", "/watches/w1");
  });

  it("links to the PR of an event with a prUrl, and to no PR without one", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const events = [
      feedEvent({ id: "watch:w1-pr", kind: "pr-opened", text: "Opened a pull request.", prUrl: pr }),
      feedEvent({ id: "a", text: "Done." }),
    ];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Store the runs: Opened a pull request." });
    const link = within(card).getByRole("link", { name: "Pull request #9" });
    expect(link).toHaveAttribute("href", pr);
    expect(link).toHaveClass("icon-link");
    expect(link).toHaveAttribute("title", "Pull request #9");
    const meta = card.querySelector(".card-meta")!;
    expect(meta.lastElementChild).toBe(link);
    // The line is a .card-meta, next to --text-xs, so the icon is 14 px.
    expect(link.querySelector("svg")).toHaveAttribute("width", "14");
    expect(card.querySelector(".run-links")).toBeNull();
    // jsdom does no layout: the rule gives no space below the summary or the detail when it is the last line.
    expect(/\.event > :is\(\.summary, \.event-detail\):last-child\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/margin-bottom:\s*0/);
    expect(card.lastElementChild).toHaveClass("summary");
    const other = v.getByRole("article", { name: "Store the runs: Done." });
    expect(within(other).queryByRole("link", { name: /^Pull request/ })).not.toBeInTheDocument();
  });

  it("keeps the link of an open question as text in a links line, and shows no watch icon", async () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const events = [feedEvent({ id: "question:q1-asked", kind: "question-asked", waiting: true, text: "Asked: Which store?", prUrl: pr })];
    const v = view(fakeClient({ feed: async () => ({ events, next: null }) }), "/events");
    const card = await v.findByRole("article", { name: "Store the runs: Asked: Which store?" });
    const answer = within(card).getByRole("link", { name: "Answer in the watch" });
    expect(answer).toHaveTextContent("Answer in the watch");
    expect(answer.closest(".run-links")).not.toBeNull();
    expect(within(card.querySelector<HTMLElement>(".card-meta")!).getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: /^Open (the watch|chat)/ })).not.toBeInTheDocument();
  });

  it("shows a loading state, then the empty state", async () => {
    const v = view(fakeClient(), "/events");
    expect(v.getByRole("status", { name: "" })).toHaveTextContent("Loading");
    expect(await v.findByText("Nothing happened yet.")).toBeInTheDocument();
  });

  it("says that the actor has no events when the filter gives none", async () => {
    const v = view(fakeClient(), "/events?actor=agent");
    expect(await v.findByText("No events of the actor Agent.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    const v = view(fakeClient({ feed: () => Promise.reject(new Error("HTTP 500")) }), "/events");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });
});

describe("questions", () => {
  const runs = [run({ id: "r1", status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];
  const card = (v: View, name = "Which store holds agent messages?") => v.findByRole("article", { name });

  it("shows only the open questions, newest first, and asks for open questions only", async () => {
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question(), question({ id: "q2", issue: "WT-7", question: "Which port?", createdAt: "2026-10-20T10:30:00.000Z" })],
      answered: async () => [question({ id: "q3", question: "Which shell?", status: "answered", answer: answer("user") })],
      sightings: async () => [sighting()],
    });
    const v = view(client, "/inbox/questions");

    expect(await v.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
    const cards = await v.findAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Which port?", "Which store holds agent messages?"]);
    // The questions come only from the shared load of the questions that wait, the same as the count in the nav. The other
    // load is the load of the team switcher, with no team.
    expect(new Set(client.questions.list.mock.calls.map(([q]) => JSON.stringify(q)))).toEqual(
      new Set([JSON.stringify({ waits: true, team: "WT" }), JSON.stringify({ waits: true })]),
    );
  });

  it("shows the questions of the user with their reason apart from the questions of the overseer, the user first", async () => {
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [
        question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T10:30:00.000Z" }),
        question({ owner: "user", ownerReason: "needs a GitHub token" }),
      ],
    });
    const v = view(client, "/inbox/questions");

    const mine = await v.findByRole("region", { name: "For you 1" });
    const card = within(mine).getByRole("article", { name: "Which store holds agent messages?" });
    expect(within(card).getByText("needs a GitHub token")).toBeInTheDocument();
    const overseer = v.getByRole("region", { name: "For the overseer 1" });
    expect(within(overseer).getByRole("article", { name: "Which port?" })).toBeInTheDocument();
    expect(within(overseer).queryByText("For you")).not.toBeInTheDocument();
    expect(v.getAllByRole("region").map((r) => r.getAttribute("aria-labelledby"))).toEqual(["page-title", "questions-user", "questions-overseer"]);
  });

  // Team NS syncs the issues of Linear team DEV: the links are under the team of the rows, not the prefix of the key.
  it("links the watch and the issue of a question under the team of its rows", async () => {
    const client = fakeClient({
      runs: async () => runs,
      runners: async () => [runnerState("WT"), runnerState("NS")],
      open: async () => [question({ issue: "DEV-4", team: "NS" })],
      issues: async () => [issue({ key: "DEV-4", team: "NS", status: "Todo" })],
    });
    const v = view(client, "/ns/inbox/questions");
    const open = await card(v);
    // The link of the watch shows after the load of the runs, which can end after the card shows.
    await within(open).findByRole("link", { name: "Open the watch" });
    expectWatchIcon(open, "Open the watch", "/ns/watches/w1");
    await waitFor(() => expect(within(open).getByRole("link", { name: "DEV-4" })).toHaveAttribute("href", "/ns/issues/DEV-4"));
  });

  it("does not show an auto-resolved question: the agent decided it, and it does not wait for the user", async () => {
    const decided = question({ id: "q3", question: "Which shell?", status: "answered", answer: { ...answer("agent"), text: "Bash is there." } });
    const v = view(fakeClient({ runs: async () => runs, open: async () => [question()], answered: async () => [decided] }), "/inbox/questions");
    expect(await card(v)).toBeInTheDocument();
    expect(v.getAllByRole("article")).toHaveLength(1);
    expect(v.queryByText("Which shell?")).not.toBeInTheDocument();
  });

  it("shows a card with the issue key, the time, the question, the answer form and a link to the watch", async () => {
    const v = view(fakeClient({ runs: async () => runs, open: async () => [question()] }), "/inbox/questions");
    const open = await card(v);
    expect(within(open).getByRole("link", { name: "WT-12" })).toBeInTheDocument();
    const at = "2026-10-20T10:00:00.000Z";
    expect(within(open).getByText(formatRelative(at))).toHaveAttribute("dateTime", at);
    expect(within(open).getByRole("heading", { name: "Which store holds agent messages?" })).toBeInTheDocument();
    expect(within(open).getByText("The runner needs to resume sessions after a restart.")).toBeInTheDocument();
    expect(within(open).getByRole("radio", { name: "SQLite file Recommended" })).toHaveAccessibleDescription(
      "One file next to the API.",
    );
    expect(within(open).getByRole("radio", { name: "Linear agent sessions" })).toBeInTheDocument();
    expect(within(open).getByRole("radio", { name: "Write my own answer" })).toBeInTheDocument();
    // The eye button of the chat boxes is not on the cards of the inbox.
    expect(within(open).queryByRole("button", { name: /^(Minimize|Show)$/ })).not.toBeInTheDocument();
    expect(within(open).getByRole("button", { name: "Confirm answer" })).toBeDisabled();
    // The link of the watch shows after the load of the runs, which can end after the card shows.
    await within(open).findByRole("link", { name: "Open the watch" });
    expectWatchIcon(open, "Open the watch", "/wt/watches/w1");
    expect(within(open).getByRole("link", { name: "Open the watch" }).querySelector("svg")).toHaveClass("lucide-tower-control");
  });

  it("shows a card without an issue with one link to its watch, in place of the issue key", async () => {
    // An ops watch is the watch that has no issue (ADR 0038).
    const ops = run({ id: "r2", watchId: "w2", issue: null, kind: "ops", opsAction: "runner", status: "waiting" });
    const v = view(
      fakeClient({ runs: async () => [ops], open: async () => [question({ runId: "r2", watchId: "w2", issue: null })] }),
      "/inbox/questions",
    );
    const open = await card(v);
    expect(within(open).getByRole("link", { name: "Watch" })).toHaveAttribute("href", "/wt/watches/w2");
    expect(within(open).queryByText("No issue")).not.toBeInTheDocument();
    expect(within(open).queryByRole("link", { name: /^WT-/ })).not.toBeInTheDocument();
    expect(within(open).getByRole("radio", { name: "SQLite file Recommended" })).toBeInTheDocument();
    // The "Watch" text link is the one link to the watch: no icon opens the same page again.
    expect(within(open).getAllByRole("link").filter((a) => a.getAttribute("href") === "/wt/watches/w2")).toHaveLength(1);
    expect(within(open).queryByRole("link", { name: /^Open / })).not.toBeInTheDocument();
  });

  it("shows a question with a run that is not loaded with the answer form and no link to the watch page", async () => {
    const v = view(fakeClient({ runs: async () => runs, open: async () => [question({ runId: "r404" })] }), "/inbox/questions");
    const orphan = await card(v);
    expect(within(orphan).getByRole("link", { name: "WT-12" })).toBeInTheDocument();
    expect(within(orphan).getByRole("radio", { name: "SQLite file Recommended" })).toBeInTheDocument();
    expect(within(orphan).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-12"]);
  });

  it("shows the open questions without the links to the watch pages when the runs could not load", async () => {
    const v = view(
      fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")), open: async () => [question()] }),
      "/inbox/questions",
    );
    const open = await card(v);
    expect(within(open).getByRole("radio", { name: "SQLite file Recommended" })).toBeInTheDocument();
    expect(within(open).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-12"]);
    expect(v.queryByText(/Could not/)).not.toBeInTheDocument();
  });

  it("answers with an option, and the card leaves the page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: async () => question({ status: "answered", answer: answer("user") }),
    });
    const v = view(client, "/inbox/questions");
    const open = await card(v);
    await user.click(within(open).getByRole("radio", { name: "SQLite file Recommended" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: "sqlite", text: null });
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
  });

  it("answers with text, and the card leaves the page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: async () => question({ status: "answered", answer: { ...answer("user"), optionKey: null, text: "Postgres" } }),
    });
    const v = view(client, "/inbox/questions");
    const open = await card(v);
    await user.click(within(open).getByRole("radio", { name: "Write my own answer" }));
    expect(within(open).getByRole("textbox", { name: "Free-text answer" })).toHaveFocus();
    await user.type(within(open).getByRole("textbox", { name: "Free-text answer" }), "  Postgres ");
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(client.questions.answer).toHaveBeenCalledWith("q1", { optionKey: null, text: "Postgres" });
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
  });

  it("takes out the card on a 409 from the answer", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" })),
    });
    const v = view(client, "/inbox/questions");
    const open = await card(v);
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the card and shows the error when the answer fails for another reason", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question()],
      answer: () => Promise.reject(new ApiRequestError(500, { error: "boom" })),
    });
    const v = view(client, "/inbox/questions");
    const open = await card(v);
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    expect(await within(open).findByRole("alert")).toHaveTextContent("Could not send the answer");
    expect(v.getByRole("article", { name: "Which store holds agent messages?" })).toBeInTheDocument();
  });

  const answers = [
    ["an answer", async (id: string) => question({ id, status: "answered", answer: answer("user") })],
    ["a 409", () => Promise.reject(new ApiRequestError(409, { error: "question is already answered" }))],
  ] as const;

  it.for(answers)("takes the question out of the Questions count after %s", async ([_, reply], { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ runs: async () => runs, open: async () => [question()], answer: reply }), "/inbox/questions");
    const side = v.getByRole("navigation", { name: "Main" });
    const count = within(side).getByRole("link", { name: /^Questions/ });
    await waitFor(() => expect(count).toHaveTextContent("1 that waits for the overseer"));
    const open = await card(v);
    await user.click(within(open).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(open).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(count).not.toHaveTextContent("wait"));
  });

  it.for(answers)("moves the focus to the next question after %s, and to the page title after the last", async ([_, reply], { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runs: async () => runs,
      open: async () => [question(), question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T09:00:00.000Z" })],
      answer: reply,
    });
    const v = view(client, "/inbox/questions");

    const first = await card(v);
    await user.click(within(first).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(first).getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(v.getByRole("article", { name: "Which port?" })).toHaveFocus());

    await user.click(v.getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(v.getByRole("button", { name: "Confirm answer" }));
    await waitFor(() => expect(v.getByRole("heading", { level: 1, name: "Questions" })).toHaveFocus());
  });

  it("keeps the choice and the focus of a card that an escalate moves to the part of the user", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal);
    let open = [question()];
    const v = view(fakeClient({ runs: async () => runs, open: async () => open }), "/inbox/questions");
    const overseer = await card(v);
    await user.click(within(overseer).getByRole("radio", { name: "Linear agent sessions" }));
    open = [question({ owner: "user", ownerReason: "the options are evenly balanced" })];
    await reload();
    const mine = await v.findByRole("region", { name: "For you 1" });
    const radio = within(mine).getByRole("radio", { name: "Linear agent sessions" });
    expect(radio).toBeChecked();
    expect(radio).toHaveFocus();
  });

  it("does not take the focus from another card when a card with a text answer moves to the part of the user", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal);
    const other = question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T09:00:00.000Z" });
    let open = [question(), other];
    const v = view(fakeClient({ runs: async () => runs, open: async () => open }), "/inbox/questions");
    const first = await card(v);
    await user.click(within(first).getByRole("radio", { name: "Write my own answer" }));
    await user.type(within(first).getByRole("textbox", { name: "Free-text answer" }), "Postgres");
    const radio = within(v.getByRole("article", { name: "Which port?" })).getByRole("radio", { name: "Linear agent sessions" });
    await user.click(radio);
    open = [question({ owner: "user", ownerReason: "the options are evenly balanced" }), other];
    await reload();
    const mine = await v.findByRole("region", { name: "For you 1" });
    expect(within(mine).getByRole("textbox", { name: "Free-text answer" })).toHaveValue("Postgres");
    expect(radio).toHaveFocus();
  });

  it("takes out a card on the next load when the user answered it on the watch page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [question()];
    const v = view(fakeClient({ runs: async () => runs, open: async () => open }), "/inbox/questions");
    expect(await card(v)).toBeInTheDocument();
    open = [];
    await reload();
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
  });

  it("shows the empty state when no question is open", async () => {
    const v = view(fakeClient({ answered: async () => [question({ status: "answered", answer: answer("user") })] }), "/inbox/questions");
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
  });
});

describe("routing", () => {
  it("shows when the last issue sync ended with no error", async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const client = fakeClient({ syncStatus: async () => ({ lastSyncAt: at }) });
    const v = view(client, "/inbox/routing");

    const line = await v.findByText(/Last issue sync of WT:/);
    expect(line).toHaveTextContent("Last issue sync of WT: 5 minutes ago.");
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
    const v = view(client, "/inbox/routing");
    expect(await v.findByText(/Last issue sync of WT:/)).toHaveTextContent("Last issue sync of WT: 5 minutes ago.");

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(v.getByText(/Last issue sync of WT:/)).toHaveTextContent("Last issue sync of WT: 15 minutes ago.");
  });

  it("keeps the time of the last issue sync when a later load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    let loads = 0;
    const client = fakeClient({
      syncStatus: () => (loads++ === 0 ? Promise.resolve({ lastSyncAt: at }) : Promise.reject(new Error("HTTP 500"))),
    });
    const v = view(client, "/inbox/routing");
    expect(await v.findByText(/Last issue sync of WT:/)).toHaveTextContent("Last issue sync of WT: 5 minutes ago.");

    await reload(CLOCK_MS + 1);
    expect(client.issues.syncStatus).toHaveBeenCalledTimes(2);
    expect(v.getByText(/Last issue sync of WT:/)).toHaveTextContent("Last issue sync of WT: 5 minutes ago.");
    expect(v.queryByText("Could not load the time of the last issue sync of WT.")).not.toBeInTheDocument();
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
    const v = view(client, "/inbox/routing");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(v.getByText("No successful issue sync of WT recorded yet.")).toBeInTheDocument();

    // The second load starts with the tick of the clock. The clock does not tick again before the load ends.
    await reload();
    vi.setSystemTime(new Date("2026-10-20T12:01:05.000Z"));
    await act(async () => end({ lastSyncAt: new Date().toISOString() }));
    expect(v.getByText(/Last issue sync of WT:/)).toHaveTextContent("Last issue sync of WT: just now.");
  });

  // The page lists the sightings of the team of the context, and the runner of each team syncs its issues: the line is
  // of that team only.
  it("shows the last issue sync of the team of the context only", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    const fresh = new Date(Date.now() - 60_000).toISOString();
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      syncStatus: async ({ team }) => ({ lastSyncAt: team === "NS" ? old : fresh }),
    });
    const v = view(client, "/ns/inbox/routing");
    expect(await v.findByText(/Last issue sync of NS:/)).toHaveTextContent("Last issue sync of NS: 3 days ago.");
    expect(v.queryByText(/issue sync of WT/)).not.toBeInTheDocument();
    expect(client.issues.syncStatus).toHaveBeenCalledWith({ team: "NS" });
    expect(client.issues.syncStatus).not.toHaveBeenCalledWith({ team: "WT" });
  });

  it("shows a team with no sync, and a team whose sync status does not load", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS"), runnerState("QA")],
      syncStatus: async ({ team }) => {
        if (team === "QA") throw new Error("HTTP 500");
        return { lastSyncAt: null };
      },
    });
    const ns = view(client, "/ns/inbox/routing");
    expect(await ns.findByText("No successful issue sync of NS recorded yet.")).toBeInTheDocument();
    cleanup();
    const qa = view(client, "/qa/inbox/routing");
    expect(await qa.findByRole("alert")).toHaveTextContent("Could not load the time of the last issue sync of QA.");
  });

  it("says that no successful issue sync is recorded yet", async () => {
    const v = view(fakeClient({}), "/inbox/routing");
    expect(await v.findByText("No successful issue sync of WT recorded yet.")).toBeInTheDocument();
  });

  it("says that it could not load the time of the last issue sync", async () => {
    const client = fakeClient({ syncStatus: () => Promise.reject(new Error("HTTP 500")), sightings: async () => [sighting()] });
    const v = view(client, "/inbox/routing");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load the time of the last issue sync of WT.");
    expect(await v.findByRole("article", { name: "WT-30 New issue" })).toBeInTheDocument();
  });

  it("shows only the open sightings: status, time, issue icon link, title, description, a message box and three actions", async () => {
    const runs = [run({ status: "done", updatedAt: "2026-10-20T12:00:00.000Z" })];
    const client = fakeClient({ sightings: async () => [sighting()], runs: async () => runs, open: async () => [question()] });
    const v = view(client, "/inbox/routing");

    const cards = await v.findAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["WT-30 New issue"]);
    const card = cards[0]!;
    expect(within(card).queryByText("needs decision")).not.toBeInTheDocument();
    const issue = within(card).getByRole("link", { name: "Issue WT-30" });
    expect(issue).toHaveAttribute("href", "/wt/issues/WT-30");
    expect(issue).toHaveClass("icon-link");
    expect(issue.parentElement?.lastElementChild).toBe(issue);
    expect(within(card).getByRole("heading", { name: "Show the new issues in the inbox" })).toBeInTheDocument();
    expect(within(card).getByText("Todo")).toBeInTheDocument();
    expect(within(card).getByText(formatRelative(sighting().createdAt))).toHaveAttribute("dateTime", sighting().createdAt);
    const region = within(card).getByRole("region", { name: "Description of WT-30" });
    expect(within(region).getByText("List the open sightings.")).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Scope", "Dev"]);
    expect(within(card).queryByText(/hint|dev \d|scoping \d/i)).not.toBeInTheDocument();
    expect(client.sightings.list).toHaveBeenCalledWith({ status: "open", team: "WT" });
    expect(client.issues.get).not.toHaveBeenCalled();
  });

  it("shows a red Blocked badge in the meta line, and the blockers in a popup on a click", async ({ signal }) => {
    const user = setupUser(signal);
    const issueBlockers = [
      { key: "NS-8", title: null, status: "Done", closedAt: "2026-10-20T08:00:00.000Z" },
      { key: "WT-28", title: "Store the hints", status: "In Progress", closedAt: null },
      { key: "WT-29", title: "Sync the relations", status: "Todo", closedAt: null },
    ];
    const v = view(fakeClient({ sightings: async () => [sighting({ issueBlockers, hint: sightingHint() })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const badge = within(card).getByRole("button", { name: "Blocked" });
    expect(badge).toHaveClass("badge-blocked");
    expect(badge.closest(".card-meta")).not.toBeNull();
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(badge);
    const dialog = v.getByRole("dialog", { name: "WT-30 is blocked by" });
    // The open blockers first, then the closed ones.
    expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent?.replace(/\s+/g, " "))).toEqual([
      "WT-28 Store the hints open",
      "WT-29 Sync the relations open",
      "NS-8 Done",
    ]);
    expect(within(dialog).getByRole("link", { name: "WT-28" })).toHaveAttribute("href", "/issues/WT-28");
    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  });

  it("closes the blockers popup with Close and with a click outside it", async ({ signal }) => {
    const user = setupUser(signal);
    const issueBlockers = [{ key: "WT-29", title: null, status: "Todo", closedAt: null }];
    const v = view(fakeClient({ sightings: async () => [sighting({ issueBlockers })] }), "/inbox/routing");

    const badge = await v.findByRole("button", { name: "Blocked" });
    await user.click(badge);
    await user.click(within(v.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(badge);
    await user.click(v.getByRole("dialog").parentElement!);
    expect(v.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // PUT /issues/blockers changes only issue_blockers, and GET /sightings reads the blockers from it.
  it("loads the sightings again on an issue_blockers change", async () => {
    const client = fakeClient({ sightings: async () => [sighting()] });
    const v = view(client, "/inbox/routing");
    await v.findByRole("article", { name: "WT-30 New issue" });
    const loads = client.sightings.list.mock.calls.length;
    await act(async () => changes.change("issue_blockers"));
    expect(client.sightings.list.mock.calls.length).toBeGreaterThan(loads);
  });

  it("shows no blocked badge when every blocker is closed", async () => {
    const issueBlockers = [{ key: "NS-8", title: null, status: "Done", closedAt: "2026-10-20T08:00:00.000Z" }];
    const v = view(fakeClient({ sightings: async () => [sighting({ issueBlockers })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).queryByRole("button", { name: "Blocked" })).not.toBeInTheDocument();
  });

  it("starts scoping with the message and takes the sighting out of the page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: async () => sighting({ status: "watched", message: "Look at the API." }),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look at the API.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));

    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "scope", message: "Look at the API." });
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
  });

  it.for([
    ["Scope", "scope"],
    ["Dev", "dev"],
  ] as const)("sends %s with no message when the box is blank", async ([label, action], { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "watched" }) });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "   ");
    await user.click(within(card).getByRole("button", { name: label }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action, message: null });
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("starts dev with the message", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "watched" }) });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Keep it small.");
    await user.click(within(card).getByRole("button", { name: "Dev" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "dev", message: "Keep it small." });
  });

  // The label of an action button, without the percent of the Jev hint.
  const label = (button: HTMLElement) => button.firstChild?.textContent;

  it.each(["Backlog", "Scoping"])("offers Dev for an issue in %s, primary with a dev hint", async (issueStatus) => {
    const v = view(fakeClient({ sightings: async () => [sighting({ issueStatus, hint: sightingHint() })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getAllByRole("button").map(label)).toEqual(["Dismiss", "Scope", "Dev"]);
    expect(within(card).getByRole("button", { name: /^Dev/ })).toHaveClass("primary");
  });

  it.each([
    ["In Review", "WT-30 is in In Review: Dev needs Backlog or Scoping or Todo"],
    [null, "WT-30 is in no known status: Dev needs Backlog or Scoping or Todo"],
  ])("shows Dev off with its Jev hint and the reason for an issue in %s, also with a dev hint", async (issueStatus, reason) => {
    const v = view(fakeClient({ sightings: async () => [sighting({ issueStatus, hint: sightingHint() })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getAllByRole("button").map(label)).toEqual(["Dismiss", "Scope", "Dev"]);
    const dev = within(card).getAllByRole("button")[2]!;
    expect(dev).toHaveTextContent("Dev, Jev hint 94%");
    expect(dev).toBeDisabled();
    expect(dev).toHaveAttribute("title", reason);
    expect(dev).toHaveClass("secondary");
    expect(within(card).getByRole("button", { name: /^Scope/ })).toHaveClass("primary");
  });

  it.each([
    ["a dev hint", sightingHint(), "Dev"],
    ["a scoping hint", sightingHint({ pDev: 0.42, answer: "scoping" }), "Scope"],
    ["no hint", null, "Scope"],
  ])("makes the action of the hint the primary one, with %s", async (_name, hint, primary) => {
    const v = view(fakeClient({ sightings: async () => [sighting({ hint })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const classes = within(card)
      .getAllByRole("button")
      .map((b) => [label(b), b.className]);
    expect(classes).toEqual(
      ["Dismiss", "Scope", "Dev"].map((label) => [label, label === primary ? "primary" : "secondary"]),
    );
  });

  it("dismisses with the message as the reason, and takes the sighting out of the page", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Not now.");
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "dismiss", message: "Not now." });
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("dismisses with no message when the box is empty", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) });
    const v = view(client, "/inbox/routing");

    await user.click(await v.findByRole("button", { name: "Dismiss" }));
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: "dismiss", message: null });
  });

  it.each([
    ["## What\n\nList them.\n\n## Scope\n\nWeb.", ["Scope"]],
    ["What\nList them.", []],
    ["# what:\n\nList them.", []],
    // Only a leading What goes.
    ["List them.\n\n## What\n\nMore.", ["What"]],
  ])("drops the leading What heading of the description, %#", async (issueDescription, headings) => {
    const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const region = within(card).getByRole("region", { name: "Description of WT-30" });
    expect(region).toHaveTextContent(/^List them\./);
    expect(within(region).queryAllByRole("heading").map((h) => h.textContent)).toEqual(headings);
  });

  it("says that the issue has no description", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription: " " })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getByText("No description.")).toBeInTheDocument();
    expect(within(card).queryByRole("region", { name: "Description of WT-30" })).not.toBeInTheDocument();
  });

  it("shows a short description whole, with no toggle", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting()] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getByRole("region", { name: "Description of WT-30" })).not.toHaveClass("clamped");
    expect(within(card).queryByRole("button", { name: "Show all" })).not.toBeInTheDocument();
  });

  it("clamps a long description, and shows all of it on a click", async ({ signal }) => {
    const user = setupUser(signal);
    const issueDescription = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}.`).join("\n\n");
    const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const region = within(card).getByRole("region", { name: "Description of WT-30" });
    expect(region).toHaveClass("clamped");
    const toggle = within(card).getByRole("button", { name: "Show all" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", region.id);

    await user.click(toggle);
    expect(region).not.toHaveClass("clamped");
    expect(within(card).getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  // The clamp hides the end of a long description. A keyboard user that tabs to a link or a box that scrolls
  // there sees it (WCAG 2.4.11).
  describe("a Tab into a clamped description", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}.`).join("\n\n");

    async function tabTo(user: ReturnType<typeof setupUser>, target: HTMLElement) {
      for (let i = 0; i < 50 && document.activeElement !== target; i++) await user.tab();
      expect(target).toHaveFocus();
    }

    it("opens it on a focus on a link, keeps it open while the focus moves in it, and opens it again after Show less", async ({ signal }) => {
      const user = setupUser(signal);
      const issueDescription = `${lines}\n\nSee [the plan](https://example.com/plan) and [the notes](https://example.com/notes).`;
      const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription })] }), "/inbox/routing");

      const card = await v.findByRole("article", { name: "WT-30 New issue" });
      const region = within(card).getByRole("region", { name: "Description of WT-30" });
      expect(region).toHaveClass("clamped");
      const plan = within(region).getByRole("link", { name: "the plan" });
      await tabTo(user, plan);
      expect(region).not.toHaveClass("clamped");
      const toggle = within(card).getByRole("button", { name: "Show less" });
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(plan).toHaveFocus();

      // Open: a focus that moves in it changes nothing.
      await user.tab();
      expect(within(region).getByRole("link", { name: "the notes" })).toHaveFocus();
      expect(region).not.toHaveClass("clamped");
      expect(toggle).toHaveAttribute("aria-expanded", "true");

      // Show less clamps it again, and it stays clamped while the focus is on the toggle.
      await user.tab();
      expect(toggle).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(region).toHaveClass("clamped");
      expect(toggle).toHaveTextContent("Show all");
      expect(toggle).toHaveAttribute("aria-expanded", "false");

      // The next focus that goes into it opens it again.
      await user.tab({ shift: true });
      expect(within(region).getByRole("link", { name: "the notes" })).toHaveFocus();
      expect(region).not.toHaveClass("clamped");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    });

    it.for([
      ["code block", "```\nconst wide = 1;\n```", "Code"],
      ["table", "| A | B |\n| - | - |\n| 1 | 2 |", "Table"],
    ] as const)("opens it on a focus on a %s that scrolls", async ([, block, name], { signal }) => {
      const layout = mockOverflow({ scrollWidth: 600, clientWidth: 300 });
      try {
        const user = setupUser(signal);
        const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription: `${lines}\n\n${block}` })] }), "/inbox/routing");

        const card = await v.findByRole("article", { name: "WT-30 New issue" });
        const region = within(card).getByRole("region", { name: "Description of WT-30" });
        expect(region).toHaveClass("clamped");
        const box = within(region).getByRole("group", { name });
        await tabTo(user, box);
        expect(region).not.toHaveClass("clamped");
        expect(within(card).getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
        expect(box).toHaveFocus();
      } finally {
        layout.restore();
      }
    });

    it("changes nothing in a short description", async ({ signal }) => {
      const user = setupUser(signal);
      const issueDescription = "See [the plan](https://example.com/plan).";
      const v = view(fakeClient({ sightings: async () => [sighting({ issueDescription })] }), "/inbox/routing");

      const card = await v.findByRole("article", { name: "WT-30 New issue" });
      const region = within(card).getByRole("region", { name: "Description of WT-30" });
      await tabTo(user, within(region).getByRole("link", { name: "the plan" }));
      expect(region).not.toHaveClass("clamped");
      expect(within(card).queryByRole("button", { name: /Show (all|less)/ })).not.toBeInTheDocument();
    });
  });

  it("keeps the sighting and shows the error when the decision fails", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: () => Promise.reject(new ApiRequestError(500, { error: "the store is locked" })),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Go.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("Could not decide: the store is locked");
    expect(within(card).getByRole("button", { name: "Scope" })).toBeEnabled();
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("Go.");
  });

  it.for([
    [409, "the sighting is already dismissed"],
    [404, "sighting not found"],
  ] as const)("takes the sighting out with no error when the api answers %i to a decision with no message", async ([status, error], { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      sightings: async () => [sighting()],
      decide: () => Promise.reject(new ApiRequestError(status, { error })),
    });
    const v = view(client, "/inbox/routing");

    await user.click(await v.findByRole("button", { name: "Dismiss" }));
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.for([
    [404, "Scope", "sighting not found", "WT-30 does not wait for a decision anymore"],
    [409, "Scope", "the sighting is already dismissed", "WT-30 has a decision already"],
    [404, "Dismiss", "sighting not found", "WT-30 does not wait for a decision anymore"],
    [409, "Dismiss", "the sighting is already dismissed", "WT-30 has a decision already"],
  ] as const)("keeps the card and the message, and says why it was not sent, when the api answers %i to %s", async ([status, action, error, why], { signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(status, { error })),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    await user.click(within(card).getByRole("button", { name: action }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(`Your message was not sent: ${why}.`);
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("Look.");
    expect(within(card).queryByRole("button", { name: /reply|dismiss/i })).not.toBeInTheDocument();

    // The next load does not have the sighting. The card stays until the user closes it.
    open = [];
    await reload();
    expect(v.getByRole("textbox", { name: "Message" })).toHaveValue("Look.");
    await user.click(within(card).getByRole("button", { name: "Close" }));
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
    expect(client.sightings.decide).toHaveBeenCalledTimes(1);
    expect(client.sightings.decide).toHaveBeenCalledWith("si1", { action: action.toLowerCase(), message: "Look." });
  });

  it("does not show the card again when a load took it out before the api answered 409 to a reply", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    let refuse: (err: unknown) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((_, reject) => (refuse = reject)),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [];
    await reload();
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();

    await act(async () => refuse(new ApiRequestError(409, { error: "the sighting is already watched" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(v.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(v.getByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps a kept card in its place among the sightings with the same time when a load does not have it", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The three sightings have the same createdAt. The api gives them in this order.
    let open = [sighting({ id: "si2", issue: "WT-31" }), sighting(), sighting({ id: "si3", issue: "WT-32" })];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(409, { error: "the sighting is already dismissed" })),
    });
    const v = view(client, "/inbox/routing");
    const names = () => v.getAllByRole("article").map((a) => a.getAttribute("aria-label"));

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    await within(card).findByRole("alert");

    // The next load does not have WT-30. Its card stays between WT-31 and WT-32.
    open = [open[0]!, open[2]!];
    await reload();
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("Look.");
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
  });

  it("keeps the card and the message, and says that the issue does not wait, when a load does not have the sighting", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({ sightings: async () => open });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    // The issue moved to Done, or a decision in another tab came first.
    open = [];
    await reload();
    expect(within(card).getByRole("alert")).toHaveTextContent(
      "WT-30 does not wait for a decision anymore. Copy the message if you need it.",
    );
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("Look.");
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveAttribute("readonly");
    expect(within(card).queryByRole("button", { name: /reply|dismiss/i })).not.toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "Close" }));
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
    expect(client.sightings.decide).not.toHaveBeenCalled();
  });

  it.for([
    ["an empty box", ""],
    ["a blank box", "  "],
  ])("takes the card out with no notice when a load does not have the sighting and the card has %s", async ([_, text], { signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const v = view(fakeClient({ sightings: async () => open }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    if (text) await user.type(within(card).getByRole("textbox", { name: "Message" }), text);
    open = [];
    await reload();
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("takes the card out when the user clears the box before a load does not have the sighting", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const v = view(fakeClient({ sightings: async () => open }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const box = within(card).getByRole("textbox", { name: "Message" });
    await user.type(box, "Look.");
    await user.clear(box);
    open = [];
    await reload();
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps a card with a message in its place among the sightings with the same time when a load does not have it", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The three sightings have the same createdAt. The api gives them in this order.
    let open = [sighting({ id: "si2", issue: "WT-31" }), sighting(), sighting({ id: "si3", issue: "WT-32" })];
    const v = view(fakeClient({ sightings: async () => open }), "/inbox/routing");
    const names = () => v.getAllByRole("article").map((a) => a.getAttribute("aria-label"));

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");

    // The next load does not have WT-30. Its card stays between WT-31 and WT-32.
    open = [open[0]!, open[2]!];
    await reload();
    expect(within(card).getByRole("alert")).toHaveTextContent("WT-30 does not wait for a decision anymore.");
    expect(names()).toEqual(["WT-31 New issue", "WT-30 New issue", "WT-32 New issue"]);
  });

  it("does not show the card again when a load took it out before the decision failed for another reason", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    let refuse: (err: unknown) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((_, reject) => (refuse = reject)),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [];
    await reload();
    expect(await v.findByText("No open sightings.")).toBeInTheDocument();

    await act(async () => refuse(new ApiRequestError(500, { error: "the store is locked" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(v.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(v.getByText("No open sightings.")).toBeInTheDocument();
  });

  it("keeps the card with its message when a decision failed and a later load does not have the sighting", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open = [sighting()];
    const client = fakeClient({
      sightings: async () => open,
      decide: () => Promise.reject(new ApiRequestError(500, { error: "the store is locked" })),
    });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Look.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    await within(card).findByText("Could not decide: the store is locked");
    open = [];
    await reload();
    expect(within(card).getByText(/WT-30 does not wait for a decision anymore/)).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: "Message" })).toHaveValue("Look.");
  });

  it("names the action in flight and disables the card until the api answers", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ sightings: async () => [sighting()], decide: () => new Promise(() => {}) });
    const v = view(client, "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.type(within(card).getByRole("textbox", { name: "Message" }), "Go.");
    await user.click(within(card).getByRole("button", { name: "Scope" }));
    expect(within(card).getByRole("button", { name: "Starting scoping…" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Dismiss" })).toBeDisabled();
    expect(within(card).getByRole("textbox", { name: "Message" })).toBeDisabled();
  });

  it.each([
    [sightingHint(), "6%", "94%"],
    [sightingHint({ pDev: 0.42, answer: "scoping" }), "58%", "42%"],
    // Rounded down, so Dev with a scoping answer does not show the 90% of a dev answer.
    [sightingHint({ pDev: 0.899, answer: "scoping" }), "10%", "89%"],
    [sightingHint({ pDev: 0.8999999, answer: "scoping" }), "10%", "89%"],
    // 0.29 * 100 is 28.999999999999996 in floating point. The hint shows 29%, not 28%.
    [sightingHint({ pDev: 0.29, answer: "scoping" }), "71%", "29%"],
    [sightingHint({ pDev: 0.57, answer: "scoping" }), "43%", "57%"],
  ])("shows the Jev hint in the Scope and Dev buttons, %#", async (hint, scope, dev) => {
    const v = view(fakeClient({ sightings: async () => [sighting({ hint })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Dismiss",
      `Scope, Jev hint ${scope}`,
      `Dev, Jev hint ${dev}`,
    ]);
    expect(card.querySelector(".card-meta")).not.toHaveTextContent("Jev hint");
  });

  it("shows no Jev hint when the sighting has no hint", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting({ hint: null })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    expect(card).not.toHaveTextContent("Jev hint");
    expect(card.querySelector(".hint-percent")).toBeNull();
  });

  it("shows the issue key as a text link when the sighting has no issue title and status", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting({ issueTitle: null, issueStatus: null })] }), "/inbox/routing");

    const card = await v.findByRole("article", { name: "WT-30 New issue" });
    const meta = card.firstElementChild as HTMLElement;
    expect(within(meta).getByRole("link", { name: "WT-30" })).toBeInTheDocument();
    expect(meta).not.toHaveTextContent("Show the new issues in the inbox");
    expect(meta).not.toHaveTextContent("Todo");
  });

  it.each([
    ["with an issue title", "New issue", 3],
    ["with no issue title", null, 2],
  ])("puts the headings of the description of a sighting %s below the heading above them, with no gap", async (_, issueTitle, level) => {
    const sightings = [sighting({ issueTitle, issueDescription: "# Plan\n\nList them." })];
    const v = view(fakeClient({ sightings: async () => sightings }), "/inbox/routing");

    const card = await v.findByRole("article", { name: /^WT-30/ });
    const region = within(card).getByRole("region", { name: "Description of WT-30" });
    expect(within(region).getByRole("heading", { name: "Plan" })).toHaveProperty("tagName", `H${level}`);
    expect(headingFaults(document.body)).toEqual([]);
  });

  it("names the actions with the issue key through the group of the card", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting()] }), "/inbox/routing");

    const group = await v.findByRole("group", { name: "Decide on WT-30" });
    expect(within(group).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Scope", "Dev"]);
  });

  it("moves the focus to the next sighting after a decision, and to the page title after the last", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      decide: async (id) => sighting({ id, status: "dismissed" }),
    });
    const v = view(client, "/inbox/routing");

    const first = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(v.getByRole("article", { name: "WT-31 New issue" })).toHaveFocus());

    await user.click(v.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(v.getByRole("heading", { level: 1, name: "Routing" })).toHaveFocus());
  });

  it("moves the focus to the same sighting again when a second decision picks it", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      sightings: async () => [
        sighting(),
        sighting({ id: "si2", issue: "WT-31" }),
        sighting({ id: "si3", issue: "WT-32" }),
      ],
      decide: async (id) => sighting({ id, status: "dismissed" }),
    });
    const v = view(client, "/inbox/routing");

    const first = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    const middle = v.getByRole("article", { name: "WT-31 New issue" });
    await waitFor(() => expect(middle).toHaveFocus());

    // The last card has no card after it, so the focus goes back to the card before it.
    const last = v.getByRole("article", { name: "WT-32 New issue" });
    await user.click(within(last).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(v.queryByRole("article", { name: "WT-32 New issue" })).not.toBeInTheDocument());
    await waitFor(() => expect(middle).toHaveFocus());
  });

  it("keeps the focus in another card when the user went there while the decision was in flight", async ({ signal }) => {
    const user = setupUser(signal);
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    const v = view(client, "/inbox/routing");

    const first = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    const second = v.getByRole("article", { name: "WT-31 New issue" });
    const box = within(second).getByRole("textbox", { name: "Message" });
    await user.click(box);
    expect(box).toHaveFocus();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await waitFor(() => expect(v.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument());
    expect(box).toHaveFocus();
  });

  it("does not move the focus when a load took the decided card out during the decision", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const a = sighting();
    const b = sighting({ id: "si2", issue: "WT-31" });
    let open = [a, b];
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    const v = view(client, "/inbox/routing");

    const first = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    // A decision in another tab takes WT-30 out before this decision ends.
    open = [b];
    await reload();
    expect(v.queryByRole("article", { name: "WT-30 New issue" })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(document.body).toHaveFocus();
  });

  it("moves the focus to a sighting of the latest list when a load changed it during the decision", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const a = sighting();
    const b = sighting({ id: "si2", issue: "WT-31" });
    const c = sighting({ id: "si3", issue: "WT-32" });
    let open = [a, b, c];
    let answer: (s: ReturnType<typeof sighting>) => void = () => {};
    const client = fakeClient({
      sightings: async () => open,
      decide: () => new Promise((resolve) => (answer = resolve)),
    });
    const v = view(client, "/inbox/routing");

    const first = await v.findByRole("article", { name: "WT-30 New issue" });
    await user.click(within(first).getByRole("button", { name: "Dismiss" }));
    // A decision in another tab takes WT-31 out before this decision ends.
    open = [a, c];
    await reload();
    expect(v.queryByRole("article", { name: "WT-31 New issue" })).not.toBeInTheDocument();

    await act(async () => answer(sighting({ status: "dismissed" })));
    await waitFor(() => expect(v.getByRole("article", { name: "WT-32 New issue" })).toHaveFocus());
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
  const hold = (v: View) => v.queryByText(/^Disk space of/);
  // The run of an ops watch: the watch that has no issue (ADR 0038).
  const opsRun = (id: string, watchId: string) => run({ id, watchId, issue: null, kind: "ops", opsAction: "runner", status: "waiting" });
  const page = async (more: Parameters<typeof fakeClient>[0]) => {
    const v = view(fakeClient({ runs: async () => [run()], open: async () => [question()], ...more }), "/inbox/questions");
    await v.findByRole("article", { name: "Which store holds agent messages?" });
    return v;
  };

  it("names the low disks, says that an answer waits, and links to the Ops page of the team", async () => {
    const v = await page({ disk: async () => held() });
    const line = (await v.findByText(/^Disk space of/)).closest("p")!;
    expect(line).toHaveTextContent(
      "Disk space of WT is low: /var/lib/docker and / have less than 5.0 GiB free. No run starts or resumes, so a sent message or an answer waits until there is space again. See Ops.",
    );
    expect([...line.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["/var/lib/docker", "/"]);
    expect(line.closest("[role=status]")).not.toBeNull();
    expect(within(line).getByRole("link", { name: "Ops" })).toHaveAttribute("href", "/wt/ops?tab=runners");
  });

  it("shows the hold of the team of the context, with the team in the line", async () => {
    const disk = vi.fn(async ({ team }: { team?: string } = {}) => held({ held: team === "NS" }));
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      open: async () => [question({ issue: "NS-4", team: "NS", watchId: "w2", runId: "r2" })],
      disk,
    });
    const v = view(client, "/ns/inbox/questions");
    const line = (await v.findByText(/^Disk space of/)).closest("p")!;
    expect(line).toHaveTextContent(/^Disk space of NS is low: /);
    expect(within(line).getByRole("link", { name: "Ops" })).toHaveAttribute("href", "/ns/ops?tab=runners");
    expect(disk).toHaveBeenCalledWith({ team: "NS" });
    expect(disk).not.toHaveBeenCalledWith({ team: "WT" });
  });

  // An ops watch can be of each team (ADR 0033): its question is of the team of its watch, so the page of that team has it.
  it("shows the hold of the team of the context for an ops question with no issue", async () => {
    const disk = vi.fn(async ({ team }: { team?: string } = {}) => held({ held: team === "NS" }));
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      runs: async () => [opsRun("r2", "w2")],
      open: async () => [question({ issue: null, team: "NS", watchId: "w2", runId: "r2" })],
      disk,
    });
    const v = view(client, "/ns/inbox/questions");
    expect(await v.findByText(/^Disk space of NS is low/)).toBeInTheDocument();
    expect(disk).not.toHaveBeenCalledWith({ team: "WT" });
    expect(client.watches.list).not.toHaveBeenCalled();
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

  it("loads no disk report and shows no line with no open questions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    const v = view(fakeClient({ runs: async () => [run()], open: async () => [], disk }), "/inbox/questions");
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
    await reload();
    expect(disk).not.toHaveBeenCalled();
    expect(hold(v)).toBeNull();
  });

  it("shows the line in a status that is in the page before the hold starts", async () => {
    // Every load gets the same report, so the resolve reaches the load that is live.
    let resolve: (value: ReturnType<typeof held>) => void = () => {};
    const report = new Promise<ReturnType<typeof held>>((r) => (resolve = r));
    const disk = vi.fn(() => report);
    const v = await page({ disk });
    await waitFor(() => expect(disk).toHaveBeenCalled());
    const before = v.queryAllByRole("status");
    await act(async () => resolve(held()));
    const line = (await v.findByText(/^Disk space of/)).closest("p")!;
    expect(before).toContain(line.closest("[role=status]"));
  });

  it("removes the line and stops the disk loads when the last question leaves", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const disk = vi.fn(async () => held());
    let open = [question()];
    const v = await page({ open: async () => open, disk });
    expect(await v.findByText(/^Disk space of/)).toBeInTheDocument();
    open = [];
    await reload();
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
    expect(hold(v)).toBeNull();
    const calls = disk.mock.calls.length;
    await reload(2 * CLOCK_MS);
    expect(disk).toHaveBeenCalledTimes(calls);
    expect(hold(v)).toBeNull();
  });

  it("removes the line when a load clears the hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = held();
    const v = await page({ disk: async () => state });
    expect(await v.findByText(/^Disk space of/)).toBeInTheDocument();
    state = held({ held: false });
    await reload();
    expect(hold(v)).toBeNull();
  });
});

describe("the new count on the inbox pages", () => {
  const runs = [run({ id: "r1", status: "waiting", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })];

  it("announces the new count of the sightings when a poll adds one, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [sighting()];
    const client = fakeClient({ sightings: async () => open });
    const v = view(client, "/inbox/routing");
    await v.findByRole("article", { name: "WT-30 New issue" });
    const status = v.getByRole("status", { name: "New sightings" });
    // The first load announces nothing.
    expect(status).toBeEmptyDOMElement();

    open = [sighting({ id: "si2", issue: "WT-31", issueTitle: "Other issue" }), sighting()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 open sightings, 1 new."));

    const changed = watchChanges(status);
    const loads = client.sightings.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.sightings.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed()).toBe(0);
  });

  it("announces nothing when a poll takes a sighting out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [sighting(), sighting({ id: "si2", issue: "WT-31", issueTitle: "Other issue" })];
    const v = view(fakeClient({ sightings: async () => open }), "/inbox/routing");
    await v.findByRole("article", { name: "WT-30 New issue" });
    const changed = watchChanges(v.getByRole("status", { name: "New sightings" }));

    open = [sighting()];
    await reload();
    await waitFor(() => expect(v.queryByRole("article", { name: /WT-31/ })).not.toBeInTheDocument());
    expect(changed()).toBe(0);
  });

  it("clears the new count, and announces nothing, when a poll takes the new sighting out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [sighting()];
    const v = view(fakeClient({ sightings: async () => open }), "/inbox/routing");
    await v.findByRole("article", { name: "WT-30 New issue" });
    const status = v.getByRole("status", { name: "New sightings" });

    open = [sighting({ id: "si2", issue: "WT-31", issueTitle: "Other issue" }), sighting()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 open sightings, 1 new."));

    const added = watchAdditions(status);
    open = [sighting()];
    await reload();
    await waitFor(() => expect(v.queryByRole("article", { name: /WT-31/ })).not.toBeInTheDocument());
    expect(status).toBeEmptyDOMElement();
    open = [];
    await reload();
    await v.findByText("No open sightings.");
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });

  it("clears the new count, and announces nothing, when the user dismisses a sighting", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal);
    let open = [sighting()];
    const client = fakeClient({ sightings: async () => open, decide: async () => sighting({ status: "dismissed" }) });
    const v = view(client, "/inbox/routing");
    await v.findByRole("article", { name: "WT-30 New issue" });
    const status = v.getByRole("status", { name: "New sightings" });

    open = [sighting({ id: "si2", issue: "WT-31", issueTitle: "Other issue" }), sighting()];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 open sightings, 1 new."));

    const added = watchAdditions(status);
    const card = v.getByRole("article", { name: /WT-31/ });
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(v.queryByRole("article", { name: /WT-31/ })).not.toBeInTheDocument());
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });

  it("announces the new count of the questions when a poll adds one, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [question()];
    const client = fakeClient({ runs: async () => runs, open: async () => open });
    const v = view(client, "/inbox/questions");
    await v.findByRole("article", { name: "Which store holds agent messages?" });
    const status = v.getByRole("status", { name: "New questions" });
    expect(status).toBeEmptyDOMElement();

    open = [question(), question({ id: "q2", question: "Which port?", createdAt: "2026-10-20T10:30:00.000Z" })];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 questions that wait, 1 new."));

    const changed = watchChanges(status);
    const loads = client.questions.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.questions.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed()).toBe(0);
  });

  // The saved list of an earlier mount shows at once (useLive). The first load of the mount is the list that announces
  // nothing, not the saved list.
  it.each([
    ["sightings", "/inbox/routing", "sightings", (n: number) => sighting({ id: `si${n}`, issue: `WT-3${n}` })],
    ["questions", "/inbox/questions", "open", (n: number) => question({ id: `q${n}`, question: `Question ${n}?` })],
    ["extractions", "/inbox/extractions", "allExtractions", (n: number) => extraction({ id: `e${n}`, title: `Extraction ${n}` })],
    ["asks", "/inbox/asks", "allAsks", (n: number) => ask({ id: `k${n}`, title: `Ask ${n}` })],
  ] as const)("announces no new %s for the difference between the saved list and the first load of a later mount", async (name, path, load, item) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let list: unknown[] = [item(1)];
    const client = () => fakeClient({ runs: async () => runs, watches: async () => [watch()], [load]: async () => [...list] });
    const first = renderApp(client(), path);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(within(first.container).getByRole("status", { name: `New ${name}` })).toBeEmptyDOMElement();
    first.unmount();

    list = [item(2), ...list];
    const v = view(client(), path);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const status = v.getByRole("status", { name: `New ${name}` });
    expect(status).toBeEmptyDOMElement();

    list = [item(3), ...list];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent(/^3 .+, 1 new\.$/));
  });

  it("announces a new question again when the count is the same as in the last announcement", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = [question()];
    const v = view(fakeClient({ runs: async () => runs, open: async () => open }), "/inbox/questions");
    await v.findByRole("article", { name: "Which store holds agent messages?" });
    const status = v.getByRole("status", { name: "New questions" });

    open = [question(), question({ id: "q2", question: "Which port?" })];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent("2 questions that wait, 1 new."));
    const before = status.firstElementChild;

    // q2 goes and q3 comes: the text is the same, but the node is new, so a screen reader reads it.
    open = [question(), question({ id: "q3", question: "Which shell?" })];
    await reload();
    await v.findByRole("article", { name: "Which shell?" });
    expect(status).toHaveTextContent("2 questions that wait, 1 new.");
    expect(status.firstElementChild).not.toBe(before);
  });
});
