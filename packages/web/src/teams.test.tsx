import { act, cleanup, waitFor, within } from "@testing-library/react";
import type { CheckoutReport, DiskReport, RunnerState } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockClipboard } from "./test/clipboard.ts";
import { run, sighting, stacks, stackRow, stackRun, watch } from "./test/fixtures.ts";
import { STACK_REPORT_LIMIT_MS } from "./pages/RunCard.tsx";
import { fakeClient, findNoOpenChats, reload, setupUser, type View, view, viewAt } from "./test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

// Teams and their runners (ADR 0033): the row of the team of the pages on the Dashboard and the Ops page, the team
// pickers, and the team and the repo of a sighting and of a watch.

const GIB = 1024 ** 3;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const CONTRACT = "7";

const runner = (
  team: string,
  over: Partial<RunnerState["report"] & { lease: RunnerState["lease"]; heartbeatAt: RunnerState["heartbeatAt"] }> = {},
): RunnerState => {
  const { lease = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(-30_000) }, heartbeatAt = null, ...report } = over;
  return {
    team,
    report: {
      claimStop: null,
      usageLimit: null,
      repo: team === "WT" ? "acme/watchtower" : `acme/${team.toLowerCase()}`,
      contract: CONTRACT,
      slots: null,
      host: null,
      code: null,
      openPrs: null,
      reportedAt: ago(60_000),
      ...report,
    },
    lease,
    drain: null,
    heartbeatAt,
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
// The row of a team. A page shows only the row of the team of the pages, so a test of two teams renders the page of
// each team (pagesOf) and looks for the row in the document.
const row = async (v: View, team: string) => v.findByRole("article", { name: team });
// The page of NS.
const nsPage = (path: string) => `/ns${path}`;
const pagesOf = (client: ReturnType<typeof fakeClient>, path: string): View => {
  view(client, `/wt${path}`);
  view(client, nsPage(path));
  return within(document.body);
};
// The head line of a row: the team, the repo, the host, the code, Online or Offline, the lease and the version.
const head = (r: HTMLElement) => r.querySelector(".runner-head")!;
// The items of a card-meta line. The flex gap spaces them, so their text has no space between them.
const parts = (line: Element | null) => [...line!.children].map((c) => c.textContent);

describe.each(["/ops?tab=runners", ""])("the runner rows on %s", (path) => {
  it("shows only the row of the team of the pages, with the team, the repo, the lease, the version, the checkout and the disks", async () => {
    const client = fakeClient(twoTeams());
    const v = view(client, `/wt${path}`);
    await waitFor(async () => expect((await rowsOf(v)).map((r) => head(r).firstChild!.textContent)).toEqual(["WT"]));
    const wt = await row(v, "WT");
    await waitFor(() =>
      expect(parts(head(wt))).toEqual([
        "WT",
        "acme/watchtower",
        "host unknown",
        "code unknown",
        "Online, last heartbeat unknown",
        "Runner pid 40 holds the lease.",
        "Version current.",
      ]),
    );
    expect(await within(wt).findByText(/Checkout at/)).toHaveTextContent("Checkout at abc1234, current with origin/main.");
    expect(await within(wt).findByText(/No disk is below the limit/)).toBeInTheDocument();
    expect(client.checkout.get).toHaveBeenCalledWith({ team: "WT" });
    expect(client.checkout.get).not.toHaveBeenCalledWith({ team: "NS" });
    expect(client.disk.get).toHaveBeenCalledWith({ team: "WT" });
    expect(client.disk.get).not.toHaveBeenCalledWith({ team: "NS" });

    const ns = view(client, nsPage(path));
    await waitFor(async () => expect((await rowsOf(ns)).map((r) => head(r).firstChild!.textContent)).toEqual(["NS"]));
    expect(client.checkout.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.disk.get).toHaveBeenCalledWith({ team: "NS" });
  });

  it("says that no runner holds the lease when the lease is null, and when it expired, with the end of the last lease", async () => {
    const v = pagesOf(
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
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => (fail ? down() : [runner("NS"), runner("WT", { lease })]) })), path);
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
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => list })), path);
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
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { claimStop: stop, usageLimit }), runner("WT")] })), path);
    const ns = await row(v, "NS");
    expect(await within(ns).findByText(/stopped claiming runs/)).toHaveTextContent(
      `The runner stopped claiming runs: ${stop.reason}. Queued runs wait.`,
    );
    expect(within(ns).getByText(/paused at a Claude usage limit/)).toBeInTheDocument();
    const wt = await row(v, "WT");
    expect(within(wt).queryByText(/stopped claiming runs|usage limit/)).toBeNull();
  });

  it("says No report from the runner, with the time, for a checkout or disk report 5 minutes old, and for none", async () => {
    const v = pagesOf(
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
    const v = pagesOf(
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
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { contract: "6" }), runner("WT")] })), path);
    const ns = await row(v, "NS");
    await waitFor(() =>
      expect(head(ns)).toHaveTextContent("The runner has an older contract and claims no run until Restart the runner."),
    );
    expect(head(ns)).toHaveClass("runner-warn");
    expect(within(ns).getByRole("link", { name: "Restart the runner" })).toHaveAttribute("href", "/ns/ops?tab=commands");
    expect(head(await row(v, "WT"))).toHaveTextContent("Version current.");
  });

  it("says that the version is unknown when the runner sends no contract, and when the api sends none", async () => {
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { contract: null }), runner("WT")] })), path);
    await waitFor(async () => expect(head(await row(v, "NS"))).toHaveTextContent("Version unknown."));
    expect(head(await row(v, "WT"))).toHaveTextContent("Version current.");
    cleanup();

    const w = pagesOf(fakeClient(twoTeams({ health: async () => ({ ok: true }) })), path);
    await waitFor(async () => expect(head(await row(w, "WT"))).toHaveTextContent("Version unknown."));
    expect(head(await row(w, "NS"))).toHaveTextContent("Version unknown.");
  });

  it("says that no run of a team starts when a disk of that team is below the limit", async () => {
    const low = diskReport({ held: true, disks: [{ path: "/", free: GIB, size: 100 * GIB, error: null }] });
    const v = pagesOf(fakeClient(twoTeams({ disk: async ({ team }) => ({ report: team === "NS" ? low : diskReport() }) })), path);
    expect(await within(await row(v, "NS")).findByText(/No run starts/)).toHaveTextContent("No run starts: / has less than 5.0 GiB free.");
    expect(await within(await row(v, "WT")).findByText(/No disk is below the limit/)).toBeInTheDocument();
  });

  it("shows the row of a team with no runner report", async () => {
    const v = view(fakeClient({ checkout: async () => ({ report: checkoutReport() }) }), `/wt${path}`);
    const rows = await rowsOf(v);
    expect(rows).toHaveLength(1);
    await waitFor(() => expect(parts(head(rows[0]!))).toEqual(["WT", "no runner", "Offline, no heartbeat yet", "No runner holds the lease.", "Version unknown."]));
    expect(await within(rows[0]!).findByText(/Checkout at/)).toBeInTheDocument();
  });

  it("alerts once in the row when the runners do not load, and says nothing of the other teams", async () => {
    const v = view(fakeClient(twoTeams({ runners: down })), `/wt${path}`);
    const wt = await row(v, "WT");
    expect(await within(wt).findByRole("alert")).toHaveTextContent("Could not load the state of the claim of the runner.");
    expect(await rowsOf(v)).toHaveLength(1);
    expect(v.queryByText(/^Could not load the teams/)).toBeNull();
  });
});

