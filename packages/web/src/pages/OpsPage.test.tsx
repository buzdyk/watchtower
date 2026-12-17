import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, within } from "@testing-library/react";
import {
  type CheckoutReport,
  type DiskReport,
  type Health,
  type OpsState,
  type ReleaseListItem,
  type Run,
  type RunnerDrain,
  type RunnerReport,
  type RunnerState,
  SUPERVISOR_STALE_MS,
} from "@watchtower/contract";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesProvider } from "../changes.tsx";
import { ClientProvider } from "../client.tsx";
import { RunnersProvider } from "../runners.tsx";
import { run, runnerState, stackRow, stackRun, stacks } from "../test/fixtures.ts";
import { mockClipboard } from "../test/clipboard.ts";
import { OpsPage, RELEASES_PAGE } from "./OpsPage.tsx";
import { STACK_REPORT_LIMIT_MS } from "./RunCard.tsx";
import { changes, fakeClient, InTeam, reload, renderApp, setupUser, view, type View } from "../test/render.tsx";
import { formatRelative } from "../time.ts";
import { CLOCK_MS, FALLBACK_LOAD_MS } from "../useLive.ts";
import { expectSmallIcons, expectWatchIcon } from "../test/iconLinks.ts";

const page = (v: View) => v.getByRole("region", { name: "Ops" });
const side = (v: View) => v.getByRole("navigation", { name: "Main" });
const card = (v: View, name: string) => within(page(v)).getByRole("article", { name });
// The status of the starts. The runner rows above it have statuses of their own.
const announcement = (v: View) => page(v).querySelector<HTMLElement>(".visually-hidden[role=status]")!;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const LABELS = ["Restart the runner", "Pull main", "Docker up"];
// The rows of runner, pull and up are in the Commands tab. The Release button is in the Releases tab, the default.
const COMMANDS = "/ops?tab=commands";
const STACKS = "/ops?tab=stacks";
const HEALTH = "/ops?tab=health";
// The line of a drain with stopAt.
const STOPPED = "Stopped. The op ends with no restart. Force removes the record, and an op that still waits restarts at once.";

const op = (overrides: Partial<Run>): Run =>
  run({ id: "op1", watchId: "w9", issue: null, kind: "ops", opsAction: "pull", status: "done", ...overrides });

const ops = (overrides: Partial<OpsState> = {}): OpsState => ({
  supervisor: { pid: 42, reportedAt: ago(30_000) },
  last: { runner: null, pull: null, up: null, release: null },
  ...overrides,
});

const buttons = async (v: View) => {
  await within(page(v)).findByRole("list", { name: "Ops actions" });
  return LABELS.map((name) => within(card(v, name)).getByRole("button", { name }));
};

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

// A done release has number 1 by default. A running or failed release has no number.
const release = (overrides: Partial<ReleaseListItem>): ReleaseListItem => ({
  id: "r1",
  runId: "op1",
  team: "WT",
  status: "done",
  sha: SHA,
  prevSha: null,
  failedStep: null,
  prs: [],
  commits: [],
  prsError: null,
  testFailures: [],
  startedAt: "2026-11-01T10:00:00.000Z",
  finishedAt: "2026-11-01T10:05:00.000Z",
  number: (overrides.status ?? "done") === "done" ? 1 : null,
  tag: null,
  githubUrl: null,
  commentedIssues: [],
  publishedAt: null,
  publishError: null,
  summary: null,
  ...overrides,
});

const releaseList = (v: View) => within(page(v)).findByRole("list", { name: "Releases" });
const releasesPanel = (v: View) => within(page(v)).findByRole("tabpanel", { name: "Releases" });
const releaseButton = async (v: View) => within(await releasesPanel(v)).findByRole("button", { name: "Release" });
const tab = (v: View, name: string) => within(page(v)).getByRole("tab", { name });
// A release with nothing to show is one line, named by its status, SHA and date. A full row is named
// "Release <sha>, <status>".
const isLine = (row: HTMLElement) => within(row.parentElement!).queryByRole("article", { name: /^Release / }) === null;

afterEach(() => {
  vi.useRealTimers();
});

