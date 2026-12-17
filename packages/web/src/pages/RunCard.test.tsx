import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  CANCELED_BY_USER,
  STOPPED_BY_USER,
  ShapeReason as ShapeReasonSchema,
  type HandoffShape,
  type Run,
  type RunnerState,
  type ShapeReason,
} from "@watchtower/contract";
import { ClientProvider } from "../client.tsx";
import { Time } from "../components/Time.tsx";
import { IssueTitlesProvider } from "../issueTitles.tsx";
import { run, runnerState, usage } from "../test/fixtures.ts";
import { RunnersProvider } from "../runners.tsx";
import { fakeClient, InTeam, setupUser } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { formatRelative } from "../time.ts";
import type { WebClient } from "../client.tsx";
import { CLOCK_MS } from "../useLive.ts";
import { AgentWorking, RunCard, RunHeartbeat, resumeCommand } from "./RunCard.tsx";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function card(r: Run, prUrl: string | null = null) {
  render(
    <ClientProvider client={fakeClient()}>
      <IssueTitlesProvider>
        <MemoryRouter>
          <InTeam>
            <RunCard run={r} prUrl={prUrl} />
          </InTeam>
        </MemoryRouter>
      </IssueTitlesProvider>
    </ClientProvider>,
  );
  return screen.getByRole("article");
}

// The card in a RunnersProvider: the runner of each team of runners, from GET /runners. team: the team of the page.
async function cardWithRunners(r: Run, runners: RunnerState[], team = "WT") {
  const client = fakeClient({ runners: async () => runners });
  render(
    <ClientProvider client={client}>
      <RunnersProvider>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam team={team}>
              <RunCard run={r} prUrl={null} />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </RunnersProvider>
    </ClientProvider>,
  );
  // The runners load after the first render.
  await waitFor(() => expect(client.runners.list).toHaveBeenCalled());
  await act(async () => {});
  return screen.getByRole("article");
}

describe("handoff shape", () => {
  const shape = (overrides: Partial<HandoffShape> = {}): HandoffShape => ({
    proof: "shots",
    proofReason: "no-jev",
    review: "full",
    reviewReason: "no-jev",
    model: null,
    pOutput: null,
    pLight: null,
    outputThreshold: null,
    lightThreshold: null,
    skimMaxLines: null,
    reviewPaths: null,
    maxRounds: 2,
    codeLines: null,
    testLines: null,
    ...overrides,
  });
  const handoff = (handoffShape: HandoffShape | null) => card(run({ kind: "handoff", issue: "WT-1", handoffShape }));

  const jev = { model: "jev-latest@1.14.0", pOutput: 0.91, pLight: 0.42, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 40, testLines: 0, maxRounds: 2 };
  const cases: { reason: ShapeReason; shape: HandoffShape; text: string[] }[] = [
    {
      reason: "jev",
      shape: shape({ ...jev, proof: "output", proofReason: "jev", reviewReason: "jev-unsure" }),
      text: ["Proof output, Jev was sure, 91% that output proof is enough"],
    },
    {
      reason: "jev-unsure",
      shape: shape({ ...jev, proof: "output", proofReason: "jev", reviewReason: "jev-unsure" }),
      text: ["Review full, Jev was not sure, 42% that light review is enough"],
    },
    {
      reason: "no-jev",
      shape: shape(),
      text: ["Proof shots, no Jev answer", "Review full, no Jev answer"],
    },
    {
      reason: "review-path",
      shape: shape({
        ...jev,
        proofReason: "jev-unsure",
        pOutput: 0.5,
        pLight: 0.95,
        reviewReason: "review-path",
        reviewPaths: ["packages/runner/src/gate.ts", "packages/runner/src/tools.ts"],
      }),
      text: ["Review full, full review path: packages/runner/src/gate.ts, packages/runner/src/tools.ts, 95% that light review is enough"],
    },
    // A stored shape from before WT-845.
    {
      reason: "hold-path",
      shape: shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.5, pLight: 0.95, reviewReason: "hold-path", reviewPaths: null }),
      text: ["Review full, merge hold path, 95% that light review is enough"],
    },
    {
      reason: "user",
      shape: shape({ proofReason: "user", reviewReason: "user" }),
      text: ["Proof shots, Full handoff on the watch", "Review full, Full handoff on the watch"],
    },
    {
      reason: "size",
      shape: shape({ ...jev, proof: "output", proofReason: "jev", review: "skim", reviewReason: "size" }),
      text: [
        "Proof output, Jev was sure, 91% that output proof is enough",
        "Review skim, small PR, 40 code lines (0 test lines), at most 50, 42% that light review is enough",
      ],
    },
    // A skim after a merge run (WT-1012), with no Jev answer: the proof is shots with no-jev.
    {
      reason: "merge",
      shape: shape({
        review: "skim",
        reviewReason: "merge",
        reviewPaths: [],
        codeLines: 12,
        testLines: 0,
        range: { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] },
      }),
      text: ["Proof shots, no Jev answer", "Review skim, after a merge run", "Range aaaaaaa..bbbbbbb, 1 own commit"],
    },
  ];

  it("has a case for each reason", () => {
    expect(cases.map((c) => c.reason)).toEqual(ShapeReasonSchema.options);
  });

  it.for(cases)("shows the reason $reason", ({ shape: s, text }) => {
    const row = handoff(s);
    for (const t of text) expect(row).toHaveTextContent(t);
  });

  it("shows the reason merge for a skim after a merge run with a Jev answer, with the probability of Jev", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] };
    const row = handoff(shape({ ...jev, proof: "output", proofReason: "jev", review: "skim", reviewReason: "merge", range }));
    expect(row).toHaveTextContent("Proof output, Jev was sure, 91% that output proof is enough");
    expect(row).toHaveTextContent("Review skim, after a merge run, 42% that light review is enough");
  });

  it("shows the skimMaxLines of the shape in the reason size", () => {
    for (const skimMaxLines of [120, 0]) {
      const row = handoff(shape({ ...jev, skimMaxLines, proof: "output", proofReason: "jev", review: "skim", reviewReason: "size" }));
      expect(row).toHaveTextContent(`Review skim, small PR, 40 code lines (0 test lines), at most ${skimMaxLines}, 42% that light review is enough`);
      expect(row).not.toHaveTextContent("at most 50,");
      cleanup();
    }
  });

  it("shows the code lines and the test lines of the shape in the reason size, and only the limit for a shape with no line counts", () => {
    const skim = { ...jev, proof: "output", proofReason: "jev", review: "skim", reviewReason: "size" } as const;
    const row = handoff(shape({ ...skim, codeLines: 40, testLines: 120 }));
    expect(row).toHaveTextContent("Review skim, small PR, 40 code lines (120 test lines), at most 50, 42% that light review is enough");
    cleanup();
    // A shape from before WT-916 has no codeLines and no testLines.
    const old = handoff(shape({ ...skim, codeLines: null, testLines: null }));
    expect(old).toHaveTextContent("Review skim, small PR, at most 50 lines, 42% that light review is enough");
    expect(old).not.toHaveTextContent("code lines");
  });

  it("shows no probability when Jev did not answer, and names the Jev model when it did", () => {
    const none = handoff(shape());
    expect(none).not.toHaveTextContent("%");
    expect(none).not.toHaveTextContent("Jev model");
    cleanup();
    expect(within(handoff(cases[0]!.shape)).getByText("Jev model jev-latest@1.14.0")).toBeVisible();
  });

  it("rounds a probability down, so a value under the threshold of 0.8 never shows 80%", () => {
    const close = handoff(
      shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.7999996, reviewReason: "jev-unsure", pLight: 0.79 }),
    );
    expect(close).toHaveTextContent("Proof shots, Jev was not sure, 79% that output proof is enough");
    cleanup();
    const unsure = handoff(
      shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.795, reviewReason: "jev-unsure", pLight: 0.799 }),
    );
    expect(unsure).toHaveTextContent("Proof shots, Jev was not sure, 79% that output proof is enough");
    expect(unsure).toHaveTextContent("Review full, Jev was not sure, 79% that light review is enough");
    cleanup();
    const sure = handoff(
      shape({ ...jev, proof: "output", proofReason: "jev", pOutput: 0.8, reviewReason: "jev-unsure", pLight: 0.57 }),
    );
    expect(sure).toHaveTextContent("Proof output, Jev was sure, 80% that output proof is enough");
    expect(sure).toHaveTextContent("Review full, Jev was not sure, 57% that light review is enough");
  });

  // The card reads the threshold of each axis from the shape, not a constant: each axis gets a value that is not 0.8.
  it("limits a jev-unsure axis just under the threshold of its shape to the threshold minus 1, on each axis", () => {
    const output = 0.75;
    const light = 0.85;
    // 4e-7 under a threshold rounds to it: floorPercent gives the threshold, and the card limits it.
    const row = handoff(
      shape({
        ...jev,
        proofReason: "jev-unsure",
        pOutput: output - 4e-7,
        reviewReason: "jev-unsure",
        pLight: light - 4e-7,
        outputThreshold: output,
        lightThreshold: light,
      }),
    );
    expect(row).toHaveTextContent("Proof shots, Jev was not sure, 74% that output proof is enough");
    expect(row).toHaveTextContent("Review full, Jev was not sure, 84% that light review is enough");
  });

  it("shows the percent of a jev-unsure axis at or above the threshold of its shape, and does not limit it", () => {
    const row = handoff(shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.85, outputThreshold: 0.75, reviewReason: "jev-unsure" }));
    expect(row).toHaveTextContent("Proof shots, Jev was not sure, 85% that output proof is enough");
  });

  it("limits a jev-unsure axis under a threshold that is not a whole percent to the largest whole percent under it", () => {
    const row = handoff(shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.7505, outputThreshold: 0.751, reviewReason: "jev-unsure" }));
    expect(row).toHaveTextContent("Proof shots, Jev was not sure, 75% that output proof is enough");
  });

  it("does not round a threshold just over a whole percent down to it, and shows that whole percent", () => {
    const row = handoff(shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.75, outputThreshold: 0.7500001, reviewReason: "jev-unsure" }));
    expect(row).toHaveTextContent("Proof shots, Jev was not sure, 75% that output proof is enough");
  });

  it("limits a jev-unsure axis under a threshold of less than 1% to 0%, not less", () => {
    const row = handoff(shape({ ...jev, proofReason: "jev-unsure", pOutput: 0.002, outputThreshold: 0.004, reviewReason: "jev-unsure" }));
    expect(row).toHaveTextContent("Proof shots, Jev was not sure, 0% that output proof is enough");
  });

  it("shows the range of a shape as short SHAs with a link to the compare view of the PR of the watch, and the count of its own commits, not the base commits that the compare view also shows (WT-895)", () => {
    const from = "a".repeat(40);
    const to = "b".repeat(40);
    const range = { from, to, commits: [to, "c".repeat(40)], files: ["a.ts"] };
    // A handoff run opens no PR: its own prUrl is null, and the link comes from the PR of the watch.
    const row = card(run({ kind: "handoff", issue: "WT-1", prUrl: null, handoffShape: shape({ range }) }), "https://github.com/o/r/pull/9");
    expect(row).toHaveTextContent("Range aaaaaaa..bbbbbbb, 2 own commits");
    expect(within(row).getByRole("link", { name: "aaaaaaa..bbbbbbb" })).toHaveAttribute("href", `https://github.com/o/r/compare/${from}..${to}`);
  });

  it("shows the range with no link for a watch with no PR, and one own commit in the singular (WT-895)", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: null };
    const row = handoff(shape({ range }));
    expect(row).toHaveTextContent("Range aaaaaaa..bbbbbbb, 1 own commit");
    expect(within(row).queryByRole("link", { name: "aaaaaaa..bbbbbbb" })).toBeNull();
  });

  it("shows no range for a shape with no range (WT-895)", () => {
    const row = handoff(shape());
    expect(row).toHaveTextContent("Proof shots");
    expect(row).not.toHaveTextContent("Range");
  });

  it("shows no shape for a run with handoffShape null", () => {
    const row = handoff(null);
    expect(row).not.toHaveTextContent("Proof");
    expect(row).not.toHaveTextContent("Review");
  });
});

