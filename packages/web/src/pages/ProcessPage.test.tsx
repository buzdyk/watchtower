import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const page = () => screen.getByRole("region", { name: "Process" });
const machine = (name: string) => within(page()).getByRole("region", { name: new RegExp(`^${name} \\w+\\.qnt$`) });
const diagram = (name: string) => within(machine(name)).getByRole("group", { name: `${name} states` });
const node = (name: string, state: string) => within(diagram(name)).getByRole("button", { name: new RegExp(`^${name} ${state}: `) });
// The chips of a node: a list next to its button, not in it.
const chips = (name: string, state: string) => within(diagram(name)).getByRole("list", { name: `${name} ${state} entities` });
const phoneList = (name: string) => within(machine(name)).getByRole("list", { name: `${name} by state` });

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
    renderApp(fakeClient(), "/");
    const side = screen.getByRole("navigation", { name: "Main" });
    const links = within(side).getAllByRole("link").map((l) => l.textContent);
    expect(links.slice(links.indexOf("Events"))).toEqual(["Events", "Process", "Ops"]);
    expect(within(side).getByRole("link", { name: "Process" })).toHaveAttribute("href", "/process");
  });

  it("draws each machine of the spec, with each live entity in its state and a link to its page", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    expect(within(page()).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Run base.qnt",
      "Issue issue.qnt",
      "Sighting issue.qnt",
      "PR pr.qnt",
    ]);
    expect(within(diagram("Run")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Run NoRun: 0",
      "Run Queued: 1",
      "Run Running: 2",
      "Run Waiting: 1",
      "Run Interrupted: 0",
      "Run Done: 1",
      "Run Failed: 0",
    ]);
    expect(within(chips("Run", "Waiting")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
    expect(within(chips("Issue", "InProgress")).getByRole("link", { name: "WT-13" })).toHaveAttribute("href", "/issues/WT-13");
    expect(within(chips("Sighting", "Watched")).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/watches/w1");
    // A link is not in a button: the children of a button are not links for a screen reader.
    for (const button of within(diagram("Run")).getAllByRole("button")) expect(within(button).queryByRole("link")).toBeNull();
    // Each state shows its names in the api, and the states that show only the live entities say so.
    expect(node("Issue", "InScoping")).toHaveTextContent("InScopingScoping1");
    expect(node("Issue", "IssueDone")).toHaveTextContent("IssueDoneDone · live only0");
    expect(node("Sighting", "SightingOpen")).toHaveTextContent("SightingOpenopen0");
    // The arrows carry the names of the actions of the spec.
    expect(within(diagram("Run")).getByText("claim")).toBeInTheDocument();
  });

  it("shows the kind of each run on its chip, in the diagram and in the phone list", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    expect(within(chips("Run", "Running")).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["WT-13 · dev", "/watches/w2"],
      ["WT-20 · handoff", "/watches/w3"],
    ]);
    expect(within(chips("Run", "Queued")).getByRole("link", { name: "WT-21 · merge" })).toBeInTheDocument();
    expect(within(chips("Run", "Done")).getByRole("link", { name: "Chat · chat" })).toHaveAttribute("href", "/watches/w5");
    // The name for a screen reader has the key, the kind and the note.
    expect(within(chips("Run", "Waiting")).getByRole("link", { name: "WT-12 · scoping, 1 open question" })).toHaveAttribute("href", "/watches/w1");
    expect(within(phoneList("Run")).getByRole("link", { name: "WT-20 · handoff" })).toHaveAttribute("href", "/watches/w3");
  });

  it("draws the PR of each open watch with a PR, with the kind and the status of its newest run", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^PR pr/ });
    expect(within(diagram("PR")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "PR NoPr: 0",
      "PR PrOpen: 1",
      "PR PrMerged: 1",
      "PR PrClosed: 0",
    ]);
    expect(within(chips("PR", "PrOpen")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
    expect(within(chips("PR", "PrMerged")).getByRole("link", { name: "WT-21 · merge queued" })).toHaveAttribute("href", "/watches/w4");
    expect(node("PR", "PrOpen")).toHaveTextContent("PrOpenopen · live only1");
    // The api does not store a closed PR: the state says so.
    expect(node("PR", "PrClosed")).toHaveTextContent("PrClosednot in the api0");
    expect(machine("PR")).toHaveTextContent("The api does not store a PR that closed with no merge");
    // The arrows are the moves that change the PR. The steps that keep it are notes of its state.
    expect(within(diagram("PR")).getByText("closePr")).toBeInTheDocument();
    const notes = within(diagram("PR")).getByRole("list", { name: "PR PrOpen: steps that keep the state" });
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
    expect(within(diagram("PR")).getByText("Keeps PrOpen")).toHaveAttribute("aria-hidden", "true");
    // The steps of the runs also keep a merged PR, and a closed PR has its own steps.
    expect(within(within(diagram("PR")).getByRole("list", { name: "PR PrMerged: steps that keep the state" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "startDev",
      "queueHandoff",
      "endRun",
      "checkMerged",
    ]);
    expect(within(diagram("PR")).getByRole("list", { name: "PR PrClosed: steps that keep the state" })).toBeInTheDocument();
  });

  it("lists the steps that keep a PR state, and the closed PR that the api does not store, in the panel and the phone list", async () => {
    const user = userEvent.setup();
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^PR pr/ });
    await user.click(node("PR", "PrMerged"));
    const detail = within(machine("PR")).getByRole("region", { name: "PR PrMerged" });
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
    expect(within(phoneList("PR")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "PrOpen · open · live only 1",
      "PrMerged · merged · live only 1",
      "PrClosed · not in the api 0",
    ]);
    const closed = within(phoneList("PR")).getByRole("heading", { level: 3, name: /^PrClosed/ }).closest("li");
    // On the phone too, the moves have the head Next, and the steps that keep the state have their head.
    const merged = within(phoneList("PR")).getByRole("heading", { level: 3, name: /^PrMerged/ }).closest("li");
    expect(within(merged as HTMLElement).getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual(["Next", "Keeps the state"]);
    expect(closed).toHaveTextContent("The api does not store a PR that closed with no merge, so no live watch shows here.");
    expect(within(phoneList("PR")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
  });

  it("shows a live state that the spec does not have in red", async () => {
    renderApp(client(), "/process");
    await within(await within(page()).findByRole("group", { name: "Issue states" })).findByRole("button", {
      name: "Issue Not in the spec: 1",
    });
    expect(within(chips("Issue", "Not in the spec")).getByRole("link", { name: "WT-14: Triage" })).toHaveAttribute("href", "/issues/WT-14");
    // The run machine has no such entity, so it has no such node.
    expect(within(diagram("Run")).queryByRole("button", { name: /Not in the spec/ })).not.toBeInTheDocument();
  });

  it("lists the entities of a state and the next moves on a click, and closes on a second click", async () => {
    const user = userEvent.setup();
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    await user.click(node("Run", "Running"));
    expect(node("Run", "Running")).toHaveAttribute("aria-pressed", "true");
    const detail = within(machine("Run")).getByRole("region", { name: "Run Running" });
    expect(within(detail).getByRole("link", { name: "WT-13 · dev" })).toHaveAttribute("href", "/watches/w2");
    expect(within(within(detail).getByRole("list", { name: "Next from Running" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "endTurn → Waiting: The turn ends with a question.",
      "endTurn → Done: The turn ends, and the run is done.",
      "endTurn → Failed: The turn ends with an error.",
      "interrupt → Interrupted: The runner stops before the turn ends.",
      "stop → Failed: The user stops the run. No later write makes it active again.",
    ]);
    await user.click(node("Run", "Running"));
    expect(within(machine("Run")).queryByRole("region", { name: "Run Running" })).not.toBeInTheDocument();
  });

  it("gives the any move of the issue machine as a next move of each issue state", async () => {
    const user = userEvent.setup();
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Issue issue/ });
    await user.click(node("Issue", "IssueDone"));
    const detail = within(machine("Issue")).getByRole("region", { name: "Issue IssueDone" });
    expect(within(detail).getByRole("heading", { level: 3 })).toHaveTextContent("Issue: IssueDone · Done · live only");
    expect(within(detail).getByText("No live entity in this state.")).toBeInTheDocument();
    expect(within(within(detail).getByRole("list", { name: "Next from IssueDone" })).getByText(/each other state/)).toBeInTheDocument();
  });

  it("has a list by state for the phone, with the entities that are not in the spec last", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Issue issue/ });
    const groups = within(phoneList("Issue")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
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
    expect(within(phoneList("Run")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
  });

  it("defines live, for the states that show only the live entities", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    expect(page()).toHaveTextContent("Live: the newest run of each watch that is not done");
    expect(page()).toHaveTextContent("A state marked “live only” shows only these.");
  });

  it("opens the page of a chip on Enter, and does not select the state", async () => {
    const user = userEvent.setup();
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    const link = within(chips("Run", "Waiting")).getByRole("link", { name: /WT-12/ });
    act(() => link.focus());
    await user.keyboard("{Enter}");
    // The watch page: the nav marks no Process link, and the Process page is gone.
    expect(screen.queryByRole("region", { name: "Process" })).not.toBeInTheDocument();
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(within(side).getByRole("link", { name: "Process" })).not.toHaveAttribute("aria-current");
  });

  it("selects a state with the keyboard: Tab to it, Enter opens the panel, Space closes it", async () => {
    const user = userEvent.setup();
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    act(() => screen.getByRole("heading", { level: 1, name: "Process" }).focus());
    // The first stop after the title is the first state of the run diagram.
    await user.tab();
    expect(node("Run", "NoRun")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(within(machine("Run")).getByRole("region", { name: "Run NoRun" })).toBeInTheDocument();
    expect(node("Run", "NoRun")).toHaveAttribute("aria-pressed", "true");
    await user.keyboard(" ");
    expect(within(machine("Run")).queryByRole("region", { name: "Run NoRun" })).not.toBeInTheDocument();
  });

  it("shows the error of a failed load", async () => {
    renderApp(fakeClient({ issues: () => Promise.reject(new Error("boom")) }), "/process");
    expect(await within(page()).findByRole("alert")).toHaveTextContent("Could not load: boom");
  });
});
