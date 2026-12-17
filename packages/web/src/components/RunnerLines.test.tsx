import { act, screen, waitFor, within } from "@testing-library/react";
import type { CheckoutReport, LinearCheck, RunnerReport, RunnerState, TargetRepo } from "@watchtower/contract";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearLive } from "../liveCache.ts";
import { fakeClient, renderApp as renderAt, reload } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { watchAdditions } from "../test/a11y.ts";
import { formatDate, formatRelative } from "../time.ts";

afterEach(() => {
  vi.useRealTimers();
});

// The statuses of the lines of the checkout and the claim have no name. The new counts have one.
const unnamed = { name: "" };
// The head of a runner row comes first and has statuses of its own: the lease and the version.
const outsideHead = (statuses: HTMLElement[]) => statuses.filter((s) => !s.closest(".runner-head"));

// The statuses of the runner rows. The Ops page has statuses of its own, before the tabs.
const rowStatuses = () => within(screen.getByRole("list", { name: "Runners" })).getAllByRole("status", unnamed);

const down = async (): Promise<never> => {
  throw new Error("down");
};


// The runner rows show in the Runners tab of the Ops page.
const renderApp = (client: ReturnType<typeof fakeClient>) => renderAt(client, "/ops?tab=runners");

describe("the primary checkout", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const report = (over: Partial<CheckoutReport> = {}): CheckoutReport => ({
    status: "current",
    base: "main",
    commit: "abc1234def5678",
    behind: 0,
    reason: null,
    reportedAt: ago(2 * 60_000),
    ...over,
  });
  // The status holds the state of the checkout with no time. The line around it adds the time. The status of the copy
  // button comes after it.
  // The Ops page has statuses of its own, after the runner rows.
  const status = async () =>
    outsideHead(await within(await screen.findByRole("list", { name: "Runners" })).findAllByRole("status", unnamed))[0]!;
  const line = async () => (await status()).closest("p")!;
  // The text of each code element in the status: the commit and the branch.
  const code = async () => [...(await status()).querySelectorAll("code")].map((c) => c.textContent);

  it("shows the short commit and the time of the check when the checkout is current", async () => {
    const r = report();
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    const p = await line();
    expect(p).toHaveTextContent("Checkout at abc1234, current with origin/main. Checked 2 minutes ago.");
    expect(within(p).getAllByRole("status", unnamed)[0]).toHaveTextContent(/^Checkout at abc1234, current with origin\/main\.$/);
    expect(await code()).toEqual(["abc1234", "origin/main"]);
    expect(within(p).getByText("2 minutes ago")).toHaveAttribute("dateTime", r.reportedAt);
    expect(within(p).getByText("2 minutes ago")).toHaveAttribute("title", formatDate(r.reportedAt));
  });

  it("copies the full commit of the checkout, with the copy button outside the status", async () => {
    const writeText = mockClipboard();
    renderApp(fakeClient({ checkout: async () => ({ report: report() }) }));
    const p = await line();
    const button = within(p).getByRole("button", { name: "Copy SHA" });
    expect(await status()).not.toContainElement(button);
    expect(p).toHaveClass("copy-row");
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith("abc1234def5678");
  });

  it.each([
    ["the checkout is behind", { status: "skipped", behind: 2, reason: "dirty" }, "Checkout behind origin/main by 2 commits"],
    ["the report is old", { reportedAt: ago(6 * 60_000) }, "No report from the runner."],
  ] as const)("shows no copy button when %s", async (_, over, text) => {
    renderApp(fakeClient({ checkout: async () => ({ report: report(over) }) }));
    const p = await line();
    expect(p).toHaveTextContent(text);
    expect(within(p).queryByRole("button", { name: "Copy SHA" })).not.toBeInTheDocument();
  });

  // A skip with no count shows the commit, so the line has a copy button.
  it("copies the commit of a skip with no count", async () => {
    const writeText = mockClipboard();
    renderApp(fakeClient({ checkout: async () => ({ report: report({ status: "skipped", behind: null, reason: "the fetch failed" }) }) }));
    const p = await line();
    expect(p).toHaveTextContent("Checkout at abc1234, count behind origin/main unknown");
    await act(async () => within(p).getByRole("button", { name: "Copy SHA" }).click());
    expect(writeText).toHaveBeenCalledWith("abc1234def5678");
  });

  it("shows an update as current, at the commit it moved to", async () => {
    renderApp(fakeClient({ checkout: async () => ({ report: report({ status: "updated", commit: "9999999eeee" }) }) }));
    expect(await line()).toHaveTextContent("Checkout at 9999999, current with origin/main.");
  });

  it("warns with the count and the reason when the runner skipped the update", async () => {
    const r = report({ status: "skipped", behind: 3, reason: "the checkout has uncommitted changes" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    const p = await line();
    expect(p).toHaveTextContent(
      "Checkout behind origin/main by 3 commits: not updated: the checkout has uncommitted changes. Checked 2 minutes ago.",
    );
    expect(within(p).getAllByRole("status", unnamed)[0]).toHaveTextContent(
      /^Checkout behind origin\/main by 3 commits: not updated: the checkout has uncommitted changes\.$/,
    );
    expect(await code()).toEqual(["origin/main"]);
  });

  it("says one commit, and uses the base of the report", async () => {
    const r = report({ status: "skipped", base: "trunk", behind: 1, reason: "a compose stack of the checkout is up" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    expect(await line()).toHaveTextContent("Checkout behind origin/trunk by 1 commit: not updated:");
  });

  it("warns with the commit and says that the count is unknown when the skip has no count", async () => {
    const r = report({ status: "skipped", behind: null, reason: "git fetch failed: fatal: unable to access" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    expect(await status()).toHaveTextContent(
      /^Checkout at abc1234, count behind origin\/main unknown: not updated: git fetch failed: fatal: unable to access\.$/,
    );
    expect(await code()).toEqual(["abc1234", "origin/main"]);
  });

  it("warns with the commit and no count when the checkout is not behind", async () => {
    const r = report({ status: "skipped", behind: 0, reason: "main has commits that origin/main does not have" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    expect(await status()).toHaveTextContent(/^Checkout at abc1234: not updated: main has commits that origin\/main does not have\.$/);
  });

  it("says that no report came before the first one", async () => {
    renderApp(fakeClient());
    expect(await status()).toHaveTextContent(/^No report from the runner\.$/);
  });

  it("shows an unknown commit when git could not read HEAD", async () => {
    const r = report({ status: "skipped", commit: null, behind: null, reason: "fatal: not a git repository" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    expect(await status()).toHaveTextContent(
      /^Checkout at an unknown commit, count behind origin\/main unknown: not updated: fatal: not a git repository\.$/,
    );
    expect(await code()).toEqual(["origin/main"]);
  });

  it("says that no report came when the last one is exactly 5 minutes old, with its time", async () => {
    // Only the date is fake, so the age stays at 5 minutes while the page loads.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
    const r = report({ reportedAt: "2026-10-26T11:55:00.000Z" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    const p = await line();
    expect(p).toHaveTextContent("No report from the runner. Last report: 5 minutes ago.");
    expect(p).not.toHaveTextContent("abc1234");
  });

  it("shows the commit when the last report is 4 minutes and 59 seconds old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
    const r = report({ reportedAt: "2026-10-26T11:55:01.000Z" });
    renderApp(fakeClient({ checkout: async () => ({ report: r }) }));
    expect(await status()).toHaveTextContent(/^Checkout at abc1234, current with origin\/main\.$/);
  });

  it("uses the time now for the age when the timers of the clock stop, as in a hidden tab", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = report({ reportedAt: ago(4 * 60_000) });
    let resolve!: (state: { report: CheckoutReport }) => void;
    let load = async () => ({ report: r });
    renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = () => new Promise((done) => (resolve = done));
    await reload();
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent("Checkout at abc1234");
    // No timer runs, so the clock stays old. The load that ends renders the line again.
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await act(async () => resolve({ report: r }));
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent(/^No report from the runner\.$/);
  });

  it("turns a report into no report when it grows old, also when no load ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = report({ reportedAt: ago(4 * 60_000) });
    let load = async () => ({ report: r });
    renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = () => new Promise(() => {});
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent(/^No report from the runner\.$/);
    expect(outsideHead(rowStatuses())[0]!.closest("p")).toHaveTextContent("Last report: 5 minutes ago.");
  });

  it("says that it could not refresh, and does not blame the runner, when the api fails until the report is old", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ report: CheckoutReport }> = async () => ({ report: report() });
    renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = down;
    await reload(5 * 60_000);
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent(/^Could not refresh the state of the checkout\.$/);
    expect(outsideHead(rowStatuses())[0]!.closest("p")).toHaveTextContent("Last report: 7 minutes ago.");
    expect(screen.queryByText(/No report from the runner/)).not.toBeInTheDocument();
  });

  it("keeps the last report when a refresh fails, and alerts when the first load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ report: CheckoutReport }> = async () => ({ report: report() });
    const { unmount } = renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = down;
    await reload();
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent("Checkout at abc1234, current with origin/main.");
    unmount();
    // As a reload of the browser tab: no saved data of the first mount.
    clearLive();

    renderApp(fakeClient({ checkout: down }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the state of the checkout.");
  });
});

describe("the claim of the runner", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const reason = "The claimed run without an ID does not parse: id: Invalid input: expected string, received number";
  const stopped = (retryIn: number): RunnerReport => ({
    claimStop: { reason, since: at(-5 * 60_000), retryAt: at(retryIn) },
    usageLimit: null,
    repo: null,
    contract: null,
    slots: null,
    host: null,
    code: null,
    openPrs: null,
    targetRepo: null, linear: null,
    reportedAt: at(-5 * 60_000),
  });

  it("warns with the cause, the time of the stop and the time of the next try", async () => {
    const report = stopped(3 * 60_000);
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, drain: null, heartbeatAt: null, report }] }));
    const status = await screen.findByText(/stopped claiming runs/);
    expect(status).toHaveTextContent(`The runner stopped claiming runs: ${reason}. Queued runs wait.`);
    const p = status.closest("p")!;
    expect(p).toHaveTextContent("Stopped 5 minutes ago. Next try in 3 minutes.");
    expect(within(p).getByText("in 3 minutes")).toHaveAttribute("dateTime", report.claimStop!.retryAt);
    expect(within(p).getByText("5 minutes ago")).toHaveAttribute("title", formatDate(report.claimStop!.since));
  });

  it("says that the next try was due when its time has passed", async () => {
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, drain: null, heartbeatAt: null, report: stopped(-2 * 60_000) }] }));
    expect((await screen.findByText(/stopped claiming runs/)).closest("p")).toHaveTextContent(
      "Next try was due 2 minutes ago.",
    );
  });

  it("shows nothing while the runner claims runs, or before the first report", async () => {
    for (const runner of [
      async () => ({ team: "WT", lease: null, drain: null, heartbeatAt: null, report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(0) } }),
      async () => ({ team: "WT", lease: null, drain: null, heartbeatAt: null, report: null }),
    ]) {
      const client = fakeClient({ runners: async () => [await runner()] });
      const { unmount } = renderApp(client);
      await vi.waitFor(() => expect(client.runners.list).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByText(/stopped claiming runs/)).toBeNull();
      expect(screen.queryByText(/usage limit/)).toBeNull();
      expect(screen.queryByText(/state of the claim/)).toBeNull();
      unmount();
    }
  });

  it("says that the runner is paused at a usage limit until the reset time", async () => {
    const usageLimit = { since: at(-60 * 60_000), resetsAt: at(4 * 60 * 60_000), limit: "five_hour" };
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, drain: null, heartbeatAt: null, report: { claimStop: null, usageLimit, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(0) } }] }));
    const status = await screen.findByText(/paused at a Claude usage limit/);
    expect(status).toHaveTextContent(/^The runner is paused at a Claude usage limit\. Queued runs and answers wait\.$/);
    // The time is outside the status, so the status does not change on each tick of the clock.
    const line = status.parentElement!;
    expect(line).toHaveTextContent(`Resets ${formatRelative(usageLimit.resetsAt)}.`);
    expect(within(line).getByText("in 4 hours")).toHaveAttribute("dateTime", usageLimit.resetsAt);
    expect(within(line).getByText("in 4 hours")).toHaveAttribute("title", formatDate(usageLimit.resetsAt));
    expect(screen.queryByText(/stopped claiming runs/)).toBeNull();
  });

  it("says that the limit was due to reset, and not that the runner is paused, when the reset time has passed", async () => {
    const usageLimit = { since: at(-60 * 60_000), resetsAt: at(-2 * 60_000), limit: "five_hour" };
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, drain: null, heartbeatAt: null, report: { claimStop: null, usageLimit, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(-60 * 60_000) } }] }));
    const status = await screen.findByText(/usage limit/);
    expect(status).toHaveTextContent(/^The Claude usage limit was due to reset\.$/);
    const line = status.parentElement!;
    expect(line).toHaveTextContent("Reset 2 minutes ago.");
    expect(within(line).getByText("2 minutes ago")).toHaveAttribute("dateTime", usageLimit.resetsAt);
    expect(screen.queryByText(/paused|wait/)).toBeNull();
  });

  it("shows the pause and the stop together, and the refresh failure once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const usageLimit = { since: at(-60 * 60_000), resetsAt: at(4 * 60 * 60_000), limit: null };
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null; drain: null; heartbeatAt: null }> = async () => ({ team: "WT", lease: null, drain: null, heartbeatAt: null, report: { ...stopped(3 * 60_000), usageLimit } });
    renderApp(fakeClient({ runners: async () => [await load()] }));
    expect(await screen.findByText(/paused at a Claude usage limit/)).toBeInTheDocument();
    expect(screen.getByText(/stopped claiming runs/)).toBeInTheDocument();
    load = down;
    await reload();
    expect(screen.getAllByText("Could not refresh.")).toHaveLength(1);
    expect(screen.getByText(/stopped claiming runs/).closest("p")).toHaveTextContent(/Could not refresh\.$/);
  });

  it("warns when the state of the claim does not load", async () => {
    const report: CheckoutReport = {
      status: "current",
      base: "main",
      commit: "abc1234def5678",
      behind: 0,
      reason: null,
      reportedAt: at(0),
    };
    renderApp(fakeClient({ checkout: async () => ({ report }), runners: down }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Could not load the state of the claim of the runner\.$/);
    expect(outsideHead(rowStatuses())[0]).toHaveTextContent("Checkout at abc1234, current with origin/main.");
  });

  it("keeps the stop and says that it could not refresh when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null; drain: null; heartbeatAt: null }> = async () => ({ team: "WT", lease: null, drain: null, heartbeatAt: null, report: stopped(3 * 60_000) });
    renderApp(fakeClient({ runners: async () => [await load()] }));
    const before = (await screen.findByText(/stopped claiming runs/)).closest("p")!;
    expect(before).not.toHaveTextContent("Could not refresh.");
    // A screen reader reads a change in a status that is already on the page.
    expect(within(before).getAllByRole("status")[1]).toBeEmptyDOMElement();
    load = down;
    await reload();
    const p = screen.getByText(/stopped claiming runs/).closest("p")!;
    expect(p).toHaveTextContent(`The runner stopped claiming runs: ${reason}. Queued runs wait.`);
    expect(p).toHaveTextContent(/Next try in 3 minutes\. Could not refresh\.$/);
    expect(within(p).getAllByRole("status")[1]).toHaveTextContent(/^Could not refresh\.$/);
  });

  it("says that it could not refresh when a refresh fails after a report with no stop", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null; drain: null; heartbeatAt: null }> = async () => ({ team: "WT", lease: null, drain: null, heartbeatAt: null, report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(0) } });
    const client = fakeClient({ runners: async () => [await load()] });
    renderApp(client);
    await vi.waitFor(() => expect(client.runners.list).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText(/state of the claim/)).toBeNull();
    load = down;
    await reload();
    expect(screen.getByText(/state of the claim/)).toHaveTextContent(
      /^Could not refresh the state of the claim of the runner\.$/,
    );
    expect(screen.queryByText(/stopped claiming runs/)).toBeNull();
  });
});

