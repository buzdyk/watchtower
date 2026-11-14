import { act, render, waitFor, within } from "@testing-library/react";
import type { CheckoutReport, DiskReport, RunnerState } from "@watchtower/contract";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ChangesProvider } from "./changes.tsx";
import { ClientProvider } from "./client.tsx";
import { run, sighting, stacks, stackRow, stackRun, watch } from "./test/fixtures.ts";
import { changes, fakeClient, reload, setupUser, type View, view } from "./test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

// Teams and their runners (ADR 0033): one row for each team on the Dashboard and the Ops page, the team pickers,
// and the team and the repo of a sighting and of a watch.

const GIB = 1024 ** 3;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const CONTRACT = "7";

const runner = (team: string, over: Partial<RunnerState["report"] & { lease: RunnerState["lease"] }> = {}): RunnerState => {
  const { lease = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-30_000) }, ...report } = over;
  return {
    team,
    report: {
      claimStop: null,
      usageLimit: null,
      repo: team === "WT" ? "acme/watchtower" : `acme/${team.toLowerCase()}`,
      contract: CONTRACT,
      slots: null,
      reportedAt: ago(60_000),
      ...report,
    },
    lease,
    drain: null,
  };
};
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
const down = async (): Promise<never> => {
  throw new Error("down");
};

type Overrides = Parameters<typeof fakeClient>[0];
// Two teams by default: NS (stale checkout) and WT, current, with the same contract as the api.
const twoTeams = (over: Overrides = {}): Overrides => ({
  runners: async () => [runner("NS"), runner("WT")],
  health: async () => ({ ok: true, contract: CONTRACT }),
  checkout: async ({ team }) => ({
    report: team === "NS" ? checkoutReport({ reportedAt: ago(6 * 60_000) }) : checkoutReport(),
  }),
  disk: async () => ({ report: diskReport() }),
  ...over,
});

const rowsOf = async (v: View) => within(await v.findByRole("list", { name: "Runners" })).findAllByRole("article");
const row = async (v: View, team: string) => {
  const list = await v.findByRole("list", { name: "Runners" });
  return within(list).findByRole("article", { name: team });
};
// The head line of a row: the team, the repo, the lease and the version.
const head = (r: HTMLElement) => r.querySelector(".runner-head")!;
// The items of a card-meta line. The flex gap spaces them, so their text has no space between them.
const parts = (line: Element | null) => [...line!.children].map((c) => c.textContent);

