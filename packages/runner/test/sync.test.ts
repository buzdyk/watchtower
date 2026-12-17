import { UpsertIssue, type Client, type Issue, type IssueBlocking, type IssueCursor, type IssueStatusSpan } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { toIssue, type ListBlockingsInput, type ListIssuesInput, type ListStatusSpansInput } from "../src/linear.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner } from "../src/runner.ts";
import { createSync } from "../src/sync.ts";
import { deferred, fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, TEST_LEASE, memoryBundleFs, fakeProcesses } from "./fakes.ts";

function linearIssue(over: Partial<UpsertIssue> = {}): UpsertIssue {
  return {
    key: "WT-1",
    team: "WT",
    title: "Sync the issues",
    status: "Todo",
    parent: null,
    labels: [],
    description: "Keep a copy.",
    prs: [],
    closedAt: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...over,
  };
}

// A gone issue of the fake Linear: a stored key of an issue that Linear deleted or moved out of the teams,
// and the updatedAt of that change.
type Gone = { key: string; updatedAt: string };

// A stand-in for Linear: the issues of the teams, two on each page, with the updatedAt filter, and the
// "blocks" relations, two on each page. With updatedSince, the gone keys since then come two on each page
// too, and the last page gives the rest. spans: the status spans of each key, no spans for an issue with no entry.
// hidden: the keys whose spans Linear does not give, as an issue that Linear deleted after the pages.
// projects: the project ID of each key, no project for a key with no entry. With a project, the pages give only the
// issues in it, and the relations only the relations that block an issue in it. Each project ID is a project of each
// team of the issues, and its slug ID is "slug-" and the ID.
function fakeLinearIssues(issues: UpsertIssue[], blockings: IssueBlocking[] = []) {
  const state = {
    issues,
    blockings,
    gone: [] as Gone[],
    spans: new Map<string, IssueStatusSpan[]>(),
    hidden: new Set<string>(),
    projects: new Map<string, string>(),
  };
  const inProject = (key: string, project: string | null | undefined) => !project || state.projects.get(key) === project;
  const listIssues = vi.fn(async ({ teams, updatedSince, after, project }: ListIssuesInput) => {
    const since = (at: string) => !updatedSince || Date.parse(at) >= Date.parse(updatedSince);
    const matching = state.issues.filter((i) => teams.includes(i.team) && since(i.updatedAt) && inProject(i.key, project));
    const start = after ? Number(after) : 0;
    const next = start + 2 < matching.length ? String(start + 2) : null;
    const last = Math.max(Math.ceil(matching.length / 2) - 1, 0);
    const onPage = (j: number) => Math.min(Math.floor(j / 2), last) === start / 2;
    const gone = updatedSince ? state.gone.filter((g) => since(g.updatedAt)).map((g) => g.key).filter((_, j) => onPage(j)) : [];
    // movedIn as toIssue sets it: a previous key outside the teams.
    const issues = matching
      .slice(start, start + 2)
      .map((i) => (i.previousKeys?.length ? { ...i, movedIn: i.previousKeys.some((k) => !teams.some((t) => k.startsWith(`${t}-`))) } : i));
    return { issues, gone, next };
  });
  const listBlockings = vi.fn(async ({ after, project }: ListBlockingsInput) => {
    const matching = state.blockings.filter((b) => inProject(b.issue, project));
    const start = after ? Number(after) : 0;
    const next = start + 2 < matching.length ? String(start + 2) : null;
    return { blockings: matching.slice(start, start + 2), next };
  });
  const resolveProject = vi.fn(async (team: string, ref: string) => {
    const id = ref.replace(/^slug-/, "");
    if (!state.issues.some((i) => i.team === team) || ![...state.projects.values()].includes(id)) throw new Error(`Linear has no project ${ref} in team ${team}.`);
    return id;
  });
  const listStatusSpans = vi.fn(async ({ team, keys }: ListStatusSpansInput) =>
    state.issues
      .filter((i) => i.team === team && keys.includes(i.key) && !state.hidden.has(i.key))
      .map((i) => ({ key: i.key, createdAt: i.createdAt, statusSpans: state.spans.get(i.key) ?? [] })),
  );
  return { state, linear: { listIssues, listBlockings, listStatusSpans, resolveProject } };
}

// A stand-in for the API store. It writes every issue it gets, so a test sees each write. spans: the stored spans of
// each key whose spans were read, also with no spans, as spansReadAt of the API.
function fakeStore(stored: Issue[] = []) {
  const rows = new Map(stored.map((i) => [i.key, i]));
  const spans = new Map<string, IssueStatusSpan[]>();
  let tick = 0;
  const upsert = vi.fn(async (issues: UpsertIssue[], _opts?: { fetchStartedAt?: string; rescope?: boolean }) => {
    tick++;
    const written = issues.map(({ statusSpans, ...i }) => {
      if (statusSpans) spans.set(i.key, statusSpans);
      return { ...i, syncedAt: `2026-10-24T00:00:0${tick}.000Z`, blockers: [] } as Issue;
    });
    // The API removes the rows of the previous keys of an issue: the row moves.
    for (const i of issues) for (const k of i.previousKeys ?? []) if (k !== i.key) rows.delete(k);
    for (const i of written) rows.set(i.key, i);
    return written;
  });
  // A test checks that the sync does not call list. cursor gives the highest updatedAt in the API format.
  const list = vi.fn(async ({ keys, team }: { keys?: string[]; team?: string } = {}) =>
    [...rows.values()].filter((i) => (!keys?.length || keys.includes(i.key)) && (!team || i.team === team)),
  );
  // The cursor of the issues of the team, as the API gives it. The project is in it only after a sync of a project, the
  // Linear team only after a sync that sent one, and the mark only from a call of rescoping until the next synced.
  const cursor = vi.fn(
    async ({ team }: { team?: string } = {}): Promise<
      Omit<IssueCursor, "project" | "rescoping" | "linearTeam"> & { project?: string; rescoping?: true; linearTeam?: string }
    > => {
    const scope = {
      ...(project ? { project } : {}),
      ...(marked ? { rescoping: true as const } : {}),
      ...(linearTeam ? { linearTeam } : {}),
    };
    const ofTeam = [...rows.values()].filter((i) => !team || i.team === team);
    const times = ofTeam.map((i) => Date.parse(i.updatedAt));
    const noSpans = ofTeam
      .filter((i) => !spans.has(i.key))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
      .map((i) => i.key)
      .slice(0, 50);
    if (!times.length) return { at: null, keys: [], noSpans, ...scope };
    const top = Math.max(...times);
    const keys = ofTeam.filter((i) => Date.parse(i.updatedAt) === top).map((i) => i.key);
    return { at: new Date(top).toISOString(), keys: keys.sort(), noSpans, ...scope };
  },
  );
  // A row of another team stays, as in the API (WT-1076).
  const remove = vi.fn(async (keys: string[], options?: { team?: string }) =>
    keys.filter((k) => (options?.team && rows.get(k)?.team !== options.team ? false : (spans.delete(k), rows.delete(k)))),
  );
  // The project and the Linear team of the last call, as the API stores them: none in the options is the whole team, and
  // the Linear team of the team key.
  let project: string | null = null;
  let linearTeam: string | null = null;
  let marked = false;
  const synced = vi.fn(async (options?: { team?: string; project?: string | null; linearTeam?: string | null }) => {
    project = options?.project ?? null;
    linearTeam = options?.linearTeam ?? null;
    marked = false;
    return { lastSyncAt: "2026-10-24T00:00:00.000Z" };
  });
  const rescoping = vi.fn(async (_options?: { team?: string }) => {
    marked = true;
  });
  const blockings: IssueBlocking[] = [];
  const setBlockers = vi.fn(async (input: IssueBlocking[], _options?: { team?: string }) => {
    blockings.splice(0, blockings.length, ...input);
    return input;
  });
  const client = { issues: { upsert, list, cursor, synced, rescoping, setBlockers, remove } } as unknown as Client;
  return { rows, spans, upsert, list, cursor, synced, rescoping, setBlockers, remove, blockings, client };
}

const closedIssue = (key: string, status: string, day: string) =>
  linearIssue({
    key,
    team: "WT",
    status,
    closedAt: `2026-10-${day}T00:00:00.000Z`,
    updatedAt: `2026-10-${day}T00:00:00.000Z`,
  });

const closed = [
  closedIssue("WT-2", "Done", "02"),
  closedIssue("WT-3", "Canceled", "03"),
  closedIssue("WT-4", "Duplicate", "04"),
];