describe("the turns of the runner", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const heldLease = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: at(30_000) });
  type Lease = ReturnType<typeof heldLease> | null;
  const withSlots = (slots: RunnerReport["slots"], lease: Lease = heldLease()) =>
    fakeClient({
      runners: async () => [
        { team: "WT", lease, drain: null, heartbeatAt: null, report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(0) } },
      ],
    });
  const head = async () => (await within(await screen.findByRole("list", { name: "Runners" })).findByText("WT")).closest("p")!;

  it("shows the turns of max_runs and the forced count", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 6, forced: 1, chats: 0 }));
    expect(await within(await head()).findByText("6 of 5 turns (1 forced)")).toBeInTheDocument();
  });

  it("shows no forced count when no turn is forced", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 4, forced: 0, chats: 0 }));
    expect(await within(await head()).findByText("4 of 5 turns")).toBeInTheDocument();
  });

  it("shows the chat turns after the turns of max_runs (WT-929)", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 4, forced: 1, chats: 2 }));
    expect(await within(await head()).findByText("4 of 5 turns (1 forced), 2 chats")).toBeInTheDocument();
  });

  it("shows one chat turn as 1 chat (WT-929)", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 0, forced: 0, chats: 1 }));
    expect(await within(await head()).findByText("0 of 5 turns, 1 chat")).toBeInTheDocument();
  });

  it("shows no line of the turns for a report with no slots", async () => {
    renderApp(withSlots(null));
    const p = await head();
    await waitFor(() => expect(p).toHaveTextContent("Runner pid 40 holds the lease."));
    expect(p).not.toHaveTextContent(/turns/);
  });

  // DELETE /runner/lease keeps the last report, so its turns are old.
  it("shows no line of the turns after the lease is released", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 6, forced: 1, chats: 0 }, null));
    const p = await head();
    await waitFor(() => expect(p).toHaveTextContent("No runner holds the lease."));
    expect(p).not.toHaveTextContent(/turns/);
  });

  it("shows no line of the turns when the lease is over", async () => {
    renderApp(withSlots({ maxRuns: 5, active: 6, forced: 1, chats: 0 }, { ...heldLease(), expiresAt: at(-60_000) }));
    const p = await head();
    await waitFor(() => expect(p).toHaveTextContent("No runner holds the lease."));
    expect(p).not.toHaveTextContent(/turns/);
  });

  it("shows no line of the turns after a failed refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ team: string; report: RunnerReport; lease: Lease; drain: null; heartbeatAt: null }> = async () => ({
      team: "WT",
      lease: heldLease(),
      drain: null,
      heartbeatAt: null,
      report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: { maxRuns: 5, active: 6, forced: 1, chats: 0 }, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: at(0) },
    });
    const client = fakeClient({ runners: async () => [await load()] });
    renderApp(client);
    const p = await head();
    await waitFor(() => expect(p).toHaveTextContent("6 of 5 turns (1 forced)"));
    load = down;
    await reload();
    await waitFor(() => expect(p).toHaveTextContent("Could not refresh the lease."));
    expect(p).not.toHaveTextContent(/turns/);
  });
});

