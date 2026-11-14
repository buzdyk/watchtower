import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "../test/fixtures.ts";
import { fakeClient, setupUser, view, type View } from "../test/render.tsx";

const page = (v: View) => v.getByRole("region", { name: "Process" });
const model = (v: View) => within(page(v)).getByRole("region", { name: "Model" });
const machine = (v: View, name: string) => within(model(v)).getByRole("region", { name: new RegExp(`^${name} \\w+\\.qnt$`) });
const diagram = (v: View, name: string) => within(machine(v, name)).getByRole("group", { name: `${name} states` });
const node = (v: View, name: string, state: string) => within(diagram(v, name)).getByRole("button", { name: new RegExp(`^${name} ${state}( |$)`) });
const panel = (v: View, name: string, state: string) => within(machine(v, name)).getByRole("region", { name: `${name} ${state}` });
const phoneList = (v: View, name: string) => within(machine(v, name)).getByRole("list", { name: `${name} by state` });
// The group of a state in the phone list.
const phoneGroup = (v: View, name: string, state: string) =>
  within(phoneList(v, name)).getByRole("heading", { level: 4, name: new RegExp(`^${state}( |$)`) }).closest("li") as HTMLElement;
const nextMoves = (detail: HTMLElement, state: string) =>
  within(within(detail).getByRole("list", { name: `Next from ${state}` })).getAllByRole("listitem").map((l) => l.textContent);

const prUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;

const client = () =>
  fakeClient({
    inProgress: async () => [
      inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ id: "r1", status: "waiting" }), openQuestions: 1 }),
      inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r2", status: "running", kind: "dev" }) }),
      inProgressWatch({ id: "w3", issue: "WT-20", prUrl: prUrl(3), latestRun: run({ id: "r3", status: "running", kind: "handoff" }) }),
      inProgressWatch({
        id: "w4",
        issue: "WT-21",
        prUrl: prUrl(4),
        prMergedAt: "2026-10-21T00:00:00.000Z",
        latestRun: run({ id: "r4", status: "queued", kind: "merge" }),
      }),
      inProgressWatch({ id: "w5", issue: null, latestRun: run({ id: "r5", status: "done", kind: "check", issue: null }) }),
    ],
    issues: async () => [
      issue({ key: "WT-12", status: "Scoping", closedAt: null }),
      issue({ key: "WT-13", status: "In Progress", closedAt: null }),
      issue({ key: "WT-14", status: "Triage", closedAt: null }),
    ],
    sightings: async () => [sighting({ id: "s1", issue: "WT-12", status: "watched", watchId: "w1" })],
  });