describe("ops page", () => {
  it("has a nav link Ops before Metrics and Settings, with no icon", async () => {
    const v = view(fakeClient(), "/");
    const links = within(side(v)).getAllByRole("link").map((l) => l.textContent);
    expect(links.slice(links.indexOf("Ops"))).toEqual(["Ops", "Metrics", "Settings"]);
    expect(within(side(v)).getByRole("link", { name: "Ops" }).querySelector("svg")).toBeNull();
    expect(within(side(v)).getByRole("link", { name: "Ops" })).toHaveAttribute("href", "/wt/ops");
  });

  it("shows a card with a button for each action, enabled while the supervisor reports", async () => {
    const v = view(fakeClient({ ops: async () => ops() }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeEnabled();
    expect(within(page(v)).queryByText(/Supervisor not running/)).not.toBeInTheDocument();
  });

  it.each([
    ["no report", null],
    ["a report older than 2 minutes", { pid: 42, reportedAt: ago(2 * 60_000 + 5_000) }],
  ])("disables all buttons and says how to start the supervisor with %s", async (_, supervisor) => {
    const v = view(fakeClient({ ops: async () => ops({ supervisor }) }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    expect(within(page(v)).getByText(/Supervisor not running/)).toHaveTextContent("Supervisor not running: run make supervisor.");
    expect(within(page(v)).getByText(/Supervisor not running/)).toHaveAttribute("role", "status");
  });

  it("keeps the status of the supervisor line in the page, empty, before the first load", async () => {
    const v = view(fakeClient({ ops: () => new Promise(() => {}) }), COMMANDS);
    const line = await vi.waitFor(() => {
      const found = page(v).querySelector("p.ops-supervisor-none");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(line.querySelector("[role=status]")).toBeEmptyDOMElement();
    expect(line).toHaveTextContent(/^$/);
  });

  it("tells to start the devcontainer of another team again when its supervisor does not report", async () => {
    const v = view(fakeClient({ ops: async () => ops({ supervisor: null }), runners: async () => [runnerState("WT"), runnerState("NS")] }), "/ns/ops?tab=commands");
    const status = await within(await v.findByRole("region", { name: "Ops" })).findByText("Supervisor of NS not running: start its devcontainer again.");
    expect(status).toHaveAttribute("role", "status");
    expect(status.closest("p")).toHaveClass("checkout-state", "checkout-warn", "ops-supervisor");
  });

  it("gives the supervisor line the class that puts space under it, before the cards", async () => {
    // jsdom applies no CSS: the class is the part that a test can see.
    const v = view(fakeClient({ ops: async () => ops({ supervisor: null }) }), COMMANDS);
    const line = (await within(page(v)).findByText(/Supervisor not running/)).closest("p");
    expect(line).toHaveClass("ops-supervisor");
  });

  it("says that the buttons stay off until the report refreshes, and does not blame the supervisor, when the api fails until the report is old", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = ops();
    let load: () => Promise<OpsState> = async () => state;
    const v = view(fakeClient({ ops: () => load() }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeEnabled();
    load = () => Promise.reject(new Error("down"));
    await reload(SUPERVISOR_STALE_MS + FALLBACK_LOAD_MS);
    expect(within(page(v)).getByText("The buttons stay off until the supervisor report refreshes.")).toHaveAttribute("role", "status");
    expect(within(page(v)).queryByText("Could not refresh the supervisor report.")).not.toBeInTheDocument();
    expect(within(page(v)).getByRole("alert")).toHaveTextContent("Could not refresh. Showing the last data.");
    expect(within(page(v)).queryByText(/make supervisor/)).not.toBeInTheDocument();
    for (const button of await buttons(v)) expect(button).toBeDisabled();
  });

  it("disables all buttons when the report grows old, also when no load ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = ops({ supervisor: { pid: 42, reportedAt: ago(100_000) } });
    let load = async () => state;
    const v = view(fakeClient({ ops: () => load() }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeEnabled();
    load = () => new Promise(() => {});
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    expect(within(page(v)).getByText(/Supervisor not running/)).toHaveTextContent("Supervisor not running: run make supervisor.");
  });

  it("puts the warning of a report that grows old in the status that is already there", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = ops({ supervisor: { pid: 42, reportedAt: ago(0) } });
    let load = async () => state;
    const v = view(fakeClient({ ops: () => load() }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeEnabled();
    const line = page(v).querySelector("p.ops-supervisor-none");
    const status = line!.querySelector("[role=status]");
    expect(status).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    expect(line).toHaveTextContent(/^$/);
    expect(within(page(v)).queryByText(/Last report/)).not.toBeInTheDocument();
    load = () => new Promise(() => {});
    await act(() => vi.advanceTimersByTimeAsync(SUPERVISOR_STALE_MS + 1_000));
    expect(status).toBeInTheDocument();
    expect(status).toHaveTextContent(/^Supervisor not running: run make supervisor\.$/);
    expect(line).toHaveClass("checkout-state", "checkout-warn", "ops-supervisor");
    expect(line).not.toHaveClass("ops-supervisor-none");
    expect(line).toHaveTextContent(/Last report/);
  });

  it.each(["queued", "running", "waiting", "interrupted"] as const)("disables all buttons while an op is %s", async (status) => {
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status }), up: null, release: null } }) }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeDisabled();
  });

  it.each(["done", "failed"] as const)("enables all buttons when the last op is %s", async (status) => {
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status }), up: null, release: null } }) }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeEnabled();
  });

  it("disables the button of the follow-up when the supervisor has no report", async () => {
    const v = view(fakeClient({ ops: async () => ops({ supervisor: null, last: { runner: null, pull: op({ opsFollowUp: "up" }), up: null, release: null } }) }), COMMANDS);
    await buttons(v);
    expect(within(card(v, "Pull main")).getByRole("button", { name: "Follow-up: Docker up" })).toBeDisabled();
  });

  it("loads again on a change of the runs, and enables the buttons when the op ends", async () => {
    let state = ops({ last: { runner: null, pull: op({ status: "running" }), up: null, release: null } });
    const v = view(fakeClient({ ops: async () => state }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    state = ops({ last: { runner: null, pull: op({ status: "done" }), up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Docker up")).findByRole("button", { name: "Docker up" })).toBeEnabled();
  });

  it("disables all buttons while an op is active, and shows its status", async () => {
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status: "running" }), up: null, release: null } }) }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    expect(within(card(v, "Pull main")).getByText("running")).toHaveClass("badge-running");
  });

  it("shows the status, the summary and a link to the watch of the last op", async () => {
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: op({ opsAction: "runner", summary: "The runner restarted." }), pull: null, up: null, release: null } }) }), COMMANDS);
    await buttons(v);
    const runner = card(v, "Restart the runner");
    expect(within(runner).getByText("done")).toHaveClass("badge-done");
    expect(within(runner).getByText("The runner restarted.")).toBeInTheDocument();
    expectWatchIcon(runner, "Open the watch", "/watches/w9");
    expect(within(card(v, "Pull main")).getByText("No op yet.")).toBeInTheDocument();
  });

  it("keeps the paragraphs of the summary", async () => {
    const summary = "The runner restarted.\n\nThe runner reports again.";
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: op({ opsAction: "runner", summary }), pull: null, up: null, release: null } }) }), COMMANDS);
    await buttons(v);
    // jsdom applies no CSS: the class holds the white-space rule that keeps the paragraphs.
    const text = within(card(v, "Restart the runner")).getByText((_, el) => el?.textContent === summary && el.tagName === "P");
    expect(text).toHaveClass("run-summary");
  });

  it("shows the error of a failed op once when the summary is the error", async () => {
    const error = "git pull failed: the branch diverged.";
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status: "failed", summary: error, error }), up: null, release: null } }) }), COMMANDS);
    await buttons(v);
    expect(within(card(v, "Pull main")).getAllByText(error)).toHaveLength(1);
    expect(within(card(v, "Pull main")).getByText(error)).toHaveClass("run-error");
  });

  it("shows the reason of an interrupted op once, as the reason, when the summary is the reason", async () => {
    const error = "The supervisor stopped.";
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status: "interrupted", summary: error, error }), up: null, release: null } }) }), COMMANDS);
    await buttons(v);
    expect(within(card(v, "Pull main")).getAllByText(error)).toHaveLength(1);
    expect(within(card(v, "Pull main")).getByText(error)).toHaveClass("run-reason");
  });

  it("names the follow-up of the last op, and its button starts that action", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops({ last: { runner: null, pull: op({ summary: "Pulled 3 commits.", opsFollowUp: "up" }), up: null, release: null } }),
      startOps: async () => ({ started: true, run: op({ id: "op2", opsAction: "up", status: "queued" }) }),
    });
    const v = view(client, COMMANDS);
    await buttons(v);
    const pull = card(v, "Pull main");
    expect(within(pull).getByText("Follow-up: Docker up.")).toBeInTheDocument();
    await user.click(within(pull).getByRole("button", { name: "Follow-up: Docker up" }));
    expect(client.ops.start).toHaveBeenCalledWith({ action: "up", team: "WT" });
  });

  // A stop of the drain ends the release failed before its follow-up: the checkout keeps the pull (WT-997).
  it("shows the Follow-up button of a release that a person stopped", async ({ signal }) => {
    const user = setupUser(signal);
    const release = op({ opsAction: "release", status: "failed", summary: "Stopped by the user.", opsFollowUp: "up" });
    const client = fakeClient({
      ops: async () => ops({ last: { runner: null, pull: null, up: null, release } }),
      startOps: async () => ({ started: true, run: op({ id: "op2", opsAction: "up", status: "queued" }) }),
    });
    const v = view(client, "/ops");
    await releaseButton(v);
    const button = within(await releasesPanel(v)).getByRole("button", { name: "Follow-up: Docker up" });
    expect(button).toBeEnabled();
    await user.click(button);
    expect(client.ops.start).toHaveBeenCalledWith({ action: "up", team: "WT" });
  });

  it("does not name the follow-up when an op of the follow-up started after the last op", async () => {
    const pull = op({ opsFollowUp: "up", createdAt: "2026-10-20T10:00:00.000Z" });
    const up = op({ id: "op2", opsAction: "up", createdAt: "2026-10-20T10:05:00.000Z" });
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull, up, release: null } }) }), COMMANDS);
    await buttons(v);
    expect(within(card(v, "Pull main")).queryByText("Follow-up: Docker up.")).not.toBeInTheDocument();
    expect(within(card(v, "Pull main")).queryByRole("button", { name: "Follow-up: Docker up" })).not.toBeInTheDocument();
  });

  it("sends only the action and the team, and disables the buttons while the new op is active", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops(),
      startOps: async () => ({ started: true, run: op({ opsAction: "runner", status: "queued" }) }),
    });
    const v = view(client, COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(client.ops.start).toHaveBeenCalledTimes(1);
    expect(client.ops.start.mock.calls[0]).toEqual([{ action: "runner", team: "WT" }]);
    expect(Object.keys(client.ops.start.mock.calls[0]![0])).toEqual(["action", "team"]);
    expect(await within(card(v, "Restart the runner")).findByText("queued")).toBeInTheDocument();
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    expect(announcement(v)).toHaveTextContent("Restart the runner started.");
  });

  it("changes the announcement on a second start of the same action, so that a screen reader reads it again", async ({ signal }) => {
    const user = setupUser(signal);
    let state = ops();
    let finish: (value: { started: boolean; run: Run }) => void = () => {};
    const started = { started: true, run: op({ opsAction: "runner", status: "queued" }) };
    const client = fakeClient({
      ops: async () => state,
      startOps: vi.fn().mockResolvedValueOnce(started).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))),
    });
    const v = view(client, COMMANDS);
    await user.click((await buttons(v))[0]!);
    expect(await within(page(v)).findByText("Restart the runner started.")).toHaveAttribute("role", "status");
    state = ops({ last: { runner: op({ opsAction: "runner", status: "done" }), pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("done")).toBeInTheDocument();
    await user.click((await buttons(v))[0]!);
    expect(announcement(v)).toBeEmptyDOMElement();
    await act(async () => finish(started));
    expect(announcement(v)).toHaveTextContent("Restart the runner started.");
  });

  it("shows the active op on a 409", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops(),
      startOps: async () => ({ started: false, run: op({ opsAction: "pull", status: "waiting" }) }),
    });
    const v = view(client, COMMANDS);
    const [, , up] = await buttons(v);
    await user.click(up!);
    expect(await within(card(v, "Pull main")).findByText("waiting")).toHaveClass("badge-waiting");
    expectWatchIcon(card(v, "Pull main"), "Open the watch", "/watches/w9");
    expect(announcement(v)).toHaveTextContent("Pull main is active. Wait until it ends.");
    for (const button of await buttons(v)) expect(button).toBeDisabled();
  });

  it("starts the announcement with a capital letter when the op has no action", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops(),
      startOps: async () => ({ started: true, run: op({ opsAction: null, status: "queued" }) }),
    });
    const v = view(client, COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByText("An op started.")).toHaveAttribute("role", "status");
  });

  it("shows the error of a failed start, and keeps the buttons", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ ops: async () => ops(), startOps: () => Promise.reject(new Error("api down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: api down");
    expect(runner).toBeEnabled();
  });

  it("gives the focus back to the start button when the start fails", async ({ signal }) => {
    const user = setupUser(signal);
    // A browser moves the focus from the disabled button to the body. jsdom does not, so the stub does it.
    const startOps = () => {
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      return Promise.reject(new Error("api down"));
    };
    const v = view(fakeClient({ ops: async () => ops(), startOps }), COMMANDS);
    const [runner] = await buttons(v);
    runner!.focus();
    await user.keyboard("{Enter}");
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: api down");
    expect(document.activeElement).toBe(runner);
  });

  it("removes the error of a failed start when a load shows an op of that action made after the press", async ({ signal }) => {
    const user = setupUser(signal);
    let state = ops({ last: { runner: op({ opsAction: "runner", createdAt: ago(60_000) }), pull: null, up: null, release: null } });
    const v = view(fakeClient({ ops: async () => state, startOps: () => Promise.reject(new Error("network down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: network down");
    state = ops({ last: { runner: op({ id: "op2", opsAction: "runner", status: "running", createdAt: new Date(Date.now() + 1_000).toISOString() }), pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("running")).toBeInTheDocument();
    expect(within(page(v)).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the error of a failed start when a load shows only the op from before the press", async ({ signal }) => {
    const user = setupUser(signal);
    const createdAt = ago(60_000);
    let state = ops({ last: { runner: op({ opsAction: "runner", createdAt }), pull: null, up: null, release: null } });
    const v = view(fakeClient({ ops: async () => state, startOps: () => Promise.reject(new Error("network down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: network down");
    state = ops({ last: { runner: op({ opsAction: "runner", summary: "Loaded again.", createdAt }), pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("Loaded again.")).toBeInTheDocument();
    expect(within(page(v)).getByRole("alert")).toHaveTextContent("Could not start the op: network down");
  });

  it("keeps the error of a failed start when the card showed no op and a load shows no op", async ({ signal }) => {
    const user = setupUser(signal);
    let state = ops();
    const v = view(fakeClient({ ops: async () => state, startOps: () => Promise.reject(new Error("network down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: network down");
    state = ops({ last: { runner: null, pull: op({ summary: "Loaded again." }), up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Pull main")).findByText("Loaded again.")).toBeInTheDocument();
    expect(within(card(v, "Restart the runner")).getByText("No op yet.")).toBeInTheDocument();
    expect(within(page(v)).getByRole("alert")).toHaveTextContent("Could not start the op: network down");
  });

  it("removes the error of a failed start when the card showed no op and a load shows an op of that action", async ({ signal }) => {
    const user = setupUser(signal);
    let state = ops();
    const v = view(fakeClient({ ops: async () => state, startOps: () => Promise.reject(new Error("network down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: network down");
    // The server time of the op is before the browser time of the press: the check does not use the browser clock.
    state = ops({ last: { runner: op({ opsAction: "runner", status: "running", createdAt: ago(60_000) }), pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("running")).toBeInTheDocument();
    expect(within(page(v)).queryByRole("alert")).not.toBeInTheDocument();
  });

  it.for([
    ["behind", -10 * 60_000],
    ["ahead of", 10 * 60_000],
  ] as const)("compares server times only, when the browser clock runs %s the server clock", async ([, skew], { signal }) => {
    const server = Date.parse("2026-10-20T10:00:00.000Z");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(server + skew);
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    // The supervisor staleness check uses the browser clock, so the report time comes from that clock.
    const supervisor = { pid: 42, reportedAt: ago(30_000) };
    const shown = op({ opsAction: "runner", createdAt: new Date(server - 60_000).toISOString() });
    let state = ops({ supervisor, last: { runner: shown, pull: null, up: null, release: null } });
    const v = view(fakeClient({ ops: async () => state, startOps: () => Promise.reject(new Error("network down")) }), COMMANDS);
    const [runner] = await buttons(v);
    await user.click(runner!);
    expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not start the op: network down");
    state = ops({ supervisor, last: { runner: { ...shown, summary: "Loaded again." }, pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("Loaded again.")).toBeInTheDocument();
    expect(within(page(v)).getByRole("alert")).toHaveTextContent("Could not start the op: network down");
    const next = op({ id: "op2", opsAction: "runner", status: "running", createdAt: new Date(server).toISOString() });
    state = ops({ supervisor, last: { runner: next, pull: null, up: null, release: null } });
    await act(async () => changes.change("runs"));
    expect(await within(card(v, "Restart the runner")).findByText("running")).toBeInTheDocument();
    expect(within(page(v)).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("loads again on a change of the supervisor report", async () => {
    let state = ops({ supervisor: null });
    const v = view(fakeClient({ ops: async () => state }), COMMANDS);
    for (const button of await buttons(v)) expect(button).toBeDisabled();
    state = ops();
    await act(async () => changes.change("supervisor_report"));
    expect(await within(page(v)).findByRole("button", { name: "Pull main" })).toBeEnabled();
  });

  it("presses Release and sends POST /ops with the action release and the team, and nothing else", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops(),
      startOps: async () => ({ started: true, run: op({ opsAction: "release", status: "queued" }) }),
    });
    const v = view(client, "/ops");
    await user.click(await releaseButton(v));
    expect(client.ops.start).toHaveBeenCalledWith({ action: "release", team: "WT" });
    expect(await within(page(v)).findByText("Release started.")).toHaveAttribute("role", "status");
    // The tab does not show the last op: the release list shows each release.
    expect(within(await releasesPanel(v)).queryByText("queued")).not.toBeInTheDocument();
  });

  // The tab shows no last op: the release list shows each release.
  it("shows no last op, summary or error of the last release in the Releases tab", async () => {
    const last = op({ opsAction: "release", status: "failed", summary: "Released a1b2c3d.\nThe health is bad.", error: "op_health: unhealthy" });
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }) }), "/ops");
    await releaseButton(v);
    const row = within(await releasesPanel(v));
    expect(row.queryByText("Last op")).not.toBeInTheDocument();
    expect(row.queryByText(/Released a1b2c3d/)).not.toBeInTheDocument();
    expect(row.queryByText("op_health: unhealthy")).not.toBeInTheDocument();
    expect(row.queryByRole("link", { name: "Open the watch" })).not.toBeInTheDocument();
  });

  it('shows no "No op yet." line in the Releases tab when the release has no op', async () => {
    const v = view(fakeClient({ ops: async () => ops() }), "/ops");
    await releaseButton(v);
    expect(within(await releasesPanel(v)).queryByText("No op yet.")).not.toBeInTheDocument();
  });

  // The tab name says Releases: the tab has no card or heading that says it again (WT-960).
  it("shows one Release button in the style of the New chat card, above the list, with no Release heading or card", async () => {
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({})] }), "/ops");
    const button = await releaseButton(v);
    const panel = within(await releasesPanel(v));
    expect(button).toHaveClass("start-card");
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(panel.getAllByRole("button", { name: "Release" })).toHaveLength(1);
    expect(panel.queryByRole("heading", { name: /^Releases?$/ })).not.toBeInTheDocument();
    expect(panel.queryByRole("article", { name: "Release" })).not.toBeInTheDocument();
    const list = await panel.findByRole("list", { name: "Releases" });
    expect(button.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("disables the Release button while the supervisor is down", async () => {
    const v = view(fakeClient({ ops: async () => ops({ supervisor: null }) }), "/ops");
    expect(await releaseButton(v)).toBeDisabled();
  });

  it("disables the Release button and the buttons of the Commands tab while a release is running", async () => {
    const client = fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: op({ opsAction: "release", status: "running" }) } }) });
    expect(await releaseButton(view(client, "/ops"))).toBeDisabled();
    for (const button of await buttons(view(client, COMMANDS))) expect(button).toBeDisabled();
  });

  it("disables the Release button while an op of the Commands tab is active", async () => {
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: op({ status: "running" }), up: null, release: null } }) }), "/ops");
    expect(await releaseButton(v)).toBeDisabled();
  });

  it("lists the done, failed and running releases, newest first, with the PRs and a link to the watch", async () => {
    const releases = [
      release({ id: "r3", runId: "op3", status: "running", sha: null, finishedAt: null, startedAt: "2026-11-01T12:00:00.000Z" }),
      release({
        id: "r2",
        runId: "op2",
        status: "failed",
        sha: "ffeeddccbbaa99887766554433221100ffeeddcc",
        failedStep: "make up",
        startedAt: "2026-11-01T11:00:00.000Z",
        finishedAt: "2026-11-01T11:02:00.000Z",
      }),
      release({
        prs: [
          { number: 281, title: "Add the release", url: "https://github.com/o/r/pull/281", issue: "WT-639" },
          { number: 280, title: "A PR with no watch", url: "https://github.com/o/r/pull/280", issue: null },
        ],
      }),
    ];
    const client = fakeClient({ ops: async () => ops(), releases: async () => releases });
    const v = view(client, "/ops");
    const rows = within(await releaseList(v)).getAllByRole("article");
    const [running, failed, done] = rows as [HTMLElement, HTMLElement, HTMLElement];
    // The name of a full card gives the short SHA and the status. A failed release with no PRs is one line, which keeps
    // its status and its SHA.
    expect(running).toHaveAccessibleName("Release no SHA yet, running");
    expect(isLine(failed)).toBe(true);
    expect(done).toHaveAccessibleName("Release a1b2c3d, done");
    expect(within(running).queryByText(/^(running|No SHA yet|Started|Ended)/)).not.toBeInTheDocument();
    expectWatchIcon(running, "Open the watch", "/runs/op3");

    expect(within(failed).getByText("failed")).toHaveClass("badge-failed");
    expect(within(failed).getByText("ffeeddc")).toHaveAttribute("title", "ffeeddccbbaa99887766554433221100ffeeddcc");
    expect(within(failed).getByText("Failed at make up: no cause recorded. Open the watch for the cause.")).toHaveClass("run-error");
    expectWatchIcon(failed, "Open the watch", "/runs/op2");

    expect(within(done).queryByText(/^Failed/)).not.toBeInTheDocument();
    const prs = within(within(done).getByRole("list", { name: "PRs" })).getAllByRole("listitem");
    expect(prs.map((pr) => pr.textContent)).toEqual(["#281 Add the release WT-639", "#280 A PR with no watch No issue"]);
    expect(within(prs[0]!).getByRole("link", { name: "#281" })).toHaveAttribute("href", "https://github.com/o/r/pull/281");
    expect(within(prs[0]!).getByRole("link", { name: "WT-639" })).toHaveAttribute("href", "/issues/WT-639");
    expectWatchIcon(done, "Open the watch", "/runs/op1");
  });

  it("shows the tag, the link to the GitHub release and the publish state of each done release", async () => {
    const url = (n: number) => `https://github.com/o/r/releases/tag/release-${n}`;
    const releases = [
      release({ id: "r4", runId: "op4", status: "failed", failedStep: "make up" }),
      release({ id: "r3", runId: "op3", number: 3, publishError: "GitHub: 502 Bad Gateway" }),
      release({ id: "r2", runId: "op2", number: 2, tag: "release-2", githubUrl: url(2) }),
      release({ tag: "release-1", githubUrl: url(1), publishedAt: "2026-11-01T10:06:00.000Z" }),
    ];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const [failed, error, publishing, published] = within(await releaseList(v)).getAllByRole("article") as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];

    expect(within(published).getByRole("link", { name: "release-1" })).toHaveAttribute("href", url(1));
    expect(within(published).getByText("published")).toHaveClass("badge-published");
    expect(within(published).getByText(/^Published/).querySelector("time")).toHaveAttribute("dateTime", "2026-11-01T10:06:00.000Z");

    expect(within(publishing).getByRole("link", { name: "release-2" })).toHaveAttribute("href", url(2));
    expect(within(publishing).getByText("publishing")).toHaveClass("badge-publishing");
    expect(within(publishing).queryByText(/^Published/)).not.toBeInTheDocument();

    // No GitHub release yet: the tag has no link.
    expect(within(error).getByText("release-3")).not.toHaveAttribute("href");
    expect(within(error).queryByRole("link", { name: "release-3" })).not.toBeInTheDocument();
    expect(within(error).getByText("publish failed")).toHaveClass("badge-publish-failed");
    expect(within(error).getByText("GitHub: 502 Bad Gateway")).toHaveClass("run-error");
    // The only button is the copy button of the SHA.
    expect(within(error).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy SHA"]);

    expect(within(failed).queryByText(/^(published|publishing|publish failed)$/)).not.toBeInTheDocument();
    expect(within(failed).queryByText(/^release-/)).not.toBeInTheDocument();
  });

  it("shows a release that the migration numbered as not published, with no tag (ADR 0026)", async () => {
    const releases = [release({ number: 5, tag: null, githubUrl: null, publishedAt: "2026-11-07T15:49:25.000Z" })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const [done] = within(await releaseList(v)).getAllByRole("article") as [HTMLElement];

    expect(within(done).getByText("not published")).toHaveClass("badge-not-published");
    expect(within(done).queryByText("published")).not.toBeInTheDocument();
    expect(within(done).queryByText(/^Published/)).not.toBeInTheDocument();
    expect(within(done).queryByText(/release-5/)).not.toBeInTheDocument();
    expect(within(done).queryByRole("link", { name: /release-5/ })).not.toBeInTheDocument();
  });

  it(`shows the newest ${RELEASES_PAGE} releases, and Load more shows ${RELEASES_PAGE} more until the list shows all`, async ({ signal }) => {
    const user = setupUser(signal);
    const count = 2 * RELEASES_PAGE + 2;
    const releases = Array.from({ length: count }, (_, i) => release({ id: `r${i}`, runId: `op${i}`, number: count - i }));
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const links = () => within(page(v)).getAllByRole("link", { name: "Open the watch" }).map((l) => l.getAttribute("href"));
    await releaseList(v);
    expect(links()).toEqual(releases.slice(0, RELEASES_PAGE).map((r) => `/runs/${r.runId}`));
    const rows = () => within(page(v)).getAllByRole("listitem").filter((li) => li.parentElement?.getAttribute("aria-label") === "Releases");
    await user.click(within(page(v)).getByRole("button", { name: "Load more" }));
    expect(links()).toEqual(releases.slice(0, 2 * RELEASES_PAGE).map((r) => `/runs/${r.runId}`));
    expect(document.activeElement).toBe(rows()[RELEASES_PAGE]);
    await user.click(within(page(v)).getByRole("button", { name: "Load more" }));
    expect(links()).toEqual(releases.map((r) => `/runs/${r.runId}`));
    expect(within(page(v)).queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    // The last Load more removes its button. The focus goes to the first release that it shows, not to the body.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(rows()[2 * RELEASES_PAGE]);
  });

  it("keeps the releases that Load more shows when the tab changes and comes back", async ({ signal }) => {
    const user = setupUser(signal);
    const count = 2 * RELEASES_PAGE + 2;
    const releases = Array.from({ length: count }, (_, i) => release({ id: `r${i}`, runId: `op${i}`, number: count - i }));
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    await releaseList(v);
    await user.click(within(page(v)).getByRole("button", { name: "Load more" }));
    await user.click(tab(v, "Commands"));
    await buttons(v);
    await user.click(tab(v, "Releases"));
    expect(within(await releaseList(v)).getAllByRole("link", { name: "Open the watch" })).toHaveLength(2 * RELEASES_PAGE);
  });

  it(`shows no Load more when the list has ${RELEASES_PAGE} releases or fewer`, async () => {
    const releases = Array.from({ length: RELEASES_PAGE }, (_, i) => release({ id: `r${i}`, runId: `op${i}` }));
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    expect(within(await releaseList(v)).getAllByRole("article")).toHaveLength(RELEASES_PAGE);
    expect(within(page(v)).queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("copies the full SHA of a release from its row", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({})] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expectSmallIcons(row);
    await user.click(within(row).getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(SHA);
  });

  // The label of a full card gives the short SHA and the status, so a copy does not change the name of the card.
  it("shows no title line in a release card, and names the card by its short SHA and its status", async ({ signal }) => {
    const user = setupUser(signal);
    mockClipboard();
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({})] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).queryByText(/^(done|a1b2c3d)$/)).not.toBeInTheDocument();
    expect(within(row).queryByText(/^(Started|Ended)/)).not.toBeInTheDocument();
    expect(row.querySelector("time")).toBeNull();
    expectWatchIcon(row, "Open the watch", "/runs/op1");
    await user.click(within(row).getByRole("button", { name: "Copy SHA" }));
    expect(within(row).getByRole("status")).toHaveTextContent("Copied");
    expect(row).toHaveAccessibleName("Release a1b2c3d, done");
  });

  it.for([
    ["a full card", release({})],
    ["a line", release({ prevSha: "f".repeat(40) })],
  ] as const)("hides the summary of the run of a release in %s until the user opens it", async ([, r], { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [{ ...r, summary: "Released a1b2c3d.\nThe health is good." }] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    const toggle = within(row).getByText("Summary");
    const text = within(row).getByText(/^Released a1b2c3d\./);
    expect(text).not.toBeVisible();
    expect(text).toHaveClass("run-summary");
    await user.click(toggle);
    expect(text).toBeVisible();
  });

  // A full card has a fixed label. A line is named by its status, SHA and date, and not by its summary.
  it("keeps the summary of the run out of the name of a release line", async () => {
    const r = release({ prevSha: "f".repeat(40), summary: "Released a1b2c3d.\nThe health is good." });
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [r] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(isLine(row)).toBe(true);
    expect(row).not.toHaveAccessibleName(/Summary|Released/);
  });

  it.for([
    ["waits for an answer", op({ opsAction: "release", status: "waiting" }), "Waiting for an answer", "release-state"],
    ["is interrupted", op({ opsAction: "release", status: "interrupted", error: "No heartbeat. The runner resumes the run." }), "Interrupted: No heartbeat. The runner resumes the run.", "run-error"],
    ["runs", op({ opsAction: "release", status: "running" }), "Running", "release-state"],
  ] as const)("shows the state of the op in the row of a running release whose op %s", async ([, last, text, cls]) => {
    const r = release({ status: "running", sha: null, finishedAt: null, summary: null });
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }), releases: async () => [r] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    // A line of the row, not the box of an empty state.
    const line = within(row).getByText(text);
    expect(line).toHaveClass(cls);
    expect(line).not.toHaveClass("state");
  });

  it('shows "Running" in the row of a running release whose run is not the last release op', async () => {
    const last = op({ id: "op2", opsAction: "release", status: "waiting" });
    const r = release({ status: "running", sha: null, finishedAt: null, summary: null });
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }), releases: async () => [r] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).getByText("Running")).toHaveClass("release-state");
    expect(within(row).queryByText("Waiting for an answer")).not.toBeInTheDocument();
  });

  it("shows no state line in the row of a done release", async () => {
    const last = op({ opsAction: "release", status: "waiting" });
    const v = view(fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }), releases: async () => [release({})] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).queryByText(/^(Running|Waiting for an answer|Interrupted)/)).not.toBeInTheDocument();
  });

  it("shows no summary toggle for a release whose run has no summary", async () => {
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({ status: "running", sha: null, finishedAt: null })] }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).queryByText("Summary")).not.toBeInTheDocument();
  });

  // A release line has the name of its status, SHA and date. Its copy button is outside them.
  it("copies the full SHA of a release line, and keeps the copy button out of the name of the line", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({ prevSha: "f".repeat(40) })] }), "/ops");
    const line = within(await releaseList(v)).getByRole("article");
    expectSmallIcons(line);
    await user.click(within(line).getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(SHA);
    expect(within(line).getByRole("status")).toHaveTextContent("Copied");
    for (const part of line.getAttribute("aria-labelledby")!.split(" ")) {
      expect(within(document.getElementById(part)!).queryByRole("button")).not.toBeInTheDocument();
    }
    expect(line).toHaveAccessibleName(/^done a1b2c3d /);
    expect(line).not.toHaveAccessibleName(/Cop(y|ied)/);
  });

  it("says that there is no release yet", async () => {
    const v = view(fakeClient({ ops: async () => ops() }), "/ops");
    expect(await within(page(v)).findByText("No release yet.")).toBeInTheDocument();
  });

  it("loads the releases again on a change of the releases", async () => {
    let releases: ReleaseListItem[] = [release({ status: "running", sha: null, finishedAt: null })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    expect(await within(await releaseList(v)).findByRole("article", { name: "Release no SHA yet, running" })).toBeInTheDocument();
    releases = [release({})];
    await act(async () => changes.change("releases"));
    expect(await within(await releaseList(v)).findByRole("article", { name: "Release a1b2c3d, done" })).toBeInTheDocument();
  });

  // The summary of a release is the summary of its run: the end of the run loads the list again.
  it("loads the releases again on a change of the runs", async () => {
    let releases = [release({})];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    expect(await within(await releaseList(v)).findByRole("article")).toBeInTheDocument();
    releases = [release({ summary: "Released a1b2c3d." })];
    await act(async () => changes.change("runs"));
    expect(await within(await releaseList(v)).findByText("Summary")).toBeInTheDocument();
  });

  // WT-1154: a failed test of the test phase of op_resolve does not stop the release, and the row names its issue.
  it("shows the failed test files of a done release with the issue of each, and loads them again on a change of the extractions", async () => {
    const unfiled = { status: "unfiled" as const, filing: false, error: null };
    const failures = (issue: string | null) => [
      { package: "api", file: "packages/api/test/a.test.ts", extractionId: "e1", issue, extraction: issue ? { ...unfiled, status: "filed" as const } : { ...unfiled, filing: true } },
      { package: "web", file: null, extractionId: null, issue: null, extraction: null },
      { package: "web", file: "packages/web/src/b.test.tsx", extractionId: "e2", issue: null, extraction: { ...unfiled, status: "dropped" as const } },
      { package: "web", file: "packages/web/src/c.test.tsx", extractionId: "e3", issue: null, extraction: { ...unfiled, error: "Linear is down" } },
      { package: "web", file: "packages/web/src/d.test.tsx", extractionId: "e4", issue: null, extraction: unfiled },
      { package: "web", file: "packages/web/src/e.test.tsx", extractionId: "e5", issue: null, extraction: null },
    ];
    let releases = [release({ prevSha: "f".repeat(40), testFailures: failures(null) })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const list = await within(await releaseList(v)).findByRole("list", { name: "Failed tests" });
    // "No issue yet" only while the runner files the extraction.
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "packages/api/test/a.test.ts No issue yet",
      "packages/web No extraction",
      "packages/web/src/b.test.tsx Dropped",
      "packages/web/src/c.test.tsx Not filed: Linear is down",
      "packages/web/src/d.test.tsx Not filed",
      "packages/web/src/e.test.tsx No extraction",
    ]);
    releases = [release({ prevSha: "f".repeat(40), testFailures: failures("WT-77") })];
    await act(async () => changes.change("extractions"));
    expect(await within(await releaseList(v)).findByRole("link", { name: /WT-77/ })).toBeInTheDocument();
  });

  // A package whose test command did not run is no failed test file: the row and the label say so.
  it("shows a package whose tests did not run, under a label that names them", async () => {
    const releases = [
      release({
        prevSha: "f".repeat(40),
        testFailures: [
          { package: "api", file: "packages/api/test/a.test.ts", extractionId: "e1", issue: "WT-77", extraction: { status: "filed", filing: false, error: null } },
          { package: "runner", file: null, extractionId: "e2", notRun: true, issue: null, extraction: { status: "unfiled", filing: true, error: null } },
        ],
      }),
    ];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const list = await within(await releaseList(v)).findByRole("list", { name: "Failed tests and tests that did not run" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["packages/api/test/a.test.ts WT-77", "packages/runner: tests did not run No issue yet"]);
    // The label does not say that each row is filed.
    expect(within(await releaseList(v)).queryByText(/filed as issues/)).not.toBeInTheDocument();
  });

  // At phone width the issue key or the state of a failed test does not break ("WT-" / "1200"): only the path wraps.
  it("keeps the issue or the state of a failed test on one line, and lets the path wrap", async () => {
    const releases = [
      release({
        prevSha: "f".repeat(40),
        testFailures: [
          { package: "api", file: "packages/api/test/a.test.ts", extractionId: "e1", issue: "WT-1200", extraction: { status: "filed", filing: false, error: null } },
          { package: "web", file: null, extractionId: null, issue: null, extraction: null },
          { package: "web", file: "packages/web/src/b.test.tsx", extractionId: "e2", issue: null, extraction: { status: "unfiled", filing: false, error: `Linear answered 503: ${"the service is not available, try again later. ".repeat(4)}` } },
        ],
      }),
    ];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const list = await within(await releaseList(v)).findByRole("list", { name: "Failed tests" });
    expect(within(list).getByRole("link", { name: "WT-1200" }).parentElement).toHaveClass("release-test-state");
    expect(within(list).getByText("No extraction").parentElement).toHaveClass("release-test-state");
    expect(within(list).getByText("packages/api/test/a.test.ts")).toHaveClass("release-test-path");
    // The error of a filing that failed wraps: it is outside the span that does not wrap.
    const error = within(list).getByText(/Linear answered 503/);
    expect(error).toHaveClass("release-test-error");
    expect(error.closest(".release-test-state")).toBeNull();
    expect(within(list).getByText("Not filed").parentElement).toHaveClass("release-test-state");
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.release-test-state \{[^}]*white-space: nowrap;/);
    expect(css).toMatch(/\.release-test-path,\s*\.release-test-error \{[^}]*overflow-wrap: anywhere;/);
  });

  it("a failed release with no failed step and no line of the supervisor says that no cause is recorded", async () => {
    const releases = [release({ status: "failed", failedStep: null })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).getByText("Failed: no cause recorded. Open the watch for the cause.")).toHaveClass("run-error");
    expect(within(row).queryByText(/Failed at/)).not.toBeInTheDocument();
  });

  it("says that a done release with no SHA has no report from the supervisor, in a card", async () => {
    const releases = [release({ sha: null, prevSha: SHA })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(isLine(row)).toBe(false);
    expect(within(row).getByText("No report from the supervisor: no PR list.")).toBeInTheDocument();
  });

  it("says No SHA, and not No SHA yet, for a release that ended with no SHA", async () => {
    const releases = [release({ status: "failed", sha: null, failedStep: null })];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const row = within(await releaseList(v)).getByRole("article");
    expect(within(row).getByText("No SHA")).toBeInTheDocument();
    expect(within(row).queryByText("No SHA yet")).not.toBeInTheDocument();
  });

  it("says why a release has no PRs: none, a first release, the error of the PR list, or no report of the supervisor", async () => {
    const error = "The release has no PR list: the supervisor cannot read the PRs since a1b2c3d4e5f6: fatal: bad revision.";
    const releases = [
      release({ id: "r6", runId: "op6", status: "running", sha: null, finishedAt: null, prevSha: SHA }),
      release({ id: "r4", runId: "op4", status: "failed", failedStep: "make up", prevSha: null, prsError: "The release has no PR list: the supervisor cannot read the release of the run: 500." }),
      release({ id: "r3", runId: "op3", prevSha: SHA, prsError: error, number: 3 }),
      release({ id: "r2", runId: "op2", prevSha: SHA, number: 2 }),
      release({ prevSha: null }),
    ];
    const v = view(fakeClient({ ops: async () => ops(), releases: async () => releases }), "/ops");
    const [running, apiError, gitError, none, first] = within(await releaseList(v)).getAllByRole("article") as HTMLElement[];
    const texts = /^(No PRs\.?|First release: no PR list\.|No report from the supervisor: no PR list\.|The release has no PR list: .*)$/;
    const only = (row: HTMLElement, text: string) => {
      expect(within(row).getAllByText(texts).map((p) => p.textContent)).toEqual([text]);
    };
    only(none!, "No PRs");
    only(first!, "First release: no PR list.");
    only(gitError!, error);
    only(apiError!, "The release has no PR list: the supervisor cannot read the release of the run: 500.");
    expect(within(running!).queryByText(texts)).not.toBeInTheDocument();
  });

  it("says that the releases could not load, and does not say that there is no release", async () => {
    const v = view(fakeClient({ ops: async () => ops(), releases: () => Promise.reject(new Error("api down")) }), "/ops");
    expect(await within(page(v)).findByText("Could not load the releases: api down")).toHaveAttribute("role", "alert");
    expect(within(page(v)).queryByText("No release yet.")).not.toBeInTheDocument();
  });

  it("keeps the releases and says that they could not refresh", async () => {
    let load = (): Promise<ReleaseListItem[]> => Promise.resolve([release({})]);
    const v = view(fakeClient({ ops: async () => ops(), releases: () => load() }), "/ops");
    expect(await within(await releaseList(v)).findByRole("article", { name: "Release a1b2c3d, done" })).toBeInTheDocument();
    load = () => Promise.reject(new Error("api down"));
    await act(async () => changes.change("releases"));
    expect(await within(page(v)).findByText("Could not refresh the releases. Showing the last data.")).toHaveAttribute("role", "alert");
    expect(within(await releaseList(v)).getByRole("article", { name: "Release a1b2c3d, done" })).toBeInTheDocument();
  });

  describe("the row of each release", () => {
    const one = async (r: ReleaseListItem) => {
      const v = view(fakeClient({ ops: async () => ops(), releases: async () => [r] }), "/ops");
      return within(await releaseList(v)).getByRole("article");
    };

    it("a done release with PRs is a full card", async () => {
      const row = await one(release({ prevSha: SHA, prs: [{ number: 281, title: "Add the release", url: "https://github.com/o/r/pull/281", issue: null }] }));
      expect(isLine(row)).toBe(false);
      expect(within(row).getByRole("list", { name: "PRs" })).toBeInTheDocument();
    });

    // A done release with no SHA keeps its full row. Its name says "no SHA": only a running release has "no SHA yet".
    it("a done release with no SHA is a full card named Release no SHA, done", async () => {
      const row = await one(release({ sha: null }));
      expect(isLine(row)).toBe(false);
      expect(row).toHaveAccessibleName("Release no SHA, done");
    });

    it("a done release with no PRs, not a first release and no error, is one line: status, short SHA, tag, date, No PRs and the link to the watch", async () => {
      const url = "https://github.com/o/r/releases/tag/release-7";
      const row = await one(release({ runId: "op7", prevSha: SHA, number: 7, tag: "release-7", githubUrl: url, publishedAt: "2026-11-01T10:06:00.000Z" }));
      expect(isLine(row)).toBe(true);
      expect(within(row).getByText("done")).toHaveClass("badge-done");
      expect(within(row).getByText("a1b2c3d")).toHaveAttribute("title", SHA);
      expect(within(row).getByRole("link", { name: "release-7" })).toHaveAttribute("href", url);
      expect(within(row).getByText("published")).toHaveClass("badge-published");
      // One date: the start of the release, as in the order of the list.
      expect([...row.querySelectorAll("time")].map((t) => t.getAttribute("dateTime"))).toEqual(["2026-11-01T10:00:00.000Z"]);
      expect(within(row).getByText("No PRs")).toBeInTheDocument();
      expectWatchIcon(row, "Open the watch", "/runs/op7");
      expect(within(row).queryByText(/^Started|^Ended/)).not.toBeInTheDocument();
      expect(within(row).queryByText("No PRs.")).not.toBeInTheDocument();
    });

    it.each([
      ["a failed step and a SHA", { failedStep: "make up" }, "a1b2c3d", "Failed at make up: no cause recorded. Open the watch for the cause."],
      ["no failed step and no SHA", { failedStep: null, sha: null }, "No SHA", "Failed: no cause recorded. Open the watch for the cause."],
    ] as const)("a failed release with %s is one line: status, SHA, date, step and the link to the watch", async (_, overrides, sha, step) => {
      const row = await one(release({ runId: "op4", status: "failed", ...overrides }));
      expect(isLine(row)).toBe(true);
      expect(within(row).getByText("failed")).toHaveClass("badge-failed");
      expect(within(row).getByText(sha)).toBeInTheDocument();
      expect([...row.querySelectorAll("time")].map((t) => t.getAttribute("dateTime"))).toEqual(["2026-11-01T10:00:00.000Z"]);
      expect(within(row).getByText(step)).toHaveClass("run-error");
      expectWatchIcon(row, "Open the watch", "/runs/op4");
      expect(within(row).queryByText(/^(published|publishing|release-)/)).not.toBeInTheDocument();
    });

    it.each([
      ["a done release with no PRs", { runId: "op7", prevSha: SHA, number: 7, tag: "release-7", publishedAt: "2026-11-01T10:06:00.000Z" }, "done a1b2c3d"],
      ["a failed release with a SHA", { status: "failed", failedStep: "make up" }, "failed a1b2c3d"],
      ["a failed release with no SHA", { status: "failed", failedStep: null, sha: null }, "failed No SHA"],
    ] as const)("the line of %s is named by its status, its SHA and its date, not by the link to the watch", async (_, overrides, name) => {
      const row = await one(release(overrides));
      expect(isLine(row)).toBe(true);
      expect(row).not.toHaveAccessibleName(/Open the watch/);
      expect(row).toHaveAccessibleName(`${name} ${formatRelative("2026-11-01T10:00:00.000Z")}`);
    });

    it("a failed release with PRs is a full card that lists its PRs", async () => {
      const pr = { number: 281, title: "Add the release", url: "https://github.com/o/r/pull/281", issue: null };
      const row = await one(release({ status: "failed", failedStep: "make up", prevSha: SHA, prs: [pr] }));
      expect(isLine(row)).toBe(false);
      const prs = within(row).getByRole("list", { name: "PRs" });
      expect(within(prs).getByRole("link", { name: "#281" })).toHaveAttribute("href", pr.url);
      expect(within(row).getByText("Failed at make up: no cause recorded. Open the watch for the cause.")).toHaveClass("run-error");
    });

    it.each([
      ["a previous SHA", { prevSha: SHA }],
      ["no previous SHA", { prevSha: null }],
    ] as const)("a failed release with no PRs and %s is one line", async (_, overrides) => {
      const row = await one(release({ status: "failed", failedStep: "make up", prs: [], ...overrides }));
      expect(isLine(row)).toBe(true);
      expect(within(row).queryByRole("list", { name: "PRs" })).not.toBeInTheDocument();
    });

    it("a release with commits with no PR is a full card that lists each commit after the PRs, under the visible label Commits with no PR: the 12-char SHA as a link, then the subject", async () => {
      const pr = { number: 281, title: "Add the release", url: "https://github.com/o/r/pull/281", issue: null };
      const commit = (c: string, subject: string) => ({ sha: c.repeat(40), subject, url: `https://github.com/o/r/commit/${c.repeat(40)}` });
      const row = await one(release({ prevSha: SHA, prs: [pr], commits: [commit("d", "docs: a typo"), commit("e", "Fix the feed (#8)")] }));
      expect(isLine(row)).toBe(false);
      const lists = within(row).getAllByRole("list");
      expect(lists).toHaveLength(2);
      // The commits have a visible label between the two lists, and it names the list of the commits.
      const label = within(row).getByText("Commits with no PR");
      expect(lists[1]).toHaveAccessibleName("Commits with no PR");
      expect(lists[1]).toHaveAttribute("aria-labelledby", label.id);
      expect(lists[0]!.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(label.compareDocumentPosition(lists[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(lists[0]).toHaveAccessibleName("PRs");
      const items = within(within(row).getByRole("list", { name: "Commits with no PR" })).getAllByRole("listitem");
      expect(items.map((i) => i.textContent)).toEqual([`${"d".repeat(12)} docs: a typo`, `${"e".repeat(12)} Fix the feed (#8)`]);
      expect(within(items[0]!).getByRole("link", { name: "d".repeat(12) })).toHaveAttribute("href", `https://github.com/o/r/commit/${"d".repeat(40)}`);
    });

    it.each([
      ["done", { prevSha: SHA }],
      ["failed", { status: "failed", failedStep: "make up", prevSha: SHA }],
    ] as const)("a %s release with commits and no PRs is not one line, and shows its commits, not the No PRs state", async (_, overrides) => {
      const commit = { sha: "d".repeat(40), subject: "docs: a typo", url: `https://github.com/o/r/commit/${"d".repeat(40)}` };
      const row = await one(release({ ...overrides, commits: [commit] }));
      expect(isLine(row)).toBe(false);
      expect(within(row).getByRole("list", { name: "Commits with no PR" })).toBeInTheDocument();
      expect(within(row).queryByText("No PRs.")).not.toBeInTheDocument();
    });

    it("a running release is a full card", async () => {
      const row = await one(release({ status: "running", sha: null, finishedAt: null, prevSha: SHA }));
      expect(isLine(row)).toBe(false);
      expect(row).toHaveAccessibleName("Release no SHA yet, running");
    });

    it("a first release is a full card", async () => {
      const row = await one(release({ prevSha: null }));
      expect(isLine(row)).toBe(false);
      expect(within(row).getByText("First release: no PR list.")).toBeInTheDocument();
    });

    it.each([
      ["a done release with an error of the PR list", { prevSha: SHA, prsError: "git cannot read the PRs." }, "git cannot read the PRs."],
      ["a failed release with an error of the PR list", { status: "failed", prsError: "git cannot read the PRs." }, "git cannot read the PRs."],
      ["a done release with an error of the publish", { prevSha: SHA, publishError: "GitHub: 502 Bad Gateway" }, "GitHub: 502 Bad Gateway"],
    ] as const)("%s is a full card, so that the error shows", async (_, overrides, error) => {
      const row = await one(release(overrides));
      expect(isLine(row)).toBe(false);
      expect(within(row).getByText(error)).toHaveClass("run-error");
    });

    it("a failed release card with no failed step and no line of the supervisor says that no cause is recorded", async () => {
      const row = await one(release({ status: "failed", failedStep: null, prsError: "git cannot read the PRs." }));
      expect(isLine(row)).toBe(false);
      expect(within(row).getByText("Failed: no cause recorded. Open the watch for the cause.")).toHaveClass("run-error");
    });
  });

  // Each row of the contract of WT-1037: a failed release shows one line from the first line of its summary, with a
  // link to the watch, and not the whole summary. A done or a running release shows its summary as before.
  describe("the line of a failed release", () => {
    const one = async (r: ReleaseListItem) => {
      const v = view(fakeClient({ ops: async () => ops(), releases: async () => [r] }), "/ops");
      return within(await releaseList(v)).getByRole("article");
    };
    const pr = { number: 281, title: "Add the release", url: "https://github.com/o/r/pull/281", issue: null };
    const LINE = "Failed at git push origin main: the push of main failed. Next: start a new release: it merges and pushes again.";
    const OUTPUT = "The end of the output:\n```\n ! [rejected] main -> main (fetch first)\n```";
    const SUMMARY = `${LINE}\n\nThe push failed.\n\n${OUTPUT}`;
    // A failed release with no PRs is a line. With PRs, it is a card.
    const SHAPES: [string, Partial<ReleaseListItem>][] = [
      ["a line", {}],
      ["a card", { prevSha: SHA, prs: [pr] }],
    ];

    it.for(SHAPES)("a failed release with a failed step, in %s: the failed step, the cause, the next step and a link to the watch", async ([kind, overrides]) => {
      const row = await one(release({ runId: "op4", status: "failed", failedStep: "git push origin main", summary: SUMMARY, ...overrides }));
      expect(isLine(row)).toBe(kind === "a line");
      expect(within(row).getByText(LINE)).toHaveClass("run-error");
      expectWatchIcon(row, "Open the watch", "/runs/op4");
      // The whole summary stays on the watch.
      expect(within(row).queryByText("Summary")).not.toBeInTheDocument();
      expect(within(row).queryByText(/The push failed\.|rejected/)).not.toBeInTheDocument();
    });

    it.for(SHAPES)("a failed release with no failed step, in %s: the cause, and sends the user to the watch", async ([kind, overrides]) => {
      const line = "Failed: op_execute did not run. Open the watch for the cause.";
      const row = await one(release({ runId: "op4", status: "failed", failedStep: null, summary: `${line}\n\nThe checkout is not ready.`, ...overrides }));
      expect(isLine(row)).toBe(kind === "a line");
      expect(within(row).getByText(line)).toHaveClass("run-error");
      expectWatchIcon(row, "Open the watch", "/runs/op4");
      expect(within(row).queryByText(/The checkout is not ready/)).not.toBeInTheDocument();
    });

    // A summary whose first line is not the line of the step of the release, as of a release before WT-1037.
    it("a failed release whose summary has no line of the supervisor gives no cause, and not the summary", async () => {
      const row = await one(release({ status: "failed", failedStep: "make up", summary: "make up failed.\n\n`make up` exited with 2." }));
      expect(within(row).getByText("Failed at make up: no cause recorded. Open the watch for the cause.")).toHaveClass("run-error");
      expect(within(row).queryByText(/make up failed/)).not.toBeInTheDocument();
    });

    // A report of the release that failed: the api stores no failed step, and the summary still has the line.
    it("a failed release with no failed step and a line with a step shows the line", async () => {
      const summary = `${LINE}\n\nThe supervisor could not record the release: fetch failed.`;
      const row = await one(release({ status: "failed", failedStep: null, summary }));
      expect(within(row).getByText(LINE)).toHaveClass("run-error");
      expect(within(row).queryByText(/no cause recorded/)).not.toBeInTheDocument();
    });

    it.for([
      ["a done release", release({ prevSha: SHA, summary: "Released a1b2c3d." })],
      ["a running release", release({ status: "running", sha: null, finishedAt: null, summary: "Released a1b2c3d." })],
    ] as const)("%s keeps its summary toggle and shows no failed line", async ([, r]) => {
      const row = await one(r);
      expect(within(row).getByText("Summary")).toBeInTheDocument();
      expect(within(row).getByText("Released a1b2c3d.")).toHaveClass("run-summary");
      expect(within(row).queryByText(/^Failed/)).not.toBeInTheDocument();
    });
  });

  describe("tabs", () => {
    it("opens the Releases tab by default, with the Release button and the releases, and no other command", async () => {
      const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({})] }), "/ops");
      expect(await releaseButton(v)).toBeEnabled();
      expect(tab(v, "Releases")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Commands")).toHaveAttribute("aria-selected", "false");
      const panel = within(page(v)).getByRole("tabpanel", { name: "Releases" });
      expect(within(panel).getByRole("button", { name: "Release" })).toBeInTheDocument();
      expect(await within(panel).findByRole("list", { name: "Releases" })).toBeInTheDocument();
      for (const name of LABELS) expect(within(page(v)).queryByRole("button", { name })).not.toBeInTheDocument();
    });

    it("the Commands tab holds the cards of runner, pull and up, and not the Release button or the releases", async () => {
      const v = view(fakeClient({ ops: async () => ops(), releases: async () => [release({})] }), COMMANDS);
      const panel = await within(page(v)).findByRole("tabpanel", { name: "Commands" });
      expect(tab(v, "Commands")).toHaveAttribute("aria-selected", "true");
      const cards = within(await within(panel).findByRole("list", { name: "Ops actions" })).getAllByRole("article");
      expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(LABELS);
      expect(within(page(v)).queryByRole("button", { name: "Release" })).not.toBeInTheDocument();
      expect(within(page(v)).queryByRole("list", { name: "Releases" })).not.toBeInTheDocument();
    });

    it("opens the Releases tab for an unknown tab in the URL", async () => {
      const v = view(fakeClient({ ops: async () => ops() }), "/ops?tab=other");
      expect(await releaseButton(v)).toBeInTheDocument();
      expect(tab(v, "Releases")).toHaveAttribute("aria-selected", "true");
    });

    it("changes the tab on a click and with the arrow keys", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(fakeClient({ ops: async () => ops() }), "/ops");
      await releaseButton(v);
      await user.click(tab(v, "Commands"));
      expect(await buttons(v)).toHaveLength(3);
      expect(tab(v, "Commands")).toHaveFocus();
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Stacks")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Stacks")).toHaveFocus();
      expect(await within(page(v)).findByText("No stack report yet.")).toBeInTheDocument();
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Health")).toHaveAttribute("aria-selected", "true");
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Runners")).toHaveAttribute("aria-selected", "true");
      expect(await within(page(v)).findByRole("list", { name: "Runners" })).toBeInTheDocument();
      // The arrows wrap at the ends.
      await user.keyboard("{ArrowRight}");
      expect(tab(v, "Releases")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Releases")).toHaveFocus();
      expect(await releaseButton(v)).toBeInTheDocument();
      await user.keyboard("{ArrowLeft}");
      expect(tab(v, "Runners")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Runners")).toHaveFocus();
      await user.keyboard("{ArrowLeft}");
      expect(tab(v, "Health")).toHaveAttribute("aria-selected", "true");
      await user.keyboard("{ArrowLeft}");
      expect(tab(v, "Stacks")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Stacks")).toHaveFocus();
      await user.keyboard("{ArrowLeft}");
      expect(tab(v, "Commands")).toHaveAttribute("aria-selected", "true");
    });

    it("writes the tab in the URL on a click", async ({ signal }) => {
      const user = setupUser(signal);
      let at = "";
      const Probe = () => {
        const location = useLocation();
        at = location.pathname + location.search;
        return null;
      };
      const v = within(
        render(
          <ClientProvider client={fakeClient({ ops: async () => ops() })}>
            <ChangesProvider source={changes}>
              <RunnersProvider>
                <MemoryRouter initialEntries={["/ops"]}>
                  <InTeam>
                    <OpsPage />
                    <Probe />
                  </InTeam>
                </MemoryRouter>
              </RunnersProvider>
            </ChangesProvider>
          </ClientProvider>,
        ).container,
      );
      await releaseButton(v);
      expect(at).toBe("/ops");
      await user.click(tab(v, "Commands"));
      expect(at).toBe(COMMANDS);
      await user.click(tab(v, "Stacks"));
      expect(at).toBe(STACKS);
      await user.click(tab(v, "Releases"));
      expect(at).toBe("/ops");
    });

    it.each([
      ["Releases", "/ops"],
      ["Commands", COMMANDS],
      ["Stacks", STACKS],
      ["Health", HEALTH],
    ])("shows the supervisor warning above the tabs on the %s tab", async (_, path) => {
      const v = view(fakeClient({ ops: async () => ops({ supervisor: null }) }), path);
      const line = (await within(page(v)).findByText(/Supervisor not running/)).closest("p")!;
      expect(line.compareDocumentPosition(within(page(v)).getByRole("tablist")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("keeps the error of a failed start above the tabs when the tab changes", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(fakeClient({ ops: async () => ops(), startOps: () => Promise.reject(new Error("api down")) }), "/ops");
      await user.click(await releaseButton(v));
      const alert = await within(page(v)).findByRole("alert");
      expect(alert).toHaveTextContent("Could not start the op: api down");
      expect(alert.compareDocumentPosition(within(page(v)).getByRole("tablist")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await user.click(tab(v, "Commands"));
      expect(await buttons(v)).toHaveLength(3);
      expect(within(page(v)).getByRole("alert")).toHaveTextContent("Could not start the op: api down");
    });
  });

  describe("drain line", () => {
    // The contract reads opsRunId as a UUID.
    const OPS_RUN = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
    const opsRun = op({ id: OPS_RUN, opsAction: "runner", status: "running" });
    const drain = (overrides: Partial<RunnerDrain> = {}): RunnerDrain => ({
      opsRunId: OPS_RUN,
      runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01",
      since: ago(60_000),
      until: new Date(Date.now() + 9 * 60_000).toISOString(),
      stopAt: null,
      ...overrides,
    });
    const line = (v: View) => within(page(v)).findByRole("region", { name: "Drain before a restart of the runner" });
    // Two running runs of the team, and the ops run that drains, which the line does not list.
    // A new list for each call, so that a test that changes its list changes no other test.
    const running = () => [
      run({ id: "r1", issue: "WT-1", kind: "dev", status: "running" }),
      run({ id: "r2", issue: "WT-2", kind: "review", status: "running" }),
      opsRun,
    ];
    const client = (state: () => RunnerDrain | null, overrides: Parameters<typeof fakeClient>[0] = {}) =>
      fakeClient({
        ops: async () => ops({ last: { runner: opsRun, pull: null, up: null, release: null } }),
        runners: async () => [runnerState("WT", { drain: state() })],
        runs: async () => running(),
        ...overrides,
      });

    it("shows no line and loads no running runs with no drain", async () => {
      const c = client(() => null);
      const v = view(c, COMMANDS);
      await buttons(v);
      await act(async () => {});
      expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument();
      expect(within(page(v)).queryByRole("button", { name: "Force" })).not.toBeInTheDocument();
      expect(c.runs.list).not.toHaveBeenCalled();
    });

    it.each([
      ["Commands", COMMANDS],
      ["Releases", "/ops"],
    ])("shows the op, the two running runs with links and the time left in the %s tab", async (_, path) => {
      const c = client(() => drain());
      const v = view(c, path);
      const region = await line(v);
      expect(within(region).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", `/runs/${OPS_RUN}`);
      const list = await within(region).findByRole("list", { name: "The restart waits for these runs:" });
      const links = within(list).getAllByRole("link");
      expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
        ["WT-1", "/wt/runs/r1"],
        ["WT-2", "/wt/runs/r2"],
      ]);
      expect(within(region).getByText(/^\d+m \d+s left$/)).toHaveTextContent(/^(8m 5\ds|9m 0s) left$/);
      expect(within(region).getByRole("button", { name: "Force" })).toBeEnabled();
      expect(within(region).getByRole("button", { name: "Stop" })).toBeEnabled();
      expect(c.runs.list).toHaveBeenCalledWith({ status: "running", team: "WT" });
    });

    // The runner claims only the runs of its team: each running run links under the team of the drain, not the prefix of
    // its key. A run with no issue too.
    it("links the running runs under the team of the drain", async () => {
      const c = client(() => null, {
        ops: async () => ops({ last: { runner: null, pull: null, up: null, release: null } }),
        runners: async () => [runnerState("NS", { drain: drain() })],
        runs: async () => [
          run({ id: "r5", issue: "DEV-5", kind: "dev", status: "running" }),
          run({ id: "r6", watchId: null, issue: null, kind: "chat", status: "running" }),
        ],
      });
      const v = view(c, "/ns/ops?tab=commands");
      // The route of the team waits for the runners before it shows the page.
      await v.findByRole("region", { name: "Ops" });
      const region = await line(v);
      const list = await within(region).findByRole("list", { name: "The restart waits for these runs:" });
      expect(within(list).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
        ["DEV-5", "/ns/runs/r5"],
        ["No issue", "/ns/runs/r6"],
      ]);
      expect(c.runs.list).toHaveBeenCalledWith({ status: "running", team: "NS" });
    });

    // The api gives 409 to a stop of a drain with no ops run: the line has no Stop then. Force stays.
    it("names a drain of make runner or make up in a console, with Force and no Stop", async () => {
      const v = view(client(() => drain({ opsRunId: null })), COMMANDS);
      const region = await line(v);
      expect(within(region).getByText("From make runner or make up in a console")).toBeInTheDocument();
      expect(within(region).getByRole("button", { name: "Force" })).toBeEnabled();
      expect(within(region).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    });

    it("stops the drain of the op on a press of Stop: the line says so, keeps Force, and the tab panel gets the focus", async ({ signal }) => {
      const user = setupUser(signal);
      const first = drain();
      let state: RunnerDrain | null = first;
      const stopped = { ...first, stopAt: new Date().toISOString() };
      let resolve!: () => void;
      const stopDrain = vi.fn(() => new Promise<RunnerDrain>((r) => (resolve = () => r(stopped))));
      const c = client(() => state, { stopDrain });
      const v = view(c, COMMANDS);
      const region = await line(v);
      within(region).getByRole("button", { name: "Stop" }).focus();
      await user.keyboard("{Enter}");
      expect(stopDrain).toHaveBeenCalledExactlyOnceWith({ team: "WT", since: first.since });
      // Both buttons wait for the response.
      expect(within(region).getByRole("button", { name: "Force" })).toBeDisabled();
      expect(within(region).getByRole("button", { name: "Stop" })).toBeDisabled();
      await act(async () => resolve());
      expect(await within(region).findByText(STOPPED)).toBeInTheDocument();
      expect(within(region).getAllByRole("button").map((b) => b.textContent)).toEqual(["Force"]);
      expect(c.runners.endDrain).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(within(page(v)).getByRole("tabpanel", { name: "Commands" }));
      expect(announcement(v)).toHaveTextContent("The drain stopped. The op ends with no restart.");
      // A load gives the record with its stopAt, then the op removes it.
      state = stopped;
      await act(async () => changes.change("runner_report"));
      expect(within(await line(v)).getByText(STOPPED)).toBeInTheDocument();
      state = null;
      await act(async () => changes.change("runner_report"));
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
    });

    // The op can fail to remove a stopped record: Force then removes it, so that the runner does not wait until until.
    it("shows Force and no Stop for a drain with stopAt", async () => {
      const v = view(client(() => drain({ stopAt: new Date().toISOString() })), COMMANDS);
      const region = await line(v);
      expect(within(region).getByText(STOPPED)).toBeInTheDocument();
      expect(within(region).getByRole("button", { name: "Force" })).toBeEnabled();
      expect(within(region).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      // The line of a record that is already stopped says nothing.
      expect(announcement(v)).toHaveTextContent("");
    });

    // A stopped drain has no restart: the line lists the runs with no restart that waits and no time left.
    it("lists the running runs of a drain with stopAt with no restart that waits and no time left", async () => {
      const v = view(client(() => drain({ stopAt: new Date().toISOString() })), COMMANDS);
      const region = await line(v);
      const list = await within(region).findByRole("list", { name: "Runs in the drain:" });
      expect(within(list).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-1", "WT-2"]);
      expect(within(region).queryByText(/The restart waits/)).not.toBeInTheDocument();
      expect(within(region).queryByText(/ left$/)).not.toBeInTheDocument();
      expect(within(region).getByText(STOPPED)).toBeInTheDocument();
    });

    it("says that the record is removed, not that the restart runs, when Force removes a drain with stopAt", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain({ stopAt: new Date().toISOString() });
      const c = client(() => state, {
        endDrain: async () => {
          state = null;
          return null;
        },
      });
      const v = view(c, COMMANDS);
      await user.click(within(await line(v)).getByRole("button", { name: "Force" }));
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
      expect(announcement(v)).toHaveTextContent("The drain record is removed.");
      expect(announcement(v)).not.toHaveTextContent("The restart runs now.");
    });

    it("gives the focus to the tab panel and says the stop when a stop from another tab arrives with the focus on Stop", async () => {
      const first = drain();
      let state: RunnerDrain | null = first;
      const v = view(client(() => state), COMMANDS);
      within(await line(v)).getByRole("button", { name: "Stop" }).focus();
      state = { ...first, stopAt: new Date().toISOString() };
      await act(async () => changes.change("runner_report"));
      expect(await within(await line(v)).findByText(STOPPED)).toBeInTheDocument();
      expect(within(await line(v)).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      expect(document.activeElement).toBe(within(page(v)).getByRole("tabpanel", { name: "Commands" }));
      expect(announcement(v)).toHaveTextContent("The drain stopped. The op ends with no restart.");
    });

    it("keeps the line with the error and the focus on Stop when the stop fails", async ({ signal }) => {
      const user = setupUser(signal);
      // A browser moves the focus from the disabled button to the body. jsdom does not, so the stub does it.
      const stopDrain = () => {
        (document.activeElement as HTMLElement | null)?.blur();
        return Promise.reject(new Error("HTTP 409"));
      };
      const v = view(client(() => drain(), { stopDrain }), COMMANDS);
      const region = await line(v);
      within(region).getByRole("button", { name: "Stop" }).focus();
      await user.keyboard("{Enter}");
      expect(await within(region).findByRole("alert")).toHaveTextContent("Could not stop the drain: HTTP 409");
      expect(within(region).getByRole("button", { name: "Force" })).toBeEnabled();
      expect(document.activeElement).toBe(within(region).getByRole("button", { name: "Stop" }));
    });

    it("says no restart when only the ops run runs and the drain has stopAt", async () => {
      const stopped = drain({ stopAt: new Date().toISOString() });
      const region = await line(view(client(() => stopped, { runs: async () => [opsRun] }), COMMANDS));
      expect(await within(region).findByText("No run is running.")).toBeInTheDocument();
      expect(within(region).queryByText(/The restart runs soon/)).not.toBeInTheDocument();
    });

    it("says that the restart runs soon when only the ops run runs", async () => {
      const region = await line(view(client(() => drain(), { runs: async () => [opsRun] }), COMMANDS));
      expect(await within(region).findByText("No run is running. The restart runs soon.")).toBeInTheDocument();
      expect(within(region).queryByRole("list")).not.toBeInTheDocument();
    });

    it("names the link Open the op when the op that drains is not the last op of its action", async () => {
      const region = await line(view(client(() => drain(), { ops: async () => ops() }), COMMANDS));
      expect(within(region).getByRole("link", { name: "Open the op" })).toHaveAttribute("href", `/runs/${OPS_RUN}`);
    });

    it("shows no error of a press of an old drain on the line of a new drain", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain();
      const v = view(client(() => state, { endDrain: () => Promise.reject(new Error("HTTP 500")) }), COMMANDS);
      const region = await line(v);
      await user.click(within(region).getByRole("button", { name: "Force" }));
      expect(await within(region).findByRole("alert")).toBeInTheDocument();
      state = drain({ opsRunId: null, since: ago(1_000) });
      await act(async () => changes.change("runner_report"));
      expect(await within(await line(v)).findByText("From make runner or make up in a console")).toBeInTheDocument();
      expect(within(await line(v)).queryByRole("alert")).not.toBeInTheDocument();
    });

    it("shows the line on the change event of the runner, and the new running runs on a change of the runs", async () => {
      let state: RunnerDrain | null = null;
      let list = running();
      const c = client(() => state, { runs: async () => list });
      const v = view(c, COMMANDS);
      await buttons(v);
      state = drain();
      await act(async () => changes.change("runner_report"));
      const region = await line(v);
      expect(await within(region).findAllByRole("listitem")).toHaveLength(2);
      list = list.slice(1);
      await act(async () => changes.change("runs"));
      await vi.waitFor(() => expect(within(region).getAllByRole("listitem")).toHaveLength(1));
      state = null;
      await act(async () => changes.change("runner_report"));
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
    });

    it("ends the drain of the team on a press of Force, and the line goes", async ({ signal }) => {
      const user = setupUser(signal);
      const first = drain();
      let state: RunnerDrain | null = first;
      const c = client(() => state, {
        endDrain: async () => {
          state = null;
          return null;
        },
      });
      const v = view(c, COMMANDS);
      await user.click(within(await line(v)).getByRole("button", { name: "Force" }));
      expect(c.runners.endDrain).toHaveBeenCalledTimes(1);
      expect(c.runners.endDrain).toHaveBeenCalledWith({ team: "WT", since: first.since });
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
    });

    it("says that the drain ended and keeps the focus in the page when the line goes after Force", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain();
      const c = client(() => state, {
        endDrain: async () => {
          state = null;
          return null;
        },
      });
      const v = view(c, COMMANDS);
      within(await line(v)).getByRole("button", { name: "Force" }).focus();
      await user.keyboard("{Enter}");
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
      expect(document.activeElement).not.toBe(document.body);
      expect(page(v)).toContainElement(document.activeElement as HTMLElement);
      expect(announcement(v)).toHaveTextContent("The drain ended. The restart runs now.");
    });

    it("gives the focus to the tab panel when the drain ends after Force and the focus is on the body", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain();
      // A browser moves the focus from the disabled button to the body. jsdom does not, so the stub does it.
      const endDrain = async () => {
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
        state = null;
        return null;
      };
      const v = view(client(() => state, { endDrain }), COMMANDS);
      within(await line(v)).getByRole("button", { name: "Force" }).focus();
      await user.keyboard("{Enter}");
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
      expect(document.activeElement).toBe(within(page(v)).getByRole("tabpanel", { name: "Commands" }));
    });

    it("gives the focus to the tab panel when the line goes at a load with the focus in it", async () => {
      let state: RunnerDrain | null = drain();
      const v = view(client(() => state), COMMANDS);
      within(await line(v)).getByRole("button", { name: "Force" }).focus();
      state = null;
      await act(async () => changes.change("runner_report"));
      await vi.waitFor(() => expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument());
      expect(document.activeElement).toBe(within(page(v)).getByRole("tabpanel", { name: "Commands" }));
    });

    it("keeps the line of a new drain when the end of the old drain arrives after it", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain();
      let resolve = () => {};
      const c = client(() => state, { endDrain: () => new Promise<RunnerDrain | null>((r) => (resolve = () => r(null))) });
      const v = view(c, COMMANDS);
      await user.click(within(await line(v)).getByRole("button", { name: "Force" }));
      state = drain({ opsRunId: null, since: ago(1_000) });
      await act(async () => changes.change("runner_report"));
      expect(await within(await line(v)).findByText("From make runner or make up in a console")).toBeInTheDocument();
      await act(async () => resolve());
      expect(within(await line(v)).getByText("From make runner or make up in a console")).toBeInTheDocument();
    });

    it("gives the focus to the tab panel when a new drain replaces the line before the end of the old drain arrives", async ({ signal }) => {
      const user = setupUser(signal);
      let state: RunnerDrain | null = drain();
      // A browser moves the focus from the disabled button to the body. jsdom does not, so the stub does it.
      const endDrain = () => {
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
        return new Promise<RunnerDrain | null>(() => {});
      };
      const v = view(client(() => state, { endDrain }), COMMANDS);
      within(await line(v)).getByRole("button", { name: "Force" }).focus();
      await user.keyboard("{Enter}");
      state = drain({ opsRunId: null, since: ago(1_000) });
      await act(async () => changes.change("runner_report"));
      expect(await within(await line(v)).findByText("From make runner or make up in a console")).toBeInTheDocument();
      expect(document.activeElement).toBe(within(page(v)).getByRole("tabpanel", { name: "Commands" }));
    });

    it("keeps the line with the error when the end of the drain fails", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(client(() => drain(), { endDrain: () => Promise.reject(new Error("HTTP 500")) }), COMMANDS);
      const region = await line(v);
      await user.click(within(region).getByRole("button", { name: "Force" }));
      expect(await within(region).findByRole("alert")).toHaveTextContent("Could not end the drain: HTTP 500");
      expect(within(region).getByRole("button", { name: "Force" })).toBeEnabled();
    });

    it("gives the focus back to Force when the end of the drain fails", async ({ signal }) => {
      const user = setupUser(signal);
      // A browser moves the focus from the disabled button to the body. jsdom does not, so the stub does it.
      const endDrain = () => {
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
        return Promise.reject(new Error("HTTP 500"));
      };
      const v = view(client(() => drain(), { endDrain }), COMMANDS);
      const region = await line(v);
      within(region).getByRole("button", { name: "Force" }).focus();
      await user.keyboard("{Enter}");
      expect(await within(region).findByRole("alert")).toHaveTextContent("Could not end the drain: HTTP 500");
      expect(document.activeElement).toBe(within(region).getByRole("button", { name: "Force" }));
    });

    it("hides the line at until, also when no load ends", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const v = view(client(() => drain({ until: new Date(Date.now() + 3_000).toISOString() })), COMMANDS);
      await line(v);
      await act(async () => vi.advanceTimersByTime(CLOCK_MS));
      expect(within(page(v)).queryByText("Drain before a restart of the runner")).not.toBeInTheDocument();
    });
  });

  describe("stacks tab", () => {
    const panel = (v: View) => within(page(v)).getByRole("tabpanel", { name: "Stacks" });
    const rows = async (v: View) =>
      within(await within(panel(v)).findByRole("list", { name: "Worktree stacks" })).getAllByRole("article");
    const open = (snapshot: () => Promise<ReturnType<typeof stacks>>) =>
      view(fakeClient({ ops: async () => ops(), stacks: snapshot }), STACKS);
    const services = (row: HTMLElement) => within(within(row).getByRole("list", { name: "Services" })).getAllByRole("listitem");

    it("opens from the URL, after Releases and Commands, and keeps the ARIA of the tabs", async () => {
      const v = open(async () => stacks());
      const panelEl = await within(page(v)).findByRole("tabpanel", { name: "Stacks" });
      expect(within(page(v)).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Releases", "Commands", "Stacks", "Health", "Runners"]);
      expect(tab(v, "Stacks")).toHaveAttribute("aria-selected", "true");
      expect(tab(v, "Stacks")).toHaveAttribute("tabindex", "0");
      expect(tab(v, "Releases")).toHaveAttribute("tabindex", "-1");
      expect(tab(v, "Stacks")).toHaveAttribute("aria-controls", panelEl.id);
      expect(within(page(v)).queryByRole("article", { name: "Release" })).not.toBeInTheDocument();
    });

    it("shows a row for each stack: the worktree, the project, the watch, the run kind and status, and if the watch is open or done", async () => {
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({ project: "wt-a", worktree: "/repo/.worktrees/wt-a", run: stackRun({ watchId: "w2", issue: "WT-2", kind: "handoff", status: "running" }) }),
            stackRow({ project: "wt-b", worktree: "/repo/.worktrees/wt-b", run: stackRun({ watchId: "w3", issue: "WT-3", kind: "dev", status: "done", watchDone: true }), services: [{ name: "api", state: "exited", health: null }] }),
            stackRow({ project: "wt-c", worktree: "/repo/.worktrees/wt-c/" }),
          ],
        }),
      );
      const [a, b, c] = await rows(v);
      expect(a).toHaveAccessibleName("wt-a");
      expect(within(a!).getByText("wt-a", { selector: "code" })).toBeInTheDocument();
      expect(within(a!).getByRole("link", { name: "WT-2" })).toHaveAttribute("href", "/watches/w2");
      expect(a).toHaveTextContent("handoff");
      expect(within(a!).getByText("running", { selector: ".badge" })).toBeInTheDocument();
      expect(a).toHaveTextContent("Open watch");
      expect(within(b!).getByRole("link", { name: "WT-3" })).toHaveAttribute("href", "/watches/w3");
      expect(b).toHaveTextContent("Done watch");
      expect(b).not.toHaveTextContent("still up");
      expect(c).toHaveAccessibleName("wt-c");
      expect(c).toHaveTextContent("No run");
      expect(within(c!).queryByRole("link")).not.toBeInTheDocument();
      // The tab only reads: it has no button.
      expect(within(panel(v)).queryByRole("button")).not.toBeInTheDocument();
    });

    // A run has no team: the path with no team loads the watch and goes on to its team, not to the prefix of the key.
    it("links the watch of a stack to the watch page with no team", async () => {
      const v = open(async () => stacks({ stacks: [stackRow({ run: stackRun({ watchId: "w4", issue: "DEV-4" }) })] }));
      const [row] = await rows(v);
      expect(within(row!).getByRole("link", { name: "DEV-4" })).toHaveAttribute("href", "/watches/w4");
    });

    it("links a run with no issue as No issue to its watch, and says from status for a run with no kind", async () => {
      const v = open(async () =>
        stacks({ stacks: [stackRow({ run: stackRun({ watchId: "w9", issue: null, kind: null }) })] }),
      );
      const [row] = await rows(v);
      expect(within(row!).getByRole("link", { name: "No issue" })).toHaveAttribute("href", "/watches/w9");
      expect(within(row!).getByText("from status")).toBeInTheDocument();
    });

    it("names a stack by its worktree when the compose file is in a subdirectory of the worktree", async () => {
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({ project: "wt-a", worktree: "/repo/.worktrees/wt-a/docker" }),
            stackRow({ project: "wt-b", worktree: "/repo/.worktrees/wt-b/docker" }),
          ],
        }),
      );
      const [a, b] = await rows(v);
      expect(a).toHaveAccessibleName("wt-a");
      expect(b).toHaveAccessibleName("wt-b");
      expect(within(a!).getByText("wt-a", { selector: ".card-title" })).toHaveAttribute("title", "/repo/.worktrees/wt-a/docker");
    });

    it("lists each service of a stack with its state and health", async () => {
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({
              services: [
                { name: "api", state: "running", health: "healthy" },
                { name: "db", state: "running", health: null },
              ],
            }),
          ],
        }),
      );
      const [row] = await rows(v);
      const [api, db] = services(row!);
      expect(api).toHaveTextContent("api running, healthy");
      expect(db).toHaveTextContent(/^db running$/);
      expect(api).not.toHaveClass("stack-service-out");
      expect(db).not.toHaveClass("stack-service-out");
      expect(row).not.toHaveClass("stack-down");
    });

    it("lists each container of a service that repeats, with no duplicate key", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({
              services: [
                { name: "api", state: "running", health: null },
                { name: "api", state: "exited", health: null },
              ],
            }),
          ],
        }),
      );
      const [row] = await rows(v);
      const keyErrors = error.mock.calls.filter((args) => /same key/.test(String(args[0])));
      error.mockRestore();
      expect(services(row!).map((s) => s.textContent)).toEqual(["api running", "api exited, needs attention"]);
      expect(keyErrors).toEqual([]);
    });

    it("makes a service stand out when it is not running, or its health is not null and not healthy", async () => {
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({
              services: [
                { name: "api", state: "running", health: "unhealthy" },
                { name: "db", state: "exited", health: null },
                { name: "web", state: "running", health: "starting" },
                { name: "worker", state: "running", health: "healthy" },
              ],
            }),
          ],
        }),
      );
      const [row] = await rows(v);
      expect(services(row!).map((s) => s.classList.contains("stack-service-out"))).toEqual([true, true, true, false]);
      const marks = services(row!).map((s) => within(s).queryByText(", needs attention"));
      expect(marks.map((m) => m !== null)).toEqual([true, true, true, false]);
      for (const mark of marks.slice(0, 3)) expect(mark).toHaveClass("visually-hidden");
      // A stack with a running service is not down.
      expect(row).not.toHaveClass("stack-down");
    });

    it("marks a stack as down when no service runs, when it has no service, or when its services are null, and shows the error", async () => {
      const v = open(async () =>
        stacks({
          stacks: [
            stackRow({ project: "wt-a", worktree: "/r/.worktrees/wt-a", services: [{ name: "api", state: "exited", health: null }] }),
            stackRow({ project: "wt-b", worktree: "/r/.worktrees/wt-b", services: [] }),
            stackRow({ project: "wt-c", worktree: "/r/.worktrees/wt-c", services: null, error: "docker: permission denied" }),
          ],
        }),
      );
      const all = await rows(v);
      for (const row of all) {
        expect(row).toHaveClass("stack-down");
        expect(within(row).getByText("Down", { selector: ".badge" })).toBeInTheDocument();
      }
      expect(all[1]).toHaveTextContent("No service.");
      expect(within(all[2]!).getByText("Could not read the stack: docker: permission denied")).toHaveClass("run-error");
    });

    it("marks a stack of a done watch with a running service as Done watch, still up", async () => {
      const v = open(async () =>
        stacks({ stacks: [stackRow({ run: stackRun({ status: "done", watchDone: true }) })] }),
      );
      const [row] = await rows(v);
      expect(row).toHaveClass("stack-still-up");
      expect(within(row!).getByText("Done watch, still up")).toHaveClass("badge");
    });

    it("shows Last report and the time of the report above the rows", async () => {
      const snapshot = stacks({ reportedAt: ago(20_000), stacks: [stackRow()] });
      const v = open(async () => snapshot);
      const line = (await within(panel(v)).findByText(/^Last report/)).closest("p")!;
      expect(line).toHaveTextContent(`Last report ${formatRelative(snapshot.reportedAt!)}`);
      expect(line.querySelector("time")).toHaveAttribute("dateTime", snapshot.reportedAt);
      const list = within(panel(v)).getByRole("list", { name: "Worktree stacks" });
      expect(line.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("says that an old report is old, and shows the state as unknown, not as down", async () => {
      const old = ago(STACK_REPORT_LIMIT_MS + 30_000);
      const v = open(async () =>
        stacks({
          reportedAt: old,
          stacks: [
            stackRow({ project: "wt-a", worktree: "/r/.worktrees/wt-a", services: [{ name: "api", state: "exited", health: null }] }),
            stackRow({ project: "wt-b", worktree: "/r/.worktrees/wt-b", run: stackRun({ watchDone: true }) }),
          ],
        }),
      );
      expect(await within(panel(v)).findByText("The report is old: the state of each stack is unknown.")).toBeInTheDocument();
      const all = await rows(v);
      for (const row of all) {
        expect(row).toHaveTextContent("State unknown.");
        expect(row).not.toHaveClass("stack-down");
        expect(row).not.toHaveClass("stack-still-up");
        expect(within(row).queryByText("Down")).not.toBeInTheDocument();
        expect(within(row).queryByRole("list", { name: "Services" })).not.toBeInTheDocument();
      }
      expect(all[1]).toHaveTextContent("Done watch");
      expect(all[1]).not.toHaveTextContent("still up");
    });

    it("shows the report as unknown when it gets old while the tab shows", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const snapshot = stacks({ stacks: [stackRow({ services: [] })] });
      const v = open(async () => snapshot);
      const [row] = await rows(v);
      expect(row).toHaveClass("stack-down");
      await act(async () => vi.advanceTimersByTimeAsync(STACK_REPORT_LIMIT_MS + 5_000));
      expect(within(panel(v)).getByText("The report is old: the state of each stack is unknown.")).toBeInTheDocument();
      expect((await rows(v))[0]).not.toHaveClass("stack-down");
    });

    it("shows the error of the snapshot with the time of the report", async () => {
      const snapshot = stacks({ reportedAt: ago(10_000), error: "docker compose ls failed" });
      const v = open(async () => snapshot);
      expect(await within(panel(v)).findByText("Could not list the stacks: docker compose ls failed")).toHaveClass("run-error");
      expect(within(panel(v)).getByText(/^Last report/).closest("p")).toHaveTextContent(formatRelative(snapshot.reportedAt!));
      expect(within(panel(v)).queryByText("No worktree stack is up.")).not.toBeInTheDocument();
    });

    it("says that there is no stack report yet", async () => {
      const v = open(async () => ({ reportedAt: null, error: null, stacks: [] }));
      expect(await within(panel(v)).findByText("No stack report yet.")).toBeInTheDocument();
      expect(within(panel(v)).queryByText(/^Last report/)).not.toBeInTheDocument();
    });

    it("says that no worktree stack is up when the snapshot has no stacks", async () => {
      const v = open(async () => stacks());
      expect(await within(panel(v)).findByText("No worktree stack is up.")).toBeInTheDocument();
    });

    it("does not say that no stack is up when an empty report is old", async () => {
      const v = open(async () => stacks({ reportedAt: ago(STACK_REPORT_LIMIT_MS + 30_000) }));
      expect(await within(panel(v)).findByText("The report is old: the state of each stack is unknown.")).toBeInTheDocument();
      expect(within(panel(v)).getByText(/^Last report/)).toBeInTheDocument();
      expect(within(panel(v)).queryByText("No worktree stack is up.")).not.toBeInTheDocument();
    });

    it("shows the error state when the load fails", async () => {
      const v = open(() => Promise.reject(new Error("HTTP 500")));
      expect(await within(panel(v)).findByRole("alert")).toHaveTextContent("Could not load the stacks: HTTP 500");
      expect(within(panel(v)).queryByText("No stack report yet.")).not.toBeInTheDocument();
    });

    it("keeps the last data with a note when a load fails after a load", async () => {
      let snapshot = () => Promise.resolve(stacks({ stacks: [stackRow()] }));
      const v = open(() => snapshot());
      await rows(v);
      snapshot = () => Promise.reject(new Error("HTTP 500"));
      await act(async () => changes.change("stacks_report"));
      expect(await within(panel(v)).findByRole("alert")).toHaveTextContent("Could not refresh the stacks. Showing the last data.");
      expect(await rows(v)).toHaveLength(1);
    });

    it("loads again on a change of the snapshot, the runs or the watches", async () => {
      const client = fakeClient({ ops: async () => ops(), stacks: async () => stacks() });
      const v = view(client, STACKS);
      await within(page(v)).findByText("No worktree stack is up.");
      const before = client.stacks.get.mock.calls.length;
      for (const [n, topic] of (["stacks_report", "runs", "watches"] as const).entries()) {
        await act(async () => changes.change(topic));
        expect(client.stacks.get).toHaveBeenCalledTimes(before + n + 1);
      }
    });

    it("is not a live region: a screen reader does not announce a change of a stack", async () => {
      const v = open(async () => stacks({ stacks: [stackRow()] }));
      await rows(v);
      const list = within(panel(v)).getByRole("list", { name: "Worktree stacks" });
      expect(list.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
      expect(list.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
    });
  });
  describe("health tab", () => {
    const panel = (v: View) => within(page(v)).getByRole("tabpanel", { name: "Health" });
    const zero = { scoping: 0, dev: 0, review: 0, handoff: 0, merge: 0, answer: 0, chat: 0, ops: 0, check: 0 };
    const health = (overrides: Partial<Health> = {}): Health => ({
      slots: {
        maxRuns: 5,
        forced: 1,
        active: { ...zero, dev: 3, review: 1 },
        queued: { ...zero, dev: 2, merge: 1 },
        oldestQueuedAt: ago(5 * 60_000 + 30_000),
      },
      failedLastHour: [
        { error: "git fetch failed: exit <n>", count: 2, runIds: ["run-b2", "run-b1"] },
        { error: "", count: 1, runIds: ["run-c1"] },
      ],
      restarts: [{ at: ago(2 * 60 * 60_000), runner: "0a1b2c3d-0000-4000-8000-000000000001", pid: 4242 }],
      heartbeatGaps: [{ from: ago(2 * 60 * 60_000 + 90_000), to: ago(2 * 60 * 60_000) }],
      ...overrides,
    });

    it("shows the slots, the failures, the restarts and the gaps of the team of the page", async () => {
      const teamHealth = vi.fn(async () => health());
      const client = fakeClient({ ops: async () => ops(), teamHealth, runners: async () => [runnerState("WT"), runnerState("NS")] });
      const v = view(client, `/ns${HEALTH}`);
      // The page of NS waits for the load of the teams.
      const rows = within(await within(await v.findByRole("region", { name: "Ops" })).findByRole("table", { name: "Runs by kind" })).getAllByRole("row");
      expect(teamHealth).toHaveBeenCalledWith("NS");
      expect(tab(v, "Health")).toHaveAttribute("aria-selected", "true");
      expect(rows.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
        ["Kind", "Active", "Queued"],
        ["dev", "3", "2"],
        ["review", "1", "0"],
        ["merge", "0", "1"],
      ]);
      expect(within(panel(v)).getByText("4 of 5 slots active, 1 forced. 3 queued.")).toBeInTheDocument();
      expect(within(panel(v)).getByText(/The oldest queued run waits for 5m \d+s/)).toBeInTheDocument();
      const failures = within(within(panel(v)).getByRole("list", { name: "Failures by error" })).getAllByRole("listitem");
      expect(failures[0]).toHaveTextContent(/^2 runs: git fetch failed: exit <n>/);
      expect(failures[1]).toHaveTextContent(/^1 run: no error text/);
      // The name of each run link starts with its visible text: the prefix of the run ID.
      const link = (i: number, name: RegExp) => within(failures[i]!).getByRole("link", { name });
      expect(link(0, /^run-b2/)).toHaveAttribute("href", "/runs/run-b2");
      expect(link(0, /^run-b1/)).toHaveAttribute("href", "/runs/run-b1");
      expect(within(failures[0]!).getAllByRole("link")).toHaveLength(2);
      expect(link(1, /^run-c1/)).toHaveAttribute("href", "/runs/run-c1");
      const restarts = within(within(panel(v)).getByRole("list", { name: "Restarts" })).getAllByRole("listitem");
      expect(restarts.map((r) => r.textContent)).toEqual([`${formatRelative(ago(2 * 60 * 60_000), Date.now())} runner 0a1b2c3d, pid 4242`]);
      const gaps = within(within(panel(v)).getByRole("list", { name: "Heartbeat gaps" })).getAllByRole("listitem");
      expect(gaps[0]!.textContent).toMatch(/^1m 30s with no heartbeat, until /);
    });

    it("says when the max runs is unknown and the team has nothing to show", async () => {
      const empty = health({
        slots: { maxRuns: null, forced: null, active: zero, queued: zero, oldestQueuedAt: null },
        failedLastHour: [],
        restarts: [],
        heartbeatGaps: [],
      });
      const v = view(fakeClient({ ops: async () => ops(), teamHealth: async () => empty }), HEALTH);
      expect(await within(page(v)).findByText("The max runs is unknown: no runner report with slots.")).toBeInTheDocument();
      for (const text of [
        "No run is active or queued.",
        "No queued run waits for a slot.",
        "No run failed in the last hour.",
        "No restart of the runner.",
        "No gap in the heartbeat of the runner.",
      ]) {
        expect(within(panel(v)).getByText(text)).toBeInTheDocument();
      }
    });

    it("shows an open gap of the heartbeat as no heartbeat since its start", async () => {
      const heartbeatGaps = [{ from: ago(5 * 60_000), to: null }, ...health().heartbeatGaps];
      const v = view(fakeClient({ ops: async () => ops(), teamHealth: async () => health({ heartbeatGaps }) }), HEALTH);
      const gaps = within(await within(page(v)).findByRole("list", { name: "Heartbeat gaps" })).getAllByRole("listitem");
      expect(gaps[0]!.textContent).toMatch(/^No heartbeat for 5m \d+s, since /);
      expect(gaps[0]!.textContent).toMatch(new RegExp(`since ${formatRelative(heartbeatGaps[0]!.from, Date.now())}$`));
      expect(gaps[1]!.textContent).toMatch(/^1m 30s with no heartbeat, until /);
    });

    it("counts no ops run in the active slots: the supervisor runs it", async () => {
      const slots = { maxRuns: 1, forced: 0, active: { ...zero, ops: 1 }, queued: zero, oldestQueuedAt: null };
      const v = view(fakeClient({ ops: async () => ops(), teamHealth: async () => health({ slots }) }), HEALTH);
      expect(await within(page(v)).findByText("0 of 1 slots active, 0 forced. 0 queued.")).toBeInTheDocument();
      expect(within(panel(v)).queryByText(/1 of 1 slots active/)).toBeNull();
      expect(within(within(panel(v)).getByRole("table", { name: "Runs by kind" })).getByRole("rowheader", { name: "ops" })).toBeInTheDocument();
    });

    it("keeps the last data with a note when a refresh fails after a load", async () => {
      let load = () => Promise.resolve(health());
      const v = view(fakeClient({ ops: async () => ops(), teamHealth: () => load() }), HEALTH);
      await within(page(v)).findByRole("table", { name: "Runs by kind" });
      load = () => Promise.reject(new Error("HTTP 500"));
      await act(async () => changes.change("runs"));
      expect(await within(panel(v)).findByRole("alert")).toHaveTextContent("Could not refresh the health. Showing the last data.");
      expect(within(panel(v)).getByRole("table", { name: "Runs by kind" })).toBeInTheDocument();
    });

    it("shows the error of a failed load", async () => {
      const v = view(fakeClient({ ops: async () => ops(), teamHealth: async () => Promise.reject(new Error("boom")) }), HEALTH);
      expect(await within(page(v)).findByRole("alert")).toHaveTextContent("Could not load the health: boom");
    });
  });
});