describe("the target repo of the runner (WT-1060)", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const lease = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: at(30_000) });
  const target = (over: Partial<TargetRepo> = {}): TargetRepo => ({ mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null, ...over });
  const state = (targetRepo: TargetRepo | null): RunnerState => ({
    team: "WT",
    lease: lease(),
    drain: null,
    heartbeatAt: null,
    report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo, linear: null, reportedAt: at(0) },
  });
  const withTarget = (targetRepo: TargetRepo | null) => fakeClient({ runners: async () => [state(targetRepo)] });
  const row = async () => (await within(await screen.findByRole("list", { name: "Runners" })).findByText("WT")).closest("article")!;
  const line = async () => (await within(await row()).findByText(/^Target repo:/)).closest("p")!;
  const failure = { at: at(-3 * 60_000), runId: "r7", name: "wt-12", branch: "feat/wt-12", path: "/w/.worktrees/wt-12", error: "make: *** [worktree] Error 1" };

  it("shows no line for a team with no report", async () => {
    renderApp(fakeClient({ runners: async () => [{ ...state(target()), report: null }] }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Runner pid 40 holds the lease."));
    expect(r).not.toHaveTextContent(/Target repo/);
  });

  it("shows no line before the first load", async () => {
    renderApp(fakeClient({ runners: () => new Promise(() => {}) }));
    const r = await row();
    expect(r).not.toHaveTextContent(/Target repo/);
  });

  it("says that the target repo is unknown for an older runner", async () => {
    renderApp(withTarget(null));
    const p = await line();
    expect(p).toHaveTextContent(/^Target repo: unknown\.$/);
    expect(p).not.toHaveClass("runner-warn");
  });

  it.each([
    ["stack", "Target repo: stack mode (make worktree, up and down)."],
    ["no-stack", "Target repo: no-stack mode (make worktree only)."],
  ] as const)("shows the %s mode with no warning", async (mode, text) => {
    renderApp(withTarget(target({ mode })));
    const p = await line();
    expect(p).toHaveTextContent(new RegExp(`^${text.replace(/[().]/g, "\\$&")}$`));
    expect(p).not.toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toBeEmptyDOMElement();
  });

  // jsdom has no layout: the test reads the stylesheet. As a flex row of .card-meta, each code, time and link of the
  // line is an item, with a gap before a comma and a break at each piece. A branch has no space, so the line breaks
  // anywhere, else it runs past the row on a phone.
  it("flows the line as text, not as the flex row of .card-meta, and breaks a long branch", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.card-meta\.runner-target \{[^}]*display: block;/);
    expect(css).toMatch(/\.card-meta\.runner-target \{[^}]*overflow-wrap: anywhere;/);
  });

  it("gives the open error of make worktree the size and the color of the row meta", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.runner-target-error > pre \{[^}]*font-size: var\(--text-xs\);/);
    expect(css).toMatch(/\.runner-target-error > pre \{[^}]*color: var\(--gray-11\);/);
  });

  it("warns with the missing targets of a partial set", async () => {
    renderApp(withTarget(target({ mode: "partial", missing: ["up", "down"] })));
    const p = await line();
    expect(p).toHaveTextContent(
      /^Target repo: the Makefile misses the make targets up, down\. Each run in a worktree fails\. See docs\/target-repo\.md of Watch Tower\.$/,
    );
    expect(p).toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toHaveTextContent(/^Target repo: the Makefile misses the make targets up, down\./);
  });

  it("warns with the error of a Makefile that does not read", async () => {
    renderApp(withTarget(target({ mode: "unreadable", error: "make: Makefile:3: missing separator" })));
    const p = await line();
    expect(p).toHaveTextContent(/^Target repo: the Makefile does not read: make: Makefile:3: missing separator\. Each run in a worktree fails\.$/);
    expect(p).toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toHaveTextContent(/^Target repo: the Makefile does not read:/);
  });

  it("warns a second time with the make worktree that broke the contract, a link to its run and its error", async () => {
    renderApp(withTarget(target({ worktreeFailure: failure })));
    const r = await row();
    const p = (await within(r).findByText(/failed on the ready worktree of/)).closest("p")!;
    expect(p).toHaveTextContent(
      /^make worktree NAME=wt-12 failed on the ready worktree of feat\/wt-12 3 minutes ago: a target repo exits 0 there\. Open the run$/,
    );
    expect(p).toHaveClass("runner-warn");
    // The status holds the failure with no time, so a screen reader does not read it again each minute.
    expect(within(p).getByRole("status")).toHaveTextContent(/^make worktree NAME=wt-12 failed on the ready worktree of feat\/wt-12$/);
    expect(within(p).getByRole("link", { name: "Open the run" })).toHaveAttribute("href", "/wt/runs/r7");
    expect(await line()).toHaveTextContent("Target repo: stack mode");
    const details = r.querySelector("details")!;
    expect(within(details).getByText("The error of make worktree")).toBeInTheDocument();
    expect(details).toHaveTextContent("make: *** [worktree] Error 1");
    expect(details).not.toHaveAttribute("open");
  });

  // A live region that comes into the page with its text in it is often not read: each status stays in the row, empty,
  // and a later report adds the warning into it.
  it("adds the warnings of a later report into the statuses that the row already has", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [state(target())];
    renderApp(fakeClient({ runners: () => load() }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Target repo: stack mode"));
    const statuses = within(r).getAllByRole("status").filter((s) => s.closest(".runner-target, .runner-target-none"));
    expect(statuses).toHaveLength(4);
    for (const s of statuses) expect(s).toBeEmptyDOMElement();
    const added = statuses.map(watchAdditions);
    const unmatchedPaths = { settingsVersionId: null, mergeHoldPaths: ["infra/**"], fullReviewPaths: ["gate.ts"] };
    load = async () => [state(target({ mode: "partial", missing: ["down"], worktreeFailure: failure, unmatchedPaths }))];
    await reload();
    await waitFor(() => expect(statuses[0]).toHaveTextContent("Target repo: the Makefile misses the make targets down."));
    expect(statuses[0]).toBeInTheDocument();
    expect(statuses[1]).toBeInTheDocument();
    expect(statuses[1]).toHaveTextContent(/^make worktree NAME=wt-12 failed on the ready worktree of feat\/wt-12$/);
    expect(statuses[2]).toHaveTextContent("Target repo: these merge hold paths match no file: infra/**.");
    expect(statuses[3]).toHaveTextContent("Target repo: these full review paths match no file: gate.ts.");
    for (const a of added) expect(a()).toBeGreaterThan(0);
  });

  it("keeps the line of the last load after a failed refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [state(target({ mode: "partial", missing: ["down"], worktreeFailure: failure }))];
    renderApp(fakeClient({ runners: () => load() }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Target repo: the Makefile misses the make targets down."));
    load = down;
    await reload();
    await waitFor(() => expect(r).toHaveTextContent("Could not refresh the lease."));
    expect(r).toHaveTextContent("Target repo: the Makefile misses the make targets down.");
    expect(r).toHaveTextContent("make worktree NAME=wt-12 failed on the ready worktree of feat/wt-12");
  });
});

