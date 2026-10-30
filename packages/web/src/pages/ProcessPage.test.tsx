import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { inProgressWatch, issue, run, sighting } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const page = () => screen.getByRole("region", { name: "Process" });
const machine = (name: string) => within(page()).getByRole("region", { name: new RegExp(`^${name} \\w+\\.qnt$`) });
const diagram = (name: string) => within(machine(name)).getByRole("group", { name: `${name} states` });
const node = (name: string, state: string) => within(diagram(name)).getByRole("button", { name: new RegExp(`^${name} ${state}: `) });
const phoneList = (name: string) => within(machine(name)).getByRole("list", { name: `${name} by state` });

const client = () =>
  fakeClient({
    inProgress: async () => [
      inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ id: "r1", status: "waiting" }), openQuestions: 1 }),
      inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r2", status: "running", kind: "implementation" }) }),
    ],
    issues: async () => [
      issue({ key: "WT-12", status: "Scoping", closedAt: null }),
      issue({ key: "WT-13", status: "In Progress", closedAt: null }),
      issue({ key: "WT-14", status: "Triage", closedAt: null }),
    ],
    sightings: async () => [sighting({ id: "s1", issue: "WT-12", status: "watched", watchId: "w1" })],
  });

describe("process page", () => {
  it("has a nav link Process after Events", () => {
    renderApp(fakeClient(), "/");
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(within(side).getByRole("link", { name: "Process" })).toHaveAttribute("href", "/process");
  });

  it("draws each machine of the spec, with each live entity in its state and a link to its page", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Run base/ });
    expect(within(page()).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Run base.qnt",
      "Issue issue.qnt",
      "Sighting issue.qnt",
    ]);
    expect(within(diagram("Run")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Run NoRun: 0",
      "Run Queued: 0",
      "Run Running: 1",
      "Run Waiting: 1",
      "Run Interrupted: 0",
      "Run Done: 0",
      "Run Failed: 0",
    ]);
    expect(within(node("Run", "Waiting")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
    expect(within(node("Issue", "InProgress")).getByRole("link", { name: "WT-13" })).toHaveAttribute("href", "/issues/WT-13");
    expect(within(node("Sighting", "Watched")).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/watches/w1");
    // The arrows carry the names of the actions of the spec.
    expect(within(diagram("Run")).getByText("claim")).toBeInTheDocument();
  });

  it("shows a live state that the spec does not have in red", async () => {
    renderApp(client(), "/process");
    const unmapped = await within(await within(page()).findByRole("group", { name: "Issue states" })).findByRole("button", {
      name: "Issue Not in the spec: 1",
    });
    expect(unmapped).toHaveClass("process-node-unmapped");
    const chip = within(unmapped).getByRole("link", { name: "WT-14: Triage" });
    expect(chip).toHaveClass("process-chip-unmapped");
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
    expect(within(detail).getByRole("link", { name: "WT-13" })).toHaveAttribute("href", "/watches/w2");
    expect(within(within(detail).getByRole("list", { name: "Next from Running" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "endTurn → Waiting: The turn ends with a question.",
      "endTurn → Done: The turn ends, and the run is done.",
      "endTurn → Failed: The turn ends with an error.",
      "interrupt → Interrupted: The runner stops before the turn ends.",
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
    expect(within(detail).getByText("Nothing in this state.")).toBeInTheDocument();
    expect(within(within(detail).getByRole("list", { name: "Next from IssueDone" })).getByText(/each other state/)).toBeInTheDocument();
  });

  it("has a list by state for the phone, with the entities that are not in the spec last", async () => {
    renderApp(client(), "/process");
    await within(page()).findByRole("region", { name: /^Issue issue/ });
    const groups = within(phoneList("Issue")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(groups).toEqual([
      "Backlog 0",
      "InScoping 1",
      "Todo 0",
      "InProgress 1",
      "InReview 0",
      "IssueDone 0",
      "IssueCanceled 0",
      "Not in the spec 1",
    ]);
    expect(within(phoneList("Run")).getByRole("link", { name: /WT-12/ })).toHaveAttribute("href", "/watches/w1");
  });

  it("shows the error of a failed load", async () => {
    renderApp(fakeClient({ issues: () => Promise.reject(new Error("boom")) }), "/process");
    expect(await within(page()).findByRole("alert")).toHaveTextContent("Could not load: boom");
  });
});