describe("process page", () => {
  it("has a nav link Process after Events, last under More", () => {
    const v = view(fakeClient(), "/process");
    const side = v.getByRole("navigation", { name: "Main" });
    const links = within(side).getAllByRole("link").map((l) => l.textContent);
    expect(links.slice(links.indexOf("Ops"))).toEqual(["Ops", "Settings", "Done", "Events", "Process"]);
    expect(within(side).getByRole("link", { name: "Process" })).toHaveAttribute("href", "/process");
  });

  it("draws each machine of the spec in the Model section, with the count of the live entities in each state", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    expect(within(model(v)).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Run base.qnt",
      "Issue issue.qnt",
      "Sighting issue.qnt",
      "PR pr.qnt",
    ]);
    // The intro, with a link to the specs. The phone shows a list, so the click is only on a wide page.
    expect(model(v).querySelector(".process-intro")).toHaveTextContent(
      "The status machines of the Quint specs in specs/quint, with the count of the live entities in each state. On a wide page, a click on a state lists them.",
    );
    expect(within(model(v)).getByRole("link", { name: "specs/quint" })).toHaveAttribute("href", "https://github.com/buzdyk/watchtower/tree/main/specs/quint");
    // The initial state of the spec is not a node.
    expect(within(diagram(v, "Run")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Run Queued queued 1",
      "Run Running running 2",
      "Run Waiting waiting 1",
      "Run Interrupted interrupted 0",
      "Run Done done 1",
      "Run Failed failed 0",
    ]);
    // A node has the names and the count, and no chips: the panel lists the entities.
    expect(within(diagram(v, "Run")).queryAllByRole("link")).toEqual([]);
    expect(within(diagram(v, "Run")).queryAllByRole("list")).toEqual([]);
    expect(node(v, "Issue", "InScoping")).toHaveTextContent("InScoping Scoping 1");
    expect(node(v, "Issue", "IssueDone")).toHaveTextContent("IssueDone Done 0");
    expect(node(v, "Sighting", "SightingOpen")).toHaveTextContent("SightingOpen open 0");
    // The arrows carry the names of the actions of the spec. The moves from the initial state are stubs.
    expect(within(diagram(v, "Run")).getByText("claim")).toBeInTheDocument();
    expect(within(diagram(v, "Run")).getByText("createRun")).toBeInTheDocument();
    expect(within(diagram(v, "Issue")).getAllByText("createIssue")).toHaveLength(3);
    // The label of an arrow sits at its middle. A label longer than its arrow sits at a third of it, so it does not
    // hide the arrowhead.
    const labelAt = (name: string, label: string, index = 0) => {
      const edge = within(diagram(v, name)).getAllByText(label)[index]!.closest("g")!;
      const [x0 = 0, , , , x2 = 0] = edge.querySelector("path")!.getAttribute("d")!.match(/-?[\d.]+/g)!.map(Number);
      return (Number(edge.querySelector("text")!.getAttribute("x")) - x0) / (x2 - x0);
    };
    expect(labelAt("Sighting", "decide, createWatch")).toBeLessThan(0.4);
    // At a third, the label of InReview to IssueDone is on the InReview node.
    expect(labelAt("Issue", "moveIssue", 1)).toBeGreaterThan(0.4);
    // The move back to the initial state is a stub too.
    expect(within(diagram(v, "Sighting")).getAllByText("sync")).toHaveLength(2);
    // The long texts are not in the Model section: the panels have them.
    for (const name of ["Run", "Issue", "Sighting", "PR"]) {
      const desktop = machine(v, name).querySelector(".process-diagram") as HTMLElement;
      expect(desktop).not.toHaveTextContent("Live");
      expect(desktop).not.toHaveTextContent("The api does not store a PR");
    }
  });

  it("lists each entity of a state in its panel, with a link to its page, the kind of a run and the note", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    await user.click(node(v, "Run", "Running"));
    expect(within(panel(v, "Run", "Running")).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["WT-13 · dev", "/watches/w2"],
      ["WT-20 · handoff", "/watches/w3"],
    ]);
    await user.click(node(v, "Run", "Waiting"));
    // The name for a screen reader has the key, the kind and the note.
    expect(within(panel(v, "Run", "Waiting")).getByRole("link", { name: "WT-12 · scoping, 1 open question" })).toHaveAttribute("href", "/watches/w1");
    await user.click(node(v, "Issue", "InProgress"));
    expect(within(panel(v, "Issue", "InProgress")).getByRole("link", { name: "WT-13" })).toHaveAttribute("href", "/issues/WT-13");
    await user.click(node(v, "Sighting", "Watched"));
    expect(within(panel(v, "Sighting", "Watched")).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/watches/w1");
    expect(within(phoneList(v, "Run")).getByRole("link", { name: "WT-20 · handoff" })).toHaveAttribute("href", "/watches/w3");
  });

  it("lists all the entities of a state in its panel, also more than fit a node (WT-754)", async ({ signal }) => {
    const user = setupUser(signal);
    const watches = Array.from({ length: 9 }, (_, i) =>
      inProgressWatch({ id: `q${i}`, issue: `WT-${100 + i}`, latestRun: run({ id: `rq${i}`, status: "queued", kind: "dev" }) }),
    );
    const v = view(fakeClient({ inProgress: async () => watches }), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    expect(node(v, "Run", "Queued")).toHaveAccessibleName("Run Queued queued 9");
    await user.click(node(v, "Run", "Queued"));
    expect(within(panel(v, "Run", "Queued")).getAllByRole("link").map((l) => l.textContent)).toEqual(watches.map((w) => `${w.issue} · dev`));
    expect(panel(v, "Run", "Queued")).not.toHaveTextContent("more");
  });

  it("draws the PR of each open watch with a PR, with the kind and the status of its newest run in the panel", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^PR pr/ });
    expect(within(diagram(v, "PR")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "PR PrOpen open 1",
      "PR PrMerged merged 1",
      "PR PrClosed not in the api 0",
    ]);
    // The api does not store a closed PR: the state says so.
    expect(node(v, "PR", "PrClosed")).toHaveTextContent("PrClosed not in the api 0");
    // The arrows are the moves that change the PR. The steps that keep it are in the panel, not on the diagram.
    expect(within(diagram(v, "PR")).getByText("closePr")).toBeInTheDocument();
    expect(within(diagram(v, "PR")).queryByText("queueHandoff")).not.toBeInTheDocument();
    await user.click(node(v, "PR", "PrOpen"));
    expect(within(panel(v, "PR", "PrOpen")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
    await user.click(node(v, "PR", "PrMerged"));
    expect(within(panel(v, "PR", "PrMerged")).getByRole("link", { name: "WT-21 · merge queued" })).toHaveAttribute("href", "/watches/w4");
    await user.click(node(v, "PR", "PrClosed"));
    expect(panel(v, "PR", "PrClosed")).toHaveTextContent("The api does not store a PR that closed with no merge");
  });

  it("lists the moves with their witness tests and the steps that keep a state, in the panel and the phone list", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^PR pr/ });
    await user.click(node(v, "PR", "PrMerged"));
    const detail = panel(v, "PR", "PrMerged");
    expect(within(detail).getAllByRole("heading", { level: 5 }).map((h) => h.textContent)).toEqual(["Next", "Keeps the state"]);
    expect(within(within(detail).getByRole("list", { name: "Steps that keep PrMerged" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "startDev: The user or the overseer starts a new dev run before the merge ends the watch.",
      "queueHandoff: The user merged before the runner queued the handoff: the runner queues it, and it holds the end of the watch.",
      "endRun: A run of the watch ends. The next merged-PR check can then end the watch.",
      "checkMerged: The runner sees the merge. When the checks of Mark done pass, the merge ends the watch, once.",
    ]);
    expect(nextMoves(detail, "PrMerged")).toEqual(["devDone → PrOpen: A new dev run ends done with a new PR, for example after a reopen. test prNewAfterMergeTest"]);
    expect(within(phoneList(v, "PR")).getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "PrOpen · open 1",
      "PrMerged · merged 1",
      "PrClosed · not in the api 0",
    ]);
    // On the phone too, the moves have the head Next, and the steps that keep the state have their head.
    expect(within(phoneGroup(v, "PR", "PrMerged")).getAllByRole("heading", { level: 5 }).map((h) => h.textContent)).toEqual(["Next", "Keeps the state"]);
    expect(phoneGroup(v, "PR", "PrClosed")).toHaveTextContent("The api does not store a PR that closed with no merge, so no live watch shows here.");
    expect(phoneGroup(v, "PR", "PrClosed")).toHaveTextContent("devDone → PrOpen: A new dev run ends done with a new PR. test prNewAfterCloseTest");
    expect(within(phoneList(v, "PR")).getByRole("link", { name: "WT-20 · handoff running" })).toHaveAttribute("href", "/watches/w3");
  });

  it("shows a live state that the spec does not have in red", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    const unmapped = await within(await within(page(v)).findByRole("group", { name: "Issue states" })).findByRole("button", {
      name: "Issue Not in the spec 1",
    });
    expect(unmapped).toHaveClass("process-node-unmapped");
    expect(node(v, "Issue", "Todo")).not.toHaveClass("process-node-unmapped");
    await user.click(unmapped);
    const detail = panel(v, "Issue", "Not in the spec");
    expect(detail).toHaveClass("process-detail-unmapped");
    expect(within(detail).getByRole("link", { name: "WT-14: Triage" })).toHaveAttribute("href", "/issues/WT-14");
    // The run machine has no such entity, so it has no such node.
    expect(within(diagram(v, "Run")).queryByRole("button", { name: /Not in the spec/ })).not.toBeInTheDocument();
  });

  it("lists the entities of a state and the next moves on a click, and closes on a second click", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    await user.click(node(v, "Run", "Running"));
    expect(node(v, "Run", "Running")).toHaveAttribute("aria-pressed", "true");
    const detail = panel(v, "Run", "Running");
    expect(within(detail).getByRole("link", { name: "WT-13 · dev" })).toHaveAttribute("href", "/watches/w2");
    expect(nextMoves(detail, "Running")).toEqual([
      "endTurn → Waiting: The turn ends with a question. test runEndWaitingTest",
      "endTurn → Done: The turn ends, and the run is done. test runEndDoneTest",
      "endTurn → Failed: The turn ends with an error. test runEndFailedTest",
      "interrupt → Interrupted: The runner stops before the turn ends. test runInterruptTest",
      "stop → Failed: The user stops the run. No later write makes it active again. test runStopRunningTest",
    ]);
    await user.click(node(v, "Run", "Running"));
    expect(within(machine(v, "Run")).queryByRole("region", { name: "Run Running" })).not.toBeInTheDocument();
  });

  it("gives the any move of the issue machine as a next move of each issue state", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Issue issue/ });
    await user.click(node(v, "Issue", "IssueDone"));
    const detail = panel(v, "Issue", "IssueDone");
    expect(within(detail).getByRole("heading", { level: 4 })).toHaveTextContent("Issue: IssueDone · Done");
    expect(within(detail).getByText("No live entity in this state.")).toBeInTheDocument();
    expect(within(within(detail).getByRole("list", { name: "Next from IssueDone" })).getByText(/each other state/)).toHaveTextContent("test issueMoveAnyTest");
  });

  it("has a list by state for the phone: the states with entities open, the others folded to one line", async () => {
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Issue issue/ });
    const groups = within(phoneList(v, "Issue")).getAllByRole("heading", { level: 4 }).map((h) => h.textContent);
    expect(groups).toEqual([
      "Backlog · Backlog 0",
      "InScoping · Scoping 1",
      "Todo · Todo 0",
      "InProgress · In Progress 1",
      "InReview · In Review 0",
      "IssueDone · Done 0",
      "IssueCanceled · Canceled 0",
      "Not in the spec 1",
    ]);
    const open = (state: string) => phoneGroup(v, "Issue", state).querySelector("details")?.open;
    expect(open("InScoping")).toBe(true);
    expect(open("InProgress")).toBe(true);
    expect(open("Backlog")).toBe(false);
    expect(open("IssueDone")).toBe(false);
    // The heading of a folded state is its summary: one line with the count 0.
    expect(phoneGroup(v, "Issue", "Backlog").querySelector("summary")).toHaveTextContent(/^Backlog · Backlog 0$/);
    expect(within(phoneList(v, "Run")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
  });

  it("defines live in the panel of a state that shows only the live entities", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    await user.click(node(v, "Run", "Done"));
    expect(panel(v, "Run", "Done")).toHaveTextContent("Live only: this state shows only the live entities");
    expect(panel(v, "Run", "Done")).toHaveTextContent("Live: the newest run of each watch that is not done");
    await user.click(node(v, "Run", "Running"));
    expect(panel(v, "Run", "Running")).not.toHaveTextContent("Live only");
  });

  it("opens the page of an entity from the panel on Enter", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(client(), "/process");
    await within(page(v)).findByRole("region", { name: /^Run base/ });
    await user.click(node(v, "Run", "Waiting"));
    const link = within(panel(v, "Run", "Waiting")).getByRole("link", { name: /WT-12/ });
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
    act(() => within(model(v)).getByRole("link", { name: "specs/quint" }).focus());
    // The first stop after the intro is the first state of the run diagram.
    await user.tab();
    expect(node(v, "Run", "Queued")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(panel(v, "Run", "Queued")).toBeInTheDocument();
    expect(node(v, "Run", "Queued")).toHaveAttribute("aria-pressed", "true");
    await user.keyboard(" ");
    expect(within(machine(v, "Run")).queryByRole("region", { name: "Run Queued" })).not.toBeInTheDocument();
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

  it("gives the panel next to the diagram a minimum of 20rem in the grid of a wide page", () => {
    // jsdom has no layout, so the test reads the rule of the grid. The proof shows the widths.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.process-diagram \{\s*display: grid;\s*grid-template-columns: minmax\(0, max-content\) minmax\(20rem, 1fr\);/);
  });

  it("shows the error of a failed load", async () => {
    const v = view(fakeClient({ issues: () => Promise.reject(new Error("boom")) }), "/process");
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not load: boom");
  });
});