describe("the hold and full review paths that match no file (WT-1072)", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const lease = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: at(30_000) });
  const target = (unmatchedPaths: TargetRepo["unmatchedPaths"]): TargetRepo => ({ mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths });
  const state = (targetRepo: TargetRepo | null): RunnerState => ({
    team: "WT",
    lease: lease(),
    drain: null,
    heartbeatAt: null,
    report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo, linear: null, reportedAt: at(0) },
  });
  const row = async () => (await within(await screen.findByRole("list", { name: "Runners" })).findByText("WT")).closest("article")!;
  // The statuses of the two lines of the paths: the last two of the target repo in the row.
  const pathStatuses = async () => {
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Runner pid 40 holds the lease."));
    return within(r).getAllByRole("status").filter((s) => s.closest(".runner-target, .runner-target-none")).slice(-2);
  };

  it.each([
    ["no report", { ...state(null), report: null }],
    ["targetRepo null", state(null)],
    ["unmatchedPaths null", state(target(null))],
  ])("shows no warning for %s", async (_name, runner) => {
    renderApp(fakeClient({ runners: async () => [runner] }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Runner pid 40 holds the lease."));
    expect(r).not.toHaveTextContent(/match no file/);
    expect(within(r).queryByRole("link", { name: "Open the settings" })).not.toBeInTheDocument();
  });

  it("shows no warning when both lists are empty, and keeps the two statuses in the row, empty", async () => {
    renderApp(fakeClient({ runners: async () => [state(target({ settingsVersionId: "sv2", mergeHoldPaths: [], fullReviewPaths: [] }))] }));
    const statuses = await pathStatuses();
    expect(statuses).toHaveLength(2);
    for (const s of statuses) {
      expect(s).toBeEmptyDOMElement();
      expect(s.closest("p")).not.toHaveClass("runner-warn");
    }
    expect(within(await row()).queryByRole("link", { name: "Open the settings" })).not.toBeInTheDocument();
  });

  it("warns with the merge hold paths that match no file, and links the settings", async () => {
    renderApp(fakeClient({ runners: async () => [state(target({ settingsVersionId: "sv2", mergeHoldPaths: ["infra/**", "Dockerfile"], fullReviewPaths: [] }))] }));
    const [hold, full] = await pathStatuses();
    await waitFor(() => expect(hold).toHaveTextContent(/^Target repo: these merge hold paths match no file: infra\/\*\*, Dockerfile\. A change to them needs no person\.$/));
    const p = hold!.closest("p")!;
    expect(p).toHaveClass("runner-warn");
    expect(p).toHaveTextContent(/A change to them needs no person\. Open the settings$/);
    expect(within(p).getByRole("link", { name: "Open the settings" })).toHaveAttribute("href", "/wt/settings");
    expect(within(hold!).getAllByText(/^(infra\/\*\*|Dockerfile)$/).map((c) => c.tagName)).toEqual(["CODE", "CODE"]);
    expect(full).toBeEmptyDOMElement();
  });

  it("warns with the full review paths that match no file, and links the settings", async () => {
    renderApp(fakeClient({ runners: async () => [state(target({ settingsVersionId: "sv2", mergeHoldPaths: [], fullReviewPaths: ["packages/gate/**"] }))] }));
    const [hold, full] = await pathStatuses();
    await waitFor(() => expect(full).toHaveTextContent(/^Target repo: these full review paths match no file: packages\/gate\/\*\*\. They give no full review\.$/));
    const p = full!.closest("p")!;
    expect(p).toHaveClass("runner-warn");
    expect(within(p).getByRole("link", { name: "Open the settings" })).toHaveAttribute("href", "/wt/settings");
    expect(hold).toBeEmptyDOMElement();
  });

  // Ops shows the check of the runner whatever version it checked: only Settings compares the version.
  it("warns for a check of another settings version", async () => {
    renderApp(
      fakeClient({ runners: async () => [state(target({ settingsVersionId: "sv1", mergeHoldPaths: ["infra/**"], fullReviewPaths: ["gate.ts"] }))] }),
    );
    const [hold, full] = await pathStatuses();
    await waitFor(() => expect(hold).toHaveTextContent("Target repo: these merge hold paths match no file: infra/**."));
    expect(full).toHaveTextContent("Target repo: these full review paths match no file: gate.ts.");
    expect(within(await row()).getAllByRole("link", { name: "Open the settings" })).toHaveLength(2);
  });

  it("warns for a check of the defaults", async () => {
    renderApp(
      fakeClient({ runners: async () => [state(target({ settingsVersionId: null, mergeHoldPaths: ["infra/**"], fullReviewPaths: ["gate.ts"] }))] }),
    );
    const [hold, full] = await pathStatuses();
    await waitFor(() => expect(hold).toHaveTextContent("Target repo: these merge hold paths match no file: infra/**."));
    expect(full).toHaveTextContent("Target repo: these full review paths match no file: gate.ts.");
    expect(within(await row()).getAllByRole("link", { name: "Open the settings" })).toHaveLength(2);
  });
});

