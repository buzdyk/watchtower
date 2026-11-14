import { act, cleanup, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "../test/fixtures.ts";
import { fakeClient, setupUser, view, type View } from "../test/render.tsx";

const page = (v: View) => v.getByRole("region", { name: "Process" });
const machine = (v: View, name: string) => within(page(v)).getByRole("region", { name: new RegExp(`^${name} \\w+\\.qnt$`) });
const diagram = (v: View, name: string) => within(machine(v, name)).getByRole("group", { name: `${name} states` });
const node = (v: View, name: string, state: string) => within(diagram(v, name)).getByRole("button", { name: new RegExp(`^${name} ${state}( |$)`) });
// The chips of a node: a list next to its button, not in it.
const chips = (v: View, name: string, state: string) => within(diagram(v, name)).getByRole("list", { name: `${name} ${state} entities` });
const phoneList = (v: View, name: string) => within(machine(v, name)).getByRole("list", { name: `${name} by state` });

const prUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;

const client = () =>
  fakeClient({
    inProgress: async () => [
      inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ id: "r1", status: "waiting" }), openQuestions: 1 }),
      inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r2", status: "running", kind: "implementation" }) }),
      inProgressWatch({ id: "w3", issue: "WT-20", prUrl: prUrl(3), latestRun: run({ id: "r3", status: "running", kind: "handoff" }) }),
      inProgressWatch({
        id: "w4",
        issue: "WT-21",
        prUrl: prUrl(4),
        prMergedAt: "2026-10-21T00:00:00.000Z",
        latestRun: run({ id: "r4", status: "queued", kind: "merge" }),
      }),
      inProgressWatch({ id: "w5", issue: null, prompt: "Ask about the logs", latestRun: run({ id: "r5", status: "done", kind: "chat", issue: null }) }),
    ],
    issues: async () => [
      issue({ key: "WT-12", status: "Scoping", closedAt: null }),
      issue({ key: "WT-13", status: "In Progress", closedAt: null }),
      issue({ key: "WT-14", status: "Triage", closedAt: null }),
    ],
    sightings: async () => [sighting({ id: "s1", issue: "WT-12", status: "watched", watchId: "w1" })],
  });