describe("sync", () => {
  it("stores every issue of the team of the runner in all statuses on the first sync, page by page", async () => {
    const newest = linearIssue({ key: "WT-9", updatedAt: "2026-10-05T00:00:00.000Z" });
    const other = linearIssue({ key: "NS-9", team: "NS", updatedAt: "2026-10-05T00:00:00.000Z" });
    const all = [newest, other, ...closed, linearIssue()];
    const { linear } = fakeLinearIssues(all);
    const store = fakeStore();
    await createSync({ team: "WT", client: store.client, linear }).sync();

    expect(linear.listIssues).toHaveBeenCalledTimes(3);
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["WT"], updatedSince: null, after: null });
    expect([...store.rows.keys()].sort()).toEqual(["WT-1", "WT-2", "WT-3", "WT-4", "WT-9"]);
    // Oldest first.
    expect(store.upsert.mock.calls[0]![0].map((i) => i.key)).toEqual(["WT-1", "WT-2", "WT-3", "WT-4", "WT-9"]);
  });

  // ADR 0033: the cursor, the blockers and the time of the sync are of the team, and a sync from a null cursor of the
  // team sends fetchStartedAt, also when the store has the issues of another team.
  it("sends the team to the cursor, the blockers and the time of the sync, and fetchStartedAt for a null cursor of the team", async () => {
    const { linear } = fakeLinearIssues([linearIssue({ key: "NS-1", team: "NS" })]);
    const wtRow = { ...linearIssue({ key: "WT-1" }), syncedAt: "2026-10-20T00:00:00.000Z", blockers: [] };
    const store = fakeStore([wtRow]);
    await createSync({ team: "NS", client: store.client, linear }).sync();
    expect(store.cursor).toHaveBeenCalledWith({ team: "NS" });
    expect(store.setBlockers).toHaveBeenCalledWith([], { team: "NS" });
    expect(store.synced).toHaveBeenCalledWith({ team: "NS" });
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["NS"], updatedSince: null, after: null });
    expect(store.upsert).toHaveBeenCalledWith([expect.objectContaining({ key: "NS-1" })], { fetchStartedAt: expect.any(String) });
  });

  it("writes an issue again when it changes in Linear, and only that issue", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    const changed = linearIssue({ description: "New text.", updatedAt: "2026-10-10T00:00:00.000Z" });
    state.issues = [changed, ...closed];
    await sync();

    expect(linear.listIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({ updatedSince: "2026-10-04T00:00:00.000Z" }),
    );
    expect(store.upsert).toHaveBeenLastCalledWith([{ ...changed, statusSpans: [] }], {});
    expect(store.rows.get("WT-1")).toMatchObject({ description: "New text.", updatedAt: "2026-10-10T00:00:00.000Z" });
  });

  it("does not write an issue that did not change", async () => {
    const { linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();
    const before = new Map(store.rows);

    await sync();
    await sync();

    expect(store.upsert).toHaveBeenCalledTimes(1);
    expect(store.rows).toEqual(before);
  });

  it("continues from the highest stored updatedAt after a restart", async () => {
    const stored = [linearIssue(), ...closed].map((i) => ({ ...i, syncedAt: "2026-10-20T00:00:00.000Z", blockers: [] }));
    const newer = linearIssue({ key: "WT-7", updatedAt: "2026-10-11T00:00:00.000Z" });
    const { linear } = fakeLinearIssues([linearIssue(), ...closed, newer]);
    const store = fakeStore(stored);
    for (const i of stored) store.spans.set(i.key, []);

    await createSync({ team: "WT", client: store.client, linear }).sync();

    expect(store.cursor).toHaveBeenCalledTimes(1);
    expect(store.list).not.toHaveBeenCalled();
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    expect(linear.listIssues).toHaveBeenCalledWith(
      expect.objectContaining({ updatedSince: "2026-10-04T00:00:00.000Z", after: null }),
    );
    // The issue WT-4 is at the cursor and is stored already.
    expect(store.upsert).toHaveBeenCalledWith([{ ...newer, statusSpans: [] }], {});
  });

  it("fills the store again after the API loses its rows", async () => {
    const { linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    store.rows.clear();
    await sync();

    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: null }));
    expect(store.rows.size).toBe(4);
  });

  it("keeps the cursor before a chunk that failed to store", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
    const all = Array.from({ length: 150 }, (_, n) => linearIssue({ key: `WT-${n + 1}`, updatedAt: at(n) }));
    const { linear } = fakeLinearIssues(all);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    const upsert = store.upsert.getMockImplementation()!;
    store.upsert.mockImplementationOnce(upsert).mockRejectedValueOnce(new Error("The API is down"));

    await expect(sync()).rejects.toThrow("The API is down");
    expect(store.rows.size).toBe(100);

    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: at(99) }));
    expect(store.rows.size).toBe(150);
  });

  it("removes a stored issue that Linear then deletes, and one that moves out of the teams, before the upserts", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), linearIssue({ key: "WT-2" }), linearIssue({ key: "WT-3" })]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();
    expect(store.remove).not.toHaveBeenCalled();

    // Linear deletes WT-1 and moves WT-2 to a team that the sync does not read. WT-3 changes.
    const later = "2026-10-05T00:00:00.000Z";
    state.issues = [linearIssue({ key: "WT-3", title: "Changed", updatedAt: later })];
    state.gone = [
      { key: "WT-1", updatedAt: later },
      { key: "WT-2", updatedAt: later },
    ];
    await sync();

    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-1", "WT-2"], { team: "WT" });
    expect([...store.rows.keys()]).toEqual(["WT-3"]);
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder.at(-1)!;
    expect(order(store.upsert)).toBeGreaterThan(order(store.remove));
  });

  // A team with no change keeps an old cursor. The pages of the other teams then start at the last sync with no
  // error, less MOVED_SKEW_MS, so each sync does not read all the changes of the other teams since the old cursor.
  it("reads the pages of the other teams from the start of the last sync with no error, and from the cursor after a restart", async () => {
    const old = "2026-10-01T00:00:00.000Z";
    const store = fakeStore([{ ...linearIssue({ key: "NS-1", team: "NS", updatedAt: old }), syncedAt: old, blockers: [] }]);
    const listIssues = vi.fn(async ({ updatedSince, after }: ListIssuesInput) => ({
      issues: [],
      gone: [],
      next: updatedSince && after === null ? "moved:" : null,
    }));
    const linear = { listIssues, listBlockings: vi.fn(async () => ({ blockings: [], next: null })), listStatusSpans: vi.fn(async () => []) };
    const since = () => listIssues.mock.calls.map(([input]) => [input.after, input.updatedSince]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = "2026-10-24T10:00:00.000Z";
      vi.setSystemTime(first);
      const { sync } = createSync({ team: "NS", client: store.client, linear });
      await sync();
      expect(since()).toEqual([
        [null, old],
        ["moved:", old],
      ]);

      listIssues.mockClear();
      vi.setSystemTime("2026-10-24T10:10:00.000Z");
      await sync();
      expect(since()).toEqual([
        [null, old],
        ["moved:", "2026-10-24T09:59:00.000Z"],
      ]);

      listIssues.mockClear();
      await createSync({ team: "NS", client: store.client, linear }).sync();
      expect(since()).toEqual([
        [null, old],
        ["moved:", old],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes the gone keys of all the pages in one call", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue({ key: "WT-1" }), linearIssue({ key: "WT-2" }), linearIssue({ key: "WT-3" })]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    // Three issues change, so the sync reads two pages, and each page gives gone keys.
    const later = "2026-10-05T00:00:00.000Z";
    state.issues = ["WT-4", "WT-5", "WT-6"].map((key) => linearIssue({ key, updatedAt: later }));
    state.gone = ["WT-1", "WT-2", "WT-3"].map((key) => ({ key, updatedAt: later }));
    linear.listIssues.mockClear();
    await sync();

    expect(linear.listIssues).toHaveBeenCalledTimes(2);
    expect((await linear.listIssues.mock.results[1]!.value).gone).toEqual(["WT-3"]);
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-1", "WT-2", "WT-3"], { team: "WT" });
    expect([...store.rows.keys()].sort()).toEqual(["WT-4", "WT-5", "WT-6"]);
  });

  it("does not store the older copy of an issue that a later page of the same fetch gives as gone", async () => {
    const { linear } = fakeLinearIssues([linearIssue({ key: "WT-1" }), linearIssue({ key: "WT-2" })]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    // Linear changes WT-2, then deletes it while the sync reads the pages: page 1 gives it, page 2 gives it as gone.
    const later = "2026-10-05T00:00:00.000Z";
    linear.listIssues
      .mockResolvedValueOnce({ issues: [linearIssue({ key: "WT-2", title: "Changed", updatedAt: later })], gone: [], next: "1" })
      .mockResolvedValueOnce({ issues: [linearIssue({ key: "WT-3", updatedAt: later })], gone: ["WT-2"], next: null });
    await sync();

    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-2"], { team: "WT" });
    expect(store.upsert).toHaveBeenLastCalledWith([expect.objectContaining({ key: "WT-3" })], {});
    expect([...store.rows.keys()].sort()).toEqual(["WT-1", "WT-3"]);
  });

  it("stores the newer copy of an issue that a later page of the same fetch gives after it gave it as gone", async () => {
    const { linear } = fakeLinearIssues([linearIssue({ key: "WT-1" }), linearIssue({ key: "WT-2" })]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    // Linear deletes WT-2, then restores it while the sync reads the pages: page 1 gives it as gone, page 2 gives it.
    const later = "2026-10-05T00:00:00.000Z";
    linear.listIssues
      .mockResolvedValueOnce({ issues: [], gone: ["WT-2"], next: "1" })
      .mockResolvedValueOnce({ issues: [linearIssue({ key: "WT-2", title: "Restored", updatedAt: later })], gone: [], next: null });
    await sync();

    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-2"], { team: "WT" });
    expect(store.upsert.mock.invocationCallOrder.at(-1)).toBeGreaterThan(store.remove.mock.invocationCallOrder[0]!);
    expect(store.rows.get("WT-2")?.title).toBe("Restored");
  });

  it("stores nothing when the remove fails, and removes the same issues on the next sync", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), linearIssue({ key: "WT-2" })]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    const later = "2026-10-05T00:00:00.000Z";
    state.issues = [linearIssue({ key: "WT-2", title: "Changed", updatedAt: later })];
    state.gone = [{ key: "WT-1", updatedAt: later }];
    store.upsert.mockClear();
    store.remove.mockRejectedValueOnce(new Error("The API is down"));
    await expect(sync()).rejects.toThrow("The API is down");
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.synced).toHaveBeenCalledTimes(1);

    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: "2026-10-01T00:00:00.000Z" }));
    expect(store.remove).toHaveBeenLastCalledWith(["WT-1"], { team: "WT" });
    expect([...store.rows.keys()]).toEqual(["WT-2"]);
  });

  it("writes the issue at the cursor again when it changes", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    const changed = { ...closed[2]!, title: "New title", updatedAt: "2026-10-04T00:00:01.000Z" };
    state.issues = [linearIssue(), closed[0]!, closed[1]!, changed];
    await sync();

    expect(store.upsert).toHaveBeenLastCalledWith([{ ...changed, statusSpans: [] }], {});
    expect(store.rows.get("WT-4")).toMatchObject({ title: "New title" });
  });

  it("stores nothing when a Linear page fails, and gets all the issues on the next call", async () => {
    const { linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    linear.listIssues.mockImplementationOnce(async () => ({ issues: [linearIssue()], gone: [], next: "1" }));
    linear.listIssues.mockRejectedValueOnce(new Error("Linear is down"));

    await expect(sync()).rejects.toThrow("Linear is down");
    expect(store.upsert).not.toHaveBeenCalled();

    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: null }));
    expect(store.rows.size).toBe(4);
  });

  it("sends the time before the first Linear page as fetchStartedAt on each chunk of a sync with no cursor", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime("2026-10-24T10:00:00.000Z");
      const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
      const all = Array.from({ length: 150 }, (_, n) => linearIssue({ key: `WT-${n + 1}`, updatedAt: at(n) }));
      const { linear } = fakeLinearIssues(all);
      // The clock moves while the sync gets the pages.
      const list = linear.listIssues.getMockImplementation()!;
      linear.listIssues.mockImplementation(async (input) => {
        vi.setSystemTime(Date.now() + 60_000);
        return list(input);
      });
      const store = fakeStore();
      await createSync({ team: "WT", client: store.client, linear }).sync();

      expect(store.upsert).toHaveBeenCalledTimes(2);
      for (const [, opts] of store.upsert.mock.calls) expect(opts).toEqual({ fetchStartedAt: "2026-10-24T10:00:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no fetchStartedAt on a sync with a cursor", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    state.issues = [linearIssue({ title: "New title", updatedAt: "2026-10-10T00:00:00.000Z" }), ...closed];
    await sync();

    expect(store.upsert).toHaveBeenCalledTimes(2);
    expect(store.upsert.mock.calls[1]![1]).toEqual({});
  });
});