// The head of the runner row of WT-553: Online or Offline with the last heartbeat, the host and the code, and the running
// runs of an online runner.
describe.each(["/ops?tab=runners", ""])("the heartbeat, the host, the code and the runs of a runner row on %s", (path) => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const digest = "fedcba9876543210".repeat(4);
  const over = { runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: ago(3 * 60_000) };

  it("says Online with the last heartbeat while the lease holds", async () => {
    const heartbeatAt = ago(2 * 60_000);
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS"), runner("WT", { heartbeatAt })] })), path);
    const wt = head(await row(v, "WT"));
    await waitFor(() => expect(wt).toHaveTextContent("Online, last heartbeat 2 minutes ago"));
    expect(within(wt as HTMLElement).getByText("2 minutes ago")).toHaveAttribute("dateTime", heartbeatAt);
    // The status of the lease tells the change, so Online is not a second status.
    expect(within(wt as HTMLElement).getAllByRole("status").map((s) => s.textContent)).toEqual(["Runner pid 40 holds the lease.", "Version current."]);
  });

  it.each([
    ["no lease", null],
    ["a lease that is over", over],
  ])("says Offline with the last heartbeat for %s, and last heartbeat unknown for a report with no heartbeat", async (_, lease) => {
    const heartbeatAt = ago(3 * 60_000 + 50_000);
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { lease }), runner("WT", { lease, heartbeatAt })] })), path);
    await waitFor(async () => expect(head(await row(v, "WT"))).toHaveTextContent("Offline, last heartbeat 4 minutes ago"));
    expect(head(await row(v, "NS"))).toHaveTextContent("Offline, last heartbeat unknown");
    expect(head(await row(v, "NS"))).not.toHaveTextContent("no heartbeat yet");
    expect(head(await row(v, "NS"))).not.toHaveTextContent("Online");
  });

  it("says neither Online nor Offline after a failed refresh of the runners", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => (fail ? down() : [runner("NS"), runner("WT", { heartbeatAt: ago(1000) })]) })), path);
    await waitFor(async () => expect(head(await row(v, "WT"))).toHaveTextContent("Online"));
    fail = true;
    await reload(2 * 60_000);
    const wt = head(await row(v, "WT"));
    await waitFor(() => expect(wt).toHaveTextContent("Could not refresh the lease."));
    expect(wt).not.toHaveTextContent(/Online|Offline|heartbeat/);
  });

  it("shows the host, and host unknown when the report has none", async () => {
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS"), runner("WT", { host: "greg-devbox" })] })), path);
    await waitFor(async () => expect(parts(head(await row(v, "WT")))).toContain("greg-devbox"));
    expect(parts(head(await row(v, "NS")))).toContain("host unknown");
  });

  it("shows the short commit with a copy button that copies the full commit", async () => {
    const writeText = mockClipboard();
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS"), runner("WT", { code: { commit, digest } })] })), path);
    const wt = head(await row(v, "WT")) as HTMLElement;
    await waitFor(() => expect(within(wt).getByText("0123456")).toHaveAttribute("title", commit));
    expect(wt).not.toHaveTextContent("package");
    await act(async () => within(wt).getByRole("button", { name: "Copy the commit of the runner" }).click());
    expect(writeText).toHaveBeenCalledWith(commit);
  });

  it("shows package and the first 12 characters of the digest when the code has no commit", async () => {
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { code: { commit: null, digest } }), runner("WT")] })), path);
    await waitFor(async () => expect(parts(head(await row(v, "NS")))).toContain("package fedcba987654"));
    expect(within(head(await row(v, "NS")) as HTMLElement).queryByRole("button")).toBeNull();
  });

  it.each([
    ["no code", null],
    ["a code with both null", { commit: null, digest: null }],
  ])("says code unknown for %s", async (_, code) => {
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { code }), runner("WT")] })), path);
    await waitFor(async () => expect(parts(head(await row(v, "NS")))).toContain("code unknown"));
  });

  it("lists the running runs of an online team, each to the page of its watch or chat, with no ops run", async () => {
    const runs = vi.fn(async (params?: { team?: string; status?: string }) => {
      if (params?.status !== "running" || params.team !== "WT") return [];
      return [
        run({ id: "r1", watchId: "w1", issue: "WT-553", kind: "dev", status: "running" }),
        run({ id: "r2", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running" }),
        run({ id: "r3", watchId: "w3", issue: null, kind: "ops", status: "running" }),
      ];
    });
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS"), runner("WT", { heartbeatAt: ago(1000) })], runs })), path);
    const list = await within(await row(v, "WT")).findByRole("list", { name: "Running runs of WT" });
    expect([...list.children].map((li) => li.textContent)).toEqual(["WT-553 dev", "Chat"]);
    expect(within(list).getByRole("link", { name: "WT-553" })).toHaveAttribute("href", "/wt/watches/w1");
    expect(within(list).getByRole("link", { name: "Chat c1" })).toHaveAttribute("href", "/chats/c1");
    expect(runs).toHaveBeenCalledWith({ team: "WT", status: "running" });
    // NS is online with no running run.
    expect(await within(await row(v, "NS")).findByText("No run running.")).toBeInTheDocument();
  });

  it("shows no run list for an offline team", async () => {
    const runs = vi.fn(async () => [run({ status: "running", kind: "dev", issue: "NS-1" })]);
    const v = pagesOf(fakeClient(twoTeams({ runners: async () => [runner("NS", { lease: null }), runner("WT")], runs })), path);
    await within(await row(v, "WT")).findByRole("list", { name: "Running runs of WT" });
    const ns = await row(v, "NS");
    expect(within(ns).queryByRole("list", { name: "Running runs of NS" })).toBeNull();
    expect(within(ns).queryByText("No run running.")).toBeNull();
    expect(runs).not.toHaveBeenCalledWith({ team: "NS", status: "running" });
  });

  it("alerts when the running runs do not load", async () => {
    const v = pagesOf(fakeClient(twoTeams({ runs: down })), path);
    const wt = await row(v, "WT");
    await waitFor(() => expect(within(wt).getAllByRole("alert").map((a) => a.textContent)).toContain("Could not load the running runs."));
    expect(within(wt).queryByRole("list", { name: "Running runs of WT" })).toBeNull();
  });

  it.each([
    ["no run", []],
    ["one run", [run({ id: "r1", watchId: "w1", issue: "WT-553", kind: "dev", status: "running" })]],
  ])("does not show the old list as current after a failed refresh of the running runs, with %s", async (_, list) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const v = pagesOf(fakeClient(twoTeams({ runs: async () => (fail ? down() : list) })), path);
    const wt = await row(v, "WT");
    await waitFor(() => expect(within(wt).queryByText("No run running.") ?? within(wt).queryByRole("list", { name: "Running runs of WT" })).not.toBeNull());
    fail = true;
    await reload();
    await waitFor(() => expect(within(wt).getByText("Could not refresh the running runs.")).toHaveAttribute("role", "status"));
    expect(within(wt).queryByText("No run running.")).toBeNull();
    expect(within(wt).queryByRole("list", { name: "Running runs of WT" })).toBeNull();
  });

  it("says Watch, not Chat, for a running run of a watch with no issue", async () => {
    const runs = async () => [run({ id: "r9", watchId: "w9", issue: null, kind: "check", status: "running" })];
    const v = pagesOf(fakeClient(twoTeams({ runs })), path);
    const list = await within(await row(v, "WT")).findByRole("list", { name: "Running runs of WT" });
    const link = within(list).getByRole("link");
    expect(link).not.toHaveTextContent("Chat");
    expect(link).toHaveTextContent("Watch");
    expect(link).toHaveAttribute("href", "/watches/w9");
  });

  it("gives the links of two running chats different names", async () => {
    const runs = async () => [
      run({ id: "r1", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "running" }),
      run({ id: "r2", watchId: null, chatId: "c2", issue: null, kind: "chat", status: "running" }),
    ];
    const v = pagesOf(fakeClient(twoTeams({ runs })), path);
    const list = await within(await row(v, "WT")).findByRole("list", { name: "Running runs of WT" });
    const links = within(list).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(["Chat", "Chat"]);
    expect(links.map((l) => l.getAttribute("aria-label"))).toEqual(["Chat c1", "Chat c2"]);
    expect(within(list).getByRole("link", { name: "Chat c2" })).toHaveAttribute("href", "/chats/c2");
  });

  it("says run for a running run with no kind", async () => {
    const runs = async () => [run({ id: "r1", watchId: "w1", issue: "WT-553", kind: null, status: "running" })];
    const v = pagesOf(fakeClient(twoTeams({ runs })), path);
    const list = await within(await row(v, "WT")).findByRole("list", { name: "Running runs of WT" });
    expect([...list.children].map((li) => li.textContent)).toEqual(["WT-553 run"]);
  });
});

