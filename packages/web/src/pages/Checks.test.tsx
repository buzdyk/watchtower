import { render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { check } from "../test/fixtures.ts";
import { headingFaults } from "../test/a11y.ts";
import { expectWatchIcon } from "../test/iconLinks.ts";
import { InTeam } from "../test/render.tsx";
import { CheckList } from "./Checks.tsx";

// The Checks tab, the loads and the update on a change are in WatchPage.test.tsx.
const show = (checks: ReturnType<typeof check>[], team = "WT") =>
  within(
    render(
      <MemoryRouter>
        <InTeam team={team}>
          <h1>Watch</h1>
          <h2>Release checks</h2>
          <CheckList checks={checks} watchId="w1" team={team} />
        </InTeam>
      </MemoryRouter>,
    ).container,
  );

describe("CheckList", () => {
  // A release of a project is a record of main in its repo, not a release of Watch Tower or a deploy (ADR 0033).
  it.for([
    ["waiting", "WT", "Waits for a release of Watch Tower that brings the PR of the watch, or that starts after its merge."],
    ["waiting", "NS", "Waits for a release of NS that brings the PR of the watch, or that starts after its merge."],
    ["passed", "WT", "The check passed on the live stack."],
    ["passed", "NS", "The check passed on the SHA of main of the release of NS."],
  ] as const)("names the release of the team in the text of a %s check on %s", ([status, team, text]) => {
    const v = show([check({ id: "c1", status })], team);
    expect(v.getByRole("article", { name: "The Asks page lists the asks" })).toHaveTextContent(text);
  });

  it("shows a check of another watch with a link to it", () => {
    const v = show([check({ watchId: "w9", status: "running", releaseId: "rel1", checkRunId: "r1" })]);
    const card = v.getByRole("article", { name: "The Asks page lists the asks" });
    expect(within(card).getByText("running")).toBeInTheDocument();
    expectWatchIcon(card, "Open the watch of the check", "/watches/w9");
  });

  it("shows the checks of the watch with their status, and the result when the check run gave one", () => {
    const v = show([
      check({ id: "c1" }),
      check({ id: "c2", title: "The release list shows the sha", status: "failed", resultBody: "GET /releases gave **500**.", doneAt: "2026-10-21T10:00:00.000Z" }),
    ]);
    const [waiting, failed] = v.getAllByRole("article");
    expect(waiting).toHaveAccessibleName("The Asks page lists the asks");
    expect(within(waiting!).getByText("waiting")).toBeInTheDocument();
    expect(waiting).toHaveTextContent("Waits for a release of Watch Tower that brings the PR of the watch, or that starts after its merge.");
    expect(waiting).toHaveTextContent("GET /asks gives 200 with a list.");
    expect(within(waiting!).queryByRole("region", { name: "Result" })).not.toBeInTheDocument();
    expect(within(failed!).getByText("failed")).toBeInTheDocument();
    expect(within(failed!).getByRole("region", { name: "Result" })).toHaveTextContent("GET /releases gave 500.");
    // The checks of this watch need no link.
    expect(within(waiting!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows why a check was dropped, and the reason of an older dropped check with none (WT-656)", () => {
    const v = show([
      check({ id: "c1", status: "dropped", resultBody: "The PR of the watch closed without a merge, so no release brings it.", doneAt: "2026-10-21T10:00:00.000Z" }),
      check({ id: "c2", title: "Older", status: "dropped", doneAt: "2026-10-21T10:00:00.000Z" }),
    ]);
    const [closed, older] = v.getAllByRole("article");
    expect(closed).toHaveTextContent("No release runs the check.");
    expect(within(closed!).getByRole("region", { name: "Reason" })).toHaveTextContent(
      "Why the check was droppedThe PR of the watch closed without a merge, so no release brings it.",
    );
    expect(within(closed!).queryByRole("region", { name: "Result" })).not.toBeInTheDocument();
    expect(within(older!).getByRole("region", { name: "Reason" })).toHaveTextContent("The watch closed with no PR, so no release brings it.");
  });

  it("puts the headings of a result and of a reason below the heading of their section, with no gap", () => {
    const v = show([
      check({ id: "c1", status: "passed", resultBody: "# Seen\n\nIt gave 200.", doneAt: "2026-10-21T10:00:00.000Z" }),
      check({ id: "c2", title: "Older", status: "dropped", resultBody: "# Why\n\nThe PR closed.", doneAt: "2026-10-21T10:00:00.000Z" }),
    ]);
    const [passed, dropped] = v.getAllByRole("article");
    const result = within(passed!).getByRole("region", { name: "Result" });
    expect(within(result).getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "What the check run saw"],
      ["H4", "Seen"],
    ]);
    const reason = within(dropped!).getByRole("region", { name: "Reason" });
    expect(within(reason).getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "Why the check was dropped"],
      ["H4", "Why"],
    ]);
    expect(headingFaults(document.body)).toEqual([]);
  });
});
