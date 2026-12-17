import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ApiRequestError, DEFAULT_TEAM_SETTINGS, type DoneRow, type Health, type OpsState, type ReleaseListItem } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { axeViolations, headingFaults } from "../test/a11y.ts";
import {
  activity,
  ask,
  bundle,
  bundleSummary,
  bundleVersion,
  check,
  doneWatch,
  draft,
  draftDoc,
  extraction,
  feedEvent,
  inProgressWatch,
  issue,
  message,
  question,
  replyRound,
  run,
  runDocument,
  search,
  settingsVersion,
  sighting,
  stackRow,
  stackRun,
  stacks,
  teamToken,
  usage,
  watch,
  chatListItem,
  chatWithRuns,
} from "../test/fixtures.ts";
import { fakeClient, findNoOpenChats, renderApp } from "../test/render.tsx";
import { STACK_REPORT_LIMIT_MS } from "./RunStack.tsx";
import { METRICS_JEV, METRICS_PRS } from "../test/metricsFixture.ts";

type Overrides = NonNullable<Parameters<typeof fakeClient>[0]>;
type State = "empty" | "data" | "error";

const down = async (): Promise<never> => {
  throw new Error("down");
};

const started = run({ id: "r2", status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", claimedAt: "2026-10-20T09:58:00.000Z" });
// The answer run of the reply round rr1 of the fixtures.
const answer = run({ id: "r1", kind: "answer", status: "done", usage: usage() });
const withRuns = (runs: ReturnType<typeof run>[], searches: ReturnType<typeof search>[] = []) => ({
  ...watch(),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false,
  draftWaitRunId: null,
  issueStatus: null as string | null,
  suggestions: [],
  searches,
  usage: null,
  runs,
});
const doneRows = (): DoneRow[] => {
  const { key, title, status, prs, closedAt, updatedAt } = issue({ key: "WT-50", status: "Done", closedAt: "2026-10-20T14:00:00.000Z" });
  return [
    { kind: "issue", issue: { key, title, status, prs, closedAt, updatedAt } },
    { kind: "watch", watch: doneWatch({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z", issueTitle: null }) },
    { kind: "watch", watch: doneWatch({ id: "w4", issue: null, firstRunKind: "ops", ops: { action: "release", status: "done", tag: "release-12" } }) },
    { kind: "watch", watch: doneWatch({ id: "w5", issue: null, firstRunKind: "check" }) },
  ];
};
// One watch in progress for each stage: the kind of its newest run picks the stage.
const inProgress = () => [
  inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ kind: "scoping" }) }),
  inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r3", watchId: "w2", issue: "WT-13", kind: "dev" }) }),
  inProgressWatch({ id: "w3", issue: "WT-14", latestRun: run({ id: "r4", watchId: "w3", issue: "WT-14", kind: "handoff" }) }),
];
const opsState = (): OpsState => ({
  supervisor: { pid: 42, reportedAt: new Date().toISOString() },
  last: { runner: null, pull: run({ id: "op1", watchId: "w9", issue: null, kind: "ops", opsAction: "pull", status: "done" }), up: null, release: null },
});
// The release has the summary of its run, so that the check covers its toggle.
const release = (): ReleaseListItem => ({
  id: "rl1",
  runId: "op2",
  team: "WT",
  status: "done",
  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  prevSha: null,
  failedStep: null,
  prs: [],
  commits: [],
  prsError: null,
  testFailures: [],
  startedAt: "2026-11-01T10:00:00.000Z",
  finishedAt: "2026-11-01T10:05:00.000Z",
  number: 1,
  tag: null,
  githubUrl: null,
  commentedIssues: [],
  publishedAt: null,
  publishError: null,
  summary: "Released a1b2c3d.",
});

// The health of a team with no runner report and no run, and of a team with runs, failures, restarts and gaps.
const noRuns = { scoping: 0, dev: 0, review: 0, handoff: 0, merge: 0, answer: 0, chat: 0, ops: 0, check: 0 };
const health = (overrides: Partial<Health> = {}): Health => ({
  slots: { maxRuns: null, forced: null, active: noRuns, queued: noRuns, oldestQueuedAt: null },
  failedLastHour: [],
  restarts: [],
  heartbeatGaps: [],
  ...overrides,
});

// Each state of the pages: no items, items, and loads that fail.
const states: Record<State, Overrides> = {
  empty: {
    getWatch: async () => withRuns([]),
    getChat: async () => chatWithRuns({ runs: [] }),
    getIssue: async () => issue({ key: "WT-12" }),
    teamHealth: async () => health(),
  },
  data: {
    chats: async () => [chatListItem({ extractions: { filed: 0, total: 2 } })],
    // The latest run failed before a session and a message waits, so the chat shows Run again.
    getChat: async () =>
      chatWithRuns({
        runs: [run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "failed", prompt: "Look into the logs", sdkSessionId: null })],
        searches: [search({ watchId: null, chatId: "c1" })],
        messageWaits: true,
        latestRunUnstarted: true,
      }),
    chatMessages: async () => [message({ watchId: null, chatId: "c1", author: "agent", runId: "r9", text: "## The logs\n\nThe runner restarted." })],
    chatExtractions: async () => [extraction({ watchId: null, chatId: "c1" })],
    chatActivity: async () => [activity()],
    sightings: async () => [sighting()],
    open: async () => [question()],
    answered: async () => [
      question({
        id: "q2",
        question: "Which port?",
        status: "answered",
        answer: { optionKey: null, text: "Use 8100.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z", via: null },
      }),
    ],
    ofRun: async () => [question()],
    runs: async () => [started],
    getRun: async () => started,
    watches: async () => [watch()],
    getWatch: async () => ({ ...withRuns([answer, started], [search()]), usage: usage() }),
    // A heading in a message has no card title above it.
    messages: async () => [message({ text: "## The logs\n\nThe runner restarted." })],
    activity: async () => [activity()],
    allExtractions: async () => [extraction()],
    extractions: async () => [extraction()],
    allAsks: async () => [ask()],
    asks: async () => [ask()],
    // The Markdown of a check result, a reply and a draft doc go below the headings above them.
    checks: async () => [check({ status: "passed", doneAt: "2026-10-21T10:00:00.000Z", resultBody: "# Seen\n\nThe list shows." })],
    documents: async () => [runDocument()],
    path: async () => ({
      from: "2026-10-20T09:00:00.000Z",
      to: null,
      issue: { key: "WT-12", spans: [{ state: "In Progress", startedAt: "2026-10-20T08:00:00.000Z", endedAt: null }] },
      prs: [{ url: "https://github.com/buzdyk/watchtower/pull/12", spans: [{ state: "PrOpen", startedAt: "2026-10-20T09:30:00.000Z", endedAt: null }] }],
      runs: [{ id: "r1", kind: "dev", partial: true, spans: [{ state: "Running", startedAt: "2026-10-20T09:10:00.000Z", endedAt: null }] }],
    }),
    replyRounds: async () => [replyRound({ replies: [{ ...replyRound().replies[0]!, body: "# Plan\n\nFixed." }] })],
    getDraft: async () => draft({ docs: [draftDoc()] }),
    issues: async () => [issue({ key: "WT-12" })],
    getIssue: async () => issue({ key: "WT-12" }),
    inProgress: async () => inProgress(),
    done: async () => doneRows(),
    ops: async () => opsState(),
    releases: async () => [release()],
    teamHealth: async () =>
      health({
        slots: { maxRuns: 4, forced: 0, active: { ...noRuns, dev: 2 }, queued: { ...noRuns, review: 1 }, oldestQueuedAt: "2026-10-21T09:50:00.000Z" },
        failedLastHour: [
          { error: "git fetch failed: exit <n>", count: 2, runIds: ["r1", "r2"] },
          { error: "", count: 1, runIds: ["r3"] },
        ],
        restarts: [{ at: "2026-10-21T09:00:00.000Z", runner: "0a1b2c3d-0000-4000-8000-000000000001", pid: 4242 }],
        heartbeatGaps: [
          { from: "2026-10-21T09:58:00.000Z", to: null },
          { from: "2026-10-21T08:58:00.000Z", to: "2026-10-21T09:00:00.000Z" },
        ],
      }),
    // A stack of a run, a stack of a done watch still up, and a stack with no run and a service that is not healthy.
    stacks: async () =>
      stacks({
        stacks: [
          stackRow({ project: "wt-a", worktree: "/repo/.worktrees/wt-a", run: stackRun() }),
          stackRow({ project: "wt-b", worktree: "/repo/.worktrees/wt-b", run: stackRun({ id: "r3", watchId: "w2", issue: "WT-2", status: "done", watchDone: true }) }),
          stackRow({
            project: "wt-c",
            worktree: "/repo/.worktrees/wt-c",
            services: [
              { name: "api", state: "running", health: "unhealthy" },
              { name: "db", state: "exited", health: null },
            ],
          }),
          stackRow({ project: "wt-d", worktree: "/repo/.worktrees/wt-d", services: null, error: "docker: permission denied" }),
        ],
      }),
    bundles: async () => [bundle(), bundle({ name: "light", current: null, files: 0, skills: [], teams: [] })],
    bundleVersions: async () => [bundleSummary(), bundleSummary({ id: "bv1", number: 1, note: "Seed" })],
    // Version 1 has another skill text, the script not executable, and a file that version 2 removed.
    bundleVersion: async (_name, number) =>
      number === 2
        ? bundleVersion()
        : bundleVersion({
            id: "bv1",
            number: 1,
            note: "Seed",
            files: [
              { path: "docs/agents/old.md", content: "Old\n", executable: false },
              { path: "docs/skills/grill-pr/SKILL.md", content: "# Grill\n", executable: false },
              { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: false },
            ],
          }),
    settings: async () => settingsVersion(),
    settingsVersions: async () => [settingsVersion(), settingsVersion({ id: "sv1", number: 1, note: "Seed", settings: DEFAULT_TEAM_SETTINGS })],
    // A token that is not revoked and one that is, so the list has a Revoke button and a Revoked at.
    teamTokens: async () => [teamToken(), teamToken({ id: "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e", revokedAt: "2026-11-21T10:00:00.000Z" })],
    // Version 2 changed autoMerge. Version 1 has the defaults.
    settingsVersion: async (_team, number) =>
      number === 2 ? settingsVersion() : settingsVersion({ id: "sv1", number: 1, note: "Seed", settings: DEFAULT_TEAM_SETTINGS }),
    feed: async () => ({
      events: [
        feedEvent({ id: "question:q1-asked", kind: "question-asked", waiting: true, text: "Asked: Which store?" }),
        feedEvent({ detail: "The summary of the run." }),
        feedEvent({ id: "watch:w1-started", actor: null, kind: "watch-started", text: "Started the watch." }),
      ],
      next: "c2",
    }),
    metricsPrs: async () => METRICS_PRS,
    metricsJev: async () => METRICS_JEV,
  },
  error: {
    chats: down,
    getChat: down,
    chatMessages: down,
    chatExtractions: down,
    chatActivity: down,
    sightings: down,
    open: down,
    answered: down,
    all: down,
    ofRun: down,
    runs: down,
    getRun: down,
    watches: down,
    getWatch: down,
    messages: down,
    activity: down,
    allExtractions: down,
    extractions: down,
    allAsks: down,
    asks: down,
    checks: down,
    documents: down,
    path: down,
    replyRounds: down,
    getDraft: down,
    issues: down,
    syncStatus: down,
    getIssue: down,
    inProgress: down,
    done: down,
    checkout: down,
    runners: down,
    health: down,
    ops: down,
    releases: down,
    stacks: down,
    teamHealth: down,
    feed: down,
    metricsPrs: down,
    metricsJev: down,
    bundles: down,
    bundleVersions: down,
    bundleVersion: down,
    settings: down,
    settingsVersions: down,
    settingsVersion: down,
    teamTokens: down,
  },
};