describe("the check of the Linear team of the runner (WT-1074)", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const lease = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: at(30_000) });
  const check = (problem: LinearCheck["problem"]): LinearCheck => ({ key: "NS", problem, checkedAt: at(-60_000) });
  const state = (linear: LinearCheck | null): RunnerState => ({
    team: "WT",
    lease: lease(),
    drain: null,
    heartbeatAt: null,
    report: { claimStop: null, usageLimit: null, repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear, reportedAt: at(0) },
  });
  const withLinear = (linear: LinearCheck | null) => fakeClient({ runners: async () => [state(linear)] });
  const row = async () => (await within(await screen.findByRole("list", { name: "Runners" })).findByText("WT")).closest("article")!;
  const line = async () => (await within(await row()).findByText(/^Linear:/)).closest("p")!;
  const teamWarning =
    "Linear: LINEAR_TOKEN sees no Linear team NS. The Linear team does not exist, or the token cannot read it. The runner syncs no issues.";
  const tokenWarning = "Linear: Linear refuses LINEAR_TOKEN. The runner syncs no issues.";

  it("shows no line for a team with no report", async () => {
    renderApp(fakeClient({ runners: async () => [{ ...state(check(null)), report: null }] }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent("Runner pid 40 holds the lease."));
    expect(r).not.toHaveTextContent(/Linear/);
  });

  it("shows no line before the first load", async () => {
    renderApp(fakeClient({ runners: () => new Promise(() => {}) }));
    const r = await row();
    expect(r).not.toHaveTextContent(/Linear/);
  });

  it("says that the check is unknown for an older runner, or before an answer of Linear", async () => {
    renderApp(withLinear(null));
    const p = await line();
    expect(p).toHaveTextContent(/^Linear: unknown\.$/);
    expect(p).not.toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toBeEmptyDOMElement();
  });

  it("says that LINEAR_TOKEN reads the Linear team, with no warning", async () => {
    renderApp(withLinear(check(null)));
    const p = await line();
    expect(p).toHaveTextContent(/^Linear: LINEAR_TOKEN reads the Linear team NS\.$/);
    expect(p).not.toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toBeEmptyDOMElement();
  });

  it("comes after the target repo line", async () => {
    renderApp(withLinear(check(null)));
    const p = await line();
    const target = within(await row()).getByText(/^Target repo:/).closest("p")!;
    expect(target.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ["team", teamWarning],
    ["token", tokenWarning],
  ] as const)("warns for the problem %s", async (problem, text) => {
    renderApp(withLinear(check(problem)));
    const p = await line();
    expect(p).toHaveTextContent(text);
    expect(p.textContent).toBe(text);
    expect(p).toHaveClass("runner-warn");
    expect(within(p).getByRole("status")).toHaveTextContent(text);
  });

  it("adds the warning of a later report into the status that the row already has", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [state(check(null))];
    renderApp(fakeClient({ runners: () => load() }));
    const p = await line();
    const status = within(p).getByRole("status");
    expect(status).toBeEmptyDOMElement();
    const added = watchAdditions(status);
    load = async () => [state(check("token"))];
    await reload();
    await waitFor(() => expect(status).toHaveTextContent(tokenWarning));
    expect(status).toBeInTheDocument();
    expect(added()).toBeGreaterThan(0);
  });

  it("keeps the line of the last load after a failed refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [state(check("team"))];
    renderApp(fakeClient({ runners: () => load() }));
    const r = await row();
    await waitFor(() => expect(r).toHaveTextContent(teamWarning));
    load = down;
    await reload();
    await waitFor(() => expect(r).toHaveTextContent("Could not refresh the lease."));
    expect(r).toHaveTextContent(teamWarning);
  });
});