describe.each(["/", "/ops"])("the runner rows on %s", (path) => {
  it("shows one row for each team, in the order of GET /runners, with the team, the repo, the lease, the version, the checkout and the disks", async () => {
    const client = fakeClient(twoTeams());
    const v = view(client, path);
    await waitFor(async () => expect((await rowsOf(v)).map((r) => head(r).firstChild!.textContent)).toEqual(["NS", "WT"]));
    const wt = await row(v, "WT");
    await waitFor(() => expect(parts(head(wt))).toEqual(["WT", "acme/watchtower", "Runner pid 40 holds the lease.", "Version current."]));
    expect(await within(wt).findByText(/Checkout at/)).toHaveTextContent("Checkout at abc1234, current with origin/main.");
    expect(await within(wt).findByText(/No disk is below the limit/)).toBeInTheDocument();
    expect(client.checkout.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.checkout.get).toHaveBeenCalledWith({ team: "WT" });
    expect(client.disk.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.disk.get).toHaveBeenCalledWith({ team: "WT" });
  });

  it("says that no runner holds the lease when the lease is null, and when it expired, with the end of the last lease", async () => {
    const v = view(
      fakeClient(twoTeams({ runners: async () => [runner("NS", { lease: null }), runner("WT", { lease: { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(3 * 60_000) } })] })),
      path,
    );
    const ns = await row(v, "NS");
    await waitFor(() => expect(head(ns)).toHaveTextContent("No runner holds the lease."));
    expect(head(ns)).not.toHaveTextContent("Last lease");
    const wt = await row(v, "WT");
    expect(head(wt)).toHaveTextContent("No runner holds the lease. Last lease ended 3 minutes ago.");
    expect(head(wt)).toHaveClass("runner-warn");
  });

  it("does not blame the runner for a lease that ends after the refresh of the runners fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const lease = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-1000) };
    const v = view(fakeClient(twoTeams({ runners: async () => (fail ? down() : [runner("NS"), runner("WT", { lease })]) })), path);
    await waitFor(async () => expect(head(await row(v, "WT"))).toHaveTextContent("Runner pid 40 holds the lease."));
    fail = true;
    await reload(2 * 60_000);
    const wt = head(await row(v, "WT"));
    await waitFor(() => expect(wt).toHaveTextContent("Could not refresh the lease."));
    expect(wt).not.toHaveTextContent("No runner holds the lease");
    expect(wt).not.toHaveClass("runner-warn");
  });

  it("says the change of the lease and of the version in a status", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let list = [runner("NS"), runner("WT")];
    const v = view(fakeClient(twoTeams({ runners: async () => list })), path);
    const statuses = async () => within(head(await row(v, "WT")) as HTMLElement).getAllByRole("status").map((s) => s.textContent);
    await waitFor(async () => expect(await statuses()).toEqual(["Runner pid 40 holds the lease.", "Version current."]));
    list = [runner("NS"), runner("WT", { contract: "6", lease: { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(60_000) } })];
    await reload();
    await waitFor(async () =>
      expect(await statuses()).toEqual([
        "No runner holds the lease.",
        "The runner has an older contract and claims no run until Restart the runner.",
      ]),
    );
  });

  it("shows the claim stop and the usage limit of a team in the row of that team only", async () => {
    const stop = { reason: "the contract of the runner is not the contract of the api", since: ago(5 * 60_000), retryAt: ago(-60_000) };
    const usageLimit = { since: ago(60_000), resetsAt: ago(-60 * 60_000), limit: "five_hour" };
    const v = view(fakeClient(twoTeams({ runners: async () => [runner("NS", { claimStop: stop, usageLimit }), runner("WT")] })), path);
    const ns = await row(v, "NS");
    expect(await within(ns).findByText(/stopped claiming runs/)).toHaveTextContent(
      `The runner stopped claiming runs: ${stop.reason}. Queued runs wait.`,
    );
    expect(within(ns).getByText(/paused at a Claude usage limit/)).toBeInTheDocument();
    const wt = await row(v, "WT");
    expect(within(wt).queryByText(/stopped claiming runs|usage limit/)).toBeNull();
  });

  it("says No report from the runner, with the time, for a checkout or disk report 5 minutes old, and for none", async () => {
    const v = view(
      fakeClient(
        twoTeams({
          disk: async ({ team }) => ({ report: team === "NS" ? null : diskReport({ reportedAt: ago(5 * 60_000) }) }),
        }),
      ),
      path,
    );
    const ns = await row(v, "NS");
    expect((await within(ns).findByText(/^No report from the runner\.$/)).closest("p")).toHaveTextContent("Last report: 6 minutes ago.");
    expect(await within(ns).findByText(/^No disk report from the runner\.$/)).toBeInTheDocument();
    const wt = await row(v, "WT");
    expect((await within(wt).findByText(/^No disk report from the runner\.$/)).closest("p")).toHaveTextContent("Last report: 5 minutes ago.");
    expect(within(wt).getByText(/Checkout at/)).toBeInTheDocument();
  });

  it("does not blame the runner of a team when the load of its checkout fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const v = view(
      fakeClient(twoTeams({ checkout: async ({ team }) => (fail && team === "NS" ? down() : { report: checkoutReport() }) })),
      path,
    );
    expect(await within(await row(v, "NS")).findByText(/Checkout at/)).toBeInTheDocument();
    fail = true;
    await reload(5 * 60_000);
    const ns = await row(v, "NS");
    expect(within(ns).getByText(/^Could not refresh the state of the checkout\.$/)).toBeInTheDocument();
    expect(within(ns).queryByText(/No report from the runner/)).toBeNull();
    expect(within(await row(v, "WT")).getByText(/Checkout at/)).toBeInTheDocument();
  });

  it("says that a runner with another contract claims no run until Restart the runner, with a link to the commands of its team", async () => {
    const v = view(fakeClient(twoTeams({ runners: async () => [runner("NS", { contract: "6" }), runner("WT")] })), path);
    const ns = await row(v, "NS");
    await waitFor(() =>
      expect(head(ns)).toHaveTextContent("The runner has an older contract and claims no run until Restart the runner."),
    );
    expect(head(ns)).toHaveClass("runner-warn");
    expect(within(ns).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", "/ops?team=NS&tab=commands");
    expect(head(await row(v, "WT"))).toHaveTextContent("Version current.");
  });

  it("says that the version is unknown when the runner sends no contract, and when the api sends none", async () => {
    const v = view(fakeClient(twoTeams({ runners: async () => [runner("NS", { contract: null }), runner("WT")] })), path);
    await waitFor(async () => expect(head(await row(v, "NS"))).toHaveTextContent("Version unknown."));
    expect(head(await row(v, "WT"))).toHaveTextContent("Version current.");

    const w = view(fakeClient(twoTeams({ health: async () => ({ ok: true }) })), path);
    await waitFor(async () => expect(head(await row(w, "WT"))).toHaveTextContent("Version unknown."));
    expect(head(await row(w, "NS"))).toHaveTextContent("Version unknown.");
  });

  it("says that no run of a team starts when a disk of that team is below the limit", async () => {
    const low = diskReport({ held: true, disks: [{ path: "/", free: GIB, size: 100 * GIB, error: null }] });
    const v = view(fakeClient(twoTeams({ disk: async ({ team }) => ({ report: team === "NS" ? low : diskReport() }) })), path);
    expect(await within(await row(v, "NS")).findByText(/No run starts/)).toHaveTextContent("No run starts: / has less than 5.0 GiB free.");
    expect(await within(await row(v, "WT")).findByText(/No disk is below the limit/)).toBeInTheDocument();
  });

  it("shows only the WT row with no runner report, and adds WT first when GET /runners does not have it", async () => {
    const v = view(fakeClient({ checkout: async () => ({ report: checkoutReport() }) }), path);
    const rows = await rowsOf(v);
    expect(rows).toHaveLength(1);
    await waitFor(() => expect(parts(head(rows[0]!))).toEqual(["WT", "no runner", "No runner holds the lease.", "Version unknown."]));
    expect(await within(rows[0]!).findByText(/Checkout at/)).toBeInTheDocument();

    const w = view(fakeClient(twoTeams({ runners: async () => [runner("NS")] })), path);
    await waitFor(async () => expect((await rowsOf(w)).map((r) => head(r).firstChild!.textContent)).toEqual(["WT", "NS"]));
  });

  it("alerts once in the WT row when the runners do not load", async () => {
    const v = view(fakeClient(twoTeams({ runners: down })), path);
    const wt = await row(v, "WT");
    expect(await within(wt).findByRole("alert")).toHaveTextContent("Could not load the state of the claim of the runner.");
    expect(await rowsOf(v)).toHaveLength(1);
  });

  it("says after the list that only the runner of WT shows when the teams do not load", async () => {
    const v = view(fakeClient(twoTeams({ runners: down })), path);
    expect(await v.findByText(/^Could not load the teams/)).toHaveTextContent("Could not load the teams: only the runner of WT shows.");
    expect(v.getByText(/^Could not load the teams/)).toHaveAttribute("role", "status");
    const list = v.getByRole("list", { name: "Runners" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.nextElementSibling).toBe(v.getByText(/^Could not load the teams/));
  });
});