describe("the team of the Ops page", () => {
  const ops = { supervisor: { pid: 42, reportedAt: ago(30_000) }, last: { runner: null, pull: null, up: null, release: null } };
  const picker = (v: View) => v.queryByRole("combobox", { name: "Team" });
  const tabs = (v: View) => v.getAllByRole("tab").map((t) => t.textContent);

  it("reads the ops, the releases and the stacks of WT on /wt/ops, with no team picker", async () => {
    const client = fakeClient(twoTeams({ ops: async () => ops }));
    const v = view(client, "/wt/ops");
    expect(await v.findByRole("tab", { name: "Releases" })).toBeInTheDocument();
    expect(tabs(v)).toEqual(["Releases", "Commands", "Stacks", "Health", "Runners"]);
    expect(picker(v)).toBeNull();
    await waitFor(() => expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" }));
    expect(client.ops.get).not.toHaveBeenCalledWith({ team: "NS" });
    expect(client.releases.list).toHaveBeenCalled();
  });

  it("has only the tabs Commands, Stacks, Health and Runners and the button Restart the runner on /ns/ops, and no release", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(
      twoTeams({
        ops: async () => ops,
        stacks: async () => stacks({ stacks: [stackRow()] }),
        startOps: async () => ({ started: true, run: run({ id: "op1", watchId: "w9", issue: null, kind: "ops", opsAction: "runner", status: "queued" }) }),
      }),
    );
    const v = view(client, "/ns/ops");
    const list = await v.findByRole("list", { name: "Ops actions" });
    expect(picker(v)).toBeNull();
    expect(tabs(v)).toEqual(["Commands", "Stacks", "Health", "Runners"]);
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["Restart the runner"]);
    expect(v.queryByRole("button", { name: "Release" })).toBeNull();
    expect(v.queryByRole("list", { name: "Releases" })).toBeNull();
    expect(v.queryByText(/Published/)).toBeNull();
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

  it("reads the ops of the team of the switcher after a switch", async ({ signal }) => {
    const user = setupUser(signal);
    const active = run({ id: "op2", watchId: "w8", issue: null, kind: "ops", opsAction: "runner", status: "running" });
    const client = fakeClient(twoTeams({ ops: async ({ team }) => ({ ...ops, last: { ...ops.last, runner: team === "NS" ? active : null } }) }));
    const v = view(client, "/wt/ops?tab=commands");
    await v.findByRole("list", { name: "Ops actions" });
    const aside = within(v.getByRole("complementary"));
    await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
    await user.click(await within(aside.getByRole("list", { name: "Teams" })).findByRole("link", { name: /^NS,/ }));
    const list = await v.findByRole("list", { name: "Ops actions" });
    // The active op of NS disables its button. The active-op check reads that team only.
    expect(await within(list).findByText("running")).toBeInTheDocument();
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["Restart the runner"]);
    expect(within(list).getByRole("button", { name: "Restart the runner" })).toBeDisabled();
    expect(client.ops.get).toHaveBeenLastCalledWith({ team: "NS" });
  });

  it("does not read or start the ops of WT on /ns/ops when the runners do not load", async () => {
    const client = fakeClient(twoTeams({ runners: down, ops: async () => ops }));
    const v = view(client, "/ns/ops?tab=commands");
    expect(await v.findByText(/^Could not load the teams/)).toHaveAttribute("role", "alert");
    await act(async () => {});
    expect(v.queryByRole("list", { name: "Ops actions" })).toBeNull();
    expect(client.ops.get).not.toHaveBeenCalled();
    expect(client.ops.start).not.toHaveBeenCalled();
  });

  // The removed team pickers of Ops and Metrics wrote the team in the query. An old URL with ?team= goes to the same
  // path and query under that team, and the page of the team of the path does not load.
  it.each(["/wt/ops?team=NS&tab=commands", "/ops?team=NS&tab=commands", "/wt/ops?team=ns&tab=commands"])(
    "goes from %s to /ns/ops?tab=commands, and reads the ops of NS only",
    async (path) => {
      const client = fakeClient(twoTeams({ ops: async () => ops }));
      const { v, at } = viewAt(client, path);
      expect(await v.findByRole("list", { name: "Ops actions" })).toBeInTheDocument();
      expect(at.current).toBe("/ns/ops?tab=commands");
      expect(tabs(v)).toEqual(["Commands", "Stacks", "Health", "Runners"]);
      expect(client.ops.get).toHaveBeenCalledWith({ team: "NS" });
      expect(client.ops.get).not.toHaveBeenCalledWith({ team: "WT" });
    },
  );

  it("goes from /wt/metrics?team=NS to /ns/metrics", async () => {
    const { v, at } = viewAt(fakeClient(twoTeams()), "/wt/metrics?team=NS");
    expect(await v.findByRole("heading", { level: 1, name: "Metrics" })).toBeInTheDocument();
    expect(at.current).toBe("/ns/metrics");
  });

  it("drops a team that is not in the teams from the query, and stays on the team of the path", async () => {
    const client = fakeClient(twoTeams({ ops: async () => ops }));
    const { v, at } = viewAt(client, "/wt/ops?team=XX&tab=commands");
    expect(await v.findByRole("list", { name: "Ops actions" })).toBeInTheDocument();
    expect(at.current).toBe("/wt/ops?tab=commands");
    expect(client.ops.get).toHaveBeenCalledWith({ team: "WT" });
  });

  it("opens the Commands tab of NS for a Releases tab in the URL", async () => {
    const v = view(fakeClient(twoTeams({ ops: async () => ops })), "/ns/ops?tab=releases");
    expect(await v.findByRole("list", { name: "Ops actions" })).toBeInTheDocument();
    expect(tabs(v)).toEqual(["Commands", "Stacks", "Health", "Runners"]);
    expect(v.getByRole("tab", { name: "Commands" })).toHaveAttribute("aria-selected", "true");
  });

  it("tells to start the devcontainer of a team other than WT again when its supervisor is stale", async () => {
    const stale = { ...ops, supervisor: { pid: 42, reportedAt: ago(10 * 60_000) } };
    const v = view(fakeClient(twoTeams({ ops: async () => stale })), "/ns/ops");
    const line = (await v.findByText(/^Supervisor of NS not running/)).closest("p")!;
    expect(line).toHaveTextContent("Supervisor of NS not running: start its devcontainer again. Last report 10 minutes ago.");
    expect(line).not.toHaveTextContent("make supervisor");

    const w = view(fakeClient(twoTeams({ ops: async () => stale })), "/wt/ops?tab=commands");
    expect(await w.findByText(/^Supervisor not running/)).toHaveTextContent("Supervisor not running: run make supervisor.");
  });
});