// The runner row is in the Runners tab, the last tab. While the runner of the team has a state that needs action, a
// line above the other tabs names the states and links to the Runners tab (WT-961).
describe("the Runners tab and the runner warning line", () => {
  const RUNNERS = "/ops?tab=runners";
  const CONTRACT = "7";
  const GIB = 1024 ** 3;
  const runnerReport = (over: Partial<RunnerReport> = {}): RunnerReport => ({
    claimStop: null,
    usageLimit: null,
    repo: "acme/watchtower",
    contract: CONTRACT,
    slots: null,
    host: null,
    code: null,
    openPrs: null,
    targetRepo: null, linear: null,
    reportedAt: ago(30_000),
    ...over,
  });
  const lease = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-60_000) };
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
  // A runner of WT with no state that needs action: it holds the lease, has the contract of the api, a current
  // checkout and free disks.
  const healthy = (over: Parameters<typeof fakeClient>[0] = {}) =>
    fakeClient({
      ops: async () => ops(),
      health: async () => ({ ok: true, contract: CONTRACT }),
      runners: async () => [runnerState("WT", { lease, report: runnerReport() })],
      checkout: async () => ({ report: checkoutReport() }),
      disk: async () => ({ report: diskReport() }),
      ...over,
    });
  const warning = (v: View) => within(page(v)).queryByText(/^Runner of /);
  // The end of each load of the page, so that a line that does not show is not a line that waits for a load.
  const settled = async (client: ReturnType<typeof fakeClient>) => {
    await vi.waitFor(() => {
      expect(client.runners.list).toHaveBeenCalled();
      expect(client.checkout.get).toHaveBeenCalled();
      expect(client.disk.get).toHaveBeenCalled();
    });
    await act(async () => {});
  };

  it("opens the first tab of the team with no tab, with no runner row", async () => {
    const client = healthy();
    const v = view(client, "/ops");
    expect(await releaseButton(v)).toBeInTheDocument();
    await settled(client);
    expect(tab(v, "Releases")).toHaveAttribute("aria-selected", "true");
    expect(within(page(v)).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Releases", "Commands", "Stacks", "Health", "Runners"]);
    expect(within(page(v)).queryByRole("list", { name: "Runners" })).not.toBeInTheDocument();
    expect(page(v).querySelector(".runner-row")).toBeNull();
  });

  it("opens the Runners tab with the runner row of the team: head, running runs, checkout, disks and claim", async () => {
    const usageLimit = { since: ago(60 * 60_000), resetsAt: ago(-4 * 60 * 60_000), limit: "five_hour" };
    const v = view(healthy({ runners: async () => [runnerState("WT", { lease, report: runnerReport({ usageLimit }) })] }), RUNNERS);
    const panel = await within(page(v)).findByRole("tabpanel", { name: "Runners" });
    expect(tab(v, "Runners")).toHaveAttribute("aria-selected", "true");
    const row = await within(within(panel).getByRole("list", { name: "Runners" })).findByRole("article", { name: "WT" });
    await vi.waitFor(() => expect(row.querySelector(".runner-head")).toHaveTextContent("Runner pid 40 holds the lease."));
    expect(await within(row).findByText("No run running.")).toBeInTheDocument();
    await vi.waitFor(() => expect(row).toHaveTextContent("Checkout at abc1234, current with origin/main."));
    await vi.waitFor(() => expect(row).toHaveTextContent("No disk is below the limit."));
    expect(within(row).getByText(/paused at a Claude usage limit/)).toBeInTheDocument();
  });

  const expired = { ...lease, expiresAt: ago(60_000) };
  it.each([
    ["no runner holds the lease", { runners: async () => [runnerState("WT", { report: runnerReport() })] }, "offline"],
    ["the lease is over", { runners: async () => [runnerState("WT", { lease: expired, report: runnerReport() })] }, "offline"],
    ["the team has no runner report", { runners: async () => [] }, "offline"],
    ["the runner has an older contract", { runners: async () => [runnerState("WT", { lease, report: runnerReport({ contract: "6" }) })] }, "older contract"],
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
      { runners: async () => [runnerState("WT", { lease, report: runnerReport({ linear: { key: "WT", problem: "team", checkedAt: ago(60_000) } }) })] },
      "Linear team not visible",
    ],
    [
      "Linear refuses LINEAR_TOKEN",
      { runners: async () => [runnerState("WT", { lease, report: runnerReport({ linear: { key: "WT", problem: "token", checkedAt: ago(60_000) } }) })] },
      "Linear token refused",
    ],
    [
      "the claim stopped",
      { runners: async () => [runnerState("WT", { lease, report: runnerReport({ claimStop: { reason: "a bad run", since: ago(60_000), retryAt: ago(-60_000) } }) })] },
      "claim stopped",
    ],
    [
      "the usage is paused",
      { runners: async () => [runnerState("WT", { lease, report: runnerReport({ usageLimit: { since: ago(60_000), resetsAt: ago(-60 * 60_000), limit: "five_hour" } }) })] },
      "paused at a usage limit",
    ],
  ] as const)("warns on the other tabs when %s", async (_, over, state) => {
    for (const path of ["/ops", COMMANDS, STACKS, HEALTH]) {
      const { container, unmount } = renderApp(healthy(over), path);
      const status = await within(page(within(container))).findByText(`Runner of WT: ${state}.`);
      expect(status).toHaveAttribute("role", "status");
      unmount();
    }
  });

  it.each([
    ["the runners", { runners: async () => Promise.reject(new Error("down")) }],
    ["the checkout", { checkout: async () => Promise.reject(new Error("down")) }],
    ["the disks", { disk: async () => Promise.reject(new Error("down")) }],
  ] as const)("shows no warning line when the load of %s fails", async (_, over) => {
    const client = healthy(over);
    const v = view(client, "/ops");
    await releaseButton(v);
    await settled(client);
    expect(warning(v)).toBeNull();
  });

  it("does not blame the runner for a lease that ends after the refresh of the runners fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [runnerState("WT", { lease: { ...lease, expiresAt: ago(-30_000) }, report: runnerReport() })];
    const client = healthy({ runners: () => load() });
    const v = view(client, "/ops");
    await releaseButton(v);
    await settled(client);
    expect(warning(v)).toBeNull();
    load = async () => Promise.reject(new Error("down"));
    await reload(60_000);
    await act(async () => {});
    expect(warning(v)).toBeNull();
  });

  // The loads of these reports have no key (useLive): the page judges each report by its age. A second mount shows
  // nothing of the report of the first mount, which is old by then, while its load does not end.
  const never = () => new Promise<never>(() => {});
  it.each([
    ["the supervisor report", { ops: never }, COMMANDS, /Supervisor not running/],
    ["the stack report", { stacks: never }, STACKS, /The report is old/],
    ["the checkout report", { checkout: never }, "/ops", /^Runner of /],
    ["the disk report", { disk: never }, "/ops", /^Runner of /],
    ["the lease of the runner", { runners: never }, "/ops", /^Runner of /],
  ] as const)("does not judge %s of an earlier mount by its age", async (_, held, path, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fresh = (over: Parameters<typeof fakeClient>[0] = {}) =>
      healthy({
        stacks: async () => stacks({ reportedAt: ago(0) }),
        runners: async () => [runnerState("WT", { lease: { ...lease, expiresAt: ago(-60_000) }, report: runnerReport() })],
        ...over,
      });
    const first = fresh();
    const { unmount } = renderApp(first, path);
    await settled(first);
    unmount();
    vi.setSystemTime(Date.now() + 6 * 60_000);

    const client = fresh(held);
    const v = view(client, path);
    await settled(client);
    expect(within(page(v)).queryByText(text)).not.toBeInTheDocument();
    for (const button of within(page(v)).queryAllByRole("button", { name: /^(Release|Restart the runner|Pull main|Docker up)$/ })) expect(button).toBeEnabled();
  });

  // An older runner, a runner with no answer of Linear yet, and a token that reads the Linear team: no state of Linear.
  it.each([
    ["the report has no check of Linear", null],
    ["LINEAR_TOKEN reads the Linear team", { key: "WT", problem: null, checkedAt: ago(60_000) }],
  ] as const)("shows no warning line when %s", async (_, linear) => {
    const client = healthy({ runners: async () => [runnerState("WT", { lease, report: runnerReport({ linear }) })] });
    const v = view(client, "/ops");
    await releaseButton(v);
    await settled(client);
    expect(warning(v)).toBeNull();
  });

  it("does not name a problem of Linear from the last load after a failed refresh of the runners", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const linear = { key: "WT", problem: "token" as const, checkedAt: ago(60_000) };
    let load: () => Promise<RunnerState[]> = async () => [runnerState("WT", { lease: { ...lease, expiresAt: ago(-120_000) }, report: runnerReport({ linear }) })];
    const client = healthy({ runners: () => load() });
    const v = view(client, "/ops");
    expect(await within(page(v)).findByText("Runner of WT: Linear token refused.")).toBeInTheDocument();
    load = async () => Promise.reject(new Error("down"));
    await reload(60_000);
    await vi.waitFor(() => expect(warning(v)).toBeNull());
  });

  it("shows no warning line when no state needs action", async () => {
    const client = healthy();
    const v = view(client, "/ops");
    await releaseButton(v);
    await settled(client);
    expect(warning(v)).toBeNull();
    expect(within(page(v)).queryByRole("link", { name: "See Runners" })).toBeNull();
  });

  it("shows no warning line on the Runners tab: the row shows the states", async () => {
    const client = healthy({ runners: async () => [], disk: async () => ({ report: null }) });
    const v = view(client, RUNNERS);
    await within(page(v)).findByRole("list", { name: "Runners" });
    await settled(client);
    expect(warning(v)).toBeNull();
    expect(await within(page(v)).findByText(/^No disk report from the runner\.$/)).toBeInTheDocument();
  });

  it("names the states in one line above the tabs, and See Runners selects the Runners tab", async ({ signal }) => {
    const user = setupUser(signal);
    const held = diskReport({ held: true, disks: [{ path: "/", free: GIB, size: 100 * GIB, error: null }] });
    const v = view(healthy({ runners: async () => [], disk: async () => ({ report: held }) }), "/ops");
    const status = await within(page(v)).findByText("Runner of WT: offline, disk below the limit.");
    expect(status).toHaveAttribute("role", "status");
    const line = status.closest("p")!;
    expect(line).toHaveTextContent(/^Runner of WT: offline, disk below the limit\. See Runners$/);
    // The line is above the tabs.
    expect(line.compareDocumentPosition(within(page(v)).getByRole("tablist")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const link = within(line).getByRole("link", { name: "See Runners" });
    expect(link).toHaveAttribute("href", "/wt/ops?tab=runners");
    await user.click(link);
    expect(tab(v, "Runners")).toHaveAttribute("aria-selected", "true");
    expect(tab(v, "Runners")).toHaveFocus();
    expect(await within(page(v)).findByRole("list", { name: "Runners" })).toBeInTheDocument();
    expect(warning(v)).toBeNull();
  });

  it("puts a state that comes later in the status that is already there", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<RunnerState[]> = async () => [runnerState("WT", { lease, report: runnerReport() })];
    const client = healthy({ runners: () => load() });
    const v = view(client, "/ops");
    await releaseButton(v);
    await settled(client);
    expect(warning(v)).toBeNull();
    const status = page(v).querySelector(".ops-runner-warn-none [role=status]");
    expect(status).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    load = async () => [];
    await reload(60_000);
    await vi.waitFor(() => expect(status).toHaveTextContent(/^Runner of WT: offline\.$/));
    expect(status).toBeInTheDocument();
    expect(within(page(v)).getByRole("link", { name: "See Runners" })).toBeInTheDocument();
  });

  // jsdom does not apply the style sheet, so the test reads the rule: on a narrow screen, the link does not break.
  it("keeps See Runners on one line", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.ops-runner-warn a \{[^}]*white-space: nowrap;/);
  });

  it("names the team of the page in the line, and the link stays under the team", async () => {
    const v = view(healthy({ runners: async () => [runnerState("WT", { lease, report: runnerReport() }), runnerState("NS", { report: runnerReport() })] }), "/ns/ops");
    // The route of the team waits for the teams of GET /teams before the page shows.
    const region = await v.findByRole("region", { name: "Ops" });
    expect(await within(region).findByText("Runner of NS: offline.")).toBeInTheDocument();
    expect(within(page(v)).getByRole("link", { name: "See Runners" })).toHaveAttribute("href", "/ns/ops?tab=runners");
  });
});