const blocking = (issue: string, key: string, status = "In Progress", closedAt: string | null = null): IssueBlocking => ({
  issue,
  blocker: { key, status, closedAt },
});

describe("the blockers", () => {
  it("reads all the relations, page by page, and replaces the stored ones on each sync", async () => {
    const all = [blocking("WT-1", "WT-2"), blocking("WT-1", "NS-3"), blocking("WT-4", "OPS-1", "Done", "2026-10-02T00:00:00.000Z")];
    const { state, linear } = fakeLinearIssues([linearIssue(), ...closed], all);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();

    expect(linear.listBlockings).toHaveBeenCalledTimes(2);
    expect(linear.listBlockings).toHaveBeenCalledWith({ teams: ["WT"], after: null });
    expect(store.blockings).toEqual(all);

    // A removed relation does not change the updatedAt of the issue. The next sync still sees it.
    state.blockings = [blocking("WT-1", "WT-2")];
    await sync();
    expect(store.upsert).toHaveBeenCalledTimes(1);
    expect(store.blockings).toEqual([blocking("WT-1", "WT-2")]);
  });

  it("stores the relations after the issues and before the time of the sync", async () => {
    const { linear } = fakeLinearIssues([linearIssue()], [blocking("WT-1", "WT-2")]);
    const store = fakeStore();
    await createSync({ team: "WT", client: store.client, linear }).sync();

    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]!;
    expect(order(store.setBlockers)).toBeGreaterThan(order(store.upsert));
    expect(order(store.synced)).toBeGreaterThan(order(store.setBlockers));
  });

  it("stores no relation and no sync time when a page of relations fails", async () => {
    const { linear } = fakeLinearIssues([linearIssue()], [blocking("WT-1", "WT-2"), blocking("WT-1", "WT-3"), blocking("WT-1", "WT-4")]);
    const store = fakeStore();
    linear.listBlockings.mockImplementationOnce(async () => ({ blockings: [blocking("WT-1", "WT-2")], next: "2" }));
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));

    await expect(createSync({ team: "WT", client: store.client, linear }).sync()).rejects.toThrow("Linear is down");
    expect(store.setBlockers).not.toHaveBeenCalled();
    expect(store.synced).not.toHaveBeenCalled();
  });

  it("stops at once when the sync aborts while a page of relations is pending", async () => {
    const { linear } = fakeLinearIssues([linearIssue()], [blocking("WT-1", "WT-2")]);
    const store = fakeStore();
    const stop = new AbortController();
    linear.listBlockings.mockImplementationOnce(() => {
      stop.abort();
      return new Promise(() => {});
    });

    await expect(createSync({ team: "WT", client: store.client, linear }).sync(stop.signal)).rejects.toThrow();
    expect(store.setBlockers).not.toHaveBeenCalled();
    expect(store.synced).not.toHaveBeenCalled();
  });
});