const main = () => screen.getByRole("main");
const text = (t: string | RegExp) => () => within(main()).findAllByText(t);
const article = (name: string | RegExp) => () => within(main()).findAllByRole("article", { name });
const alert = () => within(main()).findAllByRole("alert");

// What each page shows in each state when its loads end. The test waits for it, so axe sees the page after the
// loads, and the data state is not an empty page.
type Shows = Record<State, () => Promise<unknown>>;
const pages: Record<string, Shows> = {
  "/wt/dashboard": { empty: text(/ in the last 30 days$/), data: text(/ in the last 30 days$/), error: alert },
  "/wt/inbox/routing": { empty: text("No open sightings."), data: article("WT-30 New issue"), error: alert },
  "/wt/inbox/questions": { empty: text("No questions that wait."), data: article("Which store holds agent messages?"), error: alert },
  "/wt/inbox/extractions": { empty: text(/^No /), data: article(/./), error: alert },
  "/wt/inbox/asks": { empty: text("No open asks."), data: article(/./), error: alert },
  "/wt/events": { empty: text("Nothing happened yet."), data: article(/./), error: alert },
  "/wt/process": { empty: () => within(main()).findByRole("region", { name: /^Run base/ }), data: () => within(main()).findAllByRole("link", { name: /WT-12/ }), error: alert },
  "/wt/ops": { empty: text("No release yet."), data: () => within(main()).findByRole("list", { name: "Releases" }), error: alert },
  "/wt/ops?tab=stacks": { empty: text("No stack report yet."), data: () => within(main()).findByRole("list", { name: "Worktree stacks" }), error: alert },
  "/wt/ops?tab=health": { empty: text("No run is active or queued."), data: () => within(main()).findByRole("table", { name: "Runs by kind" }), error: alert },
  "/wt/ops?tab=commands": { empty: () => within(main()).findByRole("list", { name: "Ops actions" }), data: () => within(main()).findByRole("list", { name: "Ops actions" }), error: alert },
  "/wt/ops?tab=runners": { empty: text("No runner holds the lease."), data: () => within(main()).findByRole("list", { name: "Runners" }), error: alert },
  "/wt/watches/scoping": { empty: text("No watches in scoping."), data: article(/./), error: alert },
  "/wt/watches/dev": { empty: text("No watches in dev."), data: article(/./), error: alert },
  "/wt/watches/handoff": { empty: text("No watches in handoff."), data: article(/./), error: alert },
  "/wt/chats": { empty: () => findNoOpenChats(within(main())), data: article(/./), error: alert },
  "/wt/chats/c1": { empty: text("No messages yet."), data: article("Agent message"), error: alert },
  "/wt/watches/done": {
    empty: text("Nothing is done yet."),
    data: async () => {
      await within(main()).findAllByRole("link", { name: "WT-50" });
      await within(main()).findByRole("link", { name: "1 stack of done watches still up" });
    },
    error: async () => {
      await alert();
      await within(main()).findByRole("link", { name: "Could not read the stacks" });
    },
  },
  "/wt/watches/w1": { empty: text("No messages yet."), data: article("Agent message"), error: alert },
  // The run page goes to the page of the watch of the run, or to the watches when the run is not found. It shows
  // only a load that fails.
  "/wt/runs/r2": { empty: text("No watches in scoping."), data: article("Agent message"), error: alert },
  "/wt/issues/WT-12": {
    empty: text("No watches on this issue."),
    data: async () => {
      await within(main()).findAllByText("Show the done issues");
      await waitFor(() => expect(within(main()).queryByText("No watches on this issue.")).not.toBeInTheDocument());
    },
    error: alert,
  },
  "/wt/settings/bundles": { empty: text("No bundles yet."), data: () => within(main()).findByRole("form", { name: "New bundle" }), error: alert },
  "/wt/settings/bundles/wt": { empty: text("No version yet."), data: () => within(main()).findByRole("list", { name: "Files" }), error: alert },
  "/wt/settings/bundles/wt/versions/2": { empty: text("No version yet."), data: () => within(main()).findByRole("list", { name: "Files" }), error: alert },
  "/wt/settings/bundles/wt/versions/1?file=scripts%2Fprose-lint": {
    empty: alert,
    data: () => within(main()).findByRole("region", { name: /^scripts\/prose-lint/ }),
    error: alert,
  },
  "/wt/settings/bundles/wt/edit": { empty: text("No file yet."), data: () => within(main()).findByRole("list", { name: "Files" }), error: alert },
  "/wt/settings/bundles/wt/diff": { empty: alert, data: alert, error: alert },
  "/wt/settings/bundles/wt/diff?from=1&to=2": { empty: alert, data: () => within(main()).findByRole("list", { name: "Changed files" }), error: alert },
  "/wt/metrics": { empty: text("No PR merged in this range."), data: () => within(main()).findAllByRole("table"), error: alert },
  // The caption of each data check is only on that tab: the tables of the Time tab do not satisfy it.
  "/wt/metrics?tab=cost": {
    empty: text("No PR merged in this range."),
    data: () => within(main()).findAllByRole("table", { name: /^Runs by kind: .* in total$/ }),
    error: alert,
  },
  "/wt/metrics?tab=rework": {
    empty: text("No PR merged in this range."),
    data: () => within(main()).findAllByRole("table", { name: "Rework of the PRs" }),
    error: alert,
  },
  "/wt/metrics?tab=jev": {
    empty: text("No Jev answer with a final decision in this range."),
    data: () => within(main()).findAllByRole("table", { name: /^(Extraction hint|Handoff shape): / }),
    error: alert,
  },
  "/wt/settings/tokens": { empty: text("No tokens yet."), data: () => within(main()).findByRole("table", { name: "Tokens" }), error: alert },
  "/wt/settings": { empty: text("No version yet."), data: () => within(main()).findByRole("list", { name: "Versions" }), error: alert },
  "/wt/settings/versions/2": { empty: alert, data: () => within(main()).findByRole("list", { name: "Changed keys" }), error: alert },
  "/wt/settings/versions/1": { empty: alert, data: () => within(main()).findByRole("list", { name: "Changed keys" }), error: alert },
  "/wt/no-such-page": {
    empty: () => screen.findByRole("heading", { level: 1, name: "Page not found" }),
    data: () => screen.findByRole("heading", { level: 1, name: "Page not found" }),
    error: () => screen.findByRole("heading", { level: 1, name: "Page not found" }),
  },
};