describe("process page", () => {
  it("has a nav link Process between Events and Ops", () => {
    const v = view(fakeClient(), "/");
    const side = v.getByRole("navigation", { name: "Main" });
    const links = within(side).getAllByRole("link").map((l) => l.textContent);
    expect(links.slice(links.indexOf("Events"))).toEqual(["Events", "Process", "Bundles", "Settings", "Ops"]);
    expect(within(side).getByRole("link", { name: "Process" })).toHaveAttribute("href", "/process");
  });

  it("draws each machine of the spec, with each live entity in its state and a link to its page", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    expect(within(page(v)).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Run base.qnt",
      "Issue issue.qnt",
      "Sighting issue.qnt",
      "PR pr.qnt",
    ]);
    expect(within(diagram(v, "Run")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Run NoRun",
      "Run Queued queued 1",
      "Run Running running 2",
      "Run Waiting waiting 1",
      "Run Interrupted interrupted 0",
      "Run Done done · live only 1",
      "Run Failed failed · live only 0",
    ]);
    expect(within(chips(v, "Run", "Waiting")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
    expect(within(chips(v, "Issue", "InProgress")).getByRole("link", { name: "WT-13" })).toHaveAttribute("href", "/issues/WT-13");
    expect(within(chips(v, "Sighting", "Watched")).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/watches/w1");
    // A link is not in a button: the children of a button are not links for a screen reader.
    for (const button of within(diagram(v, "Run")).getAllByRole("button")) expect(within(button).queryByRole("link")).toBeNull();
    // Each state shows its names in the api, and the states that show only the live entities say so.
    expect(node(v, "Issue", "InScoping")).toHaveTextContent("InScoping Scoping 1");
    expect(node(v, "Issue", "IssueDone")).toHaveTextContent("IssueDone Done · live only 0");
    expect(node(v, "Sighting", "SightingOpen")).toHaveTextContent("SightingOpen open 0");
    // The arrows carry the names of the actions of the spec.
    expect(within(diagram(v, "Run")).getByText("claim")).toBeInTheDocument();
  });

  it("shows the kind of each run on its chip, in the diagram and in the phone list", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    expect(within(chips(v, "Run", "Running")).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["WT-13 · dev", "/watches/w2"],
      ["WT-20 · handoff", "/watches/w3"],
    ]);
    expect(within(chips(v, "Run", "Queued")).getByRole("link", { name: "WT-21 · merge" })).toBeInTheDocument();
    expect(within(chips(v, "Run", "Done")).getByRole("link", { name: "Chat · chat" })).toHaveAttribute("href", "/watches/w5");
    // The name for a screen reader has the key, the kind and the note.
    expect(within(chips(v, "Run", "Waiting")).getByRole("link", { name: "WT-12 · scoping, 1 open question" })).toHaveAttribute("href", "/watches/w1");
    expect(within(phoneList(v, "Run")).getByRole("link", { name: "WT-20 · handoff" })).toHaveAttribute("href", "/watches/w3");
  });

  it("draws the PR of each open watch with a PR, with the kind and the status of its newest run", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^PR pr/ });
    expect(within(diagram(v, "PR")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "PR NoPr",
      "PR PrOpen open · live only 1",
      "PR PrMerged merged · live only 1",
      "PR PrClosed not in the api 0",
    ]);
    expect(within(chips(v, "PR", "PrOpen")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
    expect(within(chips(v, "PR", "PrMerged")).getByRole("link", { name: "WT-21 · merge queued" })).toHaveAttribute("href", "/watches/w4");
    expect(node(v, "PR", "PrOpen")).toHaveTextContent("PrOpen open · live only 1");
    // The api does not store a closed PR: the state says so.
    expect(node(v, "PR", "PrClosed")).toHaveTextContent("PrClosed not in the api 0");
    expect(machine(v, "PR")).toHaveTextContent("The api does not store a PR that closed with no merge");
    // The arrows are the moves that change the PR. The steps that keep it are notes of its state.
    expect(within(diagram(v, "PR")).getByText("closePr")).toBeInTheDocument();
    const notes = within(diagram(v, "PR")).getByRole("list", { name: "PR PrOpen: steps that keep the state" });
    expect(within(notes).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "startDev",
      "devDone",
      "queueHandoff",
      "startHandoff",
      "startAnswer",
      "mainMoves",
      "queueMerge",
      "endRun",
    ]);
    // A list has only items: the head of the box is not in it, and is hidden from a screen reader.
    expect(within(notes).getAllByRole("listitem").map((l) => l.textContent).join("")).toBe(notes.textContent);
    expect(within(diagram(v, "PR")).getByText("Keeps PrOpen")).toHaveAttribute("aria-hidden", "true");
    // The steps of the runs also keep a merged PR, and a closed PR has its own steps.
    expect(within(within(diagram(v, "PR")).getByRole("list", { name: "PR PrMerged: steps that keep the state" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "startDev",
      "queueHandoff",
      "endRun",
      "checkMerged",
    ]);
    expect(within(diagram(v, "PR")).getByRole("list", { name: "PR PrClosed: steps that keep the state" })).toBeInTheDocument();
  });

  it("lists the steps that keep a PR state, and the closed PR that the api does not store, in the panel and the phone list", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^PR pr/ });
    await user.click(node(v, "PR", "PrMerged"));
    const detail = within(machine(v, "PR")).getByRole("region", { name: "PR PrMerged" });
    expect(within(detail).getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual(["Next", "Keeps the state"]);
    expect(within(within(detail).getByRole("list", { name: "Steps that keep PrMerged" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "startDev: The user or the overseer starts a new dev run before the merge ends the watch.",
      "queueHandoff: The user merged before the runner queued the handoff: the runner queues it, and it holds the end of the watch.",
      "endRun: A run of the watch ends. The next merged-PR check can then end the watch.",
      "checkMerged: The runner sees the merge. When the checks of Mark done pass, the merge ends the watch, once.",
    ]);
    expect(within(within(detail).getByRole("list", { name: "Next from PrMerged" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "devDone → PrOpen: A new dev run ends done with a new PR, for example after a reopen.",
    ]);
    expect(within(phoneList(v, "PR")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "PrOpen · open · live only 1",
      "PrMerged · merged · live only 1",
      "PrClosed · not in the api 0",
    ]);
    const closed = within(phoneList(v, "PR")).getByRole("heading", { level: 3, name: /^PrClosed/ }).closest("li");
    // On the phone too, the moves have the head Next, and the steps that keep the state have their head.
    const merged = within(phoneList(v, "PR")).getByRole("heading", { level: 3, name: /^PrMerged/ }).closest("li");
    expect(within(merged as HTMLElement).getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual(["Next", "Keeps the state"]);
    expect(closed).toHaveTextContent("The api does not store a PR that closed with no merge, so no live watch shows here.");
    expect(within(phoneList(v, "PR")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
  });

  it("shows a live state that the spec does not have in red", async () => {
    const v = view(client(), "/process");
    await within(await within(page(v)).findByRole("group", { name: "Issue states" })).findByRole("button", {
      name: "Issue Not in the spec 1",
    });
    expect(within(chips(v, "Issue", "Not in the spec")).getByRole("link", { name: "WT-14: Triage" })).toHaveAttribute("href", "/issues/WT-14");
    // The run machine has no such entity, so it has no such node.
    expect(within(diagram(v, "Run")).queryByRole("button", { name: /Not in the spec/ })).not.toBeInTheDocument();
  });

  it("lists the entities of a state and the next moves on a click, and closes on a second click", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    await user.click(node(v, "Run", "Running"));
    expect(node(v, "Run", "Running")).toHaveAttribute("aria-pressed", "true");
    const detail = within(machine(v, "Run")).getByRole("region", { name: "Run Running" });
    expect(within(detail).getByRole("link", { name: "WT-13 · dev" })).toHaveAttribute("href", "/watches/w2");
    expect(within(within(detail).getByRole("list", { name: "Next from Running" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "endTurn → Waiting: The turn ends with a question.",
      "endTurn → Done: The turn ends, and the run is done.",
      "endTurn → Failed: The turn ends with an error.",
      "interrupt → Interrupted: The runner stops before the turn ends.",
      "stop → Failed: The user stops the run. No later write makes it active again.",
    ]);
    await user.click(node(v, "Run", "Running"));
    expect(within(machine(v, "Run")).queryByRole("region", { name: "Run Running" })).not.toBeInTheDocument();
  });

  it("gives the any move of the issue machine as a next move of each issue state", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Issue issue/ });
    await user.click(node(v, "Issue", "IssueDone"));
    const detail = within(machine(v, "Issue")).getByRole("region", { name: "Issue IssueDone" });
    expect(within(detail).getByRole("heading", { level: 3 })).toHaveTextContent("Issue: IssueDone · Done · live only");
    expect(within(detail).getByText("No live entity in this state.")).toBeInTheDocument();
    expect(within(within(detail).getByRole("list", { name: "Next from IssueDone" })).getByText(/each other state/)).toBeInTheDocument();
  });

  it("has a list by state for the phone, with the entities that are not in the spec last", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Issue issue/ });
    const groups = within(phoneList(v, "Issue")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(groups).toEqual([
      "Backlog · Backlog 0",
      "InScoping · Scoping 1",
      "Todo · Todo 0",
      "InProgress · In Progress 1",
      "InReview · In Review 0",
      "IssueDone · Done · live only 0",
      "IssueCanceled · Canceled · live only 0",
      "Not in the spec 1",
    ]);
    expect(within(phoneList(v, "Run")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
  });

  it("defines live, for the states that show only the live entities", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    expect(page(v)).toHaveTextContent("Live: the newest run of each watch that is not done");
    expect(page(v)).toHaveTextContent("A state marked “live only” shows only these.");
  });

  it("opens the page of a chip on Enter, and does not select the state", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    const link = within(chips(v, "Run", "Waiting")).getByRole("link", { name: /WT-12/ });
    act(() => link.focus());
    await user.keyboard("{Enter}");
    // The watch page: the nav marks no Process link, and the Process page is gone.
    expect(v.queryByRole("region", { name: "Process" })).not.toBeInTheDocument();
    const side = v.getByRole("navigation", { name: "Main" });
    expect(within(side).getByRole("link", { name: "Process" })).not.toHaveAttribute("aria-current");
  });

  it("selects a state with the keyboard: Tab to it, Enter opens the panel, Space closes it", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    act(() => v.getByRole("heading", { level: 1, name: "Process" }).focus());
    // The first stop after the title is the first state of the run diagram.
    await user.tab();
    expect(node(v, "Run", "NoRun")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(within(machine(v, "Run")).getByRole("region", { name: "Run NoRun" })).toBeInTheDocument();
    expect(node(v, "Run", "NoRun")).toHaveAttribute("aria-pressed", "true");
    await user.keyboard(" ");
    expect(within(machine(v, "Run")).queryByRole("region", { name: "Run NoRun" })).not.toBeInTheDocument();
  });

  it("scales the boxes of the diagram with the font size of the browser, so the text in rem fits them", async () => {
    const sizes = async () => {
      const v = view(client(), "/process");
      await within(page(v)).findByRole("region", { name: /^Run base/ });
      const svg = diagram(v, "Run");
      const rect = node(v, "Run", "Queued").querySelector("rect")!;
      const out = [svg.getAttribute("width"), svg.getAttribute("viewBox"), rect.getAttribute("width")];
      cleanup();
      return out.map((value) => value!.split(" ").map(Number));
    };
    const normal = await sizes();
    document.documentElement.style.fontSize = "24px";
    try {
      expect(await sizes()).toEqual(normal.map((values) => values.map((n) => n * 1.5)));
    } finally {
      document.documentElement.style.fontSize = "";
    }
  });

  it("shows the error of a failed load", async () => {
    const v = view(fakeClient({ issues: () => Promise.reject(new Error("boom")) }), "/process");
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not load: boom");
  });
});