describe("the time of the last successful sync", () => {
  it("is sent after each sync that ends with no error, also when no issue changed", async () => {
    const { linear } = fakeLinearIssues([linearIssue(), ...closed]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    await sync();
    expect(store.synced).toHaveBeenCalledTimes(1);
    expect(store.synced.mock.invocationCallOrder[0]).toBeGreaterThan(store.upsert.mock.invocationCallOrder[0]!);

    await sync();
    expect(store.upsert).toHaveBeenCalledTimes(1);
    expect(store.synced).toHaveBeenCalledTimes(2);
  });

  it("is not sent when a Linear page fails", async () => {
    const { linear } = fakeLinearIssues([linearIssue()]);
    const store = fakeStore();
    linear.listIssues.mockRejectedValueOnce(new Error("Linear is down"));

    await expect(createSync({ team: "WT", client: store.client, linear }).sync()).rejects.toThrow("Linear is down");
    expect(store.synced).not.toHaveBeenCalled();
  });

  it("is not sent when a chunk fails to store", async () => {
    const { linear } = fakeLinearIssues([linearIssue()]);
    const store = fakeStore();
    store.upsert.mockRejectedValueOnce(new Error("The API is down"));

    await expect(createSync({ team: "WT", client: store.client, linear }).sync()).rejects.toThrow("The API is down");
    expect(store.synced).not.toHaveBeenCalled();
  });

  it("is not sent when the sync is aborted", async () => {
    const { linear } = fakeLinearIssues([linearIssue()]);
    const store = fakeStore();
    const stop = new AbortController();
    store.upsert.mockImplementationOnce(async (issues) => {
      stop.abort();
      return issues.map((i) => ({ ...i, syncedAt: "2026-10-24T00:00:00.000Z", blockers: [] }) as Issue);
    });

    await expect(createSync({ team: "WT", client: store.client, linear }).sync(stop.signal)).rejects.toThrow();
    expect(store.synced).not.toHaveBeenCalled();
  });
});

describe("the status spans of the sync", () => {
  const todo = { status: "Todo", startedAt: "2026-10-01T00:00:00.000Z", endedAt: "2026-10-02T00:00:00.000Z" };
  const doing = { status: "In Progress", startedAt: "2026-10-02T00:00:00.000Z", endedAt: null };
  const storedRow = (i: UpsertIssue): Issue => {
    const { createdAt: _createdAt, previousKeys: _previousKeys, movedIn: _movedIn, statusSpans: _spans, ...rest } = i;
    return { ...rest, syncedAt: "2026-10-20T00:00:00.000Z", blockers: [] };
  };

  it("reads the spans of each changed issue and sends them with its upsert", async () => {
    const one = linearIssue({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-02T00:00:00.000Z" });
    const two = linearIssue({ key: "WT-2", updatedAt: "2026-10-03T00:00:00.000Z" });
    const { state, linear } = fakeLinearIssues([one, two]);
    state.spans.set("WT-1", [todo, doing]).set("WT-2", [{ ...todo, endedAt: null }]);
    const store = fakeStore();
    await createSync({ team: "WT", client: store.client, linear }).sync();

    expect(linear.listStatusSpans).toHaveBeenCalledTimes(1);
    expect(linear.listStatusSpans).toHaveBeenCalledWith({ team: "WT", keys: ["WT-1", "WT-2"], signal: undefined });
    expect(store.upsert).toHaveBeenCalledTimes(1);
    expect(store.upsert.mock.calls[0]![0]).toEqual([
      { ...one, statusSpans: [todo, doing] },
      { ...two, statusSpans: [{ ...todo, endedAt: null }] },
    ]);
  });

  it("sends one span with a null endedAt for an issue with one status since its creation", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue()]);
    state.spans.set("WT-1", [{ status: "Todo", startedAt: "2026-10-01T00:00:00.000Z", endedAt: null }]);
    const store = fakeStore();
    await createSync({ team: "WT", client: store.client, linear }).sync();
    expect(store.spans.get("WT-1")).toEqual([{ status: "Todo", startedAt: "2026-10-01T00:00:00.000Z", endedAt: null }]);
  });

  it("reads the spans of the noSpans keys and upserts them with the stored fields, after the changed issues", async () => {
    const old = linearIssue({ key: "WT-3", title: "Stored title" });
    const top = linearIssue({ key: "WT-4", updatedAt: "2026-10-05T00:00:00.000Z" });
    const store = fakeStore([storedRow(old), storedRow(top)]);
    store.spans.set("WT-4", [todo]);
    const changed = linearIssue({ key: "WT-5", updatedAt: "2026-10-06T00:00:00.000Z" });
    // Linear has a newer title of WT-3: the backfill keeps the stored row, and the next change of WT-3 writes it.
    const { state, linear } = fakeLinearIssues([{ ...old, title: "Newer title" }, top, changed]);
    state.spans.set("WT-3", [todo, doing]).set("WT-5", [doing]);

    await createSync({ team: "WT", client: store.client, linear }).sync();

    expect(linear.listStatusSpans.mock.calls.map(([input]) => input.keys)).toEqual([["WT-5"], ["WT-3"]]);
    expect(store.list).toHaveBeenCalledWith({ keys: ["WT-3"] });
    const { syncedAt: _s, blockers: _b, ...fields } = storedRow(old);
    expect(store.upsert.mock.calls.map(([issues]) => issues)).toEqual([
      [{ ...changed, statusSpans: [doing] }],
      [{ ...fields, previousKeys: [], movedIn: false, createdAt: old.createdAt, statusSpans: [todo, doing] }],
    ]);
    expect(store.rows.get("WT-3")?.title).toBe("Stored title");
    expect((await store.cursor({ team: "WT" })).noSpans).toEqual([]);
  });

  it("sends no statusSpans, so the stored spans stay, for an issue whose spans Linear does not give", async () => {
    const changed = linearIssue({ key: "WT-1" });
    const { state, linear } = fakeLinearIssues([changed]);
    state.hidden.add("WT-1");
    const store = fakeStore();
    await createSync({ team: "WT", client: store.client, linear }).sync();
    expect(store.upsert.mock.calls[0]![0]).toEqual([changed]);
    expect(store.upsert.mock.calls[0]![0][0]).not.toHaveProperty("statusSpans");
    expect(store.list).not.toHaveBeenCalled();
  });

  it("does not read the spans of a removed key", async () => {
    const gone = linearIssue({ key: "WT-2", updatedAt: "2026-10-02T00:00:00.000Z" });
    const store = fakeStore([storedRow(linearIssue()), storedRow(gone)]);
    store.spans.set("WT-1", [todo]);
    const { state, linear } = fakeLinearIssues([linearIssue()]);
    state.gone = [{ key: "WT-2", updatedAt: "2026-10-03T00:00:00.000Z" }];

    await createSync({ team: "WT", client: store.client, linear }).sync();

    expect(store.remove).toHaveBeenCalledWith(["WT-2"], { team: "WT" });
    expect(linear.listStatusSpans).not.toHaveBeenCalled();
  });

  it("sends an empty statusSpans for a noSpans key whose spans Linear does not give, so the next sync does not read it", async () => {
    const hidden = linearIssue({ key: "WT-2", title: "Stored title", updatedAt: "2026-10-02T00:00:00.000Z" });
    const store = fakeStore([storedRow(linearIssue()), storedRow(hidden)]);
    store.spans.set("WT-1", [todo]);
    // Linear does not show WT-2 to the user: no page and no spans of it.
    const { linear } = fakeLinearIssues([linearIssue()]);
    const { sync } = createSync({ team: "WT", client: store.client, linear });

    await sync();
    expect(linear.listStatusSpans.mock.calls.map(([input]) => input.keys)).toEqual([["WT-2"]]);
    const { syncedAt: _s, blockers: _b, ...fields } = storedRow(hidden);
    expect(store.upsert).toHaveBeenCalledWith(
      [{ ...fields, previousKeys: [], movedIn: false, createdAt: "1970-01-01T00:00:00.000Z", statusSpans: [] }],
      {},
    );
    expect(store.rows.get("WT-2")?.updatedAt).toBe(hidden.updatedAt);

    await sync();
    expect(linear.listStatusSpans).toHaveBeenCalledTimes(1);
  });

  it("reads the spans of an older key after 50 newer noSpans keys whose spans Linear does not give", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
    const older = linearIssue({ key: "WT-1", updatedAt: at(0) });
    const hidden = Array.from({ length: 50 }, (_, n) => linearIssue({ key: `WT-${n + 2}`, updatedAt: at(n + 1) }));
    // The older key is the first row of the store, so an order other than the newest update first reads it first.
    const store = fakeStore([older, ...hidden].map(storedRow));
    const { state, linear } = fakeLinearIssues([older]);
    state.spans.set("WT-1", [todo]);
    const { sync } = createSync({ team: "WT", client: store.client, linear });

    await sync();
    expect(linear.listStatusSpans.mock.calls.map(([input]) => input.keys)).toEqual([hidden.map((i) => i.key).reverse()]);
    expect(store.spans.has("WT-1")).toBe(false);

    await sync();
    expect(linear.listStatusSpans).toHaveBeenLastCalledWith({ team: "WT", keys: ["WT-1"], signal: undefined });
    expect(store.spans.get("WT-1")).toEqual([todo]);
    expect((await store.cursor({ team: "WT" })).noSpans).toEqual([]);
  });

  it("stores the chunks before a chunk whose spans Linear fails to give, and keeps the cursor after them", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
    const all = Array.from({ length: 150 }, (_, n) => linearIssue({ key: `WT-${n + 1}`, updatedAt: at(n) }));
    const { state, linear } = fakeLinearIssues(all);
    for (const i of all) state.spans.set(i.key, [todo]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    const read = linear.listStatusSpans.getMockImplementation()!;
    linear.listStatusSpans
      .mockImplementationOnce(read)
      .mockImplementationOnce(read)
      .mockRejectedValueOnce(new Error("Linear could not list the status spans: Rate limited"));

    await expect(sync()).rejects.toThrow("Rate limited");
    expect(store.rows.size).toBe(100);
    expect(store.spans.size).toBe(100);
    expect(await store.cursor({ team: "WT" })).toEqual({ at: at(99), keys: ["WT-100"], noSpans: [] });

    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: at(99) }));
    expect(store.rows.size).toBe(150);
    expect(store.spans.size).toBe(150);
  });

  it("stores nothing and leaves the cursor when Linear fails on the spans, and stores the issues on the next sync", async () => {
    const { state, linear } = fakeLinearIssues([linearIssue(), ...closed]);
    for (const i of state.issues) state.spans.set(i.key, [todo]);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear });
    linear.listStatusSpans.mockRejectedValueOnce(new Error("Linear could not list the status spans: Rate limited"));

    await expect(sync()).rejects.toThrow("Rate limited");
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.synced).not.toHaveBeenCalled();
    expect(await store.cursor({ team: "WT" })).toEqual({ at: null, keys: [], noSpans: [] });

    await sync();
    expect(store.rows.size).toBe(4);
    expect([...store.spans.keys()].sort()).toEqual(["WT-1", "WT-2", "WT-3", "WT-4"]);
  });
});