// What each tab of the watch page shows in each state, in its panel.
const tabs: Record<string, Record<State, (panel: HTMLElement) => Promise<unknown>>> = {
  Messages: {
    empty: (p) => within(p).findByText("No messages yet."),
    data: (p) => within(p).findByRole("article", { name: "Agent message" }),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Runs: {
    empty: (p) => within(p).findByText("No runs yet."),
    data: (p) => within(p).findByRole("region", { name: /^Replies/ }),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Path: {
    empty: (p) => within(p).findByText("No states"),
    data: (p) => within(p).findByRole("list", { name: "dev run" }),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Inbox: {
    empty: (p) => within(p).findByText("No asks yet."),
    data: (p) => within(p).findAllByRole("article"),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Checks: {
    empty: (p) => within(p).findByText(/^No /),
    data: (p) => within(p).findByRole("region", { name: "Result" }),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Searches: {
    empty: (p) => within(p).findByText(/^No /),
    data: (p) => within(p).findAllByRole("article"),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Activity: {
    empty: (p) => within(p).findByText(/^No /),
    data: (p) => within(p).findByText("pnpm test"),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Draft: {
    empty: (p) => within(p).findByText(/^No /),
    data: (p) => within(p).findByRole("article", { name: /Store the runs/ }),
    error: (p) => within(p).findAllByRole("alert"),
  },
  Actions: {
    empty: (p) => within(p).findByRole("button", { name: "Mark done" }),
    data: (p) => within(p).findByRole("button", { name: "Mark done" }),
    error: (p) => within(p).findAllByRole("alert"),
  },
};

// The tabs of the watch page in each state. The data state has each tab. A watch with no items has no Checks
// and no Searches tab. A watch that does not load has no Draft tab, and a Checks tab with the error.
const tabsOf: Record<State, string[]> = {
  empty: ["Messages", "Runs", "Path", "Inbox", "Activity", "Draft", "Actions"],
  data: Object.keys(tabs),
  error: ["Messages", "Runs", "Path", "Inbox", "Checks", "Activity", "Actions"],
};

// A .stack has no gap, so each of its items is a row: the item has the padding and the rule of a row, or holds an
// element that has them first. A stack of other items, for example sections or lines of text, is a .stack-loose with a
// gap.
const bareItems = (root: HTMLElement) =>
  [...root.querySelectorAll(".stack:not(.stack-loose) > *")]
    .filter((item) => !item.matches(".row, .card, .selectable, .run-item") && !item.firstElementChild?.matches(".row, .card"))
    .map((item) => item.outerHTML.slice(0, 120));

// A paragraph holds only phrasing content. The browser closes a paragraph at a block element, so a block element in a
// paragraph breaks the layout, and React warns about it.
const BLOCKS =
  "p, div, ul, ol, li, dl, dt, dd, section, article, aside, header, footer, nav, main, h1, h2, h3, h4, h5, h6, table, form, fieldset, details, figure, figcaption, pre, blockquote, address, menu, hr";
const blocksInParagraphs = (root: HTMLElement) =>
  [...root.querySelectorAll(`p :is(${BLOCKS})`)].map((el) => el.parentElement!.closest("p")!.outerHTML.slice(0, 120));

async function checkA11y() {
  expect(await axeViolations(document.body)).toEqual([]);
  expect(headingFaults(document.body)).toEqual([]);
  expect(bareItems(document.body)).toEqual([]);
  expect(blocksInParagraphs(document.body)).toEqual([]);
}

describe.each(Object.keys(states) as State[])("each page, %s", (state) => {
  it.each(Object.keys(pages))("%s has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async (path) => {
    renderApp(fakeClient(states[state]), path);
    await pages[path]![state]();
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    await checkA11y();
  });
});

// One test for each tab of each state: a failure names its tab, and each test does one axe run.
describe.each(Object.keys(states) as State[])("the watch page, %s", (state) => {
  it("has the tabs of the state", async () => {
    renderApp(fakeClient(states[state]), "/wt/watches/w1");
    const names = () => screen.queryAllByRole("tab").map((t) => /^\w+/.exec(t.textContent ?? "")?.[0]);
    await waitFor(() => expect(names()).toEqual(tabsOf[state]));
  });

  it.each(tabsOf[state])("the %s tab has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async (name) => {
    renderApp(fakeClient(states[state]), "/wt/watches/w1");
    const tab = await screen.findByRole("tab", { name: new RegExp(`^${name}`) });
    act(() => fireEvent.click(tab));
    await tabs[name]![state](document.getElementById(tab.getAttribute("aria-controls")!)!);
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    await checkA11y();
  });
});

// A runner whose target repo misses make targets, with a make worktree that broke the contract: two warning lines and
// the error in a details block (WT-1060). A hold path and a full review path match no file: two more warning lines,
// each with a link to the settings (WT-1072). LINEAR_TOKEN sees no Linear team: one more warning line (WT-1074).
it("the Runners tab with the warnings of the target repo and of Linear has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const worktreeFailure = { at: at(-60_000), runId: "r2", name: "wt-12", branch: "feat/wt-12", path: "/w/.worktrees/wt-12", error: "make: *** [worktree] Error 1" };
  const unmatchedPaths = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: ["packages/gate/**", "gate.ts"] };
  const runners = async () => [
    {
      team: "WT",
      lease: { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: at(30_000) },
      drain: null,
      heartbeatAt: null,
      report: {
        claimStop: null,
        usageLimit: null,
        repo: null,
        contract: null,
        slots: null,
        host: null,
        code: null,
        openPrs: null,
        targetRepo: { mode: "partial" as const, missing: ["up" as const, "down" as const], error: null, worktreeFailure, unmatchedPaths },
        linear: { key: "WT", problem: "team" as const, checkedAt: at(-60_000) },
        reportedAt: at(0),
      },
    },
  ];
  renderApp(fakeClient({ ...states.data, runners }), "/ops?tab=runners");
  await within(main()).findByText(/^Target repo: the Makefile misses/);
  await within(main()).findByText(/failed on the ready worktree of/);
  await within(main()).findByText(/^Target repo: these merge hold paths match no file/);
  await within(main()).findByText(/^Target repo: these full review paths match no file/);
  await within(main()).findByText(/^Linear: LINEAR_TOKEN sees no Linear team WT\./);
  await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
  await checkA11y();
});

// An old report of the stacks shows each stack with its state unknown.
it("the Stacks tab with an old report has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  const old = new Date(Date.now() - STACK_REPORT_LIMIT_MS - 30_000).toISOString();
  const snapshot = await states.data.stacks!({ team: "WT" });
  renderApp(fakeClient({ ...states.data, stacks: async () => ({ ...snapshot, reportedAt: old }) }), "/ops?tab=stacks");
  await within(main()).findByText("The report is old: the state of each stack is unknown.");
  await within(main()).findByRole("list", { name: "Worktree stacks" });
  await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
  await checkA11y();
});

// The editor with a file open, a path that is not valid, and a save that got 409 for its base.
it("the bundle editor with a file open, a path that is not valid and a 409 has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  const writeBundle = async (): Promise<never> => {
    throw new ApiRequestError(409, { error: "the current version of bundle wt is 3" });
  };
  let versions = await states.data.bundleVersions!("wt");
  renderApp(fakeClient({ ...states.data, writeBundle, bundleVersions: async () => versions }), "/settings/bundles/wt/edit");
  const script = await within(main()).findByRole("button", { name: "scripts/prose-lint" });
  act(() => fireEvent.click(script));
  await checkA11y();
  act(() => fireEvent.click(within(main()).getByRole("checkbox", { name: "Executable" })));
  versions = [bundleSummary({ id: "bv3", number: 3 }), ...versions];
  act(() => fireEvent.click(within(main()).getByRole("button", { name: "Save" })));
  await within(main()).findByRole("link", { name: "See the diff from v2 to v3" });
  act(() => fireEvent.click(within(main()).getByRole("button", { name: "Add file" })));
  await within(main()).findByText("The path is empty.");
  await checkA11y();
});

