import { act, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, CANCELED_BY_USER } from "@watchtower/contract";
import { issue, question, run, runnerState, watch } from "../test/fixtures.ts";
import { changes, fakeClient, reload, renderApp, setupUser, view, viewAt, type View } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { expectWatchIcon } from "../test/iconLinks.ts";

afterEach(() => {
  vi.useRealTimers();
});

const panel = (v: View, name: RegExp | string) => v.getByRole("tabpanel", { name });
// The header of the page, not the one of the layout.
const header = (v: View) => v.getByRole("heading", { level: 1 }).closest("header") as HTMLElement;
// The header after the route loads the row of the issue: the link to Linear shows only then.
const findHeader = async (v: View) => (await v.findByRole("link", { name: "Open in Linear" })).closest("header") as HTMLElement;
// The Linear status line by its visible text. The hidden label splits the text into more than one element.
const status = (v: View) => v.queryByText((_, el) => el?.tagName === "P" && /^Linear status /.test(el.textContent ?? ""));
// The text of each badge in the element that a sighted user sees: the text without the hidden labels.
const badges = (el: HTMLElement) =>
  [...el.querySelectorAll(".badge")].map((badge) => {
    const copy = badge.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".visually-hidden").forEach((hidden) => hidden.remove());
    return copy.textContent;
  });

const answered = question({
  id: "q2",
  issue: "WT-86",
  runId: "r1",
  question: "Which port?",
  status: "answered",
  answer: { optionKey: null, text: "Use 8100.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z", via: null },
});

// The run r1 of the questions, in the runs of the issue.
const runs = async () => [run({ issue: "WT-86" })];

// w2 is the newest watch of the issue. Its latest run, r3, is running. w1 has the run r1 of the questions.
function issueClient() {
  return fakeClient({
    open: async () => [question({ issue: "WT-86", runId: "r1" })],
    answered: async () => [answered],
    runs: async () => [
      run({ id: "r3", watchId: "w2", issue: "WT-86", status: "running", createdAt: "2026-10-21T11:00:00.000Z" }),
      run({ id: "r2", watchId: "w2", issue: "WT-86", status: "failed", createdAt: "2026-10-21T10:30:00.000Z" }),
      run({ id: "r1", watchId: "w1", issue: "WT-86", status: "waiting" }),
    ],
    watches: async () => [watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }), watch({ issue: "WT-86" })],
    getIssue: async () => issue({ key: "WT-86", title: "Issue page tabs", status: "In Progress" }),
  });
}

async function openTab(user: ReturnType<typeof setupUser>, v: View, name: RegExp | string) {
  await user.click(await v.findByRole("tab", { name }));
}