// linear_project of the settings limits the sync to the issues of the team in the project.
describe("the Linear project of the team", () => {
  const P = "8b3f6a7e-1c2d-4e5f-9a0b-1c2d3e4f5a6b";
  const Q = "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
  const at = (day: string) => `2026-10-${day}T00:00:00.000Z`;
  // WT-1 to WT-4 are in no project, WT-5 and WT-6 in P, WT-7 in Q, as DEV-1 to DEV-4 before Nest Scout.
  function setup(project: { ref: string | null }) {
    const issues = [1, 2, 3, 4, 5, 6, 7].map((n) => linearIssue({ key: `WT-${n}`, updatedAt: at(`0${n}`) }));
    const blockings: IssueBlocking[] = [
      { issue: "WT-1", blocker: { key: "OPS-1", status: "Todo", closedAt: null } },
      { issue: "WT-5", blocker: { key: "OPS-2", status: "Todo", closedAt: null } },
    ];
    const fake = fakeLinearIssues(issues, blockings);
    fake.state.projects.set("WT-5", P).set("WT-6", P).set("WT-7", Q);
    const store = fakeStore();
    const { sync } = createSync({ team: "WT", client: store.client, linear: fake.linear, project: () => project.ref });
    return { ...fake, store, sync };
  }

  it("with no project, sends no project to Linear and to the API, and stores each issue of the team", async () => {
    const { linear, store, sync } = setup({ ref: null });
    await sync();
    expect(linear.resolveProject).not.toHaveBeenCalled();
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["WT"], updatedSince: null, after: null, signal: undefined });
    expect(linear.listBlockings).toHaveBeenCalledWith({ teams: ["WT"], after: null, signal: undefined });
    expect(store.synced).toHaveBeenCalledWith({ team: "WT" });
    expect(store.rows.size).toBe(7);
  });

  it("resolves the slug ID, and reads, stores and records only the issues and the relations of the project", async () => {
    const { linear, store, sync } = setup({ ref: `slug-${P}` });
    await sync();
    expect(linear.resolveProject).toHaveBeenCalledWith("WT", `slug-${P}`);
    for (const [input] of linear.listIssues.mock.calls) expect(input).toMatchObject({ teams: ["WT"], project: P });
    for (const [input] of linear.listBlockings.mock.calls) expect(input).toMatchObject({ teams: ["WT"], project: P });
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);
    expect(store.blockings.map((b) => b.issue)).toEqual(["WT-5"]);
    expect(store.synced).toHaveBeenCalledWith({ team: "WT", project: P });
    // The first sync of the team sends fetchStartedAt, as a sync with no project.
    expect(store.upsert).toHaveBeenCalledWith(expect.any(Array), { fetchStartedAt: expect.any(String) });
  });

  it("removes the gone keys of an incremental sync of the project: an issue that left the project ends as one that left the team", async () => {
    const { state, linear, store, sync } = setup({ ref: P });
    await sync();
    // WT-6 moves to Q. The moved pages of Linear give its key (linear.test.ts has the filter).
    state.projects.set("WT-6", Q);
    state.gone = [{ key: "WT-6", updatedAt: at("09") }];
    state.issues = state.issues.map((i) => (i.key === "WT-6" ? { ...i, updatedAt: at("09") } : i));
    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: at("06"), project: P }));
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-6"], { team: "WT" });
    expect([...store.rows.keys()]).toEqual(["WT-5"]);
  });

  // An example: Nest Scout becomes the team DEV with linear_project Nest Scout, the issues of Linear on
  // 2026-11-28. DEV-1 to DEV-4 have no project.
  it("a DEV runner with the Nest Scout project stores DEV-5 to DEV-16, and not DEV-1 to DEV-4", async () => {
    const devProject = "dev-project-id";
    const issues = Array.from({ length: 16 }, (_, i) => linearIssue({ key: `DEV-${i + 1}`, team: "DEV", updatedAt: at(String(10 + i)) }));
    const { state, linear } = fakeLinearIssues(issues);
    for (let n = 5; n <= 16; n++) state.projects.set(`DEV-${n}`, devProject);
    const store = fakeStore();
    await createSync({ team: "DEV", client: store.client, linear, project: () => `slug-${devProject}` }).sync();
    expect([...store.rows.keys()].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))).toEqual(
      Array.from({ length: 12 }, (_, i) => `DEV-${i + 5}`),
    );
    for (const key of ["DEV-1", "DEV-2", "DEV-3", "DEV-4"]) expect(store.rows.has(key)).toBe(false);
    expect(store.synced).toHaveBeenCalledWith({ team: "DEV", project: devProject });
  });

  it("throws when Linear has no such project in the team, and removes and writes nothing", async () => {
    const project = { ref: null as string | null };
    const { linear, store, sync } = setup(project);
    await sync();
    vi.clearAllMocks();
    project.ref = "slug-nope";
    await expect(sync()).rejects.toThrow("Linear has no project slug-nope in team WT.");
    expect(linear.listIssues).not.toHaveBeenCalled();
    for (const write of [store.remove, store.upsert, store.setBlockers, store.synced]) expect(write).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(7);
  });

  it("on a new project, reads all the issues of the new scope, removes the stored issues out of it, and then records the project", async () => {
    const project = { ref: null as string | null };
    const { linear, store, sync } = setup(project);
    await sync();
    expect(store.rows.size).toBe(7);
    vi.clearAllMocks();

    project.ref = P;
    await sync();
    // A full read: no updatedSince, so no pages of the other teams.
    expect(linear.listIssues.mock.calls.map(([input]) => input.updatedSince)).toEqual([null]);
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-1", "WT-2", "WT-3", "WT-4", "WT-7"], { team: "WT" });
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);
    // WT-5 and WT-6 did not change, so the sync does not write them again.
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.synced).toHaveBeenCalledWith({ team: "WT", project: P });
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder.at(-1)!;
    expect(order(store.synced)).toBeGreaterThan(order(store.remove));

    // The next sync is incremental again.
    vi.clearAllMocks();
    await sync();
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ updatedSince: at("06"), project: P }));
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("on a new project, also from a project to the whole team and after a restart, reads all the issues of the new scope", async () => {
    const project = { ref: P as string | null };
    const { linear, store, sync } = setup(project);
    await sync();
    vi.clearAllMocks();

    // The runner stopped, and the setting changed to Q: a new process reads the project of the cursor.
    project.ref = Q;
    const { sync: restarted } = createSync({ team: "WT", client: store.client, linear, project: () => project.ref });
    await restarted();
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ updatedSince: null, project: Q }));
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-5", "WT-6"], { team: "WT" });
    expect([...store.rows.keys()]).toEqual(["WT-7"]);
    expect(store.synced).toHaveBeenLastCalledWith({ team: "WT", project: Q });

    vi.clearAllMocks();
    project.ref = null;
    await restarted();
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["WT"], updatedSince: null, after: null, signal: undefined });
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(7);
    // The issues that come in are not a first sync: no fetchStartedAt. They are of a rescope (WT-1079).
    expect(store.upsert).toHaveBeenCalled();
    for (const [, opts] of store.upsert.mock.calls) expect(opts).toEqual({ rescope: true });
    expect(store.synced).toHaveBeenLastCalledWith({ team: "WT" });
  });

  // A rescope (WT-1079): the API gives a new issue of the new scope no sighting. The backfill of the noSpans keys is a
  // write of the rescope too.
  it("sends rescope on each upsert of a change of project, also on the backfill of the noSpans keys", async () => {
    const project = { ref: P as string | null };
    const { store, sync } = setup(project);
    await sync();
    // The spans of WT-5 and WT-6 were never read: their keys are in noSpans.
    store.spans.clear();
    vi.clearAllMocks();

    project.ref = null;
    await sync();
    expect(store.upsert.mock.calls.map(([issues]) => issues.map((i) => i.key))).toEqual([
      ["WT-1", "WT-2", "WT-3", "WT-4", "WT-7"],
      ["WT-5", "WT-6"],
    ]);
    for (const [, opts] of store.upsert.mock.calls) expect(opts).toEqual({ rescope: true });
  });

  it("keeps the old project of the cursor after a failed full read, so the next sync reads all the issues again", async () => {
    const project = { ref: null as string | null };
    const { linear, store, sync } = setup(project);
    await sync();
    vi.clearAllMocks();

    project.ref = P;
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));
    await expect(sync()).rejects.toThrow("Linear is down");
    expect(store.synced).not.toHaveBeenCalled();
    expect((await store.cursor({ team: "WT" })).project).toBeUndefined();

    vi.clearAllMocks();
    await sync();
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ updatedSince: null, project: P }));
    expect(store.synced).toHaveBeenCalledWith({ team: "WT", project: P });
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);
  });

  it("after a failed rescope, a setting back to the old project still reads all the issues", async () => {
    const project = { ref: P as string | null };
    const { linear, store, sync } = setup(project);
    await sync();
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);

    // The full read of the whole team writes WT-1 to WT-4 and WT-7, and then fails.
    vi.clearAllMocks();
    project.ref = null;
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));
    await expect(sync()).rejects.toThrow("Linear is down");
    expect(store.rows.size).toBe(7);
    expect(store.rescoping).toHaveBeenCalledExactlyOnceWith({ team: "WT" });
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]!;
    expect(order(store.rescoping)).toBeLessThan(order(store.upsert));

    vi.clearAllMocks();
    project.ref = P;
    await sync();
    expect(linear.listIssues.mock.calls.map(([input]) => input.updatedSince)).toEqual([null]);
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["WT-1", "WT-2", "WT-3", "WT-4", "WT-7"], { team: "WT" });
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);
    expect((await store.cursor({ team: "WT" })).rescoping).toBeUndefined();
  });

  it("after a failed rescope, a setting back to the whole team still reads all the issues", async () => {
    const project = { ref: null as string | null };
    const { linear, store, sync } = setup(project);
    await sync();

    // The full read of P removes WT-1 to WT-4 and WT-7, and then fails.
    project.ref = P;
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));
    await expect(sync()).rejects.toThrow("Linear is down");
    expect([...store.rows.keys()].sort()).toEqual(["WT-5", "WT-6"]);
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]!;
    expect(order(store.rescoping)).toBeLessThan(order(store.remove));

    vi.clearAllMocks();
    project.ref = null;
    await sync();
    expect(linear.listIssues.mock.calls.map(([input]) => input.updatedSince)).toEqual([null, null, null, null]);
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["WT"], updatedSince: null, after: null, signal: undefined });
    expect(store.rows.size).toBe(7);
    expect(store.synced).toHaveBeenCalledWith({ team: "WT" });
    // The mark stays from the failed sync, so the sync does not send it again. Its writes are of a rescope.
    expect(store.rescoping).not.toHaveBeenCalled();
    expect(store.upsert).toHaveBeenCalled();
    for (const [, opts] of store.upsert.mock.calls) expect(opts).toEqual({ rescope: true });
    expect((await store.cursor({ team: "WT" })).rescoping).toBeUndefined();
  });
});