describe("run card", () => {
  it("shows a queued run with its time and only the issue link: the card is on the watch page", () => {
    const queued = card(run({ id: "q", issue: "WT-1", createdAt: minutesAgo(2) }));
    expect(queued).toHaveAttribute("aria-label", "WT-1 scoping");
    expect(within(queued).getByText("queued")).toBeInTheDocument();
    expect(within(queued).getByText(/^Queued for 2m/)).toBeInTheDocument();
    expect(within(queued).getByRole("link", { name: "WT-1" })).toHaveAttribute("href", "/issues/WT-1");
    expect(within(queued).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/issues/WT-1"]);
  });

  // max_open_prs: the report of the runner of the team gives the open PRs and the limit.
  describe("the limit of the open PRs", () => {
    const report = (count: number, limit: number) => ({
      claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null,
      openPrs: { count, limit }, targetRepo: null, linear: null, reportedAt: minutesAgo(0),
    });
    // A lease that a runner holds, and one that ended.
    const held = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const ended = () => ({ ...held(), expiresAt: minutesAgo(1) });
    const atLimit = () => [runnerState("WT", { report: report(2, 2), lease: held() })];

    it("shows why a queued dev run waits at the limit", async () => {
      const queued = await cardWithRunners(run({ kind: "dev", issue: "WT-12" }), atLimit());
      expect(queued).toHaveTextContent("Waiting for an open PR to merge or close: 2 open PRs, the limit is 2. A dev run that runs or is interrupted and has no PR yet counts as an open PR.");
    });

    // A run has no team: the open PRs are of the team of the page, not of the prefix of the key.
    it("shows the open PRs of the team of the page, not of the prefix of the key", async () => {
      const ns = await cardWithRunners(run({ kind: "dev", issue: "DEV-12" }), [runnerState("NS", { report: report(2, 2), lease: held() })], "NS");
      expect(ns).toHaveTextContent("Waiting for an open PR to merge or close: 2 open PRs, the limit is 2.");
      cleanup();
      const dev = await cardWithRunners(run({ kind: "dev", issue: "DEV-12" }), [runnerState("DEV", { report: report(2, 2), lease: held() })], "NS");
      expect(dev).not.toHaveTextContent("Waiting for an open PR");
    });

    it("shows nothing under the limit, for a forced or a held run, for another kind, or for another team", async () => {
      const cases: [Run, RunnerState[]][] = [
        [run({ kind: "dev", issue: "WT-12" }), [runnerState("WT", { report: report(1, 2), lease: held() })]],
        [run({ kind: "dev", issue: "WT-12", forcedAt: minutesAgo(1) }), atLimit()],
        [run({ kind: "dev", issue: "WT-12", heldBy: ["WT-7"] }), atLimit()],
        [run({ kind: "dev", issue: "WT-12", heldByPaths: [{ issue: "WT-993", paths: ["docs/"] }] }), atLimit()],
        [run({ kind: "handoff", issue: "WT-12" }), atLimit()],
        [run({ kind: "dev", issue: "WT-12", status: "running" }), atLimit()],
      ];
      for (const [r, runners] of cases) {
        const article = await cardWithRunners(r, runners);
        expect(article).not.toHaveTextContent("Waiting for an open PR");
        cleanup();
      }
      // The page of another team.
      for (const r of [run({ kind: "dev", issue: "NS-12" }), run({ kind: "dev", issue: "WT-12" })]) {
        const article = await cardWithRunners(r, atLimit(), "NS");
        expect(article).not.toHaveTextContent("Waiting for an open PR");
        cleanup();
      }
    });

    // A released lease keeps the last report: the count is current only while a runner holds the lease.
    it("shows nothing at the limit when no runner holds the lease", async () => {
      for (const lease of [null, ended()]) {
        const article = await cardWithRunners(run({ kind: "dev", issue: "WT-12" }), [runnerState("WT", { report: report(2, 2), lease })]);
        expect(article).not.toHaveTextContent("Waiting for an open PR");
        cleanup();
      }
    });
  });

  it("shows the blockers that hold a queued dev run, each with its link", () => {
    const held = card(run({ kind: "dev", issue: "WT-12", heldBy: ["WT-7", "WT-8"], createdAt: minutesAgo(2) }));
    expect(held).toHaveTextContent("Waiting for WT-7, WT-8");
    expect(within(held).getByRole("link", { name: "WT-7" })).toHaveAttribute("href", "/issues/WT-7");
    expect(within(held).getByRole("link", { name: "WT-8" })).toHaveAttribute("href", "/issues/WT-8");
    expect(within(held).getByText(/^Queued for 2m/)).toBeInTheDocument();
  });

  // ADR 0042: open work of the team that changes the paths of the run holds it.
  it("shows the open work that changes the paths of a queued dev run, each issue with its link and its paths", () => {
    const heldByPaths = [
      { issue: "WT-993", paths: ["docs/team-tokens.md"] },
      { issue: "WT-994", paths: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"] },
    ];
    const held = card(run({ kind: "dev", issue: "WT-12", heldByPaths }));
    expect(held).toHaveTextContent(
      "Waiting for WT-993 to merge: same paths docs/team-tokens.md; WT-994 to merge: same paths a.ts, b.ts, c.ts and 2 more",
    );
    expect(within(held).getByRole("link", { name: "WT-993" })).toHaveAttribute("href", "/issues/WT-993");
    expect(within(held).getByRole("link", { name: "WT-994" })).toHaveAttribute("href", "/issues/WT-994");
  });

  it("shows no overlap wait for a run with no heldByPaths, a forced run or a run that is not queued", () => {
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    for (const r of [
      run({ kind: "dev", issue: "WT-12" }),
      run({ kind: "dev", issue: "WT-12", heldByPaths, forcedAt: minutesAgo(1) }),
      run({ kind: "dev", issue: "WT-12", heldByPaths, status: "running" }),
    ]) {
      expect(card(r)).not.toHaveTextContent("to merge: same paths");
      cleanup();
    }
  });

  it("shows the release of the active check run that a queued check run waits for, with a link to its watch", () => {
    const release = { id: "rel1", sha: "1a2b3c4".padEnd(40, "0") };
    const queued = card(run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release } }));
    expect(queued).toHaveTextContent("Waiting for the check run of release 1a2b3c4.");
    expect(within(queued).getByText("1a2b3c4")).toHaveAttribute("title", release.sha);
    const link = within(queued).getByRole("link", { name: "Open the watch of the check run" });
    expect(link).toHaveAttribute("href", "/watches/w0");
    expect(link).toHaveAttribute("title", "Open the watch of the check run");
    expect(link).toHaveTextContent(/^$/);
    expect(link.closest(".run-held")).not.toBeNull();
  });

  it("copies the full SHA of the release that a queued check run waits for", async () => {
    const writeText = mockClipboard();
    const release = { id: "rel1", sha: "1a2b3c4".padEnd(40, "0") };
    const queued = card(run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release } }));
    const held = queued.querySelector(".run-held")!;
    await act(async () => fireEvent.click(within(queued).getByRole("button", { name: "Copy SHA" })));
    expect(writeText).toHaveBeenCalledWith(release.sha);
  });

  it("shows the release id when the release has no SHA, and another release when the check run has no release", () => {
    const noSha = card(run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release: { id: "rel1", sha: null } } }));
    expect(noSha).toHaveTextContent("Waiting for the check run of release rel1.");
    cleanup();
    const none = card(run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release: null } }));
    expect(none).toHaveTextContent("Waiting for the check run of another release.");
  });

  it("shows no check wait on a run whose waitsForCheck is null", () => {
    expect(card(run({ kind: "check", issue: null }))).not.toHaveTextContent("check run");
  });

  it("shows no wait on a queued run that is not held", () => {
    expect(card(run({ kind: "dev" }))).not.toHaveTextContent("Waiting for");
  });

  it("shows no PR link on a run with a PR: the PR belongs to the watch", () => {
    const handoff = card(run({ kind: "handoff", status: "running", claimedAt: minutesAgo(1), prUrl: "https://github.com/buzdyk/watchtower/pull/9" }));
    expect(handoff).toHaveAttribute("aria-label", "WT-12 handoff");
    expect(within(handoff).getByText("handoff")).toBeInTheDocument();
    expect(within(handoff).queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
  });

  it("shows the kind of an answer run", () => {
    const answer = card(run({ kind: "answer", status: "running", claimedAt: minutesAgo(1) }));
    expect(answer).toHaveAttribute("aria-label", "WT-12 answer");
    expect(within(answer).getByText("answer")).toBeInTheDocument();
  });

  it("shows a running run from its claim", () => {
    const running = card(
      run({ kind: "dev", status: "running", createdAt: minutesAgo(10), claimedAt: minutesAgo(3) }),
    );
    expect(running).toHaveAttribute("aria-label", "WT-12 dev");
    expect(within(running).getByText("running")).toBeInTheDocument();
    expect(within(running).getByText(/^Running for 3m/)).toBeInTheDocument();
  });

  // No load ends while the card is on the page: the time grows on the clock of the page.
  it("grows the time of a running run on the clock of the page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
    try {
      const running = card(run({ status: "running", claimedAt: minutesAgo(3) }));
      expect(within(running).getByText("Running for 3m 0s")).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTime(60_000 + CLOCK_MS));
      expect(within(running).getByText("Running for 4m 5s")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a done run with only the issue link", () => {
    const done = card(
      run({
        kind: null,
        status: "done",
        claimedAt: "2026-10-20T10:00:00.000Z",
        statusAt: "2026-10-20T10:42:00.000Z",
        updatedAt: "2026-10-20T10:42:00.000Z",
        prUrl: "https://github.com/buzdyk/watchtower/pull/9",
      }),
    );
    expect(done).toHaveAttribute("aria-label", "WT-12 from status");
    expect(within(done).getByText("Ran for 42m 0s")).toBeInTheDocument();
    expect(within(done).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-12"]);
  });

  it("shows a failed run with its error", () => {
    const failed = card(
      run({
        status: "failed",
        error: "worktree already exists",
        claimedAt: "2026-10-19T09:00:00.000Z",
        statusAt: "2026-10-19T09:00:30.000Z",
        updatedAt: "2026-10-19T09:00:30.000Z",
      }),
    );
    expect(within(failed).getByText("failed")).toBeInTheDocument();
    expect(within(failed).getByText("Failed after 30s")).toBeInTheDocument();
    expect(within(failed).getByText("worktree already exists")).toBeInTheDocument();
  });

  // A later write of the run, such as a write of sdkSessionId, does not move the end of a stopped run.
  it("shows a stopped run failed after the time up to its stop, not up to its last update", () => {
    const stopped = card(
      run({
        status: "failed",
        error: STOPPED_BY_USER,
        claimedAt: "2026-10-19T09:00:00.000Z",
        stoppedAt: "2026-10-19T09:05:00.000Z",
        updatedAt: "2026-10-19T12:05:00.000Z",
      }),
    );
    expect(within(stopped).getByText("Failed after 5m 0s")).toBeInTheDocument();
  });

  // The stack sweep clears the cwd of an ended run days later, and each write moves updatedAt. The end of the run is
  // its last change of status (WT-700).
  it("ends a done run and a failed run at the last change of status, not at a later write", () => {
    const done = card(
      run({
        id: "d",
        status: "done",
        claimedAt: "2026-10-20T10:00:00.000Z",
        statusAt: "2026-10-20T10:20:00.000Z",
        updatedAt: "2026-11-03T10:20:00.000Z",
      }),
    );
    expect(within(done).getByText("Ran for 20m 0s")).toBeInTheDocument();
    cleanup();

    const failed = card(
      run({
        id: "f",
        status: "failed",
        error: "worktree already exists",
        claimedAt: "2026-10-20T10:00:00.000Z",
        statusAt: "2026-10-20T10:20:00.000Z",
        updatedAt: "2026-11-03T10:20:00.000Z",
      }),
    );
    expect(within(failed).getByText("Failed after 20m 0s")).toBeInTheDocument();
  });

  it("shows an interrupted run with an interrupted badge, its reason and no heartbeat icon", () => {
    const interrupted = card(
      run({
        status: "interrupted",
        error: "The runner stopped before the turn ended.",
        lastHeartbeatAt: "2026-10-19T09:00:00.000Z",
      }),
    );
    expect(within(interrupted).getByText("interrupted")).toHaveClass("badge", "badge-interrupted");
    expect(within(interrupted).getByText("Interrupted. The runner resumes it.")).toBeInTheDocument();
    expect(within(interrupted).getByText("The runner stopped before the turn ended.")).toBeInTheDocument();
    expect(within(interrupted).queryByRole("img")).not.toBeInTheDocument();
  });

  // An interrupted run is not a failure: the runner resumes it, so its reason shows muted, not in the
  // danger colour of an error.
  it("shows the reason of an interrupted run muted and the error of a failed run as an error", () => {
    const interrupted = card(run({ id: "i", status: "interrupted", error: "The runner stopped before the turn ended." }));
    const reason = within(interrupted).getByText("The runner stopped before the turn ended.");
    expect(reason).toHaveClass("run-reason");
    expect(reason).not.toHaveClass("run-error");
    cleanup();

    const failed = card(run({ id: "f", status: "failed", error: "worktree already exists" }));
    const error = within(failed).getByText("worktree already exists");
    expect(error).toHaveClass("run-error");
    expect(error).not.toHaveClass("run-reason");
  });

  // A canceled run never had a turn: its error says who canceled it, so it shows muted like its neutral badge, not in the
  // danger colour of an error.
  it("shows the error of a canceled run muted, not as an error", () => {
    const canceled = card(run({ id: "c", status: "failed", stoppedAt: "2026-10-20T10:01:00.000Z", error: CANCELED_BY_USER }));
    expect(within(canceled).getByText("canceled")).toHaveClass("badge", "badge-canceled");
    const reason = within(canceled).getByText(CANCELED_BY_USER);
    expect(reason).toHaveClass("run-reason");
    expect(reason).not.toHaveClass("run-error");
  });
});

