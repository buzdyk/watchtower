import { act, screen, waitFor, within } from "@testing-library/react";
import type { CheckoutReport, DiskReport, RunnerReport, RunnerState } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ask, extraction, inProgressWatch, question, run, sighting } from "../test/fixtures.ts";
import { watchAdditions } from "../test/a11y.ts";
import { fakeClient, renderApp, reload } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const GIB = 1024 ** 3;
const CONTRACT = "7";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const down = async (): Promise<never> => {
  throw new Error("down");
};

const runnerReport = (over: Partial<RunnerReport> = {}): RunnerReport => ({
  claimStop: null,
  usageLimit: null,
  repo: "acme/watchtower",
  contract: CONTRACT,
  slots: null,
  reportedAt: ago(60_000),
  ...over,
});
const held = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-60_000) });
const runner = (team: string, report: Partial<RunnerReport> = {}, lease: RunnerState["lease"] = held()): RunnerState => ({
  team,
  report: runnerReport(report),
  lease,
  drain: null,
});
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
  disks: [{ path: "/", free: 40 * GIB, size: 100 * GIB, error: null }],
  held: false,
  reportedAt: ago(60_000),
  ...over,
});

type Overrides = NonNullable<Parameters<typeof fakeClient>[0]>;
// A client with no warning: a runner that holds the lease with the contract of the api, a current checkout, disks
// with space, and a recent issue sync.
const quiet = (over: Overrides = {}): Overrides => ({
  runners: async () => [runner("WT")],
  health: async () => ({ ok: true as const, contract: CONTRACT }),
  checkout: async () => ({ report: checkoutReport() }),
  disk: async () => ({ report: diskReport() }),
  syncStatus: async () => ({ lastSyncAt: ago(60_000) }),
  ...over,
});

const page = () => screen.getByRole("region", { name: "Needs you" });
const itemRows = async () => within(await within(page()).findByRole("list", { name: "Items" })).getAllByRole("listitem");
const warningRows = async () =>
  within(await within(page()).findByRole("list", { name: "Warnings" })).getAllByRole("listitem");
const texts = (rows: HTMLElement[]) => rows.map((r) => r.textContent);
// The text of the warnings, after the loads of the warnings end.
const warningTexts = async (expected: string[]) => {
  await waitFor(async () => expect(texts(await warningRows())).toEqual(expected));
};