describe("the team of a chat", () => {
  const promptBox = (v: View) => v.getByRole("textbox", { name: "Prompt" });
  const picker = (v: View) => v.queryByRole("combobox", { name: "Team" });
  const started = {
    chat: { id: "c9", team: "WT", startedBy: "user" as const, startedVia: null, createdAt: "2026-10-20T10:00:00.000Z", closedAt: null, extractionId: null, askId: null },
    run: run({ id: "r9", watchId: null, chatId: "c9", issue: null, kind: "chat" }),
  };
  const open = async (user: ReturnType<typeof setupUser>, v: View) => {
    await findNoOpenChats(v);
    await user.click(v.getByRole("button", { name: "New chat" }));
  };

  it.for(["WT", "NS"])("starts the chat in the team of the context, %s, with no team picker", async (team, { signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ startChat: async () => ({ ...started, chat: { ...started.chat, team } }) }));
    const v = view(client, `/${team.toLowerCase()}/chats`);
    await open(user, v);
    await act(async () => {});
    expect(picker(v)).toBeNull();
    await user.type(promptBox(v), "Look into the logs");
    await user.click(v.getByRole("button", { name: "Start chat" }));
    expect(client.chats.start).toHaveBeenCalledWith({ prompt: "Look into the logs", team }, { timeoutMs: 30_000 });
  });

  it("sends no team for a watch with an issue key", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient(twoTeams({ createWatch: async () => ({ watch: watch({ id: "w9", issue: "NS-4" }), run: run({ id: "r9", watchId: "w9", issue: "NS-4" }) }) }));
    const v = view(client, "/ns/chats");
    await open(user, v);
    await user.click(v.getByRole("button", { name: "Advanced ›" }));
    await user.type(v.getByRole("textbox", { name: "Issue key" }), "NS-4");
    expect(picker(v)).toBeNull();
    await user.click(v.getByRole("button", { name: "Start watch" }));
    expect(client.watches.create).toHaveBeenCalledWith({ prompt: "", issue: "NS-4" }, { timeoutMs: 30_000 });
  });
});