// The settings form with a hold glob that is not valid, an error of a 400 at its key, and a save that got 409.
it("the settings form with a glob that is not valid, a 400 and a 409 has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  let current = settingsVersion();
  let status = 400;
  const writeSettings = async (): Promise<never> => {
    if (status === 409) {
      current = settingsVersion({ id: "sv3", number: 3 });
      throw new ApiRequestError(409, { error: "the current version of the settings of team WT is 3" });
    }
    throw new ApiRequestError(400, { error: "validation failed", issues: [{ path: "settings.maxRuns", message: "Too big" }] });
  };
  renderApp(fakeClient({ ...states.data, writeSettings, settings: async () => current }), "/wt/settings");
  const globs = await within(main()).findByRole("textbox", { name: "Merge hold paths" });
  act(() => fireEvent.change(within(main()).getByRole("textbox", { name: "Max runs" }), { target: { value: "9" } }));
  act(() => fireEvent.click(within(main()).getByRole("button", { name: "Save" })));
  await waitFor(() => expect(within(main()).getByRole("textbox", { name: "Max runs" })).toHaveAttribute("aria-invalid", "true"));
  await checkA11y();
  status = 409;
  act(() => fireEvent.change(within(main()).getByRole("textbox", { name: "Max runs" }), { target: { value: "8" } }));
  act(() => fireEvent.click(within(main()).getByRole("button", { name: "Save" })));
  await within(main()).findByRole("link", { name: "See v3" });
  act(() => fireEvent.change(globs, { target: { value: "/docs/{a,b}" } }));
  await waitFor(() => expect(globs).toHaveAttribute("aria-invalid", "true"));
  await checkA11y();
});