// linear_team of the settings: the Watch Tower team NS reads the Linear team DEV. Each Linear request reads DEV, and each
// store write and the cursor are of NS (WT-1077).
describe("the Linear team of the settings", () => {
  const P = "8b3f6a7e-1c2d-4e5f-9a0b-1c2d3e4f5a6b";
  const at = (day: string) => `2026-10-${day}T00:00:00.000Z`;
  const dev = (n: number) => linearIssue({ key: `DEV-${n}`, team: "DEV", updatedAt: at(`0${n}`) });
  const blocking: IssueBlocking = { issue: "DEV-1", blocker: { key: "OPS-1", status: "Todo", closedAt: null } };
  // DEV-1 to DEV-3 in Linear. settings: linear_team and linear_project, read at each sync.
  function setup(settings: { linearTeam: string | null; project?: string | null }, stored: Issue[] = []) {
    const fake = fakeLinearIssues([1, 2, 3].map(dev), [blocking]);
    const store = fakeStore(stored);
    const make = () =>
      createSync({
        team: "NS",
        client: store.client,
        linear: fake.linear,
        linearTeam: () => settings.linearTeam,
        project: () => settings.project ?? null,
      });
    return { ...fake, store, make, sync: make().sync };
  }

  it("with no linear_team, reads the Linear team of the team key, and records no Linear team", async () => {
    const { linear, store, sync } = setup({ linearTeam: null });
    await sync();
    expect(linear.listIssues).toHaveBeenCalledExactlyOnceWith({ teams: ["NS"], updatedSince: null, after: null, signal: undefined });
    expect(linear.listBlockings).toHaveBeenCalledExactlyOnceWith({ teams: ["NS"], after: null, signal: undefined });
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS" });
    expect(store.rows.size).toBe(0);
  });

  it("reads the issues, the spans and the relations of DEV, and stores each issue, the blockers and the sync in NS", async () => {
    const { linear, store, sync } = setup({ linearTeam: "DEV" });
    await sync();
    expect(linear.listIssues).toHaveBeenCalledWith({ teams: ["DEV"], updatedSince: null, after: null, signal: undefined });
    for (const [input] of linear.listIssues.mock.calls) expect(input.teams).toEqual(["DEV"]);
    for (const [input] of linear.listStatusSpans.mock.calls) expect(input.team).toBe("DEV");
    expect(linear.listStatusSpans).toHaveBeenCalled();
    expect(linear.listBlockings).toHaveBeenCalledExactlyOnceWith({ teams: ["DEV"], after: null, signal: undefined });
    expect(store.cursor).toHaveBeenCalledWith({ team: "NS" });
    expect(store.upsert.mock.calls.flatMap(([issues]) => issues.map((i) => [i.key, i.team]))).toEqual([
      ["DEV-1", "NS"],
      ["DEV-2", "NS"],
      ["DEV-3", "NS"],
    ]);
    expect(store.setBlockers).toHaveBeenCalledExactlyOnceWith([blocking], { team: "NS" });
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS", linearTeam: "DEV" });
    // The next sync with the same Linear team is incremental.
    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ teams: ["DEV"], updatedSince: at("03") }));
    expect(store.remove).not.toHaveBeenCalled();
  });

  // The sync sends each gone key, also DEV-9 of OPS: the store keeps a row of another team (WT-1076).
  it("reads the issues page and the moved page of DEV, and sends the gone keys to remove with the team NS", async () => {
    const other = { ...dev(9), team: "OPS", syncedAt: at("09"), blockers: [] };
    const { linear, store, sync } = setup({ linearTeam: "DEV" }, [other]);
    await sync();
    linear.listIssues
      .mockResolvedValueOnce({ issues: [{ ...dev(3), title: "New", updatedAt: at("05") }], gone: [], next: "moved:" })
      .mockResolvedValueOnce({ issues: [], gone: ["DEV-2", "DEV-9"], next: null });
    await sync();
    const [issuesPage, movedPage] = linear.listIssues.mock.calls.slice(-2).map(([input]) => input);
    expect(issuesPage).toMatchObject({ teams: ["DEV"], updatedSince: at("03"), after: null });
    expect(movedPage).toMatchObject({ teams: ["DEV"], after: "moved:" });
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["DEV-2", "DEV-9"], { team: "NS" });
    // DEV-9 stays by the copy of the rule of WT-1076 in the fake store, not by the sync.
    expect([...store.rows.keys()].sort()).toEqual(["DEV-1", "DEV-3", "DEV-9"]);
    expect(store.rows.get("DEV-9")?.team).toBe("OPS");
    expect(store.rows.get("DEV-3")).toMatchObject({ team: "NS", title: "New" });
  });

  it("reads the spans of a noSpans key of NS in DEV, and upserts them with the stored row in NS", async () => {
    const { createdAt, ...fields } = { ...dev(5), team: "NS" };
    const { state, linear, store, sync } = setup({ linearTeam: "DEV" }, [{ ...fields, syncedAt: at("05"), blockers: [] }]);
    // The last sync read DEV, so this sync is not a full read.
    await store.synced({ team: "NS", linearTeam: "DEV" });
    state.issues.push(dev(5));
    const span = { status: "Todo", startedAt: at("05"), endedAt: null };
    state.spans.set("DEV-5", [span]);
    store.synced.mockClear();
    await sync();
    expect(linear.listStatusSpans).toHaveBeenCalledExactlyOnceWith({ team: "DEV", keys: ["DEV-5"], signal: undefined });
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(
      [{ ...fields, previousKeys: [], movedIn: false, createdAt, statusSpans: [span] }],
      {},
    );
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("resolves the project in DEV, and filters the issues and the relations on DEV and the project", async () => {
    const { state, linear, store, sync } = setup({ linearTeam: "DEV", project: `slug-${P}` });
    state.projects.set("DEV-1", P).set("DEV-2", P);
    await sync();
    expect(linear.resolveProject).toHaveBeenCalledExactlyOnceWith("DEV", `slug-${P}`);
    for (const [input] of linear.listIssues.mock.calls) expect(input).toMatchObject({ teams: ["DEV"], project: P });
    expect(linear.listBlockings).toHaveBeenCalledExactlyOnceWith({ teams: ["DEV"], after: null, project: P, signal: undefined });
    expect([...store.rows.keys()].sort()).toEqual(["DEV-1", "DEV-2"]);
    expect(store.setBlockers).toHaveBeenCalledExactlyOnceWith([blocking], { team: "NS" });
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS", linearTeam: "DEV", project: P });
  });

  // Linear moves DEV-1 and DEV-2 to OPS, and the user sets linear_team to OPS. The new keys carry the old ones, so the
  // API ends their open watches (ADR 0033). DEV-1 and DEV-2 are not removed: the PUT of OPS-1 and OPS-2 moves their rows
  // with the sightable flag, and movedIn false keeps the flag, as DEV-1 and DEV-2 were stored rows of NS.
  it("on a change of linear_team, reads all of the new Linear team, removes the keys of NS that the read does not give, and records the new Linear team", async () => {
    const settings = { linearTeam: "DEV" as string | null };
    const { state, linear, store, sync } = setup(settings);
    await sync();
    state.issues = [
      linearIssue({ key: "OPS-1", team: "OPS", previousKeys: ["DEV-1"], updatedAt: at("01") }),
      linearIssue({ key: "OPS-2", team: "OPS", previousKeys: ["DEV-2"], updatedAt: at("07") }),
      // Moved in from WT, a Linear team outside the old and the new scope of NS.
      linearIssue({ key: "OPS-3", team: "OPS", previousKeys: ["WT-5"], updatedAt: at("06") }),
      dev(3),
    ];
    vi.clearAllMocks();
    settings.linearTeam = "OPS";
    await sync();
    expect(linear.listIssues.mock.calls.map(([input]) => [input.teams, input.updatedSince])).toEqual([
      [["OPS"], null],
      [["OPS"], null],
    ]);
    expect(store.rescoping).toHaveBeenCalledExactlyOnceWith({ team: "NS" });
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["DEV-3"], { team: "NS" });
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(
      [
        expect.objectContaining({ key: "OPS-1", team: "NS", previousKeys: ["DEV-1"], movedIn: false }),
        expect.objectContaining({ key: "OPS-3", team: "NS", previousKeys: ["WT-5"], movedIn: true }),
        expect.objectContaining({ key: "OPS-2", team: "NS", previousKeys: ["DEV-2"], movedIn: false }),
      ],
      { rescope: true },
    );
    expect([...store.rows.keys()].sort()).toEqual(["OPS-1", "OPS-2", "OPS-3"]);
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS", linearTeam: "OPS" });
    // The next sync is incremental again.
    await sync();
    expect(linear.listIssues).toHaveBeenLastCalledWith(expect.objectContaining({ teams: ["OPS"], updatedSince: at("07") }));
  });

  // movedIn by the stored rows of NS, not by the prefix of the old Linear team: DEV-9 is a row of OPS, a Watch Tower team
  // that shares DEV, and DEV-8 is a DEV key that NS never stored. Their moves to OPS are moves in.
  it("on a change of linear_team, sends movedIn false only for an issue with a previous key of a stored row of NS", async () => {
    const settings = { linearTeam: "DEV" as string | null };
    const other = { ...dev(9), team: "OPS", syncedAt: at("09"), blockers: [] };
    const { state, store, sync } = setup(settings, [other]);
    await sync();
    state.issues = [
      linearIssue({ key: "OPS-1", team: "OPS", previousKeys: ["DEV-1"], updatedAt: at("01") }),
      linearIssue({ key: "OPS-8", team: "OPS", previousKeys: ["DEV-8"], updatedAt: at("08") }),
      linearIssue({ key: "OPS-9", team: "OPS", previousKeys: ["DEV-9"], updatedAt: at("09") }),
    ];
    vi.clearAllMocks();
    settings.linearTeam = "OPS";
    await sync();
    expect(store.upsert.mock.calls.flatMap(([issues]) => issues.map((i) => [i.key, i.movedIn]))).toEqual([
      ["OPS-1", false],
      ["OPS-8", true],
      ["OPS-9", true],
    ]);
  });

  // A failed full read of OPS stores OPS-1 in NS and keeps DEV in the cursor. Linear then moves OPS-1 to QA, and the user
  // sets linear_team to QA. QA-1 gives each previous key, also DEV-1, which has no row: OPS-1 is a stored row of NS.
  it("after a failed full read of a new Linear team, sends movedIn false for an issue that moves from a stored row of NS", async () => {
    const settings = { linearTeam: "DEV" as string | null };
    const { state, linear, store, sync } = setup(settings);
    await sync();
    state.issues = [linearIssue({ key: "OPS-1", team: "OPS", previousKeys: ["DEV-1"], updatedAt: at("04") })];
    settings.linearTeam = "OPS";
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));
    await expect(sync()).rejects.toThrow("Linear is down");
    expect(store.rows.get("OPS-1")?.team).toBe("NS");
    expect((await store.cursor({ team: "NS" })).linearTeam).toBe("DEV");
    state.issues = [linearIssue({ key: "QA-1", team: "QA", previousKeys: ["DEV-1", "OPS-1"], updatedAt: at("05") })];
    vi.clearAllMocks();
    settings.linearTeam = "QA";
    await sync();
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ key: "QA-1", team: "NS", previousKeys: ["DEV-1", "OPS-1"], movedIn: false })],
      { rescope: true },
    );
  });

  it("reads all of the new scope after a stop of the runner during the change, also back to the Linear team of the team key", async () => {
    const settings = { linearTeam: "DEV" as string | null };
    const { linear, store, make, sync } = setup(settings);
    await sync();
    vi.clearAllMocks();
    settings.linearTeam = null;
    await make().sync();
    expect(linear.listIssues).toHaveBeenCalledExactlyOnceWith({ teams: ["NS"], updatedSince: null, after: null, signal: undefined });
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(["DEV-1", "DEV-2", "DEV-3"], { team: "NS" });
    expect(store.rows.size).toBe(0);
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS" });
  });

  it("a failed full read of the new Linear team keeps the old one in the cursor, so the next sync reads it all again", async () => {
    const settings = { linearTeam: "DEV" as string | null };
    const { linear, store, sync } = setup(settings);
    await sync();
    settings.linearTeam = "OPS";
    linear.listBlockings.mockRejectedValueOnce(new Error("Linear is down"));
    await expect(sync()).rejects.toThrow("Linear is down");
    expect((await store.cursor({ team: "NS" })).linearTeam).toBe("DEV");
    vi.clearAllMocks();
    await sync();
    expect(linear.listIssues).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ teams: ["OPS"], updatedSince: null }));
    expect(store.synced).toHaveBeenCalledExactlyOnceWith({ team: "NS", linearTeam: "OPS" });
  });
});

