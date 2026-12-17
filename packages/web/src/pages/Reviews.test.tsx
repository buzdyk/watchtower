import { render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Review } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { finding, findingAnswer, findingVerdict, review, run } from "../test/fixtures.ts";
import { InTeam, setupUser } from "../test/render.tsx";
import { formatRelative } from "../time.ts";
import { ReviewList } from "./Reviews.tsx";

// The Review tab, its count in the title and its loads are in WatchPage.test.tsx.
describe("ReviewList", () => {
  const SHA = "c".repeat(40);
  const onShowInbox = vi.fn();
  // A light review from a sure Jev answer.
  const shape = {
    proof: "output" as const,
    proofReason: "jev" as const,
    review: "light" as const,
    reviewReason: "jev" as const,
    model: "jev-latest@1.14.0",
    pOutput: 0.9,
    pLight: 0.9,
    outputThreshold: 0.8,
    lightThreshold: 0.8,
    skimMaxLines: 50,
    reviewPaths: null,
    maxRounds: 2,
    codeLines: null,
    testLines: null,
  };
  const reviewer = run({ id: "r1", kind: "handoff", status: "done", claimedAt: "2026-10-20T09:58:00.000Z", handoffShape: shape });

  const reviews = async (list: () => Promise<Review[]>, runs = [reviewer]) =>
    render(
      <MemoryRouter>
        <InTeam>
          <ReviewList reviews={await list()} runs={runs} inboxTab="/wt/watches/w1?tab=inbox" onShowInbox={onShowInbox} />
        </InTeam>
      </MemoryRouter>,
    );
  const panel = (r: Awaited<ReturnType<typeof reviews>>) => within(r.container);

  it("shows each round newest first, with its reviewer run, shape, head, covers and state", async () => {
    const v = await reviews(async () => [
      review({ id: "rv2", headSha: SHA }),
      review({ id: "rv1", coversSha: "b".repeat(40) }),
    ]);
    const [open, closed] = panel(v).getAllByRole("article", { name: /^Round/ });
    expect(open).toHaveAccessibleName("Round 2");
    expect(open).toHaveTextContent("Open");
    expect(open).toHaveTextContent("Shape light");
    expect(open).toHaveTextContent(`Reviewer handoff ${formatRelative("2026-10-20T09:58:00.000Z", Date.now())}`);
    expect(within(open!).getByRole("link", { name: "Commit ccccccc" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${SHA}`);
    expect(open).not.toHaveTextContent("Covers");
    expect(closed).toHaveAccessibleName("Round 1");
    expect(closed).toHaveTextContent("Closed");
    expect(within(closed!).getByRole("link", { name: "Commit bbbbbbb" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${"b".repeat(40)}`);
  });

  it("shows the shape as unknown when the reviewer run is not on the watch or has no shape", async () => {
    const v = await reviews(
      async () => [review({ id: "rv2", reviewerRunId: "r9" }), review({ id: "rv1", reviewerRunId: "r2" })],
      [reviewer, run({ id: "r2", kind: "handoff", status: "done" })],
    );
    const other = await panel(v).findByRole("article", { name: "Round 2" });
    expect(other).toHaveTextContent("Shape unknown");
    expect(other).toHaveTextContent("Reviewer run r9");
    expect(panel(v).getByRole("article", { name: "Round 1" })).toHaveTextContent("Shape unknown");
  });

  it("shows a finding with its label, severity, place, scenario, fix, pinning test and status", async () => {
    const v = await reviews(async () => [
      review({
        findings: [
          finding({ pinningTest: "app.test.ts: gives a 409" }),
          finding({ id: "f2", label: "N1", severity: "non-blocking", status: "accepted", endLine: null, line: 4 }),
        ],
      }),
    ]);
    const b1 = panel(v).getByRole("article", { name: "B1" });
    expect(within(b1).getByText("blocking")).toBeInTheDocument();
    expect(within(b1).getByText("open")).toBeInTheDocument();
    expect(within(b1).getByRole("region", { name: "Scenario" })).toHaveTextContent("A run with no PR gets a 500.");
    expect(within(b1).getByRole("region", { name: "Fix" })).toHaveTextContent("Give a 409 with the reason.");
    expect(b1).toHaveTextContent("Pinning test app.test.ts: gives a 409");
    expect(within(b1).getByRole("link", { name: "packages/api/src/app.ts:10-12" })).toHaveAttribute(
      "href",
      `https://github.com/buzdyk/watchtower/blob/${"a".repeat(40)}/packages/api/src/app.ts#L10-L12`,
    );
    const n1 = panel(v).getByRole("article", { name: "N1" });
    expect(within(n1).getByText("non-blocking")).toBeInTheDocument();
    expect(within(n1).getByText("accepted")).toBeInTheDocument();
    expect(n1).not.toHaveTextContent("Pinning test");
    expect(within(n1).getByRole("link", { name: "packages/api/src/app.ts:4" })).toHaveAttribute(
      "href",
      `https://github.com/buzdyk/watchtower/blob/${"a".repeat(40)}/packages/api/src/app.ts#L4`,
    );
  });

  it("gives no link to a finding on a line of the base", async () => {
    const v = await reviews(async () => [review({ findings: [finding({ side: "LEFT" })] })]);
    const b1 = panel(v).getByRole("article", { name: "B1" });
    expect(b1).toHaveTextContent("packages/api/src/app.ts:10-12 (base)");
    expect(within(b1).queryByRole("link", { name: /app\.ts/ })).not.toBeInTheDocument();
  });

  it("shows the thread of a finding oldest first: a fix, an answer, a filed finding and the verdicts", async ({ signal }) => {
    const user = setupUser(signal);
    const fixedIn = "d".repeat(40);
    const v = await reviews(async () => [
      review({
        findings: [
          finding({
            status: "accepted",
            answers: [
              findingAnswer({ id: "a1", body: "The route gives a 409 now.", createdAt: "2026-10-20T10:12:00.000Z" }),
              findingAnswer({
                id: "a2",
                triage: "fix",
                body: "Fixed the route.",
                fixedIn,
                pinningTest: "app.test.ts: gives a 409",
                createdAt: "2026-10-20T10:14:00.000Z",
              }),
            ],
            verdicts: [
              findingVerdict({ id: "v2", verdict: "accepted", body: "Good.", createdAt: "2026-10-20T10:15:00.000Z" }),
              findingVerdict({ id: "v1", verdict: "disputed", body: "It still gives a 500.", createdAt: "2026-10-20T10:13:00.000Z" }),
            ],
          }),
          finding({
            id: "f2",
            label: "N1",
            severity: "non-blocking",
            status: "answered",
            answers: [findingAnswer({ id: "a3", triage: "file", body: "Out of scope.", linkedIssue: "WT-99" })],
          }),
          finding({
            id: "f3",
            label: "N2",
            severity: "non-blocking",
            status: "answered",
            answers: [findingAnswer({ id: "a4", triage: "file", body: "Later.", extractionId: "e1", extractionStatus: "unfiled" })],
          }),
        ],
      }),
    ]);
    const thread = panel(v).getByRole("list", { name: "Thread of B1" });
    const posts = within(thread).getAllByRole("region");
    expect(posts.map((p) => p.getAttribute("aria-label"))).toEqual(["Answer", "Disputed", "Fix", "Accepted"]);
    expect(posts[0]).toHaveTextContent("The route gives a 409 now.");
    expect(posts[1]).toHaveTextContent("It still gives a 500.");
    expect(posts[2]).toHaveTextContent("Fixed the route.");
    expect(posts[2]).toHaveTextContent("Pinning test app.test.ts: gives a 409");
    expect(within(posts[2]!).getByRole("link", { name: "Commit ddddddd" })).toHaveAttribute("href", `https://github.com/buzdyk/watchtower/commit/${fixedIn}`);
    expect(posts[3]).toHaveTextContent("Good.");

    const issueFiled = within(panel(v).getByRole("list", { name: "Thread of N1" })).getByRole("region", { name: "Filed" });
    expect(issueFiled).toHaveTextContent("Out of scope.");
    expect(within(issueFiled).getByRole("link", { name: "WT-99" })).toHaveAttribute("href", "/issues/WT-99");

    const extractionFiled = within(panel(v).getByRole("list", { name: "Thread of N2" })).getByRole("region", { name: "Filed" });
    expect(extractionFiled).toHaveTextContent("Later.");
    expect(within(extractionFiled).getByText("unfiled")).toBeInTheDocument();
    const inbox = within(extractionFiled).getByRole("link", { name: "Open the Inbox tab" });
    expect(inbox).toHaveAttribute("href", "/wt/watches/w1?tab=inbox");
    await user.click(inbox);
    expect(onShowInbox).toHaveBeenCalledOnce();
  });
});