describe("issue page header", () => {
  it("shows the key, the title, the Linear status and Open in Linear", async () => {
    const client = issueClient();
    const v = view(client, "/wt/issues/WT-86");
    const heading = await v.findByRole("heading", { level: 1, name: "WT-86 Issue page tabs" });
    expect(within(heading).getByRole("link", { name: "WT-86" })).toHaveAttribute("aria-current", "page");
    expect(status(v)).toHaveTextContent(/^Linear status In Progress$/);
    expect(within(header(v)).getByRole("link", { name: "Open in Linear" })).toHaveAttribute(
      "href",
      "https://linear.app/vibegarage/issue/WT-86",
    );
    expect(client.issues.get).toHaveBeenCalledWith("WT-86");
  });

  it("copies the issue key, with the copy button outside the heading", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(issueClient(), "/wt/issues/WT-86");
    const heading = await v.findByRole("heading", { level: 1, name: "WT-86 Issue page tabs" });
    expect(within(heading).queryByRole("button")).not.toBeInTheDocument();
    await user.click(within(header(v)).getByRole("button", { name: "Copy issue ID" }));
    expect(writeText).toHaveBeenCalledWith("WT-86");
  });

  it("shows the key and Open in Linear, with no title and no status, when the issue is not synced", async () => {
    const client = fakeClient();
    const v = view(client, "/wt/issues/WT-86");
    await waitFor(() => expect(client.issues.get).toHaveBeenCalledWith("WT-86"));
    // The 404 settles before the checks, so a wrong failed mark has time to show.
    await act(async () => {
      await client.issues.get.mock.results[0]!.value.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(v.getByRole("heading", { level: 1 })).toHaveTextContent(/^WT-86$/);
    expect(status(v)).not.toBeInTheDocument();
    expect(within(header(v)).getByRole("link", { name: "Open in Linear" })).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["the key and the title, when the issue titles have the issue", [issue({ key: "WT-86", title: "Issue page tabs" })], "WT-86 Issue page tabs"],
    ["only the key, when the issue titles do not have the issue", [], "WT-86"],
  ])("shows %s, while the load of the row does not end", async (_, issues, name) => {
    const v = view(fakeClient({ issues: async () => issues, getIssue: () => new Promise<never>(() => {}) }), "/wt/issues/WT-86");
    const heading = await v.findByRole("heading", { level: 1, name });
    expect(heading).toHaveAttribute("id", "page-title");
    expect(heading.closest("section")).toHaveAttribute("aria-labelledby", "page-title");
  });

  it("keeps the text of the heading when the load of the row ends", async () => {
    const row = issue({ key: "WT-86", title: "Issue page tabs", status: "In Progress" });
    let end = (_: typeof row) => {};
    const client = fakeClient({ issues: async () => [row], getIssue: () => new Promise((resolve) => (end = resolve)) });
    const v = view(client, "/wt/issues/WT-86");
    const heading = await v.findByRole("heading", { level: 1, name: "WT-86 Issue page tabs" });
    const before = heading.textContent;
    expect(status(v)).not.toBeInTheDocument();
    // The page starts no load of its lists before the row tells the team of the issue.
    expect(client.watches.list).not.toHaveBeenCalledWith({ issue: "WT-86" });
    await act(async () => end(row));
    expect(status(v)).toBeInTheDocument();
    await waitFor(() => expect(client.watches.list).toHaveBeenCalledWith({ issue: "WT-86" }));
    // The same element: a heading that has the focus keeps it.
    expect(v.getByRole("heading", { level: 1 })).toBe(heading);
    expect(heading.textContent).toBe(before);
  });

  // PUT /issues/blockers changes only issue_blockers, and GET /issues/:key reads the blockers from it.
  it("loads the issue once, and again on an issue_blockers change", async () => {
    const client = issueClient();
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("heading", { level: 1, name: "WT-86 Issue page tabs" });
    // The route loads the row once, for the team of the row and for the header.
    expect(client.issues.get).toHaveBeenCalledTimes(1);
    await act(async () => changes.change("issue_blockers"));
    expect(client.issues.get).toHaveBeenCalledTimes(2);
  });

  it("shows a canceled latest run as canceled, not failed", async () => {
    const canceled = { status: "failed" as const, error: CANCELED_BY_USER, stoppedAt: "2026-10-21T11:00:00.000Z" };
    const v = view(
      fakeClient({
        runs: async () => [run({ id: "r2", watchId: "w2", issue: "WT-86", ...canceled })],
        watches: async () => [watch({ id: "w2", issue: "WT-86" })],
      }),
      "/wt/issues/WT-86",
    );
    const link = await within(await findHeader(v)).findByRole("link", { name: /^Watch started / });
    expect(link.parentElement).toHaveTextContent(/^Watch started .+ Latest run canceled$/);
    expect(link.parentElement).not.toHaveTextContent(/failed/);
  });

  it("links to the newest open watch with the status of its latest run, next to Start dev run", async () => {
    const v = view(
      fakeClient({
        runs: async () => [
          run({ id: "r3", watchId: "w3", issue: "WT-86", status: "done", createdAt: "2026-10-22T10:00:00.000Z" }),
          run({ id: "r2", watchId: "w2", issue: "WT-86", status: "running", createdAt: "2026-10-21T11:00:00.000Z" }),
          run({ id: "r1", watchId: "w2", issue: "WT-86", status: "failed" }),
        ],
        watches: async () => [
          watch({ id: "w3", issue: "WT-86", createdAt: "2026-10-22T10:00:00.000Z", doneAt: "2026-10-22T12:00:00.000Z" }),
          watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }),
          watch({ id: "w1", issue: "WT-86" }),
        ],
      }),
      "/wt/issues/WT-86",
    );
    const link = await within(await findHeader(v)).findByRole("link", { name: /^Watch started / });
    expect(link).toHaveAttribute("href", "/wt/watches/w2");
    expect(link.parentElement).toHaveTextContent(/^Watch started .+ Latest run running$/);
    expect(badges(link.parentElement!)).toEqual(["run running"]);
    // The run badge describes the link, so a screen reader that moves from link to link hears it. The test
    // library trims the text of each element, so it drops the space at the end of the hidden label.
    expect(link).toHaveAccessibleDescription(/^Latest ?run running$/);
    expect(within(header(v)).getByRole("button", { name: "Start dev run" })).toBeInTheDocument();
  });

  // The Watches tab shows each watch in a row, but the action line of the header shows the open watch as text.
  it("shows the open watch in the action line as text in its paragraph, with no row and no block in the paragraph", async () => {
    const v = view(fakeClient({ watches: async () => [watch({ id: "w2", issue: "WT-86" })] }), "/wt/issues/WT-86");
    const link = await within(await findHeader(v)).findByRole("link", { name: /^Watch started / });
    expect(link.parentElement).toHaveClass("card-meta");
    expect(header(v).querySelector(".issue-actions .row")).toBeNull();
    expect(header(v).querySelectorAll("p p, p div")).toHaveLength(0);
  });

  it("has Start dev run and no watch link when the issue has no open watch", async () => {
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86", doneAt: "2026-10-22T10:00:00.000Z" })],
    });
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    expect(within(header(v)).getByRole("button", { name: "Start dev run" })).toBeInTheDocument();
    expect(within(header(v)).queryByRole("link", { name: /^Watch started / })).not.toBeInTheDocument();
  });
});

