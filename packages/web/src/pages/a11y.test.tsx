import { act, screen, waitFor } from "@testing-library/react";
import type { DoneRow } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { axeViolations, headingFaults } from "../test/a11y.ts";
import { activity, ask, extraction, inProgressWatch, issue, message, question, run, sighting, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

type Overrides = NonNullable<Parameters<typeof fakeClient>[0]>;

const down = async (): Promise<never> => {
  throw new Error("down");
};

const started = run({ status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", claimedAt: "2026-10-20T09:58:00.000Z" });
const withRuns = (...runs: ReturnType<typeof run>[]) => ({
  ...watch(),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false,
  draftWaitRunId: null,
  issueStatus: null as string | null,
  suggestions: [],
  searches: [],
  runs,
});
const doneRows = (): DoneRow[] => {
  const { key, title, status, prs, closedAt, updatedAt } = issue({ key: "WT-50", status: "Done", closedAt: "2026-10-20T14:00:00.000Z" });
  return [
    { kind: "issue", issue: { key, title, status, prs, closedAt, updatedAt } },
    { kind: "watch", watch: { ...watch({ id: "w2", issue: "WT-2", doneAt: "2026-10-20T12:00:00.000Z" }), issueTitle: null, prompt: "" } },
  ];
};

// Each state of the pages: no items, items, and loads that fail.
const states: Record<"empty" | "data" | "error", Overrides> = {
  empty: {
    getWatch: async () => withRuns(),
    getIssue: async () => issue({ key: "WT-12" }),
  },
  data: {
    sightings: async () => [sighting()],
    open: async () => [question()],
    answered: async () => [
      question({
        id: "q2",
        question: "Which port?",
        status: "answered",
        answer: { optionKey: null, text: "Use 8100.", answeredBy: "user", answeredAt: "2026-10-21T10:00:00.000Z" },
      }),
    ],
    ofRun: async () => [question()],
    runs: async () => [started],
    watches: async () => [watch()],
    getWatch: async () => withRuns(started),
    // A heading in a message has no card title above it.
    messages: async () => [message({ text: "## The logs\n\nThe runner restarted." })],
    activity: async () => [activity()],
    allExtractions: async () => [extraction()],
    extractions: async () => [extraction()],
    allAsks: async () => [ask()],
    asks: async () => [ask()],
    issues: async () => [issue({ key: "WT-12" })],
    getIssue: async () => issue({ key: "WT-12" }),
    inProgress: async () => [inProgressWatch()],
    done: async () => doneRows(),
  },
  error: {
    sightings: down,
    open: down,
    answered: down,
    all: down,
    ofRun: down,
    runs: down,
    watches: down,
    getWatch: down,
    messages: down,
    activity: down,
    allExtractions: down,
    extractions: down,
    allAsks: down,
    asks: down,
    issues: down,
    syncStatus: down,
    getIssue: down,
    inProgress: down,
    done: down,
    checkout: down,
    runner: down,
    ops: down,
    releases: down,
  },
};

const pages = [
  "/",
  "/inbox/routing",
  "/inbox/questions",
  "/inbox/extractions",
  "/inbox/asks",
  "/events",
  "/process",
  "/ops",
  "/watches/scoping",
  "/watches/dev",
  "/watches/handoff",
  "/watches/chats",
  "/watches/done",
  "/watches/w1",
  "/issues/WT-12",
  "/no-such-page",
];

describe.each(Object.keys(states) as (keyof typeof states)[])("each page, %s", (state) => {
  it.each(pages)("%s has no axe violations and its headings have no gaps", async (path) => {
    renderApp(fakeClient(states[state]), path);
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    // The loads that start after the first ones end.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(await axeViolations(document.body)).toEqual([]);
    expect(headingFaults(document.body)).toEqual([]);
  });
});