describe("the team of the Ops page", () => {
  const ops = { supervisor: { pid: 42, reportedAt: ago(30_000) }, last: { runner: null, pull: null, up: null, release: null } };
  const picker = (v: View) => v.queryByRole("combobox", { name: "Team" });
  const tabs = (v: View) => v.getAllByRole("tab").map((t) => t.textContent);

  it("has a picker with WT first and picked, and reads the ops and the stacks of WT", async () => {
    const client = fakeClient(twoTeams({ ops: async () => ops }));
    const v = view(client, "/ops");
    await waitFor(() => expect(picker(v)).not.toBeNull());
    expect(within(picker(v)!).getAllByRole("option").map((o) => o.textContent)).toEqual(["WT", "NS"]);
    expect(picker(v)).toHaveValue("WT");
    expect(tabs(v)).toEqual(["Releases", "Commands", "Stacks"]);
    expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" });
    expect(client.ops.get).not.toHaveBeenCalledWith({ team: "NS" });
  });

  it("has no picker with one team", async () => {
    const client = fakeClient({ ops: async () => ops });
    const v = view(client, "/ops");
    await v.findByRole("tab", { name: "Releases" });
    await act(async () => {});
    expect(picker(v)).toBeNull();
  });

  it.each(["/ops", "/ops?team=XY"])("opens WT for %s", async (path) => {
    const client = fakeClient(twoTeams({ ops: async () => ops }));
    const v = view(client, path);
    await waitFor(() => expect(picker(v)).toHaveValue("WT"));
    expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" });
  });

  it("reads the team from the URL, and has only the tabs Commands and Stacks and the button Restart the runner for NS", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(
      twoTeams({
        ops: async () => ops,
        stacks: async () => stacks({ stacks: [stackRow()] }),
        startOps: async () => ({ started: true, run: run({ id: "op1", watchId: "w9", issue: null, kind: "ops", opsAction: "runner", status: "queued" }) }),
      }),
    );
    const v = view(client, "/ops?team=NS");
    const list = await v.findByRole("list", { name: "Ops actions" });
    expect(picker(v)).toHaveValue("NS");
    expect(tabs(v)).toEqual(["Commands", "Stacks"]);
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["Restart the runner"]);
    expect(client.ops.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.ops.get).not.toHaveBeenCalledWith({ team: "WT" });
    expect(client.releases.list).not.toHaveBeenCalled();
    await user.click(within(list).getByRole("button", { name: "Restart the runner" }));
    expect(client.ops.start).toHaveBeenCalledWith({ action: "runner", team: "NS" });
    await user.click(v.getByRole("tab", { name: "Stacks" }));
    expect(await v.findByRole("list", { name: "Worktree stacks" })).toBeInTheDocument();
    expect(client.stacks.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.stacks.get).not.toHaveBeenCalledWith({ team: "WT" });
  });

  it("puts the picked team in the URL and reads the ops of that team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ ops: async ({ team }) => ({ ...ops, last: { ...ops.last, runner: team === "NS" ? run({ id: "op2", watchId: "w8", issue: null, kind: "ops", opsAction: "runner", status: "running" }) : null } }) }));
    const v = view(client, "/ops?tab=commands");
    await waitFor(() => expect(picker(v)).toHaveValue("WT"));
    await user.selectOptions(picker(v)!, "NS");
    expect(picker(v)).toHaveValue("NS");
    const list = await v.findByRole("list", { name: "Ops actions" });
    // The active op of NS disables its button. The active-op check reads that team only.
    expect(await within(list).findByText("running")).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Restart the runner" })).toBeDisabled();
    expect(client.ops.get).toHaveBeenCalledWith({ team: "NS" });
  });

  it("writes the picked team in the URL, and takes it out for WT", async ({ signal }) => {
    const user = setupUser(signal);
    let at = "";
    const Probe = () => {
      const location = useLocation();
      at = location.pathname + location.search;
      return null;
    };
    const v = within(
      render(
        <ClientProvider client={fakeClient(twoTeams({ ops: async () => ops }))}>
          <ChangesProvider source={changes}>
            <MemoryRouter initialEntries={["/ops"]}>
              <App />
              <Probe />
            </MemoryRouter>
          </ChangesProvider>
        </ClientProvider>,
      ).container,
    );
    await waitFor(() => expect(picker(v)).toHaveValue("WT"));
    expect(at).toBe("/ops");
    await user.selectOptions(picker(v)!, "NS");
    expect(at).toBe("/ops?team=NS");
    await user.selectOptions(picker(v)!, "WT");
    expect(at).toBe("/ops");
  });

  it("shows no ops when the URL has NS and the runners do not load, and does not read or start the ops of WT", async () => {
    const client = fakeClient(twoTeams({ runners: down, ops: async () => ops }));
    const v = view(client, "/ops?team=NS&tab=commands");
    expect(await v.findByText(/^Could not load the teams\. The ops/)).toHaveTextContent("Could not load the teams. The ops of NS do not show.");
    expect(v.getByText(/^Could not load the teams\. The ops/)).toHaveAttribute("role", "alert");
    await act(async () => {});
    expect(v.queryByRole("list", { name: "Ops actions" })).toBeNull();
    expect(v.queryByRole("button", { name: "Restart the runner" })).toBeNull();
    expect(client.ops.get).not.toHaveBeenCalledWith({ team: "WT" });
    expect(client.ops.start).not.toHaveBeenCalled();
  });

  it("opens WT for an empty team in the URL when the runners do not load", async () => {
    const client = fakeClient(twoTeams({ runners: down, ops: async () => ops }));
    const v = view(client, "/ops?team=");
    expect(await v.findByRole("tab", { name: "Releases" })).toBeInTheDocument();
    await waitFor(() => expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" }));
    expect(v.queryByText(/^Could not load the teams\. The ops/)).toBeNull();
  });

  it("opens WT when the URL has NS and the list loaded with no NS", async () => {
    const client = fakeClient(twoTeams({ runners: async () => [runner("AB"), runner("WT")], ops: async () => ops }));
    const v = view(client, "/ops?team=NS");
    expect(await v.findByRole("tab", { name: "Releases" })).toBeInTheDocument();
    await waitFor(() => expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" }));
    expect(client.ops.get).not.toHaveBeenCalledWith({ team: "NS" });
  });

  it("opens the Commands tab of NS for a Releases tab in the URL", async () => {
    const v = view(fakeClient(twoTeams({ ops: async () => ops })), "/ops?team=NS&tab=releases");
    expect(await v.findByRole("list", { name: "Ops actions" })).toBeInTheDocument();
    expect(tabs(v)).toEqual(["Commands", "Stacks"]);
    expect(v.getByRole("tab", { name: "Commands" })).toHaveAttribute("aria-selected", "true");
  });

  it("tells to start the devcontainer of a team other than WT again when its supervisor is stale", async () => {
    const stale = { ...ops, supervisor: { pid: 42, reportedAt: ago(10 * 60_000) } };
    const v = view(fakeClient(twoTeams({ ops: async () => stale })), "/ops?team=NS");
    const line = (await v.findByText(/^Supervisor of NS not running/)).closest("p")!;
    expect(line).toHaveTextContent("Supervisor of NS not running: start its devcontainer again. Last report 10 minutes ago.");
    expect(line).not.toHaveTextContent("make supervisor");

    const w = view(fakeClient(twoTeams({ ops: async () => stale })), "/ops?tab=commands");
    expect(await w.findByText(/^Supervisor not running/)).toHaveTextContent("Supervisor not running: run make supervisor.");
  });
});