describe("issue page tabs", () => {
  it("has the tabs Watches, Questions and Answers, and no Runs list", async () => {
    const v = view(issueClient(), "/wt/issues/WT-86");
    const tabs = within(await v.findByRole("tablist", { name: "Issue" })).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Watches", "Questions 1 that waits", "Answers"]);
    expect(v.queryByRole("region", { name: "Runs" })).not.toBeInTheDocument();
    expect(v.queryByRole("article", { name: /scoping/ })).not.toBeInTheDocument();
    expect(v.queryByText(/runs on this issue/)).not.toBeInTheDocument();
  });

  it("selects the Questions tab when the issue has an open question", async () => {
    const v = view(issueClient(), "/wt/issues/WT-86");
    expect(await v.findByRole("tab", { name: /^Questions/ })).toHaveAttribute("aria-selected", "true");
    expect(panel(v, /^Questions/)).toBeVisible();
    expect(v.getByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "false");
  });

  it("selects the Watches tab when the issue has no open question", async () => {
    const v = view(fakeClient({ answered: async () => [answered], runs }), "/wt/issues/WT-86");
    expect(await v.findByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
    expect(v.getByRole("tab", { name: "Questions" })).toHaveTextContent(/^Questions$/);
  });

  it("lists an open question that does not wait with no count, no first select and no call to answer", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ open: async () => [question({ issue: "WT-86", runId: "r1", waits: false })], runs }), "/wt/issues/WT-86");
    expect(await v.findByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
    const questions = v.getByRole("tab", { name: "Questions" });
    expect(questions).toHaveTextContent(/^Questions$/);
    await openTab(user, v, "Questions");
    const card = within(panel(v, "Questions")).getByRole("article", { name: "Which store holds agent messages?" });
    expect(within(card).queryByRole("link", { name: "Answer in the watch" })).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Open the watch" })).toHaveAttribute("href", "/wt/watches/w1");
  });

  it("keeps the selected tab when a load brings an open question", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open = false;
    const v = view(
      fakeClient({ open: async () => (open ? [question({ issue: "WT-86" })] : []), runs }),
      "/wt/issues/WT-86",
    );
    expect(await v.findByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
    open = true;
    await reload();
    const questions = v.getByRole("tab", { name: /^Questions/ });
    await waitFor(() => expect(questions).toHaveTextContent(/^Questions 1 that waits$/));
    expect(questions).toHaveAttribute("aria-selected", "false");
    expect(v.getByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
  });

  it("selects the tab from the first load of a second mount, not from the saved data of the first mount", async () => {
    let open = false;
    const client = () => fakeClient({ open: async () => (open ? [question({ issue: "WT-86" })] : []), runs });
    const first = renderApp(client(), "/wt/issues/WT-86");
    expect(await within(first.container).findByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
    first.unmount();
    open = true;
    const v = view(client(), "/wt/issues/WT-86");
    await waitFor(() => expect(v.getByRole("tab", { name: /^Questions/ })).toHaveAttribute("aria-selected", "true"));
    expect(v.getByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "false");
  });

  // The saved data selects Watches. A focus in the tab list selects the tab that shows, so the first load does not
  // move the tab from under the focus.
  it("keeps the tab of the saved data when a tab has the focus before the first load of a second mount ends", async () => {
    let open = false;
    let end!: () => void;
    const held = new Promise<void>((resolve) => void (end = resolve));
    const first = renderApp(fakeClient({ open: async () => [], runs }), "/wt/issues/WT-86");
    expect(await within(first.container).findByRole("tab", { name: "Watches" })).toHaveAttribute("aria-selected", "true");
    first.unmount();
    open = true;
    const v = view(fakeClient({ open: () => held.then(() => (open ? [question({ issue: "WT-86" })] : [])), runs }), "/wt/issues/WT-86");
    const watches = await v.findByRole("tab", { name: "Watches" });
    act(() => watches.focus());
    await act(async () => end());
    await waitFor(() => expect(v.getByRole("tab", { name: /^Questions/ })).toHaveTextContent(/^Questions 1 that waits$/));
    expect(watches).toHaveAttribute("aria-selected", "true");
    expect(watches).toHaveAttribute("tabindex", "0");
    expect(watches).toHaveFocus();
  });

  it("moves between the tabs with the arrow keys, and wraps at the ends", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/wt/issues/WT-86");
    await user.click(await v.findByRole("tab", { name: "Watches" }));
    await user.keyboard("{ArrowLeft}");
    expect(v.getByRole("tab", { name: "Answers" })).toHaveFocus();
    expect(v.getByRole("tab", { name: "Answers" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowRight}");
    expect(v.getByRole("tab", { name: "Watches" })).toHaveFocus();
  });

  it("lists the open watches first, then the done watches with the done badge, each with its latest run", async () => {
    const v = view(
      fakeClient({
        runs: async () => [
          run({ id: "r3", watchId: "w3", issue: "WT-86", status: "done", createdAt: "2026-10-22T10:00:00.000Z" }),
          run({ id: "r2", watchId: "w2", issue: "WT-86", status: "running", createdAt: "2026-10-21T11:00:00.000Z" }),
          run({ id: "r1", watchId: "w2", issue: "WT-86", status: "failed" }),
        ],
        watches: async () => [
          watch({ id: "w3", issue: "WT-86", createdAt: "2026-10-22T10:00:00.000Z", doneAt: "2026-10-22T12:00:00.000Z" }),
          watch({ id: "w2", issue: "WT-86", createdAt: "2026-10-21T10:00:00.000Z" }),
          watch({ id: "w1", issue: "WT-86" }),
        ],
      }),
      "/wt/issues/WT-86",
    );
    const rows = within(await v.findByRole("tabpanel", { name: "Watches" })).getAllByRole("listitem");
    expect(rows.map((r) => within(r).getByRole("link").getAttribute("href"))).toEqual([
      "/wt/watches/w2",
      "/wt/watches/w1",
      "/wt/watches/w3",
    ]);
    expect(rows[0]).toHaveTextContent(/^Watch started .+ Latest run running$/);
    expect(rows[1]).toHaveTextContent(/^Watch started [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    expect(rows[2]).toHaveTextContent(/^Watch started .+ Latest run done done$/);
    // The run badge and the done badge of a done watch whose latest run is done show different text.
    expect(badges(rows[2]!)).toEqual(["run done", "done"]);
    // The done badge of the watch has the done role, apart from the success role of the done run.
    expect([...rows[2]!.querySelectorAll(".badge")].at(-1)).toHaveClass("badge-watch-done");
    expect(badges(rows[0]!)).toEqual(["run running"]);
    // The badges are outside the link, so the underline of the link ends at the date. They describe the link.
    // The test library trims the text of each element, so it drops the space at the end of the hidden label.
    const link = within(rows[2]!).getByRole("link");
    expect(link).not.toHaveTextContent(/done/);
    expect(link).toHaveAccessibleDescription(/^Latest ?run done done$/);
    expect(within(rows[0]!).getByRole("link")).toHaveAccessibleDescription(/^Latest ?run running$/);
    expect(within(rows[1]!).getByRole("link")).not.toHaveAccessibleDescription();
  });

  // The list has no gap and no rule of its own: each watch is a row, with its padding and the rule under it.
  it("shows each watch as a row", async () => {
    const v = view(
      fakeClient({
        runs: async () => [],
        watches: async () => [watch({ id: "w2", issue: "WT-86" }), watch({ id: "w1", issue: "WT-86" })],
      }),
      "/wt/issues/WT-86",
    );
    const rows = within(await v.findByRole("tabpanel", { name: "Watches" })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.firstElementChild).toHaveClass("row");
  });

  it("shows the open questions as links to the watch, with no answer form", async () => {
    const client = issueClient();
    const v = view(client, "/wt/issues/WT-86");
    const card = await within(await v.findByRole("tabpanel", { name: /^Questions/ })).findByRole("article", {
      name: "Which store holds agent messages?",
    });
    expect(within(card).getByRole("link", { name: "Answer in the watch" })).toHaveAttribute("href", "/wt/watches/w1");
    expect(within(card).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Confirm answer" })).not.toBeInTheDocument();
    expect(client.questions.list).toHaveBeenCalledWith({ status: "open", issue: "WT-86" });
  });

  it("links each question to its watch from the runs of the issue, with no get of a run by its ID", async () => {
    const client = issueClient();
    const v = view(client, "/wt/issues/WT-86");
    const open = await v.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).getByRole("link", { name: "Answer in the watch" })).toHaveAttribute("href", "/wt/watches/w1");
    expect(client.runs.get).not.toHaveBeenCalled();
  });

  it("shows a question whose run is not in the runs of the issue with no link to a watch", async ({ signal }) => {
    const user = setupUser(signal);
    // A row from before WT-796: the question moved to WT-86, and its run r9 stayed on the old key.
    const client = fakeClient({
      open: async () => [question({ issue: "WT-86", runId: "r9" })],
      answered: async () => [{ ...answered, runId: "r9" }],
    });
    const v = view(client, "/wt/issues/WT-86");
    const open = await v.findByRole("article", { name: "Which store holds agent messages?" });
    expect(within(open).queryByRole("link")).not.toBeInTheDocument();
    await openTab(user, v, "Answers");
    const card = within(panel(v, "Answers")).getByRole("article", { name: "Which port?" });
    expect(within(card).queryByRole("link", { name: "Open the watch" })).not.toBeInTheDocument();
    expect(client.runs.get).not.toHaveBeenCalled();
  });

  it("shows the answered questions newest first, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const older = question({
      ...answered,
      id: "q3",
      question: "Which host?",
      answer: { optionKey: "sqlite", text: null, answeredBy: "user", answeredAt: "2026-10-20T10:00:00.000Z", via: null },
    });
    const client = fakeClient({ answered: async () => [older, answered], runs: issueClient().runs.list });
    const v = view(client, "/wt/issues/WT-86");
    await openTab(user, v, "Answers");
    const cards = within(panel(v, "Answers")).getAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(["Which port?", "Which host?"]);
    expect(cards[0]).toHaveTextContent("Use 8100.");
    expectWatchIcon(cards[0]!, "Open the watch", "/wt/watches/w1");
    expect(client.questions.list).toHaveBeenCalledWith({ status: "answered", issue: "WT-86" });
  });

  it("shows a decision of the agent as auto-resolved with its reason, apart from an answer of the user", async ({ signal }) => {
    const user = setupUser(signal);
    const auto = question({
      ...answered,
      id: "q4",
      question: "Which store?",
      answer: { optionKey: "sqlite", text: "The store is small.", answeredBy: "agent", answeredAt: "2026-10-21T11:00:00.000Z", via: null },
    });
    const byUser = question({
      ...answered,
      answer: { optionKey: "sqlite", text: "Keep it local.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z", via: null },
    });
    const v = view(fakeClient({ answered: async () => [auto, byUser], runs }), "/wt/issues/WT-86");
    await openTab(user, v, "Answers");
    const autoCard = await v.findByRole("article", { name: "Which store?" });
    const userCard = v.getByRole("article", { name: "Which port?" });
    expect(within(autoCard).getByText("auto-resolved")).toBeVisible();
    expect(within(autoCard).getByText("Reason", { selector: "dt" })).toBeVisible();
    expect(within(autoCard).getByText("The store is small.")).toBeVisible();
    expect(within(autoCard).queryByText("Note", { selector: "dt" })).not.toBeInTheDocument();
    expect(within(userCard).getByText("Note", { selector: "dt" })).toBeVisible();
    expect(within(userCard).getByText("Keep it local.")).toBeVisible();
    expect(within(userCard).queryByText("auto-resolved")).not.toBeInTheDocument();
    expect(within(userCard).queryByText("Reason", { selector: "dt" })).not.toBeInTheDocument();
  });

  // The three writers of an answer (ADR 0040): the card meta line has the overseer words, as on the watch page.
  it.for([
    { name: "the user", answeredBy: "user" as const, via: null, words: null },
    { name: "the overseer", answeredBy: "overseer" as const, via: "overseer" as const, words: "by the overseer" },
    { name: "the user via the overseer", answeredBy: "user" as const, via: "overseer" as const, words: "by the user, via the overseer" },
  ])("shows the answer of $name with its overseer words in the card meta line", async ({ answeredBy, via, words }, { signal }) => {
    const user = setupUser(signal);
    const q = question({ ...answered, answer: { ...answered.answer!, answeredBy, via } });
    const v = view(fakeClient({ answered: async () => [q], runs }), "/wt/issues/WT-86");
    await openTab(user, v, "Answers");
    const card = await v.findByRole("article", { name: "Which port?" });
    const meta = card.querySelector(".card-meta") as HTMLElement;
    if (words) expect(within(meta).getByText(words)).toBeVisible();
    else expect(meta).not.toHaveTextContent(/overseer/);
  });

  it("shows the empty state of each tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/wt/issues/WT-86");
    expect(await v.findByText("No watches on this issue.")).toBeVisible();
    await openTab(user, v, "Questions");
    expect(v.getByText("No open questions on this issue.")).toBeVisible();
    await openTab(user, v, "Answers");
    expect(v.getByText("No answered questions on this issue.")).toBeVisible();
  });

  it("shows the error state", async () => {
    const v = view(fakeClient({ runs: () => Promise.reject(new Error("HTTP 500")) }), "/wt/issues/WT-86");
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: HTTP 500");
  });

  it("shows page not found for a key that is not an issue key", async () => {
    const v = view(fakeClient(), "/issues/nope");
    expect(v.getByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  });

  it("opens from the issue key of an inbox card", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ open: async () => [question({ issue: "WT-86" })] }), "/inbox/questions");
    const card = await v.findByRole("article", { name: "Which store holds agent messages?" });
    const link = within(card).getByRole("link", { name: "WT-86" });
    expect(link).not.toHaveAttribute("aria-current");
    await user.click(link);
    expect(await v.findByRole("heading", { level: 1, name: "WT-86" })).toBeInTheDocument();
  });
});

