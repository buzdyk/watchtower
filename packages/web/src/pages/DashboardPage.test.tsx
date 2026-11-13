import { act, screen, waitFor, within } from "@testing-library/react";
import type { CheckoutReport, RunnerReport } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ask, extraction, inProgressWatch, question, run, sighting, watch } from "../test/fixtures.ts";
import { watchAdditions, watchChanges } from "../test/a11y.ts";
import { fakeClient, renderApp, reload, setupUser, type View, view } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { formatDate, formatRelative } from "../time.ts";

afterEach(() => {
  vi.useRealTimers();
});

// The statuses of the lines of the checkout and the claim have no name. The new counts have one.
const unnamed = { name: "" };
// The head of a runner row comes first and has statuses of its own: the lease and the version.
const outsideHead = (statuses: HTMLElement[]) => statuses.filter((s) => !s.closest(".runner-head"));

const down = async (): Promise<never> => {
  throw new Error("down");
};

describe("dashboard", () => {
  it("shows a title and one line for each inbox page, with its count and a link", async () => {
    renderApp(
      fakeClient({
        sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })],
        open: async () => [question()],
        allAsks: async () => [ask(), ask({ id: "k2" }), ask({ id: "k3" })],
      }),
    );
    const page = screen.getByRole("region", { name: "Dashboard" });
    expect(within(page).getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    // The runner rows are a list of their own.
    const runners = within(page).getByRole("list", { name: "Runners" });
    const lines = within(page).getAllByRole("listitem").filter((l) => !runners.contains(l));
    expect(lines).toHaveLength(5);
    expect(await within(lines[0]!).findByText("2 open")).toBeInTheDocument();
    expect(await within(lines[1]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("3 open")).toBeInTheDocument();
    expect(lines.map((l) => within(l).getByRole("link").getAttribute("href"))).toEqual([
      "/inbox/routing",
      "/inbox/questions",
      "/inbox/extractions",
      "/inbox/asks",
      "/events",
    ]);
    expect(lines.map((l) => within(l).getByRole("link").textContent)).toEqual(["Routing", "Questions", "Extractions", "Asks", "Events"]);
  });

  it("shows a zero count when nothing is open", async () => {
    renderApp(fakeClient());
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByText("0 open")).toBeInTheDocument();
    expect(within(lines[1]!).getByText("0 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("0 open")).toBeInTheDocument();
  });

  it("shows could not load, and no count, when a list fails to load", async () => {
    renderApp(fakeClient({ sightings: down, open: down, allAsks: down }));
    const lines = screen.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(await within(lines[0]!).findByRole("status")).toHaveTextContent("Could not load.");
    expect(await within(lines[1]!).findByRole("status")).toHaveTextContent("Could not load.");
    expect(await within(lines[3]!).findByRole("status")).toHaveTextContent("Could not load.");
    expect(lines[0]).not.toHaveTextContent("open");
    expect(lines[1]).not.toHaveTextContent("open");
    expect(lines[3]).not.toHaveTextContent("open");
  });

  it("marks the last count as old when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = async () => [sighting()];
    renderApp(fakeClient({ sightings: () => sightings() }));
    const line = screen.getAllByRole("listitem").filter((l) => l.closest("main"))[0]!;
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    expect(within(line).queryByRole("status")).not.toBeInTheDocument();

    sightings = down;
    await reload();
    expect(line).toHaveTextContent("1 open");
    expect(within(line).getByRole("status")).toHaveTextContent("Could not refresh. Showing the last data.");
  });
});