describe("the team of a chat", () => {
  const promptBox = (v: View) => v.getByRole("textbox", { name: "Prompt" });
  const picker = (v: View) => v.queryByRole("combobox", { name: "Team" });
  const started = {
    chat: { id: "c9", team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null },
    run: run({ id: "r9", watchId: null, chatId: "c9", issue: null, kind: "chat" }),
  };
  const open = async (user: ReturnType<typeof setupUser>, v: View) => {
    await user.click(v.getByRole("button", { name: "Start a watch" }));
    await v.findByText("No open chats.");
  };

  it("has a picker with WT first and picked, and sends the picked team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ startChat: async () => started }));
    const v = view(client, "/chats");
    await open(user, v);
    await waitFor(() => expect(picker(v)).not.toBeNull());
    expect(within(picker(v)!).getAllByRole("option").map((o) => o.textContent)).toEqual(["WT", "NS"]);
    expect(picker(v)).toHaveValue("WT");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
  });

  it("sends NS when the user picks NS", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ startChat: async () => started }));
    const v = view(client, "/chats");
    await open(user, v);
    await waitFor(() => expect(picker(v)).not.toBeNull());
    await user.selectOptions(picker(v)!, "NS");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "NS" }, { timeoutMs: 30_000 });
  });

  it("has no picker with one team, and sends no team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ runners: async () => [runner("WT")], startChat: async () => started });
    const v = view(client, "/chats");
    await open(user, v);
    await act(async () => {});
    expect(picker(v)).toBeNull();
    await user.type(promptBox(v), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs" }, { timeoutMs: 30_000 });
  });

  it("says that the chat starts in WT when the runners do not load", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(twoTeams({ runners: down })), "/chats");
    await open(user, v);
    expect(await v.findByText("Could not load the teams: the chat starts in WT.")).toHaveAttribute("role", "status");
    expect(picker(v)).toBeNull();
  });

  it("picks WT again when the picked team leaves the list, and sends WT", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [runner("NS"), runner("AB"), runner("WT")];
    const client = fakeClient(twoTeams({ runners: async () => list, startChat: async () => started }));
    const v = view(client, "/chats");
    await open(user, v);
    await waitFor(() => expect(picker(v)).not.toBeNull());
    expect(within(picker(v)!).getAllByRole("option")).toHaveLength(3);
    await user.selectOptions(picker(v)!, "NS");
    list = [runner("AB"), runner("WT")];
    await act(async () => changes.ready());
    await waitFor(() => expect(within(picker(v)!).getAllByRole("option").map((o) => o.textContent)).toEqual(["WT", "AB"]));
    expect(picker(v)).toHaveValue("WT");
    await user.type(promptBox(v), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team: "WT" }, { timeoutMs: 30_000 });
  });

  it("has no picker for a watch with an issue key, and sends no team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ createWatch: async () => ({ watch: watch({ id: "w9", issue: "NS-4" }), run: run({ id: "r9", watchId: "w9", issue: "NS-4" }) }) }));
    const v = view(client, "/chats");
    await open(user, v);
    await waitFor(() => expect(picker(v)).not.toBeNull());
    await user.click(v.getByRole("button", { name: "Advanced ›" }));
    await user.type(v.getByRole("textbox", { name: "Issue key" }), "NS-4");
    expect(picker(v)).toBeNull();
    await user.click(v.getByRole("button", { name: "Start watch" }));
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "", issue: "NS-4" }, { timeoutMs: 30_000 });
  });
});