// Team NS syncs the issues of Linear team DEV: the page and its links are under the team of the rows, not the prefix of
// the key.
describe("an issue of another Linear team", () => {
  const nsWatch = (over: Parameters<typeof watch>[0] = {}) => ({
    ...watch({ id: "w2", issue: "DEV-86", team: "NS", ...over }),
    messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [],
  });

  it("shows the page under NS, with the links of its watches, its questions and its key under NS", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      open: async () => [question({ issue: "DEV-86", team: "NS", runId: "r1", waits: true })],
      runs: async () => [run({ id: "r1", watchId: "w2", issue: "DEV-86", status: "waiting" })],
      watches: async () => [watch({ id: "w2", issue: "DEV-86", team: "NS" })],
      issues: async () => [issue({ key: "DEV-86", team: "NS", title: "Sync DEV", status: "Todo", closedAt: null })],
      getIssue: async () => issue({ key: "DEV-86", team: "NS", title: "Sync DEV", status: "Todo", closedAt: null }),
    });
    const { v, at } = viewAt(client, "/ns/issues/DEV-86");
    const heading = await v.findByRole("heading", { level: 1, name: "DEV-86 Sync DEV" });
    await waitFor(() => expect(within(heading).getByRole("link", { name: "DEV-86" })).toHaveAttribute("href", "/ns/issues/DEV-86"));
    expect(within(heading).getByRole("link", { name: "DEV-86" })).toHaveAttribute("aria-current", "page");
    await v.findByRole("tablist");
    const hrefs = () => v.getAllByRole("link").map((a) => a.getAttribute("href") ?? "");
    await waitFor(() => expect(hrefs()).toContain("/ns/watches/w2"));
    expect(hrefs().filter((h) => /^\/dev(\/|$)/.test(h))).toEqual([]);
    expect(at.current).toBe("/ns/issues/DEV-86");
  });

  // With no row in the titles, the header takes the team from the issue that it loads: the link has no team without it.
  it("links the key of the header under the team of the issue that the header loads, with no row in the titles", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getIssue: async () => issue({ key: "DEV-86", team: "NS", title: "Sync DEV" }),
    });
    const { v, at } = viewAt(client, "/ns/issues/DEV-86");
    const heading = await v.findByRole("heading", { level: 1, name: "DEV-86 Sync DEV" });
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    expect(within(heading).getByRole("link", { name: "DEV-86" })).toHaveAttribute("href", "/ns/issues/DEV-86");
    expect(at.current).toBe("/ns/issues/DEV-86");
  });

  it("links the issue icon of the watch header under the team of the issue that the header loads, with no row in the titles", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getWatch: async () => nsWatch(),
      getIssue: async () => issue({ key: "DEV-86", team: "NS", title: "Sync DEV" }),
    });
    const v = view(client, "/ns/watches/w2");
    await v.findByRole("heading", { level: 1, name: "Sync DEV" });
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    expect(within(header(v)).getByRole("link", { name: "Issue DEV-86" })).toHaveAttribute("href", "/ns/issues/DEV-86");
  });

  it("opens the watch of a dev run under the team of the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      createWatch: async () => ({ watch: watch({ id: "w9", issue: "DEV-86", team: "NS" }), run: run({ id: "r9", watchId: "w9", issue: "DEV-86", kind: "dev" }) }),
      getWatch: async () => nsWatch({ id: "w9" }),
    });
    const { v, at } = viewAt(client, "/ns/issues/DEV-86");
    await v.findByText("No watches on this issue.");
    const before = at.visited.length;
    await user.click(v.getByRole("button", { name: "Start dev run" }));
    await waitFor(() => expect(at.current).toBe("/ns/watches/w9"));
    // A move to /dev/watches/w9 also ends at /ns/watches/w9, through the redirect of the watch page.
    expect(at.visited[before]).toBe("/ns/watches/w9");
    expect(at.visited.slice(before).filter((p) => p.startsWith("/dev/"))).toEqual([]);
  });

  it("opens the open watch of the issue under the team of the watch after a dev run starts in it", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      watches: async () => [watch({ id: "w2", issue: "DEV-86", team: "NS" })],
      createRun: async () => run({ id: "r9", watchId: "w2", issue: "DEV-86", kind: "dev" }),
      getWatch: async () => nsWatch(),
    });
    const { v, at } = viewAt(client, "/ns/issues/DEV-86");
    await v.findByRole("tablist");
    const before = at.visited.length;
    await user.click(v.getByRole("button", { name: "Start dev run" }));
    await waitFor(() => expect(at.current).toBe("/ns/watches/w2"));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "dev" });
    expect(at.visited[before]).toBe("/ns/watches/w2");
    expect(at.visited.slice(before).filter((p) => p.startsWith("/dev/"))).toEqual([]);
  });
});