describe("the new count on the dashboard", () => {
  it("announces the new count when a poll adds a sighting or a question, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting()];
    let open = [question()];
    const client = fakeClient({ sightings: async () => sightings, open: async () => open });
    renderApp(client);
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[0]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[1]!).findByText("1 open")).toBeInTheDocument();
    const newSightings = within(page).getByRole("status", { name: "New sightings" });
    const newQuestions = within(page).getByRole("status", { name: "New questions" });
    expect(newSightings).toBeEmptyDOMElement();
    expect(newQuestions).toBeEmptyDOMElement();

    sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    await reload();
    expect(await within(newSightings).findByText("2 open sightings, 1 new.")).toBeInTheDocument();
    expect(newQuestions).toBeEmptyDOMElement();

    open = [question(), question({ id: "q2" }), question({ id: "q3" })];
    await reload();
    expect(await within(newQuestions).findByText("3 open questions, 2 new.")).toBeInTheDocument();

    const changed = [watchChanges(newSightings), watchChanges(newQuestions)];
    const loads = client.sightings.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.sightings.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed.map((c) => c())).toEqual([0, 0]);
  });

  it("clears the new count, and announces nothing, when a poll takes the new sighting out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting()];
    renderApp(fakeClient({ sightings: async () => sightings }));
    const page = screen.getByRole("region", { name: "Dashboard" });
    const line = within(page).getAllByRole("listitem")[0]!;
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    const status = within(page).getByRole("status", { name: "New sightings" });

    sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    await reload();
    expect(await within(status).findByText("2 open sightings, 1 new.")).toBeInTheDocument();

    const added = watchAdditions(status);
    sightings = [sighting()];
    await reload();
    expect(await within(line).findByText("1 open")).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });

  it("announces the new count when a poll adds an unfiled extraction or an open ask, and nothing when a poll changes nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let extractions = [extraction()];
    let asks = [ask()];
    const client = fakeClient({ allExtractions: async () => extractions, allAsks: async () => asks });
    renderApp(client);
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    const newExtractions = within(page).getByRole("status", { name: "New extractions" });
    const newAsks = within(page).getByRole("status", { name: "New asks" });
    expect(newExtractions).toBeEmptyDOMElement();
    expect(newAsks).toBeEmptyDOMElement();

    extractions = [extraction({ id: "e2" }), extraction()];
    await reload();
    expect(await within(newExtractions).findByText("2 unfiled extractions, 1 new.")).toBeInTheDocument();
    expect(newAsks).toBeEmptyDOMElement();

    asks = [ask(), ask({ id: "k2" }), ask({ id: "k3" })];
    await reload();
    expect(await within(newAsks).findByText("3 open asks, 2 new.")).toBeInTheDocument();

    const changed = [watchChanges(newExtractions), watchChanges(newAsks)];
    const loads = client.asks.list.mock.calls.length;
    await reload();
    await waitFor(() => expect(client.asks.list.mock.calls.length).toBeGreaterThan(loads));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changed.map((c) => c())).toEqual([0, 0]);
  });

  it("clears the new count, and announces nothing, when a poll takes the new extraction and the new ask out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let extractions = [extraction()];
    let asks = [ask()];
    renderApp(fakeClient({ allExtractions: async () => extractions, allAsks: async () => asks }));
    const page = screen.getByRole("region", { name: "Dashboard" });
    const lines = within(page).getAllByRole("listitem");
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    const newExtractions = within(page).getByRole("status", { name: "New extractions" });
    const newAsks = within(page).getByRole("status", { name: "New asks" });

    extractions = [extraction({ id: "e2" }), extraction()];
    asks = [ask({ id: "k2" }), ask()];
    await reload();
    expect(await within(newExtractions).findByText("2 unfiled extractions, 1 new.")).toBeInTheDocument();
    expect(await within(newAsks).findByText("2 open asks, 1 new.")).toBeInTheDocument();

    const added = [watchAdditions(newExtractions), watchAdditions(newAsks)];
    extractions = [extraction()];
    asks = [ask()];
    await reload();
    expect(await within(lines[2]!).findByText("1 open")).toBeInTheDocument();
    expect(await within(lines[3]!).findByText("1 open")).toBeInTheDocument();
    expect(newExtractions).toBeEmptyDOMElement();
    expect(newAsks).toBeEmptyDOMElement();
    expect(added.map((a) => a())).toEqual([0, 0]);
  });
});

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
  const status = async () => outsideHead(await screen.findAllByRole("status", unnamed))[0]!;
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
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent("Checkout at abc1234");
    // No timer runs, so the clock stays old. The load that ends renders the line again.
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await act(async () => resolve({ report: r }));
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent(/^No report from the runner\.$/);
  });

  it("turns a report into no report when it grows old, also when no load ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = report({ reportedAt: ago(4 * 60_000) });
    let load = async () => ({ report: r });
    renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = () => new Promise(() => {});
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent(/^No report from the runner\.$/);
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]!.closest("p")).toHaveTextContent("Last report: 5 minutes ago.");
  });

  it("says that it could not refresh, and does not blame the runner, when the api fails until the report is old", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ report: CheckoutReport }> = async () => ({ report: report() });
    renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = down;
    await reload(5 * 60_000);
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent(/^Could not refresh the state of the checkout\.$/);
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]!.closest("p")).toHaveTextContent("Last report: 7 minutes ago.");
    expect(screen.queryByText(/No report from the runner/)).not.toBeInTheDocument();
  });

  it("keeps the last report when a refresh fails, and alerts when the first load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ report: CheckoutReport }> = async () => ({ report: report() });
    const { unmount } = renderApp(fakeClient({ checkout: () => load() }));
    expect(await line()).toHaveTextContent("Checkout at abc1234");
    load = down;
    await reload();
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent("Checkout at abc1234, current with origin/main.");
    unmount();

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
    reportedAt: at(-5 * 60_000),
  });

  it("warns with the cause, the time of the stop and the time of the next try", async () => {
    const report = stopped(3 * 60_000);
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, report }] }));
    const status = await screen.findByText(/stopped claiming runs/);
    expect(status).toHaveTextContent(`The runner stopped claiming runs: ${reason}. Queued runs wait.`);
    const p = status.closest("p")!;
    expect(p).toHaveTextContent("Stopped 5 minutes ago. Next try in 3 minutes.");
    expect(within(p).getByText("in 3 minutes")).toHaveAttribute("dateTime", report.claimStop!.retryAt);
    expect(within(p).getByText("5 minutes ago")).toHaveAttribute("title", formatDate(report.claimStop!.since));
  });

  it("says that the next try was due when its time has passed", async () => {
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, report: stopped(-2 * 60_000) }] }));
    expect((await screen.findByText(/stopped claiming runs/)).closest("p")).toHaveTextContent(
      "Next try was due 2 minutes ago.",
    );
  });

  it("shows nothing while the runner claims runs, or before the first report", async () => {
    for (const runner of [
      async () => ({ team: "WT", lease: null, report: { claimStop: null, usageLimit: null, repo: null, contract: null, reportedAt: at(0) } }),
      async () => ({ team: "WT", lease: null, report: null }),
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
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, report: { claimStop: null, usageLimit, repo: null, contract: null, reportedAt: at(0) } }] }));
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
    renderApp(fakeClient({ runners: async () => [{ team: "WT", lease: null, report: { claimStop: null, usageLimit, repo: null, contract: null, reportedAt: at(-60 * 60_000) } }] }));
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
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null }> = async () => ({ team: "WT", lease: null, report: { ...stopped(3 * 60_000), usageLimit } });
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
    expect(outsideHead(screen.getAllByRole("status", unnamed))[0]).toHaveTextContent("Checkout at abc1234, current with origin/main.");
  });

  it("keeps the stop and says that it could not refresh when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null }> = async () => ({ team: "WT", lease: null, report: stopped(3 * 60_000) });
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
    let load: () => Promise<{ team: string; report: RunnerReport; lease: null }> = async () => ({ team: "WT", lease: null, report: { claimStop: null, usageLimit: null, repo: null, contract: null, reportedAt: at(0) } });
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

describe("the scene of the live work", () => {
  const scene = (v: View) => v.getByRole("group", { name: "Scene" });
  const figure = (v: View, name: string | RegExp) => within(scene(v)).findByRole("link", { name });
  // A place in the scene: the horizon ("Open sightings"), a zone of the field ("Scoping", "Dev", "Handoff"), or the
  // tower door ("Open asks").
  const place = (v: View, name: string) => within(scene(v)).getByRole("group", { name });
  const inPlace = (v: View, name: string, link: string) => within(place(v, name)).getByRole("link", { name: link });
  // The y of the place of a figure in the scene.
  const yOf = (link: HTMLElement) => Number(link.parentElement!.getAttribute("transform")!.match(/-?[\d.]+/g)![1]);
  // A click on a figure moves to its page: the Dashboard is gone, and the page has its title.
  const clickTo = async (user: ReturnType<typeof setupUser>, v: View, link: HTMLElement, title: string | RegExp) => {
    await user.click(link);
    expect(await v.findByRole("heading", { level: 1, name: title })).toBeInTheDocument();
    expect(v.queryByRole("heading", { level: 1, name: "Dashboard" })).not.toBeInTheDocument();
  };
  // The watch w1 on its page, with its newest run.
  const getWatch = async () => ({
    ...watch(),
    messageWaits: false,
    answerWaits: false,
    latestRunUnstarted: false,
    draftWaitRunId: null,
    issueStatus: null as string | null,
    suggestions: [],
    searches: [],
    runs: [run()],
  });
  // A click on a figure of a watch moves to the page of the watch, with the issue as its title.
  const clickToWatch = async (user: ReturnType<typeof setupUser>, v: View, link: HTMLElement) => {
    await user.click(link);
    expect(await v.findByRole("heading", { level: 1, name: "WT-12" })).toBeInTheDocument();
    expect(v.queryByRole("heading", { level: 1, name: "Dashboard" })).not.toBeInTheDocument();
  };

  it("is above the lines of the Dashboard, with a legend of each picture and its term", async () => {
    const v = view(fakeClient());
    const live = v.getByRole("figure", { name: "Live work" });
    const lines = v.getAllByRole("listitem").filter((l) => l.closest("main"));
    expect(live.compareDocumentPosition(lines[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const text of [
      "Mark on the horizon: open sighting",
      "Scouts with a map: watch in Scoping",
      "Work party: watch in Dev",
      "Party with a report: watch in Handoff, newest run handoff or answer",
      "Party with a supply cart: watch in Handoff, newest run merge",
      "Flare: open question",
      "Pigeon: unfiled extraction",
      "Seal on the tower door: open ask",
      "Storm cloud: newest run interrupted",
      "Fallen flag: newest run failed",
    ]) {
      expect(within(live).getByText(text)).toBeInTheDocument();
    }
  });

  it("shows an open sighting as a mark on the horizon, with a link to Routing", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ sightings: async () => [sighting()] }));
    await figure(v, "WT-30 · open sighting");
    const mark = inPlace(v, "Open sightings", "WT-30 · open sighting");
    expect(mark).toHaveAttribute("href", "/inbox/routing");
    await clickTo(user, v, mark, "Routing");
  });

  it("shows a watch in scoping as scouts with a map in the far zone, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "scoping", status: "running" }) })] }));
    await figure(v, "WT-12 · scoping run · running");
    const party = inPlace(v, "Scoping", "WT-12 · scoping run · running");
    expect(party.querySelector(".scene-picture-scouts")).not.toBeNull();
    expect(party).toHaveTextContent("WT-12");
    expect(party).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, party);
  });

  it("shows a watch in dev as a work party in the middle zone, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "implementation", status: "waiting" }) })] }));
    await figure(v, "WT-12 · implementation run · waiting");
    const party = inPlace(v, "Dev", "WT-12 · implementation run · waiting");
    expect(party.querySelector(".scene-picture-work")).not.toBeNull();
    expect(party).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, party);
  });

  it("places a run without a kind as the Watches pages do: in dev with a branch, in scoping without", async () => {
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ id: "w1", issue: "WT-1", latestRun: run({ kind: null, branch: "wt-1" }) }),
          inProgressWatch({ id: "w2", issue: "WT-2", latestRun: run({ kind: null, branch: null }) }),
        ],
      }),
    );
    await figure(v, "WT-1 · implementation run · queued");
    expect(inPlace(v, "Dev", "WT-1 · implementation run · queued")).toBeInTheDocument();
    expect(inPlace(v, "Scoping", "WT-2 · scoping run · queued")).toBeInTheDocument();
  });

  it.for(["handoff", "answer"] as const)("shows a watch whose newest run is %s as a party with a report at the gate, with a link to the watch", async (kind, { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind, status: "running" }) })] }));
    await figure(v, `WT-12 · ${kind} run · running`);
    const party = inPlace(v, "Handoff", `WT-12 · ${kind} run · running`);
    expect(party.querySelector(".scene-picture-report")).not.toBeNull();
    expect(party).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, party);
  });

  it("shows a watch whose newest run is merge as a party with a supply cart at the gate, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "merge", status: "queued" }) })] }));
    await figure(v, "WT-12 · merge run · queued");
    const party = inPlace(v, "Handoff", "WT-12 · merge run · queued");
    expect(party.querySelector(".scene-picture-cart")).not.toBeNull();
    expect(party).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, party);
  });

  it("places the zones from far to near: Scoping, Dev, then the gate", async () => {
    const v = view(
      fakeClient({
        sightings: async () => [sighting()],
        inProgress: async () => [
          inProgressWatch({ id: "w1", issue: "WT-1", latestRun: run({ kind: "scoping" }) }),
          inProgressWatch({ id: "w2", issue: "WT-2", latestRun: run({ kind: "implementation" }) }),
          inProgressWatch({ id: "w3", issue: "WT-3", latestRun: run({ kind: "handoff" }) }),
        ],
      }),
    );
    await figure(v, "WT-3 · handoff run · queued");
    const horizon = yOf(await figure(v, "WT-30 · open sighting"));
    const scoping = yOf(inPlace(v, "Scoping", "WT-1 · scoping run · queued"));
    const dev = yOf(inPlace(v, "Dev", "WT-2 · implementation run · queued"));
    const gate = yOf(inPlace(v, "Handoff", "WT-3 · handoff run · queued"));
    expect(horizon).toBeLessThan(scoping);
    expect(scoping).toBeLessThan(dev);
    expect(dev).toBeLessThan(gate);
  });

  it("shows open questions as a flare on the party, with a link to Questions", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ openQuestions: 1, latestRun: run({ status: "waiting" }) })] }));
    expect(await figure(v, "WT-12 · scoping run · waiting · 1 open question")).toBeInTheDocument();
    const flare = await figure(v, "WT-12 · 1 open question");
    expect(flare.querySelector(".scene-flare")).not.toBeNull();
    expect(flare.closest(".scene-party")).toContainElement(await figure(v, /^WT-12 · scoping run/));
    expect(flare).toHaveAttribute("href", "/inbox/questions");
    await clickTo(user, v, flare, "Questions");
  });

  it("shows unfiled extractions as a pigeon on the party, with a link to Extractions", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ unfiledExtractions: 2 })] }));
    expect(await figure(v, "WT-12 · scoping run · queued · 2 unfiled extractions")).toBeInTheDocument();
    const pigeon = await figure(v, "WT-12 · 2 unfiled extractions");
    expect(pigeon.querySelector(".scene-pigeon")).not.toBeNull();
    expect(pigeon.closest(".scene-party")).not.toBeNull();
    expect(pigeon).toHaveAttribute("href", "/inbox/extractions");
    await clickTo(user, v, pigeon, "Extractions");
  });

  it("keeps the flare and the pigeon apart on the parties to the left and to the right of the tower", async () => {
    // The box of the ring of a figure, in the frame of its party.
    const box = (link: HTMLElement) => {
      const [dx, dy] = link.parentElement!.getAttribute("transform")!.match(/-?[\d.]+/g)!.map(Number);
      const ring = link.querySelector(".scene-ring")!;
      const x = dx! + Number(ring.getAttribute("x"));
      const y = dy! + Number(ring.getAttribute("y"));
      return { x, y, right: x + Number(ring.getAttribute("width")), bottom: y + Number(ring.getAttribute("height")) };
    };
    const watches = [1, 2, 3, 4].map((n) => inProgressWatch({ id: `w${n}`, issue: `WT-${n}`, openQuestions: 1, unfiledExtractions: 1 }));
    const v = view(fakeClient({ inProgress: async () => watches }));
    for (const n of [1, 2, 3, 4]) {
      const flare = box(await figure(v, `WT-${n} · 1 open question`));
      const pigeon = box(await figure(v, `WT-${n} · 1 unfiled extraction`));
      const apart = flare.right <= pigeon.x || pigeon.right <= flare.x || flare.bottom <= pigeon.y || pigeon.bottom <= flare.y;
      expect(apart, `WT-${n}`).toBe(true);
    }
  });

  it("shows each open ask of a watch as a seal on the tower door, with a link to Asks", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        inProgress: async () => [inProgressWatch()],
        allAsks: async () => [ask({ watchId: "w1" }), ask({ id: "k2", watchId: "w1", title: "Set the token" }), ask({ id: "k3", watchId: "chat" })],
      }),
    );
    expect(await figure(v, "WT-12 · scoping run · queued · 2 open asks")).toBeInTheDocument();
    await figure(v, "WT-12 · open ask · Set the token");
    const seals = [inPlace(v, "Open asks", "WT-12 · open ask · Merge PR #12"), inPlace(v, "Open asks", "WT-12 · open ask · Set the token")];
    for (const seal of seals) {
      expect(seal).toHaveAttribute("href", "/inbox/asks");
    }
    // The ask of a watch that is not in the scene has no seal.
    expect(within(place(v, "Open asks")).getAllByRole("link")).toHaveLength(2);
    await clickTo(user, v, seals[0]!, "Asks");
  });

  it("shows an interrupted newest run as a storm cloud over the party, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "implementation", status: "interrupted" }) })] }));
    expect(await figure(v, "WT-12 · implementation run · interrupted")).toBeInTheDocument();
    const storm = await figure(v, "WT-12 · newest run interrupted · implementation run");
    expect(storm.querySelector(".scene-cloud")).not.toBeNull();
    expect(storm.closest(".scene-party")).not.toBeNull();
    expect(storm).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, storm);
  });

  it("shows a failed newest run as a fallen flag on the party, with a link to the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch, inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "merge", status: "failed" }) })] }));
    expect(await figure(v, "WT-12 · merge run · failed")).toBeInTheDocument();
    const flag = await figure(v, "WT-12 · newest run failed · merge run");
    expect(flag.querySelector(".scene-fallen")).not.toBeNull();
    expect(flag.closest(".scene-party")).not.toBeNull();
    expect(flag).toHaveAttribute("href", "/watches/w1");
    await clickToWatch(user, v, flag);
  });

  it("shows an empty field and the text No live work when nothing is live", async () => {
    const v = view(fakeClient());
    expect(await within(scene(v)).findByText("No live work.")).toBeInTheDocument();
    expect(within(scene(v)).queryAllByRole("link")).toEqual([]);
  });

  it("does not say No live work while a sighting is open", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting()] }));
    await figure(v, "WT-30 · open sighting");
    expect(within(scene(v)).queryByText("No live work.")).not.toBeInTheDocument();
  });

  it("leaves out chats, ops and check watches", async () => {
    const v = view(
      fakeClient({
        inProgress: async () => [
          inProgressWatch({ id: "w1", issue: null, latestRun: run({ kind: "scoping", issue: null }) }),
          inProgressWatch({ id: "w2", issue: "WT-2", latestRun: run({ kind: "chat" }) }),
          inProgressWatch({ id: "w3", issue: null, latestRun: run({ kind: "ops", opsAction: "runner", issue: null }) }),
          inProgressWatch({ id: "w4", issue: null, latestRun: run({ kind: "check", issue: null }) }),
        ],
      }),
    );
    expect(await within(scene(v)).findByText("No live work.")).toBeInTheDocument();
  });

  it("shows a +N mark with a link to the Watches page when a zone has more watches than places", async () => {
    const watches = Array.from({ length: 8 }, (_, i) => inProgressWatch({ id: `w${i}`, issue: `WT-${i + 1}` }));
    const v = view(fakeClient({ inProgress: async () => watches }));
    const more = await figure(v, "3 more watches in Scoping");
    expect(more).toHaveTextContent("+3");
    expect(more).toHaveAttribute("href", "/watches/scoping");
    expect(within(scene(v)).getAllByRole("link", { name: /^WT-\d+ · scoping run/ })).toHaveLength(5);
  });

  it("takes the name of a figure from its title, with no aria-label", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting()] }));
    const mark = await figure(v, "WT-30 · open sighting");
    expect(mark).not.toHaveAttribute("aria-label");
    const title = mark.querySelector("title")!;
    expect(title).toHaveTextContent("WT-30 · open sighting");
    expect(mark).toHaveAttribute("aria-labelledby", title.id);
  });

  it("shows a +N mark with a link to Routing when more sightings are open than the horizon has places", async () => {
    const sightings = Array.from({ length: 11 }, (_, i) => sighting({ id: `si${i}`, issue: `WT-${i + 30}` }));
    const v = view(fakeClient({ sightings: async () => sightings }));
    const more = await figure(v, "2 more open sightings");
    expect(more).toHaveTextContent("+2");
    expect(more).toHaveAttribute("href", "/inbox/routing");
    expect(within(place(v, "Open sightings")).getAllByRole("link", { name: / · open sighting$/ })).toHaveLength(9);
  });

  it("shows a +N mark with a link to Asks when a watch has more open asks than the tower door has places", async () => {
    const asks = Array.from({ length: 5 }, (_, i) => ask({ id: `k${i}`, watchId: "w1", title: `Ask ${i + 1}` }));
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch()], allAsks: async () => asks }));
    const more = await figure(v, "2 more open asks");
    expect(more).toHaveTextContent("+2");
    expect(more).toHaveAttribute("href", "/inbox/asks");
    expect(within(place(v, "Open asks")).getAllByRole("link", { name: /open ask ·/ })).toHaveLength(3);
  });

  it("shows a watch with no run in Scoping, with no run in its name", async () => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ latestRun: null })] }));
    await figure(v, "WT-12 · no run");
    expect(inPlace(v, "Scoping", "WT-12 · no run").querySelector(".scene-picture-scouts")).not.toBeNull();
  });

  it("keeps the figures, and says so, when a refresh of the live work fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let inProgress = async () => [inProgressWatch()];
    const v = view(fakeClient({ inProgress: () => inProgress() }));
    await figure(v, "WT-12 · scoping run · queued");
    const live = v.getByRole("figure", { name: "Live work" });
    expect(within(live).queryByRole("status")).not.toBeInTheDocument();

    inProgress = down;
    await reload();
    expect(await within(live).findByRole("status")).toHaveTextContent("Could not refresh the live work. Showing the last data.");
    expect(within(scene(v)).getByRole("link", { name: "WT-12 · scoping run · queued" })).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lets a keyboard user reach each figure with Tab", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        sightings: async () => [sighting()],
        inProgress: async () => [inProgressWatch({ openQuestions: 1, unfiledExtractions: 1, latestRun: run({ status: "failed" }) })],
        allAsks: async () => [ask({ watchId: "w1" })],
      }),
    );
    await figure(v, "WT-12 · open ask · Merge PR #12");
    const links = within(scene(v)).getAllByRole("link");
    expect(links).toHaveLength(6);
    links[0]!.focus();
    for (const link of links.slice(1)) {
      await user.tab();
      expect(link).toHaveFocus();
    }
  });

  it("says that the open sightings did not load, and does not say No live work", async () => {
    const v = view(fakeClient({ sightings: down }));
    const live = v.getByRole("figure", { name: "Live work" });
    expect(await within(live).findByText("Could not load the open sightings.")).toHaveAttribute("role", "status");
    expect(within(scene(v)).queryByText("No live work.")).not.toBeInTheDocument();
  });

  it("says that the open asks did not load, and that their number is not known", async () => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch()], allAsks: down }));
    const live = v.getByRole("figure", { name: "Live work" });
    expect(await within(live).findByText("Could not load the open asks. The number of open asks is not known.")).toHaveAttribute("role", "status");
    expect(await figure(v, "WT-12 · scoping run · queued")).toBeInTheDocument();
  });

  it("keeps the marks and the seals, and says so, when a refresh of the open sightings or the open asks fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = async () => [sighting()];
    let asks = async () => [ask({ watchId: "w1" })];
    const v = view(fakeClient({ sightings: () => sightings(), allAsks: () => asks(), inProgress: async () => [inProgressWatch()] }));
    await figure(v, "WT-30 · open sighting");
    await figure(v, "WT-12 · open ask · Merge PR #12");

    sightings = down;
    asks = down;
    await reload();
    const live = v.getByRole("figure", { name: "Live work" });
    expect(await within(live).findByText("Could not refresh the open sightings. Showing the last data.")).toHaveAttribute("role", "status");
    expect(await within(live).findByText("Could not refresh the open asks. Showing the last data.")).toHaveAttribute("role", "status");
    expect(within(scene(v)).getByRole("link", { name: "WT-30 · open sighting" })).toBeInTheDocument();
    expect(within(scene(v)).getByRole("link", { name: "WT-12 · open ask · Merge PR #12" })).toBeInTheDocument();
  });

  it("alerts when the watches do not load, and keeps the lines", async () => {
    const v = view(fakeClient({ inProgress: down }));
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load the live work.");
    expect(v.getAllByRole("listitem").filter((l) => l.closest("main") && !l.closest(".runner-rows"))).toHaveLength(5);
  });
});