// Each team has its releases (ADR 0033). The release of a project is a record only: no follow-up and no drain.
describe("the ops page of a project team", () => {
  const ASGN01 = "/asgn01/ops";
  const teams = async () => [runnerState("WT"), runnerState("ASGN01")];
  // The route of the team waits for the runners before it shows the page.
  const open = async (client: ReturnType<typeof fakeClient>, path = ASGN01) => {
    const v = view(client, path);
    await v.findByRole("region", { name: "Ops" });
    return v;
  };
  const pr = { number: 12, title: "Add the form", url: "https://github.com/o/p/pull/12", issue: null };
  const commit = { sha: "d".repeat(40), subject: "docs: a typo", url: `https://github.com/o/p/commit/${"d".repeat(40)}` };
  const projectRelease = release({
    team: "ASGN01",
    prevSha: "b".repeat(40),
    prs: [pr],
    commits: [commit],
    tag: "release-1",
    githubUrl: "https://github.com/o/p/releases/tag/release-1",
    publishedAt: "2026-11-01T10:06:00.000Z",
  });

  it("has the tabs Releases, Commands, Stacks, Health and Runners, and opens Releases with the Release button and the releases of the team", async () => {
    const client = fakeClient({ ops: async () => ops(), runners: teams, releases: async () => [projectRelease] });
    const v = await open(client);
    expect(await releaseButton(v)).toBeEnabled();
    expect(within(page(v)).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Releases", "Commands", "Stacks", "Health", "Runners"]);
    expect(tab(v, "Releases")).toHaveAttribute("aria-selected", "true");
    expect(within(await releaseList(v)).getAllByRole("article")).toHaveLength(1);
    expect(client.releases.list).toHaveBeenCalledWith({ team: "ASGN01" });
    expect(client.releases.list).not.toHaveBeenCalledWith({ team: "WT" });
  });

  it("has only Restart the runner in the Commands tab", async () => {
    const v = await open(fakeClient({ ops: async () => ops(), runners: teams }), `${ASGN01}?tab=commands`);
    const list = await within(page(v)).findByRole("list", { name: "Ops actions" });
    expect(within(list).getAllByRole("heading").map((h) => h.textContent)).toEqual(["Restart the runner"]);
  });

  it.each([
    ["no current supervisor report", ops({ supervisor: null })],
    ["an active op of the team", ops({ last: { runner: op({ opsAction: "runner", status: "running" }), pull: null, up: null, release: null } })],
    ["a running release of the team", ops({ last: { runner: null, pull: null, up: null, release: op({ opsAction: "release", status: "running" }) } })],
  ])("disables the Release button with %s", async (_, state) => {
    const v = await open(fakeClient({ ops: async () => state, runners: teams }));
    expect(await releaseButton(v)).toBeDisabled();
  });

  it("starts a release of the team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      ops: async () => ops(),
      runners: teams,
      startOps: async () => ({ started: true, run: op({ id: "op2", opsAction: "release", status: "queued" }) }),
    });
    const v = await open(client);
    await user.click(await releaseButton(v));
    expect(client.ops.start).toHaveBeenCalledWith({ action: "release", team: "ASGN01" });
  });

  it("shows the SHA, the PRs, the commits, the publish state and the watch of a release, with no follow-up or drain line", async () => {
    // A failed release op that names a follow-up, and a drain of the runner of the team: a project shows neither on the
    // Releases tab.
    const last = op({ id: "op1", opsAction: "release", status: "failed", summary: "Stopped by the user.", opsFollowUp: "up" });
    const drain: RunnerDrain = {
      opsRunId: "6f1c2d3e-4a5b-4c6d-8e7f-001122334455",
      runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01",
      since: ago(60_000),
      until: new Date(Date.now() + 9 * 60_000).toISOString(),
      stopAt: null,
    };
    const client = fakeClient({
      ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }),
      runners: async () => [runnerState("WT"), runnerState("ASGN01", { drain })],
      releases: async () => [projectRelease],
    });
    const v = await open(client);
    await releaseButton(v);
    const panel = await releasesPanel(v);
    const row = within(await releaseList(v)).getByRole("article", { name: "Release a1b2c3d, done" });
    expect(within(row).getByRole("button", { name: "Copy SHA" })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "#12" })).toHaveAttribute("href", pr.url);
    expect(within(row).getByRole("list", { name: "Commits with no PR" })).toHaveTextContent("docs: a typo");
    expect(within(row).getByRole("link", { name: "release-1" })).toHaveAttribute("href", projectRelease.githubUrl);
    expect(within(row).getByText("published")).toBeInTheDocument();
    expectWatchIcon(row, "Open the watch", "/runs/op1");
    expect(within(panel).queryByText(/Follow-up/)).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /^Follow-up/ })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("region", { name: "Drain before a restart of the runner" })).not.toBeInTheDocument();
  });

  it("keeps the releases of WT, with the follow-up, on /wt/ops", async () => {
    const last = op({ opsAction: "release", status: "failed", summary: "Stopped by the user.", opsFollowUp: "up" });
    const client = fakeClient({ ops: async () => ops({ last: { runner: null, pull: null, up: null, release: last } }), releases: async () => [release({})] });
    const v = view(client, "/wt/ops");
    expect(await releaseButton(v)).toBeEnabled();
    expect(within(page(v)).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Releases", "Commands", "Stacks", "Health", "Runners"]);
    expect(within(await releasesPanel(v)).getByRole("button", { name: "Follow-up: Docker up" })).toBeInTheDocument();
    expect(await releaseList(v)).toBeInTheDocument();
    expect(client.releases.list).toHaveBeenCalledWith({ team: "WT" });
  });
});
