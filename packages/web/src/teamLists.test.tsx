import { act, cleanup, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedEvent } from "@watchtower/contract";
import {
  ask,
  chatListItem,
  doneWatch,
  extraction,
  feedEvent,
  inProgressWatch,
  question,
  run,
  runnerState,
  sighting,
  watch,
} from "./test/fixtures.ts";
import { changes, fakeClient, setupUser, type View, view } from "./test/render.tsx";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

// Each list page and each nav count of a team loads only the items of that team, through the team filter of the api
// (WT-1000). The store has items of WT and of NS: one of each kind in WT, two in NS, so the counts tell the teams apart.

const TEAMS = ["WT", "NS"] as const;
type T = (typeof TEAMS)[number];
const other = (team: T): T => (team === "WT" ? "NS" : "WT");
const lower = (team: T) => team.toLowerCase();

const sightings = [
  sighting({ id: "s1", issue: "WT-30" }),
  sighting({ id: "s2", issue: "NS-30" }),
  sighting({ id: "s3", issue: "NS-31" }),
];
const questions = [
  question({ id: "q1", issue: "WT-12", team: "WT", question: "WT question?" }),
  question({ id: "q2", issue: "NS-12", team: "NS", question: "NS question?" }),
  question({ id: "q3", issue: "NS-13", team: "NS", question: "NS second question?" }),
];
// The team of an extraction is the team that it files into, not the team of its watch.
const extractions = [
  extraction({ id: "e1", team: "WT", title: "WT extraction" }),
  extraction({ id: "e2", team: "NS", title: "NS extraction" }),
  extraction({ id: "e3", team: "NS", title: "NS second extraction" }),
];
const asks = [
  ask({ id: "k1", watchIssue: "WT-1", title: "WT ask" }),
  ask({ id: "k2", watchIssue: "NS-1", title: "NS ask" }),
  ask({ id: "k3", watchIssue: "NS-2", title: "NS second ask" }),
];
const watches = [
  inProgressWatch({ id: "w1", team: "WT", issue: "WT-1", issueTitle: "WT watch", latestRun: run({ kind: "scoping" }) }),
  inProgressWatch({ id: "w2", team: "NS", issue: "NS-1", issueTitle: "NS watch", latestRun: run({ kind: "scoping" }) }),
  inProgressWatch({ id: "w3", team: "NS", issue: "NS-2", issueTitle: "NS second watch", latestRun: run({ kind: "scoping" }) }),
];
const chats = [
  chatListItem({ id: "c1", team: "WT", title: "WT chat" }),
  chatListItem({ id: "c2", team: "NS", title: "NS chat" }),
  chatListItem({ id: "c3", team: "NS", title: "NS second chat" }),
];
const done = [
  { kind: "watch" as const, watch: doneWatch({ id: "d1", team: "WT", issue: "WT-5", issueTitle: "WT done watch" }) },
  { kind: "watch" as const, watch: doneWatch({ id: "d2", team: "NS", issue: "NS-5", issueTitle: "NS done watch" }) },
];
const events: (FeedEvent & { team: T })[] = [
  { ...feedEvent({ id: "f1", watchId: "w1", issue: "WT-1", watchTitle: "WT watch", text: "WT event." }), team: "WT" },
  { ...feedEvent({ id: "f2", watchId: "w2", issue: "NS-1", watchTitle: "NS watch", text: "NS event." }), team: "NS" },
];

// The store of the api: the fake gives the rows of the team of each list query.
const STORE: Parameters<typeof fakeClient>[0] = {
  runners: async () => [runnerState("WT"), runnerState("NS")],
  sightings: async () => sightings,
  open: async () => questions,
  allExtractions: async () => extractions,
  allAsks: async () => asks,
  inProgress: async () => watches,
  chats: async (params) => (params?.closed ? [] : chats),
  done: async () => done,
  feed: async (params) => ({ events: events.filter((e) => params?.team === undefined || e.team === params.team), next: null }),
};
const store = () => fakeClient(STORE);

const main = (v: View) => within(v.getByRole("main"));