describe("toIssue", () => {
  const node = {
    identifier: "WT-5",
    previousIdentifiers: [],
    title: "Ship it",
    description: "The text.",
    createdAt: "2026-10-05T00:00:00.000Z",
    updatedAt: "2026-10-06T00:00:00.000Z",
    completedAt: null,
    canceledAt: null,
    trashed: null,
    team: { key: "WT" },
    state: { name: "In Progress" },
    parent: { identifier: "WT-1" },
    labels: { nodes: [{ name: "api" }, { name: "runner" }] },
    attachments: {
      nodes: [
        { url: "https://github.com/buzdyk/watchtower/pull/14", title: "WT-5: Ship it" },
        { url: "https://github.com/buzdyk/watchtower/issues/3", title: "An issue" },
        { url: "https://example.com/doc", title: "A doc" },
      ],
    },
  };

  it("keeps the GitHub PR links of the issue and no other link", () => {
    expect(toIssue(node, ["WT"])).toEqual({
      key: "WT-5",
      previousKeys: [],
      movedIn: false,
      team: "WT",
      title: "Ship it",
      status: "In Progress",
      parent: "WT-1",
      labels: ["api", "runner"],
      description: "The text.",
      prs: [{ url: "https://github.com/buzdyk/watchtower/pull/14", title: "WT-5: Ship it" }],
      closedAt: null,
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-06T00:00:00.000Z",
    });
  });

  // ADR 0033: the API ends the open watch of a previous key of another team (WT-796).
  it("gives an issue that moved in from another team each previous key, and movedIn", () => {
    const moved = toIssue({ ...node, identifier: "NS-12", team: { key: "NS" }, previousIdentifiers: ["WT-5"] }, ["NS"]);
    expect(moved).toMatchObject({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], movedIn: true });
    expect(UpsertIssue.safeParse(moved).success).toBe(true);
  });

  it("keeps a previous key and a parent of another team, also with a digit in the team key", () => {
    const moved = toIssue({ ...node, previousIdentifiers: ["WT-5", "AB2-3", "OPS-9"] }, ["WT"]);
    expect(moved.previousKeys).toEqual(["WT-5", "AB2-3", "OPS-9"]);
    expect(UpsertIssue.safeParse(moved).success).toBe(true);
    expect(toIssue({ ...node, parent: { identifier: "AB2-3" } }, ["WT"]).parent).toBe("AB2-3");
    expect(toIssue({ ...node, parent: { identifier: "OPS-9" } }, ["WT"]).parent).toBe("OPS-9");
    expect(toIssue({ ...node, parent: { identifier: "NS-1" } }, ["WT"]).parent).toBe("NS-1");
  });

  // The API rejects a chunk with a key that is not an IssueKey.
  it("drops a previous key and a parent that are not an IssueKey", () => {
    const issue = toIssue({ ...node, previousIdentifiers: ["wt-5", "WT-3"], parent: { identifier: "OPS" } }, ["WT"]);
    expect(issue).toMatchObject({ previousKeys: ["WT-3"], parent: null });
    expect(UpsertIssue.safeParse(issue).success).toBe(true);
  });

  it.each([
    [["OPS-5"], ["OPS-5"], true],
    [["NS-5"], ["NS-5"], true],
    [["AB2-3"], ["AB2-3"], true],
    [["WT-3"], ["WT-3"], false],
    [[], [], false],
  ])("gives previousIdentifiers %j the previous keys %j and movedIn %s in the sync of WT", (previousIdentifiers, previousKeys, movedIn) => {
    expect(toIssue({ ...node, identifier: "WT-9", previousIdentifiers }, ["WT"])).toMatchObject({ previousKeys, movedIn });
  });

  it.each([
    ["Done", { completedAt: "2026-10-07T00:00:00.000Z" }],
    ["Canceled", { canceledAt: "2026-10-07T00:00:00.000Z" }],
    ["Duplicate", { canceledAt: "2026-10-07T00:00:00.000Z" }],
  ])("gives a %s issue its title, description, PR links and closedAt", (status, at) => {
    const issue = toIssue({ ...node, ...at, state: { name: status }, description: null }, ["WT"]);
    expect(issue).toMatchObject({
      status,
      title: "Ship it",
      description: "",
      prs: [{ url: "https://github.com/buzdyk/watchtower/pull/14", title: "WT-5: Ship it" }],
      closedAt: "2026-10-07T00:00:00.000Z",
    });
  });
});