// The route decides the team of the page from the row of the issue, not from the titles: they are empty until their load
// succeeds, and stay empty when it fails.
describe("the team of the issue route", () => {
  it("goes to the team of the row when the load of the titles fails", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getIssue: async () => issue({ key: "WT-5", team: "WT", title: "Moved" }),
    });
    client.issues.titles.mockRejectedValue(new Error("HTTP 500"));
    const { v, at } = viewAt(client, "/ns/issues/WT-5");
    await waitFor(() => expect(at.current).toBe("/wt/issues/WT-5"));
    expect(await v.findByRole("heading", { level: 1, name: "WT-5 Moved" })).toBeInTheDocument();
  });

  it("keeps the page under the team of the path when the load of the issue fails", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getIssue: async () => Promise.reject(new ApiRequestError(500, { error: "boom" })),
    });
    const { v, at } = viewAt(client, "/ns/issues/WT-5");
    expect(await v.findByRole("heading", { level: 1, name: /WT-5/ })).toBeInTheDocument();
    expect(at.current).toBe("/ns/issues/WT-5");
  });
});

describe("start dev run", () => {
  it("starts a dev run in the newest open watch of the issue and opens the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const client = issueClient();
    client.runs.create.mockResolvedValue(run({ id: "r9", watchId: "w2", issue: "WT-86", kind: "dev" }));
    client.watches.get.mockResolvedValue({ ...watch({ id: "w2", issue: "WT-86" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] });
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    await user.click(v.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "dev" });
    expect(client.watches.create).not.toHaveBeenCalled();
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledWith("w2"));
  });

  it("starts a watch on the issue with a dev run when the issue has no watch", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "dev" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] }),
    });
    const v = view(client, "/wt/issues/WT-86");
    await v.findByText("No watches on this issue.");
    await user.click(v.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "dev" });
    expect(client.runs.create).not.toHaveBeenCalled();
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledWith("w9"));
  });

  it("starts a dev run in a new watch when the newest watch of the issue is done", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86", doneAt: "2026-10-22T10:00:00.000Z" })],
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "dev" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] }),
    });
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    await user.click(v.getByRole("button", { name: "Start dev run" }));

    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "dev" });
    expect(client.runs.create).not.toHaveBeenCalled();
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledWith("w9"));
  });

  it("starts a dev run in a new watch when another tab marked the watch done after the list loaded", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      watches: async () => [watch({ id: "w2", issue: "WT-86" })],
      createWatch: async () => ({
        watch: watch({ id: "w9", issue: "WT-86" }),
        run: run({ id: "r9", watchId: "w9", issue: "WT-86", kind: "dev" }),
      }),
      getWatch: async () => ({ ...watch({ id: "w9", issue: "WT-86" }), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [] }),
    });
    client.runs.create.mockRejectedValue(new ApiRequestError(409, { error: "the watch is done" }));
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    await user.click(v.getByRole("button", { name: "Start dev run" }));

    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w2", kind: "dev" });
    await waitFor(() => expect(client.watches.get).toHaveBeenCalledWith("w9"));
    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-86", kind: "dev" });
    expect(v.queryByText(/Could not start the dev run/)).not.toBeInTheDocument();
  });

  it("shows the API message of a 409 that is not a done watch, and starts no new watch", async ({ signal }) => {
    const user = setupUser(signal);
    const client = issueClient();
    client.runs.create.mockRejectedValue(
      new ApiRequestError(409, { error: "issue WT-86 already has a queued, running, waiting or interrupted run" }),
    );
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    await user.click(v.getByRole("button", { name: "Start dev run" }));
    expect(await v.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: issue WT-86 already has a queued, running, waiting or interrupted run",
    );
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the API message when the dev run does not start", async ({ signal }) => {
    const user = setupUser(signal);
    const client = issueClient();
    client.runs.create.mockRejectedValue(new Error("the watch already has a queued, running, waiting or interrupted run"));
    const v = view(client, "/wt/issues/WT-86");
    await v.findByRole("tablist");
    await user.click(v.getByRole("button", { name: "Start dev run" }));
    expect(await v.findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: the watch already has a queued, running, waiting or interrupted run",
    );
    expect(v.getByRole("button", { name: "Start dev run" })).toBeEnabled();
  });
});