describe("run card copy", () => {
  const id = "3f2c9a10-5b7e-4d21-9c3a-0e8f6b1d2a47";
  const baseSha = "0123456789abcdef0123456789abcdef01234567";

  it("copies the full run ID, the branch and the full base SHA", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const c = card(run({ id, kind: "merge", status: "done", branch: "buzdykgregory/wt-743-copy", baseSha }));
    expect(within(c).getByText("3f2c9a10")).toHaveAttribute("title", id);
    expect(within(c).getByText("0123456")).toHaveAttribute("title", baseSha);
    await user.click(within(c).getByRole("button", { name: "Copy run ID" }));
    expect(writeText).toHaveBeenLastCalledWith(id);
    await user.click(within(c).getByRole("button", { name: "Copy branch" }));
    expect(writeText).toHaveBeenLastCalledWith("buzdykgregory/wt-743-copy");
    await user.click(within(c).getByRole("button", { name: "Copy base SHA" }));
    expect(writeText).toHaveBeenLastCalledWith(baseSha);
  });

  it("shows only the run ID when the run has no branch and no base SHA", () => {
    const c = card(run({ id }));
    expect(within(c).getByRole("button", { name: "Copy run ID" })).toBeInTheDocument();
    expect(within(c).queryByRole("button", { name: "Copy branch" })).not.toBeInTheDocument();
    expect(within(c).queryByRole("button", { name: "Copy base SHA" })).not.toBeInTheDocument();
  });

  // The IDs are in a .card-meta row, next to --text-xs, so CopyValue and CopySha give their icon 14 px.
  it("gives the icon of each copy button of the IDs 14 px", () => {
    const c = card(run({ id, kind: "merge", status: "done", branch: "buzdykgregory/wt-743-copy", baseSha }));
    for (const name of ["Copy run ID", "Copy branch", "Copy base SHA"]) {
      expect(within(c).getByRole("button", { name }).querySelector("svg")).toHaveAttribute("width", "14");
    }
  });
});