describe("serve", () => {
  function setup(syncMs = 0, settings = fixedSettings("WT"), team = "WT") {
    const { fake, client } = fakeClient();
    const linear = fakeLinear();
    const logs: string[] = [];
    const runner = createRunner({
      settings,
      processes: fakeProcesses(),
      team,
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () => (async function* () {})(),
      linear,
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs: 1,
      syncMs,
      log: (m) => logs.push(m),
    });
    return { fake, linear, runner, logs };
  }

  async function serveUntil(runner: ReturnType<typeof createRunner>, done: () => boolean) {
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(done()).toBe(true));
    stop.abort();
    await serving;
    await runner.stop();
  }

  // The sync reads linear_project of the settings of the team.
  it("syncs only the issues of the Linear project of the settings", async () => {
    const { fake, linear, runner } = setup(0, fixedSettings("WT", { linearProject: "5f0c1a2b3c4d" }));
    linear.resolveProject.mockResolvedValue("project-p");
    await serveUntil(runner, () => fake.issues.synced.mock.calls.length > 0);
    expect(linear.resolveProject).toHaveBeenCalledWith("WT", "5f0c1a2b3c4d");
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ teams: ["WT"], project: "project-p" }));
    expect(fake.issues.synced).toHaveBeenCalledWith({ team: "WT", project: "project-p" });
  });

  // The sync reads linear_team of the settings of the team at each sync (WT-1077).
  it("syncs the issues of the Linear team of the settings into the team of the runner", async () => {
    const { fake, linear, runner } = setup(0, fixedSettings("NS", { linearTeam: "DEV" }), "NS");
    linear.listIssues.mockResolvedValue({ issues: [linearIssue({ key: "DEV-1", team: "DEV" })], gone: [], next: null });
    await serveUntil(runner, () => fake.issues.synced.mock.calls.length > 0);
    expect(linear.readTeam).toHaveBeenCalledWith("DEV", expect.anything());
    expect(linear.readTeam).not.toHaveBeenCalledWith("NS", expect.anything());
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ teams: ["DEV"] }));
    expect(fake.issues.upsert).toHaveBeenCalledWith([linearIssue({ key: "DEV-1", team: "NS" })], { fetchStartedAt: expect.any(String) });
    expect(fake.issues.synced).toHaveBeenCalledWith({ team: "NS", linearTeam: "DEV" });
  });

  it("syncs the issues on a tick", async () => {
    const { fake, linear, runner } = setup();
    linear.listIssues.mockResolvedValue({ issues: [linearIssue()], gone: [], next: null });
    await serveUntil(runner, () => fake.issues.upsert.mock.calls.length > 0);
    expect(fake.issues.upsert).toHaveBeenCalledWith([linearIssue()], { fetchStartedAt: expect.any(String) });
  });

  it("logs a failed Linear call, tries again on the next tick and goes on with the other work", async () => {
    const { fake, linear, runner, logs } = setup();
    linear.listIssues.mockRejectedValueOnce(new Error("Linear is down"));
    const ticks = () => linear.listIssues.mock.calls.length >= 2 && fake.runs.claim.mock.calls.length >= 2;
    await serveUntil(runner, ticks);
    expect(logs).toContain("sync: Error: Linear is down");
    expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("claims runs while a Linear call hangs, and starts no second sync", async () => {
    const { fake, linear, runner } = setup();
    const hang = deferred();
    linear.listIssues.mockImplementation(async () => {
      await hang.promise;
      return { issues: [], gone: [], next: null };
    });
    fake.runs.claim.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runs.claim.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    stop.abort();
    await serving;
    await runner.stop();
  });

  it("stop does not wait for a hung Linear call", async () => {
    const { fake, linear, runner, logs } = setup();
    const hang = deferred();
    linear.listIssues.mockImplementation(async () => {
      await hang.promise;
      return { issues: [linearIssue()], gone: [], next: null };
    });
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(linear.listIssues).toHaveBeenCalledTimes(1));
    expect(linear.listIssues.mock.calls[0]![0].signal?.aborted).toBe(false);
    stop.abort();
    await serving;

    await runner.stop();
    expect(linear.listIssues.mock.calls[0]![0].signal?.aborted).toBe(true);
    hang.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.issues.upsert).not.toHaveBeenCalled();
    expect(logs.filter((m) => m.startsWith("sync:"))).toEqual([]);
  });

  it("starts no second sync before syncMs has passed", async () => {
    const { fake, linear, runner } = setup(60_000);
    await serveUntil(runner, () => fake.runs.claim.mock.calls.length >= 3);
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
  });
});