describe("the team of a sighting and of a watch", () => {
  const meta = (el: HTMLElement) => el.querySelector(".card-meta")!;

  // A team with no runner report has no list pages, so its sightings show on no page.
  it("shows the team of the key and the repo of its runner on a sighting, and only the sightings of the team of the context", async () => {
    const v = view(
      fakeClient(twoTeams({ runners: async () => [runner("NS")], sightings: async () => [sighting({ id: "s1", issue: "NS-4" }), sighting({ id: "s2", issue: "AB2-7" })] })),
      "/ns/inbox/routing",
    );
    const ns = await v.findByRole("article", { name: "NS-4 New issue" });
    await waitFor(() => expect(parts(meta(ns))).toEqual(expect.arrayContaining(["Team NS", "acme/ns"])));
    expect(v.queryByRole("article", { name: "AB2-7 New issue" })).not.toBeInTheDocument();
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

// The Done and Scoping pages show the stacks and the checkout of the team of the context only (WT-874, WT-1007).
const switchTo = async (v: View, user: ReturnType<typeof setupUser>, team: string) => {
  const aside = within(v.getByRole("complementary"));
  await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
  await user.click(await within(aside.getByRole("list", { name: "Teams" })).findByRole("link", { name: new RegExp(`^${team},`) }));
};
// A promise that the test settles.
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe("the checkout on Scoping", () => {
  it("shows only the checkout of the team of the context, with the team and the repo, right after the title", async () => {
    const client = fakeClient(twoTeams());
    const v = view(client, "/ns/watches/scoping");
    const list = await v.findByRole("list", { name: "Checkouts" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    await waitFor(() => expect(parts(items[0]!.querySelector(".runner-head"))).toEqual(["NS", "acme/ns"]));
    expect(await within(items[0]!).findByText(/^No report from the runner\.$/)).toBeInTheDocument();
    // The list stays right after the title, as the spacing rule of the page (.page h1 + .runner-rows) needs.
    expect(v.getByRole("heading", { level: 1 }).nextElementSibling).toBe(list);
    expect(client.checkout.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.checkout.get).not.toHaveBeenCalledWith({ team: "WT" });
  });

  it("loads the checkout of the new team after a switch, and keeps no data of the old team", async ({ signal }) => {
    const user = setupUser(signal);
    const ns = deferred<{ report: CheckoutReport }>();
    const client = fakeClient(twoTeams({ checkout: async ({ team }) => (team === "NS" ? ns.promise : { report: checkoutReport() }) }));
    const v = view(client, "/wt/watches/scoping");
    const wt = await v.findByRole("list", { name: "Checkouts" });
    expect(await within(wt).findByText(/Checkout at/)).toHaveTextContent("Checkout at abc1234, current with origin/main.");
    await switchTo(v, user, "NS");
    await waitFor(() => expect(client.checkout.get).toHaveBeenCalledWith({ team: "NS" }));
    const list = v.getByRole("list", { name: "Checkouts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("NS")).toBeInTheDocument();
    expect(within(list).queryByText("WT")).not.toBeInTheDocument();
    expect(within(list).queryByText(/Checkout at/)).not.toBeInTheDocument();
    await act(async () => ns.resolve({ report: checkoutReport({ commit: "fed9876abc1234" }) }));
    expect(await within(list).findByText(/Checkout at/)).toHaveTextContent("Checkout at fed9876, current with origin/main.");
  });

  it("shows the checkout of the team of the context, and no status of the teams, when the runners do not load", async () => {
    const v = view(fakeClient(twoTeams({ runners: down })), "/wt/watches/scoping");
    const list = await v.findByRole("list", { name: "Checkouts" });
    expect(await within(list).findByText(/Checkout at/)).toBeInTheDocument();
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("WT")).toBeInTheDocument();
    expect(v.queryByText(/^Could not load the teams/)).not.toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1 }).nextElementSibling).toBe(list);
  });
});

describe("the stacks of done watches on the Done page", () => {
  const doneUp = (project: string) => stackRow({ project, run: stackRun({ watchDone: true, status: "done" }) });
  const lines = (v: View) => v.queryAllByRole("link", { name: /still up$|^Could not read the stacks/ });
  const readsOnlyNS = (client: ReturnType<typeof fakeClient>) => {
    expect(client.stacks.get).toHaveBeenCalledWith({ team: "NS" });
    expect(client.stacks.get).not.toHaveBeenCalledWith({ team: "WT" });
  };
  // Waits until the load of the stacks settles, so that a check that the line is absent does not pass before the load.
  const stacksLoaded = async (client: ReturnType<typeof fakeClient>) => {
    await waitFor(() => expect(client.stacks.get).toHaveBeenCalled());
    await act(async () => {
      await client.stacks.get.mock.results[0]!.value.catch(() => undefined);
    });
  };

  it("shows one line of the team of the context, with no team name, and a link to the Stacks tab of the team", async () => {
    const client = fakeClient(
      twoTeams({ stacks: async ({ team }) => stacks({ stacks: team === "NS" ? [doneUp("ns-1"), doneUp("ns-2")] : [doneUp("wt-1")] }) }),
    );
    const v = view(client, "/ns/watches/done");
    const line = await v.findByRole("link", { name: "2 stacks of done watches still up" });
    expect(line).toHaveAttribute("href", "/ns/ops?tab=stacks");
    expect(lines(v)).toEqual([line]);
    readsOnlyNS(client);
  });

  it.each([
    ["the count is 0", () => stacks({ stacks: [stackRow({ run: stackRun() })] })],
    ["the snapshot is old", () => stacks({ reportedAt: ago(STACK_REPORT_LIMIT_MS + 1000), stacks: [doneUp("ns-1")] })],
    ["there is no snapshot", () => stacks({ reportedAt: null })],
  ])("shows no line when %s", async (_, snapshot) => {
    const client = fakeClient(twoTeams({ stacks: async ({ team }) => (team === "NS" ? snapshot() : stacks({ stacks: [doneUp("wt-1")] })) }));
    const v = view(client, "/ns/watches/done");
    await stacksLoaded(client);
    expect(lines(v)).toEqual([]);
    readsOnlyNS(client);
  });

  it.each([
    ["the load fails", () => down()],
    ["the snapshot has an error", async () => stacks({ error: "docker compose ls failed" })],
  ])("says that it could not read the stacks when %s, with a link to the Stacks tab of the team", async (_, load) => {
    const client = fakeClient(twoTeams({ stacks: async ({ team }) => (team === "NS" ? load() : stacks({ stacks: [doneUp("wt-1")] })) }));
    const v = view(client, "/ns/watches/done");
    const line = await v.findByRole("link", { name: "Could not read the stacks" });
    expect(line).toHaveAttribute("href", "/ns/ops?tab=stacks");
    expect(lines(v)).toEqual([line]);
    readsOnlyNS(client);
  });

  it("loads the stacks of the new team after a switch, and keeps no line of the old team", async ({ signal }) => {
    const user = setupUser(signal);
    const ns = deferred<ReturnType<typeof stacks>>();
    const client = fakeClient(twoTeams({ stacks: async ({ team }) => (team === "NS" ? ns.promise : stacks({ stacks: [doneUp("wt-1")] })) }));
    const v = view(client, "/wt/watches/done");
    expect(await v.findByRole("link", { name: "1 stack of done watches still up" })).toHaveAttribute("href", "/wt/ops?tab=stacks");
    await switchTo(v, user, "NS");
    await waitFor(() => expect(client.stacks.get).toHaveBeenCalledWith({ team: "NS" }));
    expect(lines(v)).toEqual([]);
    await act(async () => ns.resolve(stacks({ stacks: [doneUp("ns-1"), doneUp("ns-2")] })));
    const line = await v.findByRole("link", { name: "2 stacks of done watches still up" });
    expect(line).toHaveAttribute("href", "/ns/ops?tab=stacks");
    expect(lines(v)).toEqual([line]);
  });

  it("shows the line of the team of the context, and no status of the teams, when the runners do not load", async () => {
    const client = fakeClient(twoTeams({ runners: down, stacks: async () => stacks({ stacks: [doneUp("wt-1")] }) }));
    const v = view(client, "/wt/watches/done");
    expect(await v.findByRole("link", { name: "1 stack of done watches still up" })).toHaveAttribute("href", "/wt/ops?tab=stacks");
    expect(v.queryByText(/^Could not load the teams/)).not.toBeInTheDocument();
    expect(client.stacks.get).not.toHaveBeenCalledWith({ team: "NS" });
  });
});