describe("the team of a sighting and of a watch", () => {
  const meta = (el: HTMLElement) => el.querySelector(".card-meta")!;

  it("shows the team of the key and the repo of its runner on a sighting, and no runner for a team with no report", async () => {
    const v = view(
      fakeClient(twoTeams({ runners: async () => [runner("NS")], sightings: async () => [sighting({ id: "s1", issue: "NS-4" }), sighting({ id: "s2", issue: "AB2-7" })] })),
      "/inbox/routing",
    );
    const ns = await v.findByRole("article", { name: "NS-4 New issue" });
    await waitFor(() => expect(parts(meta(ns))).toEqual(expect.arrayContaining(["Team NS", "acme/ns"])));
    expect(parts(meta(v.getByRole("article", { name: "AB2-7 New issue" })))).toEqual(expect.arrayContaining(["Team AB2", "no runner"]));
  });

  const withRuns = (over: Partial<ReturnType<typeof watch>>) => ({
    ...watch(over),
    messageWaits: false,
    answerWaits: false,
    latestRunUnstarted: false,
    draftWaitRunId: null,
    issueStatus: null,
    suggestions: [],
    searches: [],
    usage: null,
    runs: [run({ status: "running" })],
  });

  it.each([
    ["an issue", { issue: "NS-4", team: "NS" }],
    ["no issue", { issue: null, team: "NS" }],
  ])("shows the team of a watch with %s and the repo of its runner, and reads the disk hold of its team", async (_, over) => {
    const low = diskReport({ held: true, disks: [{ path: "/", free: GIB, size: 100 * GIB, error: null }] });
    const client = fakeClient(
      twoTeams({
        getWatch: async () => withRuns(over),
        disk: async ({ team }) => ({ report: team === "NS" ? low : diskReport() }),
      }),
    );
    const v = view(client, "/watches/w1");
    expect(await v.findByText("Team NS")).toBeInTheDocument();
    await waitFor(() => expect(parts(v.getByText("Team NS").closest("p"))).toEqual(["Team NS", "acme/ns"]));
    expect(await v.findByText(/Disk space is low/)).toBeInTheDocument();
    expect(client.disk.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.disk.get).not.toHaveBeenCalledWith({ team: "WT" });
  });

  it("says no runner on a watch of a team with no runner report", async () => {
    const v = view(fakeClient(twoTeams({ getWatch: async () => withRuns({ issue: null, team: "AB" }) })), "/watches/w1");
    await waitFor(async () => expect(parts((await v.findByText("Team AB")).closest("p"))).toEqual(["Team AB", "no runner"]));
  });
});