describe("the Needs you page", () => {
  it("is the page at /, with its title, and the first item of the nav, with no count", async () => {
    renderApp(fakeClient(quiet({ sightings: async () => [sighting()] })));
    expect(within(page()).getByRole("heading", { level: 1, name: "Needs you" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Main" });
    const first = within(nav).getAllByRole("link")[0]!;
    expect(first).toHaveTextContent(/^Needs you$/);
    expect(first).toHaveAttribute("href", "/");
    expect(first).toHaveAttribute("aria-current", "page");
    await itemRows();
    expect(first).toHaveTextContent(/^Needs you$/);
  });

  it("says Nothing needs you when no item and no warning shows", async () => {
    renderApp(fakeClient(quiet()));
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
    expect(within(page()).queryByRole("list", { name: "Items" })).not.toBeInTheDocument();
    expect(within(page()).queryByRole("list", { name: "Warnings" })).not.toBeInTheDocument();
  });

  it("shows Loading, and not Nothing needs you, until the lists of items load", async () => {
    renderApp(fakeClient(quiet({ open: () => new Promise(() => {}) })));
    expect(within(page()).getByText("Loading…")).toBeInTheDocument();
    await act(async () => {});
    expect(within(page()).getByText("Loading…")).toBeInTheDocument();
    expect(within(page()).queryByText("Nothing needs you.")).not.toBeInTheDocument();
  });

  it("shows Loading, and not Nothing needs you, while a load of the warnings is pending", async () => {
    const client = fakeClient(quiet({ disk: () => new Promise(() => {}) }));
    renderApp(client);
    await waitFor(() => expect(client.issues.syncStatus).toHaveBeenCalled());
    await act(async () => {});
    expect(within(page()).getByText("Loading…")).toBeInTheDocument();
    expect(within(page()).queryByText("Nothing needs you.")).not.toBeInTheDocument();
  });

  it("waits for the version of the api, then warns of an older contract and announces nothing", async () => {
    let resolve: (health: { ok: true; contract: string }) => void = () => {};
    const health = () => new Promise<{ ok: true; contract: string }>((r) => (resolve = r));
    const client = fakeClient(quiet({ runners: async () => [runner("WT", { contract: "6" })], health }));
    renderApp(client);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.issues.syncStatus).toHaveBeenCalled());
    await act(async () => {});
    expect(within(page()).getByText("Loading…")).toBeInTheDocument();
    expect(within(page()).queryByText("Nothing needs you.")).not.toBeInTheDocument();
    await act(async () => resolve({ ok: true, contract: CONTRACT }));
    await warningTexts(["WT: The runner has an older contract and claims no run."]);
    expect(status).toBeEmptyDOMElement();
  });

  it("has no count lines of the inbox and no runner rows", async () => {
    renderApp(fakeClient(quiet()));
    await within(page()).findByText("Nothing needs you.");
    expect(within(page()).queryByText(/\d+ open/)).not.toBeInTheDocument();
    expect(within(page()).queryByRole("list", { name: "Runners" })).not.toBeInTheDocument();
    expect(within(page()).queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("the items of Needs you", () => {
  it("shows an open question with its issue key and the question, with a link to its run", async () => {
    renderApp(fakeClient(quiet({ open: async () => [question()] })));
    const [row] = await itemRows();
    expect(row).toHaveTextContent(/^QuestionWT-12: Which store holds agent messages\?/);
    expect(within(row!).getByRole("link", { name: "WT-12: Which store holds agent messages?" })).toHaveAttribute("href", "/runs/r1");
  });

  it("names a question with no issue by the title of its watch", async () => {
    const op = inProgressWatch({ id: "w2", issue: null, issueTitle: null, latestRun: run({ id: "r2", watchId: "w2", issue: null, kind: "ops", opsAction: "up", status: "waiting" }) });
    renderApp(fakeClient(quiet({ open: async () => [question({ issue: null, runId: "r2", watchId: "w2" })], inProgress: async () => [op] })));
    await waitFor(async () =>
      expect(within((await itemRows())[0]!).getByRole("link")).toHaveTextContent("Docker up: Which store holds agent messages?"),
    );
  });

  it("names a question with no issue Watch when its watch is not in the list of watches in progress", async () => {
    renderApp(fakeClient(quiet({ open: async () => [question({ issue: null, runId: "r2", watchId: "w2" })], inProgress: down })));
    await waitFor(async () => expect(within((await itemRows())[0]!).getByRole("link")).toHaveTextContent(/^Watch: Which store holds agent messages\?$/));
    expect(within((await itemRows())[0]!).getByRole("link")).not.toHaveTextContent("No issue");
  });

  it("shows an open ask with its issue key and title, with a link to its watch and one to its page", async () => {
    renderApp(
      fakeClient(quiet({ allAsks: async () => [ask(), ask({ id: "k2", url: "https://github.com/acme/watchtower/pull/12", urlLabel: "PR #12", createdAt: "2026-10-20T10:05:00.000Z" })] })),
    );
    const [plain, withUrl] = await itemRows();
    expect(plain).toHaveTextContent(/^AskWT-1: Merge PR #12/);
    expect(within(plain!).getAllByRole("link")).toHaveLength(1);
    expect(within(plain!).getByRole("link", { name: "WT-1: Merge PR #12" })).toHaveAttribute("href", "/watches/w1");
    expect(within(withUrl!).getByRole("link", { name: "WT-1: Merge PR #12" })).toHaveAttribute("href", "/watches/w1");
    expect(within(withUrl!).getByRole("link", { name: "PR #12" })).toHaveAttribute("href", "https://github.com/acme/watchtower/pull/12");
  });

  it("names a question and an ask of a chat Chat, and links the ask to its chat", async () => {
    renderApp(
      fakeClient(
        quiet({
          open: async () => [question({ issue: null, watchId: null, chatId: "c1" })],
          allAsks: async () => [ask({ watchId: null, chatId: "c1", watchIssue: null, createdAt: "2026-10-20T10:05:00.000Z" })],
        }),
      ),
    );
    await waitFor(async () => expect(await itemRows()).toHaveLength(2));
    const rows = await itemRows();
    const q = rows.find((r) => r.textContent?.startsWith("Question"))!;
    const a = rows.find((r) => r.textContent?.startsWith("Ask"))!;
    expect(within(q).getByRole("link")).toHaveTextContent("Chat: Which store holds agent messages?");
    expect(within(a).getByRole("link", { name: "Chat: Merge PR #12" })).toHaveAttribute("href", "/chats/c1");
  });

  it("shows an unfiled extraction of a chat with no watch name", async () => {
    renderApp(fakeClient(quiet({ allExtractions: async () => [extraction({ watchId: null, chatId: "c1" })] })));
    await waitFor(async () => expect((await itemRows())[0]).toHaveTextContent(/^ExtractionRetry the Linear syncOct 20/));
  });

  it("shows an open sighting with its issue key and title, with a link to Routing", async () => {
    renderApp(fakeClient(quiet({ sightings: async () => [sighting()] })));
    const [row] = await itemRows();
    expect(row).toHaveTextContent(/^SightingWT-30: Show the new issues in the inbox/);
    expect(within(row!).getByRole("link")).toHaveAttribute("href", "/inbox/routing");
  });

  it("shows an unfiled extraction with its title and its watch, with a link to Extractions", async () => {
    renderApp(fakeClient(quiet({ allExtractions: async () => [extraction()], inProgress: async () => [inProgressWatch({ issue: "WT-12" })] })));
    await waitFor(async () => expect((await itemRows())[0]).toHaveTextContent(/^ExtractionRetry the Linear sync from WT-12/));
    const [row] = await itemRows();
    expect(within(row!).getByRole("link")).toHaveTextContent(/^Retry the Linear sync$/);
    expect(within(row!).getByRole("link")).toHaveAttribute("href", "/inbox/extractions");
  });

  it("shows no filed or dropped extraction", async () => {
    renderApp(fakeClient(quiet({ allExtractions: async () => [extraction({ status: "dropped" }), extraction({ id: "e2", status: "filed", issue: "WT-99" })] })));
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
  });

  it("shows a watch in progress whose latest run failed, with a link to the watch, and no other watch", async () => {
    renderApp(
      fakeClient(
        quiet({
          inProgress: async () => [
            inProgressWatch({ id: "w1", issue: "WT-12", latestRun: run({ status: "failed", updatedAt: "2026-10-20T10:06:00.000Z" }) }),
            inProgressWatch({ id: "w2", issue: "WT-13", latestRun: run({ id: "r2", watchId: "w2", status: "running" }) }),
            inProgressWatch({ id: "w3", issue: "WT-14", latestRun: null }),
          ],
        }),
      ),
    );
    const rows = await itemRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent(/^WatchWT-12: Run failed/);
    expect(within(rows[0]!).getByRole("link")).toHaveAttribute("href", "/watches/w1");
    expect(rows[0]!.querySelector("time")).toHaveAttribute("dateTime", "2026-10-20T10:06:00.000Z");
  });

  it("shows the items oldest first, by the time that each one opened", async () => {
    renderApp(
      fakeClient(
        quiet({
          sightings: async () => [sighting({ createdAt: "2026-10-20T10:03:00.000Z" })],
          open: async () => [question({ createdAt: "2026-10-20T10:05:00.000Z" })],
          allExtractions: async () => [extraction({ createdAt: "2026-10-20T10:01:00.000Z" })],
          allAsks: async () => [ask({ createdAt: "2026-10-20T10:04:00.000Z" })],
          inProgress: async () => [inProgressWatch({ latestRun: run({ status: "failed", updatedAt: "2026-10-20T10:02:00.000Z" }) })],
        }),
      ),
    );
    await waitFor(async () => expect(await itemRows()).toHaveLength(5));
    expect((await itemRows()).map((r) => r.querySelector(".needs-kind")!.textContent)).toEqual([
      "Extraction",
      "Watch",
      "Sighting",
      "Ask",
      "Question",
    ]);
  });
});

describe("the warnings of Needs you", () => {
  it("shows the warnings above the items", async () => {
    renderApp(fakeClient(quiet({ sightings: async () => [sighting()], syncStatus: async () => ({ lastSyncAt: null }) })));
    const items = await within(page()).findByRole("list", { name: "Items" });
    const warnings = await within(page()).findByRole("list", { name: "Warnings" });
    expect(warnings.compareDocumentPosition(items) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("warns, with no link, when a team has no issue sync yet", async () => {
    renderApp(fakeClient(quiet({ syncStatus: async () => ({ lastSyncAt: null }) })));
    await warningTexts(["Issue sync of WT: no sync yet."]);
    expect(within((await warningRows())[0]!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("warns, with the time and no link, when the last issue sync of a team is older than 10 minutes", async () => {
    const at = ago(11 * 60_000);
    renderApp(fakeClient(quiet({ syncStatus: async () => ({ lastSyncAt: at }) })));
    await warningTexts(["Issue sync of WT: last 11 minutes ago."]);
    const [row] = await warningRows();
    expect(within(row!).queryByRole("link")).not.toBeInTheDocument();
    expect(within(row!).getByText("11 minutes ago")).toHaveAttribute("dateTime", at);
  });

  it("does not warn when the last issue sync is 9 minutes old", async () => {
    renderApp(fakeClient(quiet({ syncStatus: async () => ({ lastSyncAt: ago(9 * 60_000) }) })));
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
  });

  it("does not warn when the last issue sync is exactly 10 minutes old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    renderApp(fakeClient(quiet({ syncStatus: async () => ({ lastSyncAt: "2026-10-20T11:50:00.000Z" }) })));
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
  });

  it("loads the issue sync of each team, and names the team", async () => {
    const client = fakeClient(
      quiet({
        runners: async () => [runner("NS"), runner("WT")],
        syncStatus: async ({ team }) => ({ lastSyncAt: team === "NS" ? null : ago(60_000) }),
      }),
    );
    renderApp(client);
    await warningTexts(["Issue sync of NS: no sync yet."]);
    expect(client.issues.syncStatus).toHaveBeenCalledWith({ team: "NS" });
    expect(client.issues.syncStatus).toHaveBeenCalledWith({ team: "WT" });
  });

  const reason = "the claimed run does not parse";
  // Each case of the runner row that warns: the client, and the text of the warning on the page.
  const runnerCases: [string, Overrides, string][] = [
    ["no lease", { runners: async () => [runner("WT", {}, null)] }, "WT: No runner holds the lease."],
    ["a lease that ended", { runners: async () => [runner("WT", {}, { ...held(), expiresAt: ago(1000) })] }, "WT: No runner holds the lease."],
    ["an older contract", { runners: async () => [runner("WT", { contract: "6" })] }, "WT: The runner has an older contract and claims no run."],
    [
      "a skipped checkout",
      { checkout: async () => ({ report: checkoutReport({ status: "skipped", behind: 2, reason: "dirty" }) }) },
      "WT: Checkout not updated: dirty.",
    ],
    ["no checkout report", { checkout: async () => ({ report: null }) }, "WT: No checkout report from the runner."],
    ["an old checkout report", { checkout: async () => ({ report: checkoutReport({ reportedAt: ago(5 * 60_000) }) }) }, "WT: No checkout report from the runner."],
    [
      "a disk below the limit",
      { disk: async () => ({ report: diskReport({ held: true, disks: [{ path: "/", free: 1 * GIB, size: 100 * GIB, error: null }] }) }) },
      "WT: No run starts: / has less than 5.0 GiB free.",
    ],
    [
      "an unread disk",
      { disk: async () => ({ report: diskReport({ disks: [{ path: "/var/lib/docker", free: null, size: null, error: "timeout" }] }) }) },
      "WT: The runner could not read /var/lib/docker (timeout).",
    ],
    ["no disk report", { disk: async () => ({ report: null }) }, "WT: No disk report from the runner."],
    [
      "a claim stop",
      { runners: async () => [runner("WT", { claimStop: { reason, since: ago(60_000), retryAt: ago(-60_000) } })] },
      `WT: The runner stopped claiming runs: ${reason}.`,
    ],
    [
      "a usage-limit pause",
      { runners: async () => [runner("WT", { usageLimit: { since: ago(60_000), resetsAt: ago(-2 * 60 * 60_000), limit: null } })] },
      "WT: The runner is paused at a Claude usage limit. Resets in 2 hours.",
    ],
    [
      "a usage limit past its reset",
      { runners: async () => [runner("WT", { usageLimit: { since: ago(2 * 60 * 60_000), resetsAt: ago(60_000), limit: null } })] },
      "WT: The Claude usage limit was due to reset. Reset 1 minute ago.",
    ],
  ];

  it.each(runnerCases)("warns of %s, with a link to the Ops page of the team", async (_, over, text) => {
    renderApp(fakeClient(quiet(over)));
    await warningTexts([text]);
    const [row] = await warningRows();
    expect(within(row!).getByRole("link")).toHaveAttribute("href", "/ops?team=WT");
    expect(within(row!).getByRole("link")).toHaveTextContent(text);
  });

  it("names the team of the runner in its warning, and links to the Ops page of that team", async () => {
    renderApp(fakeClient(quiet({ runners: async () => [runner("NS", {}, null), runner("WT")] })));
    await warningTexts(["NS: No runner holds the lease."]);
    expect(within((await warningRows())[0]!).getByRole("link")).toHaveAttribute("href", "/ops?team=NS");
  });

  // The runner row on the Ops page and Needs you use the same warning tests. Each case warns on one line of the row and
  // in one warning of the page. A case of no warning, and the cases at the edge of the age of a report, warn in
  // neither.
  describe("the runner row and the page warn in the same runner cases", () => {
    const rowWarnings = () =>
      screen.getByRole("list", { name: "Runners" }).querySelectorAll(".runner-head.runner-warn, .checkout-state.checkout-warn").length;
    const pageWarnings = () =>
      within(page())
        .queryAllByRole("link")
        .filter((l) => l.getAttribute("href") === "/ops?team=WT").length;
    const quietCases: [string, Overrides][] = [
      ["no warning", {}],
      ["a checkout report 4 minutes 59 seconds old", { checkout: async () => ({ report: checkoutReport({ reportedAt: ago(4 * 60_000 + 59_000) }) }) }],
      ["a disk report 4 minutes 59 seconds old", { disk: async () => ({ report: diskReport({ reportedAt: ago(4 * 60_000 + 59_000) }) }) }],
    ];

    it.each(runnerCases)("both warn of %s", async (_, over) => {
      const ops = renderApp(fakeClient(quiet(over)), "/ops");
      await waitFor(() => expect(rowWarnings()).toBe(1));
      ops.unmount();
      renderApp(fakeClient(quiet(over)));
      await waitFor(() => expect(pageWarnings()).toBe(1));
    });

    it.each(quietCases)("neither warns with %s", async (_, over) => {
      const ops = renderApp(fakeClient(quiet(over)), "/ops");
      const rows = within(screen.getByRole("list", { name: "Runners" }));
      await rows.findByText(/holds the lease/);
      await rows.findByText(/^Checkout at/);
      await rows.findByText("No disk is below the limit.");
      expect(rowWarnings()).toBe(0);
      ops.unmount();
      renderApp(fakeClient(quiet(over)));
      expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
      expect(pageWarnings()).toBe(0);
    });
  });

  it.each([
    ["sightings", { sightings: down }],
    ["questions", { open: down }],
    ["extractions", { allExtractions: down }],
    ["asks", { allAsks: down }],
    ["watches in progress", { inProgress: down }],
    ["runners", { runners: down }],
    ["version of the api", { health: down }],
    ["checkout of WT", { checkout: down }],
    ["disks of WT", { disk: down }],
    ["issue sync of WT", { syncStatus: down }],
  ] as [string, Overrides][])("says Could not load the %s, with no link, when its first load fails", async (part, over) => {
    renderApp(fakeClient(quiet(over)));
    await warningTexts([`Could not load the ${part}.`]);
    expect(within((await warningRows())[0]!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps the items of the last load when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings: () => Promise<ReturnType<typeof sighting>[]> = async () => [sighting()];
    renderApp(fakeClient(quiet({ sightings: () => sightings() })));
    expect(await itemRows()).toHaveLength(1);
    sightings = down;
    await reload();
    await warningTexts(["Could not load the sightings."]);
    expect(texts(await itemRows())[0]).toMatch(/^SightingWT-30: Show the new issues in the inbox/);
  });

  it("does not blame the runner for an old report when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let checkout = async () => ({ report: checkoutReport({ reportedAt: ago(4 * 60_000) }) });
    renderApp(fakeClient(quiet({ checkout: () => checkout() })));
    await within(page()).findByText("Nothing needs you.");
    checkout = down;
    await reload(2 * 60_000);
    await warningTexts(["Could not load the checkout of WT."]);
  });

  it("does not blame the issue sync for an old last sync when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let syncStatus = async () => ({ lastSyncAt: ago(9 * 60_000) });
    renderApp(fakeClient(quiet({ syncStatus: () => syncStatus() })));
    await within(page()).findByText("Nothing needs you.");
    syncStatus = down;
    await reload(2 * 60_000);
    await warningTexts(["Could not load the issue sync of WT."]);
  });

  it("does not blame the runner for an old disk report when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let disk = async () => ({ report: diskReport({ reportedAt: ago(4 * 60_000) }) });
    renderApp(fakeClient(quiet({ disk: () => disk() })));
    await within(page()).findByText("Nothing needs you.");
    disk = down;
    await reload(2 * 60_000);
    await warningTexts(["Could not load the disks of WT."]);
  });

  it("does not say that no runner holds the lease when a refresh of the runners fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let runners = async () => [runner("WT")];
    renderApp(fakeClient(quiet({ runners: () => runners() })));
    await within(page()).findByText("Nothing needs you.");
    runners = down;
    await reload(2 * 60_000);
    await warningTexts(["Could not load the runners."]);
  });
});

describe("the new count on Needs you", () => {
  it("announces nothing when the page opens, then the new count when a live update adds an item or a warning", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting()];
    let checkout = checkoutReport();
    const client = fakeClient(quiet({ sightings: async () => sightings, checkout: async () => ({ report: checkout }) }));
    renderApp(client);
    expect(await itemRows()).toHaveLength(1);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();

    sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    await reload();
    expect(await within(status).findByText("2 open items, 1 new.")).toBeInTheDocument();

    checkout = checkoutReport({ status: "skipped", behind: 1, reason: "dirty" });
    await reload();
    expect(await within(status).findByText("3 open items, 1 new.")).toBeInTheDocument();
    // Only the count is in the status, not the text of the rows.
    expect(status).not.toHaveTextContent(/dirty|WT-31/);
  });

  it("announces a failed watch again when a new run of it fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let latestRun = run({ status: "failed" });
    const client = fakeClient(quiet({ inProgress: async () => [inProgressWatch({ latestRun })] }));
    renderApp(client);
    expect(await itemRows()).toHaveLength(1);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    latestRun = run({ id: "r2", status: "running" });
    await reload();
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
    latestRun = run({ id: "r2", status: "failed" });
    await reload();
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  it("announces a failed watch again when a new run of it fails between two loads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let latestRun = run({ status: "failed" });
    const client = fakeClient(quiet({ inProgress: async () => [inProgressWatch({ latestRun })] }));
    renderApp(client);
    expect(await itemRows()).toHaveLength(1);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    latestRun = run({ id: "r2", status: "failed" });
    await reload();
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  it("announces a claim stop again when a new stop starts between two loads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let since = ago(60_000);
    const client = fakeClient(
      quiet({ runners: async () => [runner("WT", { claimStop: { reason: "The disk is full", since, retryAt: ago(-60_000) } })] }),
    );
    renderApp(client);
    await warningTexts(["WT: The runner stopped claiming runs: The disk is full."]);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    since = ago(1_000);
    await reload();
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  it("announces the warning of the lease again when the lease ends again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let lease: RunnerState["lease"] = null;
    const client = fakeClient(quiet({ runners: async () => [runner("WT", {}, lease)] }));
    renderApp(client);
    await warningTexts(["WT: No runner holds the lease."]);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    lease = held();
    await reload();
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
    lease = null;
    await reload();
    await warningTexts(["WT: No runner holds the lease."]);
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  // A state of the runner that ends and comes again: the client with the state, and the text of its warning.
  const heldDisk = diskReport({ held: true, disks: [{ path: "/", free: 1 * GIB, size: 100 * GIB, error: null }] });
  const skipped = checkoutReport({ status: "skipped", behind: 2, reason: "dirty" });
  it.each([
    ["a held disk", "disk", { report: heldDisk }, { report: diskReport() }, "WT: No run starts: / has less than 5.0 GiB free."],
    ["a skipped checkout", "checkout", { report: skipped }, { report: checkoutReport() }, "WT: Checkout not updated: dirty."],
  ] as const)("announces the warning of %s again when it ends and comes again", async (_, part, on, off, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state: object = on;
    const client = fakeClient(quiet({ [part]: async () => state }));
    renderApp(client);
    await warningTexts([text]);
    const status = within(page()).getByRole("status", { name: "New items" });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    state = off;
    await reload();
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
    state = on;
    await reload();
    await warningTexts([text]);
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  it("announces the warning of a failed load again when the load fails, works and fails again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings: () => Promise<ReturnType<typeof sighting>[]> = down;
    const client = fakeClient(quiet({ sightings: () => sightings() }));
    renderApp(client);
    await warningTexts(["Could not load the sightings."]);
    const status = within(page()).getByRole("status", { name: "New items" });
    await waitFor(() => expect(client.disk.get).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(status).toBeEmptyDOMElement();
    sightings = async () => [];
    await reload();
    expect(await within(page()).findByText("Nothing needs you.")).toBeInTheDocument();
    sightings = down;
    await reload();
    await warningTexts(["Could not load the sightings."]);
    expect(await within(status).findByText("1 open item, 1 new.")).toBeInTheDocument();
  });

  it("announces nothing when a live update takes an item out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sightings = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
    renderApp(fakeClient(quiet({ sightings: async () => sightings })));
    expect(await itemRows()).toHaveLength(2);
    const status = within(page()).getByRole("status", { name: "New items" });
    const added = watchAdditions(status);
    sightings = [sighting()];
    await reload();
    await waitFor(async () => expect(await itemRows()).toHaveLength(1));
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });
});