describe("the nav counts", () => {
  it.for(TEAMS)("count only the items of %s", async (team) => {
    const client = store();
    const v = view(client, `/${lower(team)}`);
    const side = within(v.getByRole("navigation", { name: "Main" }));
    const count = team === "WT" ? 1 : 2;
    for (const [name, word] of [
      ["Routing", "open"],
      ["Questions", count === 1 ? "that waits" : "that wait"],
      ["Extractions", "open"],
      ["Asks", "open"],
      ["Scoping", "open"],
      ["Chats", "open"],
    ] as const) {
      expect(await side.findByRole("link", { name: new RegExp(`^${name}\\s*${count}\\s*${word}$`) })).toBeInTheDocument();
    }
    expect(client.sightings.list).toHaveBeenCalledWith({ status: "open", team });
    expect(client.questions.list).toHaveBeenCalledWith({ waits: true, team });
    expect(client.extractions.list).toHaveBeenCalledWith({ status: ["unfiled"], team });
    expect(client.asks.list).toHaveBeenCalledWith({ status: "open", team });
    expect(client.inProgress.list).toHaveBeenCalledWith({ team });
    expect(client.chats.list).toHaveBeenCalledWith({ closed: false, team });
    for (const list of [client.sightings.list, client.questions.list, client.extractions.list, client.asks.list, client.inProgress.list, client.chats.list]) {
      expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ team: other(team) }));
    }
  });

  // Before the first load of GET /runners, the nav of /ns/... has the team of the path, not the last team.
  it("load the counts of NS on /ns/inbox/questions while the runners load, with WT as the last team", async () => {
    localStorage.setItem("watchtower.team", "WT");
    const client = fakeClient({ ...STORE, runners: () => new Promise(() => {}) });
    const v = view(client, "/ns/inbox/questions");
    expect(await main(v).findByText("Loading…")).toBeInTheDocument();
    await waitFor(() => expect(client.questions.list).toHaveBeenCalledWith({ waits: true, team: "NS" }));
    for (const list of [client.sightings.list, client.questions.list, client.extractions.list, client.asks.list, client.inProgress.list, client.chats.list]) {
      expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ team: "WT" }));
    }
  });

  it("load the counts of the new team after a switch, and do not show the counts of the old team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = store();
    // The loads of the questions of NS wait for the test, so the nav shows the switch before they end.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const load = client.questions.list.getMockImplementation()!;
    client.questions.list.mockImplementation(async (params) => {
      if (params?.team === "NS") await gate;
      return load(params);
    });
    const v = view(client, "/wt/inbox/questions");
    const side = within(v.getByRole("navigation", { name: "Main" }));
    expect(await side.findByRole("link", { name: /^Questions\s*1\s*that waits$/ })).toBeInTheDocument();
    const aside = within(v.getByRole("complementary"));
    await user.click(aside.getByRole("button", { name: /^Team of the pages/ }));
    await user.click(await within(aside.getByRole("list", { name: "Teams" })).findByRole("link", { name: "NS" }));
    expect(side.getByRole("link", { name: "Questions" })).toBeInTheDocument();
    release();
    expect(await side.findByRole("link", { name: /^Questions\s*2\s*that wait$/ })).toBeInTheDocument();
    expect(await main(v).findByRole("article", { name: "NS question?" })).toBeInTheDocument();
    expect(main(v).queryByRole("article", { name: "WT question?" })).not.toBeInTheDocument();
    expect(client.questions.list).toHaveBeenLastCalledWith({ waits: true, team: "NS" });
  });
});

describe("the list pages", () => {
  // The page, the texts of the items of the team, and the texts of the items of the other team.
  const PAGES: { path: string; shows: Record<T, string[]> }[] = [
    { path: "/inbox/routing", shows: { WT: ["WT-30"], NS: ["NS-30", "NS-31"] } },
    { path: "/inbox/questions", shows: { WT: ["WT question?"], NS: ["NS question?", "NS second question?"] } },
    { path: "/inbox/extractions", shows: { WT: ["WT extraction"], NS: ["NS extraction", "NS second extraction"] } },
    { path: "/inbox/asks", shows: { WT: ["WT ask"], NS: ["NS ask", "NS second ask"] } },
    { path: "/events", shows: { WT: ["WT event."], NS: ["NS event."] } },
    { path: "/watches/scoping", shows: { WT: ["WT watch"], NS: ["NS watch", "NS second watch"] } },
    { path: "/watches/done", shows: { WT: ["WT done watch"], NS: ["NS done watch"] } },
    { path: "/chats", shows: { WT: ["WT chat"], NS: ["NS chat", "NS second chat"] } },
  ];

  for (const { path, shows } of PAGES) {
    it.for(TEAMS)(`${path} lists only the items of %s`, async (team) => {
      const v = view(store(), `/${lower(team)}${path}`);
      for (const text of shows[team]) expect(await main(v).findByText(text, { exact: false })).toBeInTheDocument();
      for (const text of shows[other(team)]) expect(main(v).queryByText(text, { exact: false })).not.toBeInTheDocument();
    });
  }

  it.for(TEAMS)("the Dashboard loads the merged PRs of %s", async (team) => {
    const client = store();
    const v = view(client, `/${lower(team)}`);
    expect(await main(v).findByRole("heading", { name: "PRs merged per day" })).toBeInTheDocument();
    await waitFor(() => expect(client.metrics.prs).toHaveBeenCalledWith(expect.objectContaining({ team })));
    expect(client.metrics.prs).not.toHaveBeenCalledWith(expect.objectContaining({ team: other(team) }));
  });

  it.for(TEAMS)("the Done page and the Events page ask the api for %s", async (team) => {
    const client = store();
    view(client, `/${lower(team)}/watches/done`);
    await waitFor(() => expect(client.done.list).toHaveBeenCalledWith(expect.objectContaining({ team })));
    cleanup();
    view(client, `/${lower(team)}/events`);
    await waitFor(() => expect(client.feed).toHaveBeenCalledWith(expect.objectContaining({ team })));
    expect(client.feed).not.toHaveBeenCalledWith(expect.objectContaining({ team: other(team) }));
  });

  it("the Extractions page lists the extractions of the team of the context by Extraction.team, also from a watch of another team", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      // A run of a WT watch found work for NS.
      allExtractions: async () => [extraction({ id: "e1", watchId: "w1", team: "NS", title: "Work for NS" })],
    });
    const ns = view(client, "/ns/inbox/extractions");
    expect(await main(ns).findByText("Work for NS")).toBeInTheDocument();
    cleanup();
    const wt = view(client, "/wt/inbox/extractions");
    expect(await main(wt).findByText("No open extractions.")).toBeInTheDocument();
    expect(main(wt).queryByText("Work for NS")).not.toBeInTheDocument();
  });
});