describe("ADR of a decision", () => {
  const adrFile = "https://github.com/buzdyk/watchtower/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md";
  const adrPr = "https://github.com/buzdyk/watchtower/pull/12";

  function adrClient(adr: string | null) {
    let current = { ...answered, adr };
    return fakeClient({
      answered: async () => [current],
      runs,
      update: async (id, input) => {
        current = { ...current, id, adr: input.adr };
        return current;
      },
    });
  }

  const decisionCard = async (user: ReturnType<typeof setupUser>, v: View) => {
    await openTab(user, v, "Answers");
    return v.findByRole("article", { name: "Which port?" });
  };

  it("shows the ADR as a link that opens in a new tab, with the URL as href", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(adrClient(adrFile), "/wt/issues/WT-86");
    const link = within(await decisionCard(user, v)).getByRole("link", { name: "0005-watch-tower-is-full-typescript.md" });
    expect(link).toHaveAttribute("href", adrFile);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
  });

  it("shows a PR link as owner/repo and its number", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(adrClient(adrPr), "/wt/issues/WT-86");
    const link = within(await decisionCard(user, v)).getByRole("link", { name: "buzdyk/watchtower#12" });
    expect(link).toHaveAttribute("href", adrPr);
  });

  it("shows a PR of a second repo with its own owner/repo", async ({ signal }) => {
    const user = setupUser(signal);
    const url = "https://github.com/buzdyk/rental-ledger/pull/12";
    const v = view(adrClient(url), "/wt/issues/WT-86");
    const link = within(await decisionCard(user, v)).getByRole("link", { name: "buzdyk/rental-ledger#12" });
    expect(link).toHaveAttribute("href", url);
  });

  it("shows a URL that is not on GitHub as the full URL", async ({ signal }) => {
    const user = setupUser(signal);
    const url = "https://example.com/adr/5";
    const v = view(adrClient(url), "/wt/issues/WT-86");
    expect(within(await decisionCard(user, v)).getByRole("link", { name: url })).toHaveAttribute("href", url);
  });

  it("shows a decision whose ADR URL has a bad percent escape", async ({ signal }) => {
    const user = setupUser(signal);
    const url = "https://github.com/a/b/blob/main/docs/adrs/100%.md";
    const v = view(adrClient(url), "/wt/issues/WT-86");
    const link = within(await decisionCard(user, v)).getByRole("link", { name: "100%.md" });
    expect(link).toHaveAttribute("href", url);
  });

  it("gives the focus back to the button and announces the result after Cancel, Save and Remove", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(adrClient(adrFile), "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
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

  it("announces a second link again: the status is empty while the form is open", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(adrClient(null), "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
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

  it("sets the ADR of a decision without one", async ({ signal }) => {
    const user = setupUser(signal);
    const client = adrClient(null);
    const v = view(client, "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
    expect(card).toHaveTextContent("ADRNone");
    await user.click(within(card).getByRole("button", { name: "Link ADR" }));
    await user.type(within(card).getByRole("textbox", { name: "ADR URL" }), adrPr);
    await user.click(within(card).getByRole("button", { name: "Save" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: adrPr });
    expect(await within(card).findByRole("link", { name: "buzdyk/watchtower#12" })).toHaveAttribute("href", adrPr);
    expect(within(card).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("changes the ADR", async ({ signal }) => {
    const user = setupUser(signal);
    const client = adrClient(adrFile);
    const v = view(client, "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
    await user.click(within(card).getByRole("button", { name: "Change" }));
    const field = within(card).getByRole("textbox", { name: "ADR URL" });
    expect(field).toHaveValue(adrFile);
    await user.clear(field);
    await user.type(field, adrPr);
    await user.click(within(card).getByRole("button", { name: "Save" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: adrPr });
    expect(await within(card).findByRole("link", { name: "buzdyk/watchtower#12" })).toBeInTheDocument();
  });

  it("clears the ADR", async ({ signal }) => {
    const user = setupUser(signal);
    const client = adrClient(adrFile);
    const v = view(client, "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
    await user.click(within(card).getByRole("button", { name: "Change" }));
    await user.click(within(card).getByRole("button", { name: "Remove" }));

    expect(client.questions.update).toHaveBeenCalledWith("q2", { adr: null });
    expect(await within(card).findByRole("button", { name: "Link ADR" })).toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: /0005/ })).not.toBeInTheDocument();
  });

  it("shows the 400 error and keeps the field open", async ({ signal }) => {
    const user = setupUser(signal);
    const client = adrClient(null);
    client.questions.update.mockRejectedValue(
      new ApiRequestError(400, { error: "validation failed", issues: [{ path: "adr", message: "an http or https URL" }] }),
    );
    const v = view(client, "/wt/issues/WT-86");
    const card = await decisionCard(user, v);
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
