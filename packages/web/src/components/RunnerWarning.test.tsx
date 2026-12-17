import { render, screen } from "@testing-library/react";
import type { CheckoutReport, DiskReport, RunnerReport } from "@watchtower/contract";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { ClientProvider } from "../client.tsx";
import { RunnersProvider } from "../runners.tsx";
import { runnerState } from "../test/fixtures.ts";
import { fakeClient } from "../test/render.tsx";
import { RunnerWarning } from "./RunnerWarning.tsx";

// The line alone, with no page around it. The tests of the Ops page show where the page puts the line.
describe("the runner warning line", () => {
  const CONTRACT = "7";
  const GIB = 1024 ** 3;
  // Each fixture with a time is a function: the time is relative to the time of the test, not to the time when vitest
  // collects the file.
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const runnerReport = (over: Partial<RunnerReport> = {}): RunnerReport => ({
    claimStop: null,
    usageLimit: null,
    repo: "acme/watchtower",
    contract: CONTRACT,
    slots: null,
    host: null,
    code: null,
    openPrs: null,
    targetRepo: null,
    linear: null,
    reportedAt: ago(30_000),
    ...over,
  });
  const lease = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-60_000) });
  const checkoutReport = (over: Partial<CheckoutReport> = {}): CheckoutReport => ({
    status: "current",
    base: "main",
    commit: "abc1234def5678",
    behind: 0,
    reason: null,
    reportedAt: ago(60_000),
    ...over,
  });
  const diskReport = (over: Partial<DiskReport> = {}): DiskReport => ({
    minFree: 5 * GIB,
    disks: [{ path: "/var/lib/docker", free: 40 * GIB, size: 100 * GIB, error: null }],
    held: false,
    reportedAt: ago(60_000),
    ...over,
  });
  // A runner of WT with no state that needs action, and then the part of a row.
  const line = (over: Parameters<typeof fakeClient>[0]) =>
    render(
      <ClientProvider
        client={fakeClient({
          health: async () => ({ ok: true, contract: CONTRACT }),
          runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport() })],
          checkout: async () => ({ report: checkoutReport() }),
          disk: async () => ({ report: diskReport() }),
          ...over,
        })}
      >
        <RunnersProvider>
          <MemoryRouter>
            <RunnerWarning team="WT" to="/wt/ops?tab=runners" onSee={() => {}} />
          </MemoryRouter>
        </RunnersProvider>
      </ClientProvider>,
    );

  it.each([
    ["no runner holds the lease", { runners: async () => [runnerState("WT", { report: runnerReport() })] }, "offline"],
    ["the lease is over", { runners: async () => [runnerState("WT", { lease: { ...lease(), expiresAt: ago(60_000) }, report: runnerReport() })] }, "offline"],
    ["the team has no runner report", { runners: async () => [] }, "offline"],
    ["the runner has an older contract", { runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport({ contract: "6" }) })] }, "older contract"],
    ["the checkout is behind", { checkout: async () => ({ report: checkoutReport({ status: "skipped", behind: 2, reason: "dirty" }) }) }, "checkout behind"],
    ["the checkout skipped with no count", { checkout: async () => ({ report: checkoutReport({ status: "skipped", behind: null, reason: "the fetch failed" }) }) }, "checkout not updated"],
    ["no checkout report came", { checkout: async () => ({ report: null }) }, "no checkout report"],
    ["the checkout report is old", { checkout: async () => ({ report: checkoutReport({ reportedAt: ago(6 * 60_000) }) }) }, "no checkout report"],
    ["a disk is below the limit", { disk: async () => ({ report: diskReport({ held: true, disks: [{ path: "/", free: GIB, size: 100 * GIB, error: null }] }) }) }, "disk below the limit"],
    ["the runner could not read a disk", { disk: async () => ({ report: diskReport({ disks: [{ path: "/", free: null, size: null, error: "EACCES" }] }) }) }, "a disk not read"],
    ["no disk report came", { disk: async () => ({ report: null }) }, "no disk report"],
    ["the disk report is old", { disk: async () => ({ report: diskReport({ reportedAt: ago(6 * 60_000) }) }) }, "no disk report"],
    [
      "LINEAR_TOKEN sees no Linear team",
      { runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport({ linear: { key: "WT", problem: "team", checkedAt: ago(60_000) } }) })] },
      "Linear team not visible",
    ],
    [
      "Linear refuses LINEAR_TOKEN",
      { runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport({ linear: { key: "WT", problem: "token", checkedAt: ago(60_000) } }) })] },
      "Linear token refused",
    ],
    [
      "the claim stopped",
      { runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport({ claimStop: { reason: "a bad run", since: ago(60_000), retryAt: ago(-60_000) } }) })] },
      "claim stopped",
    ],
    [
      "the usage is paused",
      { runners: async () => [runnerState("WT", { lease: lease(), report: runnerReport({ usageLimit: { since: ago(60_000), resetsAt: ago(-60 * 60_000), limit: "five_hour" } }) })] },
      "paused at a usage limit",
    ],
  ] as const)("warns when %s", async (_, over, state) => {
    line(over);
    expect(await screen.findByText(`Runner of WT: ${state}.`)).toHaveAttribute("role", "status");
  });
});