describe("the asks of a watch with no issue", () => {
  // The api gives an ask the team of the watch or of the chat of its run, not of a key.
  it("lists the ask of an NS ops watch on /ns/inbox/asks only", async () => {
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      watches: async () => [watch({ id: "w9", issue: null, team: "NS" })],
      allAsks: async () => [ask({ id: "k9", watchId: "w9", watchIssue: null, title: "NS ops ask" })],
    });
    const ns = view(client, "/ns/inbox/asks");
    expect(await main(ns).findByText("NS ops ask")).toBeInTheDocument();
    cleanup();
    const wt = view(client, "/wt/inbox/asks");
    await waitFor(() => expect(client.asks.list).toHaveBeenCalledWith(expect.objectContaining({ team: "WT" })));
    expect(await main(wt).findByText(/^No open asks/)).toBeInTheDocument();
    expect(main(wt).queryByText("NS ops ask")).not.toBeInTheDocument();
  });
});

// A change of an extraction on a page updates the shared unfiled list of the team of the context. An extraction of
// another team does not go in it, and leaves the Extractions page of the team.
describe("a change of an extraction of another team", () => {
  const openWatch = { ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run({ status: "running" })] };

  it("does not count an NS extraction back to unfiled on a WT watch in the WT nav", async ({ signal }) => {
    const user = setupUser(signal);
    const ns = extraction({ id: "e2", watchId: "w1", team: "NS", status: "fixing", title: "Work for NS" });
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      getWatch: async () => openWatch,
      extractions: async () => [ns],
      unfix: async () => ({ ...ns, status: "unfiled" }),
    });
    const v = view(client, "/wt/watches/w1");
    const side = within(v.getByRole("navigation", { name: "Main" }));
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = v.getByRole("article", { name: "Work for NS" });
    await user.click(await within(card).findByRole("button", { name: "Back to unfiled" }));
    expect(await within(card).findByText("unfiled")).toBeInTheDocument();
    expect(side.getByRole("link", { name: "Extractions" })).toBeInTheDocument();
  });

  // The row stays with its status until the next load, so the user sees the change. The count drops at once.
  it("shows the filing status of a WT extraction that the user files into NS, drops its count at once and the row at the next load", async ({
    signal,
  }) => {
    const user = setupUser(signal);
    let wt = extraction({ id: "e1", team: "WT", title: "WT extraction" });
    const client = fakeClient({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      allExtractions: async () => [wt],
      watches: async () => [watch()],
      fileExtraction: async (_id, input) => (wt = { ...wt, ...input, filing: true, decidedBy: "user" }),
    });
    const v = view(client, "/wt/inbox/extractions");
    const side = within(v.getByRole("navigation", { name: "Main" }));
    expect(await side.findByRole("link", { name: /^Extractions\s*1\s*open$/ })).toBeInTheDocument();
    const card = await main(v).findByRole("article", { name: "WT extraction" });
    await user.click(within(card).getByRole("button", { name: "File" }));
    await user.selectOptions(within(card).getByLabelText("Team"), "NS");
    const loads = client.extractions.list.mock.calls.length;
    await user.click(within(card).getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", { title: wt.title, body: wt.body, team: "NS" });
    expect(await within(card).findByText("The extraction is filing.")).toHaveAttribute("role", "status");
    expect(main(v).getByRole("article", { name: "WT extraction" })).toBe(card);
    expect(side.getByRole("link", { name: "Extractions" })).toBeInTheDocument();
    expect(client.extractions.list.mock.calls.length).toBe(loads);
    await act(async () => changes.change("extractions"));
    await waitFor(() => expect(main(v).queryByRole("article", { name: "WT extraction" })).not.toBeInTheDocument());
  });
});