describe.each(["/watches/scoping", "/watches/chats"])("the checkouts on %s", (path) => {
  it("shows the checkout of each team, with the team and the repo", async () => {
    const v = view(fakeClient(twoTeams()), path);
    const list = await v.findByRole("list", { name: "Checkouts" });
    const items = await within(list).findAllByRole("listitem");
    expect(items).toHaveLength(2);
    await waitFor(() => expect(parts(items[0]!.querySelector(".runner-head"))).toEqual(["NS", "acme/ns"]));
    expect(parts(items[1]!.querySelector(".runner-head"))).toEqual(["WT", "acme/watchtower"]);
    expect(await within(items[0]!).findByText(/^No report from the runner\.$/)).toBeInTheDocument();
    expect(await within(items[1]!).findByText(/Checkout at/)).toHaveTextContent("Checkout at abc1234, current with origin/main.");
  });
});

describe("the stacks of done watches on the Done page", () => {
  const doneUp = (project: string) => stackRow({ project, run: stackRun({ watchDone: true, status: "done" }) });

  it("shows one line for each team, with the team in the line and a link to the Stacks tab of the team", async () => {
    const client = fakeClient(
      twoTeams({
        stacks: async ({ team }) => stacks({ stacks: team === "NS" ? [doneUp("ns-1"), doneUp("ns-2")] : [doneUp("wt-1")] }),
      }),
    );
    const v = view(client, "/watches/done");
    const ns = await v.findByRole("link", { name: "2 stacks of done watches of NS still up" });
    expect(ns).toHaveAttribute("href", "/ops?team=NS&tab=stacks");
    const wt = await v.findByRole("link", { name: "1 stack of done watches of WT still up" });
    expect(wt).toHaveAttribute("href", "/ops?tab=stacks");
    // The order of GET /runners: NS, then WT.
    expect(ns.compareDocumentPosition(wt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(client.stacks.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.stacks.get).toHaveBeenCalledWith({ team: "WT" });
  });

  it("says that it could not read the stacks of one team, and keeps the line of the other team", async () => {
    const client = fakeClient(
      twoTeams({ stacks: async ({ team }) => (team === "NS" ? down() : stacks({ stacks: [doneUp("wt-1")] })) }),
    );
    const v = view(client, "/watches/done");
    const ns = await v.findByRole("link", { name: "Could not read the stacks of NS" });
    expect(ns).toHaveAttribute("href", "/ops?team=NS&tab=stacks");
    expect(await v.findByRole("link", { name: "1 stack of done watches of WT still up" })).toBeInTheDocument();
  });
});

describe("a failed load of the teams on Scoping, Chats and Done", () => {
  it.each(["/watches/scoping", "/watches/chats"])("says on %s that only the checkout of WT shows", async (path) => {
    const v = view(fakeClient(twoTeams({ runners: down })), path);
    expect(await v.findByText(/^Could not load the teams/)).toHaveTextContent("Could not load the teams: only the checkout of WT shows.");
    expect(v.getByText(/^Could not load the teams/)).toHaveAttribute("role", "status");
    const list = v.getByRole("list", { name: "Checkouts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    // The list stays right after the title, or after the title line of Chats, as the spacing rule of the page
    // (.page h1 + .runner-rows, .page-head + .runner-rows) needs.
    const title = v.getByRole("heading", { level: 1 });
    const head = title.parentElement!.classList.contains("page-head") ? title.parentElement! : title;
    expect(head.nextElementSibling).toBe(list);
  });

  it("says on the Done page that only the stacks of WT show", async () => {
    const v = view(fakeClient(twoTeams({ runners: down })), "/watches/done");
    expect(await v.findByText(/^Could not load the teams/)).toHaveTextContent("Could not load the teams: only the stacks of WT show.");
    expect(v.getByText(/^Could not load the teams/)).toHaveAttribute("role", "status");
  });

  it.each(["/watches/scoping", "/watches/done"])("says nothing on %s when the teams load", async (path) => {
    const client = fakeClient(twoTeams());
    const v = view(client, path);
    await waitFor(() => expect(client.runners.list).toHaveBeenCalled());
    await act(async () => {
      await client.runners.list.mock.results[0]!.value;
    });
    expect(v.queryByText(/^Could not load the teams/)).not.toBeInTheDocument();
  });
});