// The settings form of a version whose hold and full review paths match no file of the target repo: a warning under
// each list (WT-1072).
it("the settings form with globs that match no file has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  const unmatchedPaths = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: ["packages/gate/**", "gate.ts"] };
  const targetRepo = { mode: "stack" as const, missing: [], error: null, worktreeFailure: null, unmatchedPaths };
  const report = { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo, linear: null, reportedAt: new Date().toISOString() };
  // The page warns only from the report of a runner that holds the lease.
  const lease = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  const runners = async () => [{ team: "WT", lease, drain: null, heartbeatAt: null, report }];
  renderApp(fakeClient({ ...states.data, runners }), "/wt/settings");
  await waitFor(() => expect(within(main()).getAllByText(/^In version 2, these globs match no file of the target repo:/)).toHaveLength(2));
  await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
  await checkA11y();
});

// The page of a team that is not WT after a failed first load of GET /runners: the team is not known, so the page
// shows the error.
it("the page of a team after a failed load of the teams has no axe violations, its headings have no gaps, each item of a stack is a row and no paragraph holds a block", async () => {
  renderApp(fakeClient({ ...states.data, runners: down }), "/ns/inbox/questions");
  await within(main()).findByText(/^Could not load the teams: /);
  await checkA11y();
});

// The page list of the tests above has a page for each route of the app. A route that only redirects needs no
// check: its element is Navigate, or a component that gives a Navigate after a load. TeamRoute and TeamShell hold the
// routes of a team: the test above checks the error of TeamRoute. The route "*" needs a path that no other route has.
type AppRoute = { path: string; element: string };
const REDIRECTS = ["Navigate", "TeamNavigate", "ToLastTeam", "OldSettings", "OldBundles", "ToItemTeam", "ToIssueTeam", "TeamRoute", "TeamShell"];
const pattern = (route: string) => new RegExp(`^${route.replace(/:[^/]+/g, "[^/]+").replace(/\*$/, ".+")}$`);
// A splat counts more than any count of dynamic segments: it is the last route to check a path.
const dynamics = (route: string) => (route.match(/:[^/]+/g) ?? []).length + (route.endsWith("*") ? 100 : 0);

// The routes that no path of the list checks. A path checks the routes with the fewest dynamic segments of the routes
// that have the path: "/wt/watches/scoping" checks the route "/:team/watches/scoping", not "/:team/watches/:id".
function unchecked(routes: AppRoute[], paths: string[]): string[] {
  const checked = new Set<string>();
  for (const path of paths.map((p) => p.split("?")[0]!)) {
    const matching = routes.filter((r) => pattern(r.path).test(path));
    const fewest = Math.min(...matching.map((r) => dynamics(r.path)));
    for (const r of matching) if (dynamics(r.path) === fewest) checked.add(r.path);
  }
  return routes.filter((r) => !REDIRECTS.includes(r.element) && !checked.has(r.path)).map((r) => r.path);
}

describe("the route sweep", () => {
  const app = readFileSync(resolve(import.meta.dirname, "../App.tsx"), "utf8");
  // The routes in the route :team are under /:team. Each route is on one line.
  const team = app.indexOf('<Route path=":team"');
  const teamEnd = app.indexOf("</Route>", team);
  const routes = [...app.matchAll(/<Route\s+(?:index|path="([^"]*)")[^>]*element=\{<(\w+)/g)].map((m) => {
    const under = m.index > team && m.index < teamEnd ? "/:team" : "";
    return { path: m[1] === undefined ? under || "/" : `${under}/${m[1]}`, element: m[2]! };
  });

  it("checks each route of the app, or the route is a redirect", () => {
    expect(routes.length).toBeGreaterThan(10);
    expect(unchecked(routes, Object.keys(pages))).toEqual([]);
  });

  it("finds the watch route unchecked when the list has no watch page, also with the pages of the stages", () => {
    expect(unchecked(routes, Object.keys(pages).filter((path) => path !== "/wt/watches/w1"))).toEqual(["/:team/watches/:id"]);
  });
});