describe("run card stop", () => {
  afterEach(cleanup);

  // The card as the watch page shows it: a stop puts the failed run in place of the run.
  function StatefulCard({ initial }: { initial: Run }) {
    const [r, setR] = useState(initial);
    return <RunCard run={r} onStopped={setR} />;
  }

  function stopCard(r: Run, stopRun?: WebClient["runs"]["stop"]) {
    const client = fakeClient({ stopRun });
    render(
      <ClientProvider client={client}>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam>
              <StatefulCard initial={r} />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </ClientProvider>,
    );
    return { client, article: screen.getByRole("article") };
  }

  it.each(["running", "waiting", "interrupted"] as const)("shows Stop on a %s run", (status) => {
    const { article } = stopCard(run({ kind: "dev", status }));
    expect(within(article).getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it.each(["queued", "done", "failed"] as const)("shows no Stop on a %s run", (status) => {
    const { article } = stopCard(run({ kind: "dev", status }));
    expect(within(article).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("shows no Stop on an ops run", () => {
    const { article } = stopCard(run({ kind: "ops", status: "running" }));
    expect(within(article).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("asks to confirm, and a cancel sends no call", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, article } = stopCard(run({ kind: "dev", status: "running" }));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    const group = within(article).getByRole("group", { name: "Stop this run? It ends failed and never resumes." });
    expect(within(group).getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(article).queryByRole("group")).not.toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Stop" })).toHaveFocus();
    expect(client.runs.stop).not.toHaveBeenCalled();
  });

  it("stops the run once on a confirm and shows the failed run with its reason", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "dev", status: "waiting" });
    const { client, article } = stopCard(r, async () => ({ ...r, status: "failed", error: STOPPED_BY_USER, stoppedAt: r.updatedAt }));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(within(article).getByText("failed")).toBeInTheDocument());
    expect(client.runs.stop).toHaveBeenCalledOnce();
    expect(client.runs.stop).toHaveBeenCalledWith("r1");
    expect(within(article).getByText("Stopped by the user.")).toHaveClass("run-error");
    expect(within(article).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("shows the error of a 409 on the card and keeps the run", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, article } = stopCard(run({ kind: "dev", status: "running" }), () =>
      Promise.reject(new ApiRequestError(409, { error: "run is not active" })),
    );
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    expect(await within(article).findByRole("alert")).toHaveTextContent("Could not stop the run: run is not active");
    expect(client.runs.stop).toHaveBeenCalledOnce();
    expect(within(article).getByText("running")).toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  // A browser moves the focus from the disabled Confirm to the body, and jsdom keeps it on Confirm. The test
  // moves the focus to the issue link and then off it, so the body has the focus as in a browser.
  it("moves the focus to the reason of the stopped run after a confirm by keyboard", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "dev", status: "running" });
    let resolve: (stopped: Run) => void = () => {};
    const { article } = stopCard(r, () => new Promise<Run>((yes) => (resolve = yes)));
    within(article).getByRole("button", { name: "Stop" }).focus();
    await user.keyboard("{Enter}");
    expect(within(article).getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(within(article).getByRole("button", { name: "Stopping…" })).toBeDisabled();
    const link = within(article).getByRole("link", { name: /^WT-12/ });
    link.focus();
    link.blur();
    expect(document.body).toHaveFocus();
    resolve({ ...r, status: "failed", error: STOPPED_BY_USER, stoppedAt: r.updatedAt });
    await waitFor(() => expect(within(article).getByText("Stopped by the user.")).toHaveFocus());
  });

  it("keeps the focus on the element that the user moved it to while the stop was sent", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "dev", status: "running" });
    let resolve: (stopped: Run) => void = () => {};
    const { article } = stopCard(r, () => new Promise<Run>((yes) => (resolve = yes)));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    const link = within(article).getByRole("link", { name: /^WT-12/ });
    link.focus();
    resolve({ ...r, status: "failed", error: STOPPED_BY_USER, stoppedAt: r.updatedAt });
    await waitFor(() => expect(within(article).getByText("failed")).toBeInTheDocument());
    expect(link).toHaveFocus();
  });

  it("keeps the focus on the element that the user moved it to while a failed stop was sent", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const { article } = stopCard(run({ kind: "dev", status: "running" }), () => new Promise<Run>((_, no) => (reject = no)));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    const link = within(article).getByRole("link", { name: /^WT-12/ });
    link.focus();
    reject(new ApiRequestError(409, { error: "run is not active" }));
    expect(await within(article).findByRole("alert")).toHaveTextContent("Could not stop the run: run is not active");
    expect(link).toHaveFocus();
  });

  it("sends one stop when the user clicks Stopping… again", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, article } = stopCard(run({ kind: "dev", status: "running" }), () => new Promise<Run>(() => {}));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    const stopping = within(article).getByRole("button", { name: "Stopping…" });
    expect(stopping).toBeDisabled();
    await user.click(stopping);
    expect(client.runs.stop).toHaveBeenCalledOnce();
  });

  // An answer or a message can make a done run active again, and the card stays on the page.
  function rerenderCard(r: Run, stopRun?: WebClient["runs"]["stop"]) {
    const client = fakeClient({ stopRun });
    const tree = (current: Run) => (
      <ClientProvider client={client}>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam>
              <RunCard run={current} />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </ClientProvider>
    );
    const { rerender } = render(tree(r));
    return { article: screen.getByRole("article"), rerender: (next: Run) => rerender(tree(next)) };
  }

  it("closes the confirm group when the run ends and becomes active again", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "running" });
    const { article, rerender } = rerenderCard(r);
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    expect(within(article).getByRole("group")).toBeInTheDocument();
    rerender({ ...r, status: "done" });
    rerender({ ...r, status: "running" });
    expect(within(article).queryByRole("group")).not.toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("moves the focus from Confirm of a cancel to Stop when a load shows the run running", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "queued" });
    const { article, rerender } = rerenderCard(r);
    await user.click(within(article).getByRole("button", { name: "Cancel run" }));
    expect(within(article).getByRole("button", { name: "Confirm" })).toHaveFocus();
    rerender({ ...r, status: "running", claimedAt: r.createdAt });
    expect(within(article).queryByRole("group")).not.toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  it("moves the focus from Confirm to the error line when a load shows the run failed", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "running" });
    const { article, rerender } = rerenderCard(r);
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    expect(within(article).getByRole("button", { name: "Confirm" })).toHaveFocus();
    rerender({ ...r, status: "failed", error: "The agent failed." });
    expect(within(article).getByText("The agent failed.")).toHaveFocus();
  });

  it("moves the focus from Confirm to the time line when a load shows the run done", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "running" });
    const { article, rerender } = rerenderCard(r);
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    expect(within(article).getByRole("button", { name: "Confirm" })).toHaveFocus();
    rerender({ ...r, status: "done" });
    expect(within(article).getByText(/^Ran for /)).toHaveFocus();
  });

  it("keeps the focus where it is when a load shows the run done and the focus is not on the stop", async () => {
    const r = run({ kind: "dev", status: "running" });
    const { article, rerender } = rerenderCard(r);
    expect(within(article).getByRole("button", { name: "Stop" })).not.toHaveFocus();
    rerender({ ...r, status: "done" });
    expect(document.body).toHaveFocus();
  });

  it("moves the focus to the time line when the stop fails after a load shows the run done", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "running" });
    let reject: (err: Error) => void = () => {};
    const { article, rerender } = rerenderCard(r, () => new Promise<Run>((_, no) => (reject = no)));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    rerender({ ...r, status: "done" });
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    reject(new ApiRequestError(409, { error: "run is not active" }));
    await waitFor(() => expect(within(article).getByText(/^Ran for /)).toHaveFocus());
  });

  it("removes the old stop error when the run ends and becomes active again", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ kind: "dev", status: "running" });
    const { article, rerender } = rerenderCard(r, () => Promise.reject(new ApiRequestError(409, { error: "run is not active" })));
    await user.click(within(article).getByRole("button", { name: "Stop" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    expect(await within(article).findByRole("alert")).toBeInTheDocument();
    rerender({ ...r, status: "done" });
    rerender({ ...r, status: "running" });
    expect(within(article).queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("run card cancel", () => {
  afterEach(cleanup);

  // The card as the watch page shows it: a cancel puts the canceled run in place of the run.
  function StatefulCard({ initial }: { initial: Run }) {
    const [r, setR] = useState(initial);
    return <RunCard run={r} onStopped={setR} />;
  }

  function cancelCard(r: Run, cancelRun?: WebClient["runs"]["cancel"]) {
    const client = fakeClient({ cancelRun });
    render(
      <ClientProvider client={client}>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam>
              <StatefulCard initial={r} />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </ClientProvider>,
    );
    return { client, article: screen.getByRole("article") };
  }

  it("shows Cancel on a queued run, and no Stop", () => {
    const { article } = cancelCard(run({ kind: "handoff", status: "queued" }));
    expect(within(article).getByRole("button", { name: "Cancel run" })).toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it.each(["running", "waiting", "interrupted", "done", "failed"] as const)("shows no Cancel on a %s run", (status) => {
    const { article } = cancelCard(run({ kind: "dev", status }));
    expect(within(article).queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
  });

  it("shows no Cancel on a queued ops run", () => {
    const { article } = cancelCard(run({ kind: "ops", status: "queued" }));
    expect(within(article).queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
  });

  it("asks to confirm, and Keep sends no call", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, article } = cancelCard(run({ kind: "dev", status: "queued" }));
    await user.click(within(article).getByRole("button", { name: "Cancel run" }));
    const group = within(article).getByRole("group", { name: "Cancel this queued run? It never starts." });
    expect(within(group).getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.click(within(group).getByRole("button", { name: "Keep" }));
    expect(within(article).queryByRole("group")).not.toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Cancel run" })).toHaveFocus();
    expect(client.runs.cancel).not.toHaveBeenCalled();
  });

  it("cancels the run once on a confirm and shows it canceled, not failed", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "handoff", status: "queued" });
    const { client, article } = cancelCard(r, async () => ({ ...r, status: "failed", error: CANCELED_BY_USER, stoppedAt: r.updatedAt }));
    await user.click(within(article).getByRole("button", { name: "Cancel run" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    expect(await within(article).findByText("canceled")).toBeInTheDocument();
    expect(within(article).queryByText("failed")).not.toBeInTheDocument();
    expect(client.runs.cancel).toHaveBeenCalledOnce();
    expect(client.runs.cancel).toHaveBeenCalledWith("r1");
    expect(within(article).getByText("Canceled by the user.")).toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });

  it("shows the time in the queue of a canceled run, and no time of a failed run", () => {
    const { article } = cancelCard(
      run({
        kind: "dev",
        status: "failed",
        error: CANCELED_BY_USER,
        createdAt: "2026-10-20T10:00:00.000Z",
        claimedAt: null,
        stoppedAt: "2026-10-20T10:40:00.000Z",
        statusAt: "2026-10-20T10:40:00.000Z",
      }),
    );
    expect(within(article).getByText("Canceled after 40m 0s in the queue")).toBeInTheDocument();
    expect(article).not.toHaveTextContent(/Failed after/);
  });

  it("shows a run that failed with no stop as failed, also with the text of a cancel", () => {
    const { article } = cancelCard(run({ kind: "dev", status: "failed", error: CANCELED_BY_USER, stoppedAt: null }));
    expect(within(article).getByText("failed")).toHaveClass("badge-failed");
  });

  it("shows the 409 of a claim that came first, and keeps the run", async ({ signal }) => {
    const user = setupUser(signal);
    const { article } = cancelCard(run({ kind: "dev", status: "queued" }), () =>
      Promise.reject(new ApiRequestError(409, { error: "only a queued run can be canceled; the run is running" })),
    );
    await user.click(within(article).getByRole("button", { name: "Cancel run" }));
    await user.click(within(article).getByRole("button", { name: "Confirm" }));
    expect(await within(article).findByRole("alert")).toHaveTextContent(
      "Could not cancel the run: only a queued run can be canceled; the run is running",
    );
    expect(within(article).getByText("queued")).toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Cancel run" })).toHaveFocus();
  });
});

describe("run card heartbeat", () => {
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

  // A fixed clock, so that the age of a heartbeat does not move while the test runs.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("shows a healthy icon for a running run with a recent heartbeat", () => {
    card(run({ status: "running", lastHeartbeatAt: secondsAgo(40) }));
    const icon = screen.getByRole("img", { name: "Healthy, last heartbeat 40 seconds ago" });
    expect(icon.getAttribute("title")).toMatch(/^Healthy, last heartbeat 40 seconds ago \(.+\)$/);
  });

  it("shows a healthy icon at the limit of 2 min", () => {
    card(run({ status: "running", lastHeartbeatAt: secondsAgo(120) }));
    expect(screen.getByRole("img", { name: "Healthy, last heartbeat 2 minutes ago" })).toBeInTheDocument();
  });

  it("shows an unhealthy icon just over the limit of 2 min", () => {
    card(run({ status: "running", lastHeartbeatAt: secondsAgo(121) }));
    expect(screen.getByRole("img", { name: "Unhealthy, last heartbeat 2 minutes ago" })).toBeInTheDocument();
  });

  // The agent of a waiting run is not at work, so an old heartbeat is not unhealthy.
  it("shows the icon for a waiting run with its last heartbeat and no health, and no wait time", () => {
    const waiting = card(
      run({ status: "waiting", lastHeartbeatAt: secondsAgo(3 * 60), updatedAt: secondsAgo(5 * 60), claimedAt: secondsAgo(9 * 60) }),
    );
    const icon = screen.getByRole("img", { name: "Waiting for an answer, last heartbeat 3 minutes ago" });
    expect(icon.getAttribute("title")).toMatch(/^Waiting for an answer, last heartbeat 3 minutes ago \(.+\)$/);
    expect(icon).toHaveClass("heartbeat-waiting");
    expect(within(waiting).getByText("waiting")).toBeInTheDocument();
    expect(within(waiting).getByText("Waiting for an answer", { selector: ".run-time" })).toBeInTheDocument();
    expect(waiting).not.toHaveTextContent(/Waiting for an answer for/);
  });

  it("shows no icon for a running run whose agent has not started", () => {
    card(run({ status: "running", lastHeartbeatAt: null }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  // On the watches page, no parent of the icon renders again on a tick of the clock: the icon reads the clock itself.
  // A Time next to the icon also reads the clock of the page: one timer serves the two.
  it("turns the icon unhealthy on the clock of the page when no heartbeat comes", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
    render(
      <>
        <RunHeartbeat run={run({ status: "running", lastHeartbeatAt: secondsAgo(0) })} />
        <Time at={secondsAgo(0)} />
      </>,
    );
    expect(vi.getTimerCount()).toBe(1);
    expect(screen.getByRole("img")).toHaveAttribute("aria-label", "Healthy, last heartbeat just now");
    await act(async () => vi.advanceTimersByTime(2 * 60_000 + CLOCK_MS));
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/^Unhealthy, last heartbeat/);
  });

  it.each(["queued", "done", "failed"] as const)("shows no icon for a %s run", (status) => {
    const c = card(run({ status, lastHeartbeatAt: secondsAgo(3 * 60) }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(c).not.toHaveTextContent(/heartbeat/i);
  });
});

describe("agent status card", () => {
  afterEach(cleanup);
  const card = () => screen.getByRole("complementary", { name: "Agent status" });

  it("shows the session, the status and the heartbeat age of a running run", () => {
    render(<AgentWorking run={run({ status: "running", lastHeartbeatAt: minutesAgo(1), sdkSessionId: "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d" })} />);
    // The heartbeat icon gives the state, so the row has no status text.
    expect(card()).toHaveTextContent(/^Agent 1a2b3c4drunning.*1 minute ago$/);
    expect(card()).not.toHaveTextContent(/at work/);
    expect(screen.getByRole("img", { name: /^Healthy, last heartbeat/ })).toBeInTheDocument();
    expect(screen.getByText("1a2b3c4d").parentElement).toHaveAttribute("title", "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d");
  });

  it("says that a running run has no heartbeat yet", () => {
    render(<AgentWorking run={run({ status: "running", lastHeartbeatAt: null, sdkSessionId: null })} />);
    expect(card()).toHaveTextContent(/^AgentrunningStarting\. No heartbeat yet\.$/);
  });

  it("does not say that the agent works when the heartbeat is late", () => {
    render(<AgentWorking run={run({ status: "running", lastHeartbeatAt: minutesAgo(5), sdkSessionId: null })} />);
    expect(card()).toHaveTextContent(/5 minutes agoNo heartbeat for more than 2 minutes\.$/);
    expect(screen.getByRole("img", { name: /^Unhealthy, last heartbeat/ })).toBeInTheDocument();
  });

  it("says that no runner has claimed a queued run", () => {
    render(<AgentWorking run={run({ status: "queued" })} />);
    expect(card()).toHaveTextContent("Queued. No runner has claimed the run yet.");
  });

  it("says which check run a queued check run waits for, with a link to its watch", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <AgentWorking
            run={run({ kind: "check", issue: null, waitsForCheck: { runId: "r0", watchId: "w0", release: { id: "rel1", sha: "1a2b3c4".padEnd(40, "0") } } })}
          />
        </InTeam>
      </MemoryRouter>,
    );
    expect(card()).toHaveTextContent(/Queued\. Waiting for the check run of release 1a2b3c4\.$/);
    expect(within(card()).getByRole("link", { name: "Open the watch of the check run" })).toHaveAttribute("href", "/watches/w0");
  });

  it("says which blockers hold a queued dev run, with a link to each issue", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <AgentWorking run={run({ kind: "dev", issue: "WT-12", heldBy: ["WT-7", "WT-8"] })} />
        </InTeam>
      </MemoryRouter>,
    );
    expect(card()).toHaveTextContent(/Queued\. Waiting for WT-7, WT-8$/);
    expect(card()).not.toHaveTextContent("No runner has claimed");
    expect(within(card()).getByRole("link", { name: "WT-7" })).toHaveAttribute("href", "/issues/WT-7");
  });

  it("says which open work changes the paths of a queued dev run, with a link to each issue", () => {
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    render(
      <MemoryRouter>
        <InTeam>
          <AgentWorking run={run({ kind: "dev", issue: "WT-12", heldByPaths })} />
        </InTeam>
      </MemoryRouter>,
    );
    expect(card()).toHaveTextContent(/Queued\. Waiting for WT-993 to merge: same paths docs\/team-tokens\.md$/);
    expect(within(card()).getByRole("link", { name: "WT-993" })).toHaveAttribute("href", "/issues/WT-993");
  });

  // max_open_prs: the Messages tab of a watch says why its queued dev run waits, as the run card does.
  describe("at the limit of the open PRs", () => {
    const report = { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: { count: 2, limit: 2 }, targetRepo: null, linear: null, reportedAt: minutesAgo(0) };
    const held = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const statusWith = async (r: Run, runners: RunnerState[]) => {
      const client = fakeClient({ runners: async () => runners });
      render(
        <ClientProvider client={client}>
          <RunnersProvider>
            <InTeam>
              <AgentWorking run={r} />
            </InTeam>
          </RunnersProvider>
        </ClientProvider>,
      );
      await waitFor(() => expect(client.runners.list).toHaveBeenCalled());
    };

    it("says why a queued dev run waits", async () => {
      await statusWith(run({ kind: "dev", issue: "WT-12" }), [runnerState("WT", { report, lease: held() })]);
      await waitFor(() =>
        expect(card()).toHaveTextContent(
          "Queued. Waiting for an open PR to merge or close: 2 open PRs, the limit is 2. A dev run that runs or is interrupted and has no PR yet counts as an open PR.",
        ),
      );
      expect(card()).not.toHaveTextContent("No runner has claimed");
    });

    it("says that no runner has claimed the run when no runner holds the lease, or for a forced run", async () => {
      const cases: [Run, RunnerState[]][] = [
        [run({ kind: "dev", issue: "WT-12" }), [runnerState("WT", { report, lease: { ...held(), expiresAt: minutesAgo(1) } })]],
        [run({ kind: "dev", issue: "WT-12", forcedAt: minutesAgo(1) }), [runnerState("WT", { report, lease: held() })]],
      ];
      for (const [r, runners] of cases) {
        await statusWith(r, runners);
        expect(card()).toHaveTextContent("Queued. No runner has claimed the run yet.");
        expect(card()).not.toHaveTextContent("Waiting for an open PR");
        cleanup();
      }
    });
  });

  it("says that the runner resumes an interrupted run", () => {
    render(<AgentWorking run={run({ status: "interrupted" })} />);
    expect(card()).toHaveTextContent("Interrupted. The runner resumes the run.");
  });

  it.each(["done", "failed", "waiting"] as const)("shows nothing for a %s run", (status) => {
    const { container } = render(<AgentWorking run={run({ status, lastHeartbeatAt: minutesAgo(1) })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("has a name that does not say that the agent works, also when the run is queued, interrupted or late", () => {
    for (const r of [run({ status: "queued" }), run({ status: "interrupted" }), run({ status: "running", lastHeartbeatAt: minutesAgo(5) })]) {
      const { unmount } = render(<AgentWorking run={r} />);
      expect(card()).toBeInTheDocument();
      expect(screen.queryByRole("complementary", { name: /at work/i })).toBeNull();
      unmount();
    }
  });

  it("shows a waiting run with its Heart icon when the page asks for it", () => {
    render(<AgentWorking run={run({ status: "waiting", lastHeartbeatAt: minutesAgo(3), sdkSessionId: null })} withWaiting />);
    expect(card()).toHaveTextContent(/^Agentwaiting.*3 minutes ago$/);
    expect(screen.getByRole("img", { name: /^Waiting for an answer, last heartbeat/ })).toBeInTheDocument();
  });

  // Stop stays mounted when its run stops, so it can move the focus after the stop.
  it("keeps its controls in a hidden row for a run that it does not show", () => {
    const { container } = render(
      <AgentWorking run={run({ status: "done" })}>
        <span>control</span>
      </AgentWorking>,
    );
    expect(screen.queryByRole("complementary", { name: "Agent status" })).not.toBeInTheDocument();
    expect(container.querySelector("aside")).toHaveAttribute("hidden");
    expect(container.querySelector("aside")).toHaveTextContent(/^control$/);
  });

  it("shows nothing for a watch with no run", () => {
    const { container } = render(<AgentWorking run={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("resume command", () => {
  const session = { sdkSessionId: "sdk-1", cwd: "/repo/.worktrees/wt-12" };
  const command = "cd '/repo/.worktrees/wt-12' && claude --resume 'sdk-1'";
  const withClipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  beforeEach(() => withClipboard(async () => {}));
  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    vi.useRealTimers();
  });

  const warning = "Watch Tower can resume this session too: do not send a message or an answer here while the terminal works on it.";

  it.each(["done", "failed", "waiting"] as const)("shows the command, a copy button and the warning on a %s run", (status) => {
    const c = card(run({ status, ...session }));
    expect(within(c).getByText(command)).toBeInTheDocument();
    expect(within(c).getByRole("button", { name: "Copy the command that resumes the run" })).toBeInTheDocument();
    expect(c).toHaveTextContent(warning);
  });

  it.each(["queued", "running", "interrupted"] as const)("shows no command on a %s run: the runner has the session", (status) => {
    const c = card(run({ status, ...session }));
    expect(c).not.toHaveTextContent("claude --resume");
    expect(within(c).queryByRole("button", { name: "Copy the command that resumes the run" })).not.toBeInTheDocument();
  });

  it.each([
    ["no session", { sdkSessionId: null, cwd: "/repo" }],
    ["no cwd", { sdkSessionId: "sdk-1", cwd: null }],
  ])("shows no command on a run with %s", (_, fields) => {
    const c = card(run({ status: "done", ...fields }));
    expect(c).not.toHaveTextContent("claude --resume");
    expect(within(c).queryByRole("button", { name: "Copy the command that resumes the run" })).not.toBeInTheDocument();
  });

  it("quotes a cwd with a space or a single quote", () => {
    expect(resumeCommand({ sdkSessionId: "s", cwd: "/a b/it's" })).toBe("cd '/a b/it'\\''s' && claude --resume 's'");
  });

  // A fake claude on the PATH prints its directory and its arguments.
  it("runs in the cwd in bash, also with a space and a single quote in it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resume-")));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "claude"), '#!/bin/sh\necho "$(pwd) $*"\n');
      chmodSync(join(bin, "claude"), 0o755);
      const cwd = join(root, "it's a dir");
      mkdirSync(cwd);
      const out = execFileSync("bash", ["-c", resumeCommand({ sdkSessionId: "sdk-1", cwd })!], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      expect(out.trim()).toBe(`${cwd} --resume sdk-1`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The API accepts any string as the session ID. The fake claude prints each argument on its own line, and a
  // second command prints pwned.
  it("gives a session ID with shell syntax to claude as one argument, and runs no other command", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resume-")));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "claude"), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
      chmodSync(join(bin, "claude"), 0o755);
      const out = execFileSync("bash", ["-c", resumeCommand({ sdkSessionId: "x; echo pwned", cwd: root })!], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      expect(out).toBe("--resume\nx; echo pwned\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copies the command, and the button says Copied for a short time", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    withClipboard(writeText);
    const c = card(run({ status: "done", ...session }));
    const button = within(c).getByRole("button", { name: "Copy the command that resumes the run" });
    expect(button).toHaveTextContent("Copy");
    await act(async () => fireEvent.click(button));
    expect(writeText).toHaveBeenCalledWith(command);
    expect(button).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1500));
    expect(button).toHaveTextContent(/^Copy$/);
  });

  it("says Could not copy when the clipboard write fails, and Copy again after a short time", async () => {
    vi.useFakeTimers();
    withClipboard(
      vi.fn(async () => {
        throw new Error("denied");
      }),
    );
    const c = card(run({ status: "done", ...session }));
    const button = within(c).getByRole("button", { name: "Copy the command that resumes the run" });
    await act(async () => fireEvent.click(button));
    expect(button).toHaveTextContent("Could not copy");
    act(() => vi.advanceTimersByTime(1500));
    expect(button).toHaveTextContent(/^Copy$/);
  });

  it("shows the command in a read-only field with no button when the page has no Clipboard API", () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const c = card(run({ status: "done", ...session }));
    const field = within(c).getByRole("textbox", { name: "Command that resumes the run" });
    expect(field).toHaveValue(command);
    expect(field).toHaveAttribute("readonly");
    expect(within(c).queryByRole("button", { name: "Copy the command that resumes the run" })).not.toBeInTheDocument();
  });
});

describe("run card stack", () => {
  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
  const service = (name: string, state = "running") => ({ name, state, health: null });
  const stack = (over: Partial<NonNullable<Run["stack"]>> = {}): NonNullable<Run["stack"]> => ({
    project: "wt-12",
    services: [service("api"), service("db")],
    worktreeRunnerPid: null,
    error: null,
    reportedAt: secondsAgo(20),
    ...over,
  });
  // The <time> splits the text of the line, so a plain text match does not find it.
  const line = (c: HTMLElement) =>
    within(c).queryByText((_, el) => el?.tagName === "P" && /^(Stack|Could not read the stack)/.test(el.textContent ?? ""));

  afterEach(() => vi.useRealTimers());

  it("shows nothing about a stack before the first report", () => {
    const c = card(run({ stack: null }));
    expect(c).not.toHaveTextContent(/stack/i);
    expect(line(c)).toBeNull();
  });

  it("shows Stack up and the age of the report when each service is running", () => {
    const c = card(run({ stack: stack() }));
    expect(line(c)).toHaveTextContent(/^Stack up, reported 20 seconds ago$/);
  });

  it("shows Stack partly up and the name and the state of each service that is not running", () => {
    const c = card(run({ stack: stack({ services: [service("api"), service("db", "exited"), service("web", "restarting")] }) }));
    expect(line(c)).toHaveTextContent(/^Stack partly up: db exited, web restarting, reported/);
    expect(line(c)).not.toHaveTextContent("api");
  });

  it("shows Stack down when the stack has no service, or no service is running", () => {
    expect(line(card(run({ stack: stack({ services: [] }) })))).toHaveTextContent(/^Stack down, reported/);
    cleanup();
    expect(line(card(run({ stack: stack({ services: [service("api", "exited")] }) })))).toHaveTextContent(/^Stack down, reported/);
  });

  it("shows Could not read the stack and the error, not Stack down, when services is null", () => {
    const c = card(run({ stack: stack({ services: null, error: "docker: permission denied" }) }));
    expect(line(c)).toHaveTextContent(/^Could not read the stack: docker: permission denied, reported/);
    expect(c).not.toHaveTextContent("Stack down");
  });

  it("shows Stack unknown with the time of the last report when the report is old, not its state", () => {
    const at = secondsAgo(91);
    const c = card(run({ stack: stack({ reportedAt: at, worktreeRunnerPid: 42 }) }));
    expect(line(c)).toHaveTextContent("Stack unknown, last report 2 minutes ago");
    expect(c).not.toHaveTextContent("Stack up");
    expect(c).not.toHaveTextContent("A runner runs in this worktree");
  });

  it("shows Stack unknown when the report gets old while the card shows", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const c = card(run({ stack: stack({ reportedAt: secondsAgo(85) }) }));
    expect(line(c)).toHaveTextContent(/^Stack up/);
    act(() => vi.advanceTimersByTime(10_000));
    expect(line(c)).toHaveTextContent(/^Stack unknown, last report /);
  });

  it("shows that a runner runs in the worktree when the report has its pid", () => {
    expect(card(run({ stack: stack({ worktreeRunnerPid: 4242 }) }))).toHaveTextContent("A runner runs in this worktree");
    cleanup();
    expect(card(run({ stack: stack() }))).not.toHaveTextContent("A runner runs in this worktree");
  });

  it("is not a live region: a screen reader does not announce a change of the stack", () => {
    const c = card(run({ stack: stack() }));
    expect(line(c)!.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
  });
});

describe("run card usage", () => {
  const line = (c: HTMLElement) => within(c).queryByText(/^Tokens:/)?.closest("p") ?? null;

  it("shows the input, output and cache tokens in short form, then the estimated cost", () => {
    const c = card(run({ status: "done", usage: usage() }));
    expect(line(c)).toHaveTextContent("Tokens: 1.2M input, 45.6K output, 3.4M cache≈ $4.10 at API prices");
  });

  it("shows no line for a run with no usage", () => {
    const c = card(run({ status: "done", usage: null }));
    expect(line(c)).toBeNull();
    expect(c).not.toHaveTextContent("API prices");
  });
});

describe("run card start now", () => {
  afterEach(cleanup);

  // The card as the watch page shows it: Start now puts the forced run in place of the run.
  function StatefulCard({ initial }: { initial: Run }) {
    const [r, setR] = useState(initial);
    return <RunCard run={r} onStopped={setR} />;
  }

  function startCard(r: Run, startNow?: WebClient["runs"]["startNow"]) {
    const client = fakeClient({ startNow });
    render(
      <ClientProvider client={client}>
        <IssueTitlesProvider>
          <MemoryRouter>
            <InTeam>
              <StatefulCard initial={r} />
            </InTeam>
          </MemoryRouter>
        </IssueTitlesProvider>
      </ClientProvider>,
    );
    return { client, article: screen.getByRole("article") };
  }

  it("calls the route on Start now, and shows the run as forced", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "chat", status: "queued" });
    const { client, article } = startCard(r, async () => ({ ...r, forcedAt: r.updatedAt }));
    const button = within(article).getByRole("button", { name: "Start now" });
    expect(button).toHaveAccessibleDescription("Goes past max_runs: the run takes the one extra slot of the team.");
    await user.click(button);
    await waitFor(() => expect(within(article).queryByRole("button", { name: "Start now" })).not.toBeInTheDocument());
    expect(client.runs.startNow).toHaveBeenCalledOnce();
    expect(client.runs.startNow).toHaveBeenCalledWith("r1");
    expect(within(article).getByText(/^Forced .*: the run takes a free slot or the one extra slot of the team\. It waits while that slot is busy\.$/)).toBeInTheDocument();
  });

  // A blocker, a busy forced slot or a pause of the runner holds a forced run. The note says what the press did.
  it("says that a forced run held by a blocker is forced, not started", () => {
    const r = run({ kind: "dev", status: "queued", heldBy: ["WT-7"], forcedAt: "2026-10-20T10:06:00.000Z" });
    const { article } = startCard(r);
    expect(within(article).queryByText(/Started now/)).not.toBeInTheDocument();
    expect(
      within(article).getByText(/^Forced .*: the run takes a free slot or the one extra slot of the team\. It waits while that slot is busy\.$/),
    ).toBeInTheDocument();
    expect(within(article).queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });

  it.each(["running", "waiting", "done", "failed", "interrupted"] as const)("shows no Start now on a %s run", (status) => {
    const { article } = startCard(run({ kind: "dev", status }));
    expect(within(article).queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });

  it("shows no Start now on an ops run", () => {
    const { article } = startCard(run({ kind: "ops", status: "queued" }));
    expect(within(article).queryByRole("button", { name: "Start now" })).not.toBeInTheDocument();
  });

  it("shows the error of a 409 and keeps the button", async ({ signal }) => {
    const user = setupUser(signal);
    const { article } = startCard(run({ kind: "dev", status: "queued" }), () =>
      Promise.reject(new ApiRequestError(409, { error: "only a queued run can start now; the run is running" })),
    );
    await user.click(within(article).getByRole("button", { name: "Start now" }));
    expect(await within(article).findByRole("alert")).toHaveTextContent(
      "Could not start the run now: only a queued run can start now; the run is running",
    );
    expect(within(article).getByRole("button", { name: "Start now" })).toBeEnabled();
  });

  // A browser moves the focus from the disabled button to the body, and jsdom keeps it on the button. The test moves
  // the focus to the issue link and then off it, so the body has the focus as in a browser.
  const focusToBody = (article: HTMLElement) => {
    const link = within(article).getByRole("link", { name: /^WT-12/ });
    link.focus();
    link.blur();
    expect(document.body).toHaveFocus();
  };

  it("moves the focus to the Forced note after a start by keyboard", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "dev", status: "queued" });
    let resolve: (started: Run) => void = () => {};
    const { article } = startCard(r, () => new Promise<Run>((yes) => (resolve = yes)));
    within(article).getByRole("button", { name: "Start now" }).focus();
    await user.keyboard("{Enter}");
    expect(within(article).getByRole("button", { name: "Starting…" })).toBeDisabled();
    focusToBody(article);
    resolve({ ...r, forcedAt: r.updatedAt });
    await waitFor(() => expect(within(article).getByText(/^Forced/)).toHaveFocus());
  });

  it("moves the focus back to Start now after a failed start", async ({ signal }) => {
    const user = setupUser(signal);
    let reject: (err: Error) => void = () => {};
    const { article } = startCard(run({ kind: "dev", status: "queued" }), () => new Promise<Run>((_, no) => (reject = no)));
    within(article).getByRole("button", { name: "Start now" }).focus();
    await user.keyboard("{Enter}");
    focusToBody(article);
    reject(new ApiRequestError(409, { error: "the run is running" }));
    expect(await within(article).findByRole("alert")).toHaveTextContent("Could not start the run now: the run is running");
    expect(within(article).getByRole("button", { name: "Start now" })).toHaveFocus();
  });

  it("keeps the focus on the element that the user moved it to while the start was sent", async ({ signal }) => {
    const user = setupUser(signal);
    const r = run({ id: "r1", kind: "dev", status: "queued" });
    let resolve: (started: Run) => void = () => {};
    const { article } = startCard(r, () => new Promise<Run>((yes) => (resolve = yes)));
    await user.click(within(article).getByRole("button", { name: "Start now" }));
    const link = within(article).getByRole("link", { name: /^WT-12/ });
    link.focus();
    resolve({ ...r, forcedAt: r.updatedAt });
    await waitFor(() => expect(within(article).getByText(/^Forced/)).toBeInTheDocument());
    expect(link).toHaveFocus();
  });
});
