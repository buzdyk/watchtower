import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { issues, issueSync, sightingHints, sightings } from "../src/db/schema.ts";
import { issueInput, setup } from "./helpers.ts";

// The API clock at the first sync of a test, and at the syncs after it.
const FIRST_SYNC = "2026-10-24T10:00:00.000Z";
const LATER_SYNC = "2026-10-24T11:00:00.000Z";

// An updatedAt between the first sync and the later syncs, as for an issue that Linear created
// after the first sync.
const after = (minutes = 1) => new Date(Date.parse(FIRST_SYNC) + minutes * 60_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIRST_SYNC);
});
afterEach(() => {
  vi.useRealTimers();
});

// A store after the first sync of WT, with one old issue, and after the first sync of NS. The clock then moves to the
// later syncs.
async function synced() {
  const ctx = await setup();
  await ctx.client.issues.upsert([issueInput({ key: "WT-1" })]);
  await nsSynced(ctx.db);
  vi.setSystemTime(LATER_SYNC);
  return ctx;
}

// The first sync of NS, at the first sync of WT: a first PUT of NS with no fetchStartedAt starts it at the time of the
// PUT (WT-794).
async function nsSynced(db: Awaited<ReturnType<typeof setup>>["db"]) {
  await db.insert(issueSync).values({ team: "NS", firstSyncAt: FIRST_SYNC });
}

// An open sighting with no row for its issue in the store.
async function orphan(db: Awaited<ReturnType<typeof synced>>["db"], issue: string) {
  await db
    .insert(sightings)
    .values({ id: randomUUID(), issue, team: issue.split("-")[0]!, status: "open", message: null, watchId: null, createdAt: LATER_SYNC, decidedAt: null });
}

describe("sightings", () => {
  it("opens a sighting for a new issue in Backlog, Scoping or Todo, and not in other statuses", async () => {
    const { client } = await synced();
    await client.issues.upsert([
      issueInput({ key: "WT-2", status: "Backlog", updatedAt: after() }),
      issueInput({ key: "NS-3", team: "NS", status: "Scoping", updatedAt: after() }),
      issueInput({ key: "WT-4", status: "Todo", updatedAt: after() }),
      issueInput({ key: "WT-5", status: "In Progress", updatedAt: after() }),
      issueInput({ key: "WT-6", status: "Done", closedAt: after(), updatedAt: after() }),
    ]);

    const open = await client.sightings.list({ status: "open" });
    expect(open.map((s) => s.issue).sort()).toEqual(["NS-3", "WT-2", "WT-4"]);
    expect(open[0]).toEqual({
      id: expect.any(String),
      issue: expect.any(String),
      team: expect.any(String),
      status: "open",
      message: null,
      watchId: null,
      createdAt: expect.any(String),
      decidedAt: null,
      issueTitle: "Sync the issues",
      issueDescription: "Keep a copy.",
      issueStatus: expect.any(String),
      issueBlockers: [],
      hint: null,
    });
  });

  it("sends the blockers of the issue, and they follow the relations after a sync", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Backlog", updatedAt: after() })]);
    const blocker = { key: "NS-1", status: "In Progress", closedAt: null };
    await client.issues.setBlockers([{ issue: "WT-2", blocker }], { team: "WT" });
    expect(await client.sightings.list()).toMatchObject([{ issue: "WT-2", issueBlockers: [blocker] }]);

    await client.issues.setBlockers([], { team: "WT" });
    expect(await client.sightings.list()).toMatchObject([{ issue: "WT-2", issueBlockers: [] }]);
  });

  it("sends the title, the description and the status of the issue, and they follow the issue after a sync", async () => {
    const { client } = await synced();
    await client.issues.upsert([
      issueInput({ key: "WT-2", title: "Add sightings", description: "Show them.", status: "Backlog", updatedAt: after(1) }),
    ]);
    expect(await client.sightings.list()).toMatchObject([
      { issue: "WT-2", issueTitle: "Add sightings", issueDescription: "Show them.", issueStatus: "Backlog" },
    ]);

    await client.issues.upsert([
      issueInput({ key: "WT-2", title: "Add the inbox", description: "List them.", status: "Todo", updatedAt: after(2) }),
    ]);
    const [sighting] = await client.sightings.list();
    expect(sighting).toMatchObject({ issueTitle: "Add the inbox", issueDescription: "List them.", issueStatus: "Todo" });

    const decided = await client.sightings.decide(sighting!.id, { action: "dismiss", message: null });
    expect(decided).toMatchObject({ status: "dismissed", issueTitle: "Add the inbox", issueStatus: "Todo" });
    const watched = await client.issues.upsert([issueInput({ key: "WT-3", title: "Start a watch", updatedAt: after(3) })]);
    const open = (await client.sightings.list({ status: "open" })).find((s) => s.issue === watched[0]!.key);
    expect(await client.sightings.decide(open!.id, { action: "scope", message: "Go." })).toMatchObject({
      status: "watched",
      issueTitle: "Start a watch",
      issueStatus: "Todo",
    });
  });

  it("sends a null title, description and status when the store has no row for the issue", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", updatedAt: after(1) })]);
    await orphan(db, "WT-2");

    const byIssue = new Map((await client.sightings.list()).map((s) => [s.issue, s]));
    expect(byIssue.get("WT-2")).toMatchObject({ issueTitle: null, issueDescription: null, issueStatus: null });
    expect(byIssue.get("NS-9")).toMatchObject({ issueTitle: "Sync the issues", issueStatus: "Todo" });
  });

  it("opens a sighting when a new issue moves to Todo later, and only one", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "In Progress", updatedAt: after(1) })]);
    expect(await client.sightings.list()).toEqual([]);

    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after(2) })]);
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Backlog", updatedAt: after(3) })]);
    expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-2"]);
  });

  it("opens no sighting for the issues of the first sync, in all its chunks", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: "2026-10-02T00:00:00.000Z" })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("opens one sighting when an issue of the first sync moves to Todo after the first sync", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Backlog", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Todo", updatedAt: after() })]);

    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-1"]);
  });

  it("opens one sighting when an issue of the first sync moves to another team and to Todo after the first sync", async () => {
    const { client, db } = await setup();
    await nsSynced(db);
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([
      issueInput({ key: "NS-9", team: "NS", status: "Todo", previousKeys: ["WT-1"], updatedAt: after() }),
    ]);

    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["NS-9"]);
  });

  it("opens no sighting when a chunk of the first sync moves a stored issue to another team and another status", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    // A later chunk of the first sync sends the issue with its new key and a status that Linear set before the first sync.
    await client.issues.upsert([
      issueInput({ key: "NS-9", team: "NS", status: "Todo", previousKeys: ["WT-1"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("opens no sighting when an issue of the first sync changes after it and keeps its status", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Sync the issues again", updatedAt: after() })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("opens no sighting when a chunk of the first sync gives a stored issue another status", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    // A later chunk of the first sync sends a newer row that Linear changed before the first sync.
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Todo", updatedAt: "2026-10-02T00:00:00.000Z" })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("keeps an issue of the first sync not sightable when a row comes again with an updatedAt that is not newer", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Todo", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    vi.setSystemTime(LATER_SYNC);
    // The row is not newer, so the API does not write it.
    await client.issues.upsert([issueInput({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-01T00:00:00.000Z" })]);
    // A newer row with the stored status does not set the flag, so the issue in Todo opens no sighting.
    await client.issues.upsert([issueInput({ key: "WT-1", status: "Todo", updatedAt: after() })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("keeps a sightable issue sightable when a change keeps its status", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "In Progress", updatedAt: after(1) })]);
    await client.issues.upsert([issueInput({ key: "WT-2", status: "In Progress", title: "Edit", updatedAt: after(2) })]);

    expect(await db.select({ sightable: issues.sightable }).from(issues).where(eq(issues.key, "WT-2"))).toEqual([{ sightable: true }]);
  });

  it("opens a sighting for a new child issue, as for every new issue", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", parent: "WT-1", status: "Scoping", updatedAt: after() })]);

    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-2"]);
  });

  it("takes an open sighting out of the inbox when its issue goes to Done", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after(1) })]);
    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-2"]);

    await client.issues.upsert([issueInput({ key: "WT-2", status: "Done", closedAt: after(2), updatedAt: after(2) })]);
    expect(await client.sightings.list()).toEqual([]);

    // The issue waits for work again, so it is a sighting again.
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after(3) })]);
    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-2"]);
  });

  it("keeps a decided sighting when its issue goes to Done", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) }), issueInput({ key: "WT-3", updatedAt: after(1) })]);
    const byIssue = new Map((await client.sightings.list()).map((s) => [s.issue, s.id]));
    await client.sightings.decide(byIssue.get("WT-2")!, { action: "dismiss", message: null });
    await client.sightings.decide(byIssue.get("WT-3")!, { action: "scope", message: "Go." });

    await client.issues.upsert([
      issueInput({ key: "WT-2", status: "Done", closedAt: after(2), updatedAt: after(2) }),
      issueInput({ key: "WT-3", status: "Canceled", closedAt: after(2), updatedAt: after(2) }),
    ]);
    expect((await client.sightings.list()).map((s) => [s.issue, s.status]).sort()).toEqual([
      ["WT-2", "dismissed"],
      ["WT-3", "watched"],
    ]);
  });

  it("returns 404 on a decision for a sighting that left the inbox", async () => {
    const { client, call } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
    const [sighting] = await client.sightings.list();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Canceled", updatedAt: after(2) })]);

    const late = await call("POST", `/sightings/${sighting!.id}/decision`, { action: "scope", message: "Go." });
    expect(late.status).toBe(404);
    expect(await client.watches.list()).toEqual([]);
  });

  it("opens no sighting for an issue with a watch", async () => {
    const { client } = await synced();
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  it("starts a watch with a scoping run and the message as its first user message on scope", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after() })]);
    const [sighting] = await client.sightings.list();

    const decided = await client.sightings.decide(sighting!.id, { action: "scope", message: "Look at the API first." });
    expect(decided).toMatchObject({ status: "watched", message: "Look at the API first.", decidedAt: expect.any(String) });
    const watch = await client.watches.get(decided.watchId!);
    expect(watch.issue).toBe("WT-2");
    expect(watch.runs).toMatchObject([{ kind: "scoping", prompt: "Look at the API first.", status: "queued", fromSighting: false }]);
    expect(await client.sightings.list({ status: "open" })).toEqual([]);
  });

  it("starts a watch with no message on scope and on dev", async () => {
    const { client } = await synced();
    await client.issues.upsert([
      issueInput({ key: "WT-2", status: "Scoping", updatedAt: after() }),
      issueInput({ key: "WT-3", status: "Todo", updatedAt: after() }),
    ]);
    const byIssue = new Map((await client.sightings.list()).map((s) => [s.issue, s.id]));

    for (const [issue, action, kind] of [
      ["WT-2", "scope", "scoping"],
      ["WT-3", "dev", "dev"],
    ] as const) {
      const decided = await client.sightings.decide(byIssue.get(issue)!, { action, message: "  " });
      expect(decided).toMatchObject({ status: "watched", message: null });
      expect((await client.watches.get(decided.watchId!)).runs).toMatchObject([{ kind, prompt: "", status: "queued" }]);
    }
  });

  it("starts a watch with a dev run and the message as its prompt on dev, for an issue in Todo", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after() })]);
    const [sighting] = await client.sightings.list();

    const decided = await client.sightings.decide(sighting!.id, { action: "dev", message: "Keep it small." });
    expect(decided).toMatchObject({ status: "watched", message: "Keep it small." });
    const watch = await client.watches.get(decided.watchId!);
    expect(watch.runs).toMatchObject([{ kind: "dev", prompt: "Keep it small.", status: "queued", fromSighting: true }]);
  });

  it.each(["Backlog", "Scoping"])("starts a watch with a dev run on dev, for an issue in %s", async (status) => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status, updatedAt: after() })]);
    const [sighting] = await client.sightings.list();

    const decided = await client.sightings.decide(sighting!.id, { action: "dev" });
    expect(decided).toMatchObject({ status: "watched" });
    const watch = await client.watches.get(decided.watchId!);
    expect(watch.runs).toMatchObject([{ kind: "dev", status: "queued", fromSighting: true }]);
  });

  // The sync deletes an open sighting whose issue leaves the waiting statuses, so the test writes the store directly.
  it.each([
    [
      "an issue in In Progress",
      async ({ client, db }: Awaited<ReturnType<typeof synced>>) => {
        await client.issues.upsert([issueInput({ key: "WT-2", status: "Scoping", updatedAt: after() })]);
        await db.update(issues).set({ status: "In Progress" }).where(eq(issues.key, "WT-2"));
      },
      "issue WT-2 is In Progress: a dev run needs Backlog or Scoping or Todo",
    ],
    [
      "an issue that is not synced",
      async ({ db }: Awaited<ReturnType<typeof synced>>) => orphan(db, "WT-2"),
      "issue WT-2 is not synced: a dev run needs Backlog or Scoping or Todo",
    ],
  ])("returns 409 on dev for %s, starts no watch and keeps the sighting open", async (_name, setup, error) => {
    const stack = await synced();
    const { client, call } = stack;
    await setup(stack);
    const [sighting] = await client.sightings.list();

    const res = await call("POST", `/sightings/${sighting!.id}/decision`, { action: "dev" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error });
    expect(await client.watches.list()).toEqual([]);
    expect((await client.sightings.list()).map((s) => s.status)).toEqual(["open"]);
  });

  // A sync of a closed status deletes the open sighting, so the test writes the store directly. A sync of a
  // waiting status with a close time keeps the sighting open.
  for (const [name, closing] of [
    ["Canceled", { status: "Canceled", closedAt: null }],
    ["a close time", { status: "Scoping", closedAt: LATER_SYNC }],
  ] as const) {
    it(`returns 409 on scope for an issue that is closed by ${name} in the store, and keeps the sighting open`, async () => {
      const { client, call, db } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", status: "Scoping", updatedAt: after() })]);
      const [sighting] = await client.sightings.list();
      await db.update(issues).set(closing).where(eq(issues.key, "WT-2"));

      const res = await call("POST", `/sightings/${sighting!.id}/decision`, { action: "scope" });
      expect(res).toEqual({ status: 409, body: { error: "issue WT-2 is closed" } });
      expect(await client.watches.list()).toEqual([]);
      expect((await client.sightings.list()).map((s) => s.status)).toEqual(["open"]);
    });
  }

  it("starts a watch with a scoping run on scope for an open sighting with no issue in the store", async () => {
    const { client, db } = await synced();
    await orphan(db, "WT-9");
    const [sighting] = await client.sightings.list({ status: "open" });
    const decided = await client.sightings.decide(sighting!.id, { action: "scope" });
    expect(decided).toMatchObject({ status: "watched" });
    expect((await client.watches.get(decided.watchId!)).runs).toMatchObject([{ kind: "scoping", status: "queued" }]);
  });

  it("returns 400 on the old actions reply, scoping and implementation", async () => {
    const { client, call } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })]);
    const [sighting] = await client.sightings.list();

    for (const action of ["reply", "scoping", "implementation"]) {
      expect((await call("POST", `/sightings/${sighting!.id}/decision`, { action, message: "Go." })).status).toBe(400);
    }
    expect(await client.watches.list()).toEqual([]);
  });

  it("dismisses the sighting with the message as the reason, and starts no watch", async () => {
    const { client } = await synced();
    const [issue] = await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })]);
    const [sighting] = await client.sightings.list();

    const decided = await client.sightings.decide(sighting!.id, { action: "dismiss", message: "Not now." });
    expect(decided).toMatchObject({ status: "dismissed", message: "Not now.", watchId: null, decidedAt: expect.any(String) });
    expect(await client.watches.list()).toEqual([]);
    expect(await client.runs.list()).toEqual([]);
    expect((await client.issues.list()).find((i) => i.key === "WT-2")).toEqual(issue);
  });

  it("does not list a dismissed or a watched sighting as open", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([
      issueInput({ key: "WT-2", updatedAt: after() }),
      issueInput({ key: "WT-3", updatedAt: after() }),
      issueInput({ key: "WT-4", updatedAt: after() }),
    ]);
    const byIssue = new Map((await client.sightings.list()).map((s) => [s.issue, s.id]));
    await client.sightings.decide(byIssue.get("WT-2")!, { action: "dismiss", message: null });
    await client.sightings.decide(byIssue.get("WT-3")!, { action: "scope", message: "Go." });
    // A watched sighting whose watch moved to chats has no watch (ADR 0037, ADR 0038).
    await db
      .insert(sightings)
      .values({ id: randomUUID(), issue: "WT-5", team: "WT", status: "watched", message: "Go.", watchId: null, createdAt: LATER_SYNC, decidedAt: LATER_SYNC });

    expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-4"]);
    expect((await client.sightings.list({ status: "dismissed" })).map((s) => s.issue)).toEqual(["WT-2"]);
    expect((await client.sightings.list({ status: "watched" })).map((s) => s.issue).sort()).toEqual(["WT-3", "WT-5"]);
  });

  it("does not open a dismissed issue again when it changes in Linear, and a watch can still start", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
    const [sighting] = await client.sightings.list();
    await client.sightings.decide(sighting!.id, { action: "dismiss", message: null });

    await client.issues.upsert([issueInput({ key: "WT-2", status: "Scoping", title: "New title", updatedAt: after(2) })]);
    expect(await client.sightings.list({ status: "open" })).toEqual([]);

    const started = await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    expect(started.run.issue).toBe("WT-2");
    expect((await client.sightings.list())[0]).toMatchObject({ status: "dismissed", watchId: null });
  });

  it("marks an open sighting watched when a watch on its issue starts from the issue page", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })]);

    const { watch } = await client.watches.create({ issue: "WT-2", kind: "dev", prompt: "Go." }, { team: "WT" });
    expect(await client.sightings.list()).toMatchObject([{ status: "watched", watchId: watch.id, message: "Go." }]);
  });

  it("keeps the decision of an issue that moved to another team", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
    const [sighting] = await client.sightings.list();
    await client.sightings.decide(sighting!.id, { action: "dismiss", message: null });

    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], updatedAt: after(2) })]);
    expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "dismissed" }]);
  });

  // The watch ends when its issue leaves its team (ADR 0033): the new team sees the issue as a new issue. Here the
  // issue has a watch and no sighting.
  it("opens a sighting for an issue with a watch that moved to another team: its watch ended", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", status: "In Progress", updatedAt: after(1) })]);
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });

    await client.issues.upsert([
      issueInput({ key: "NS-9", team: "NS", status: "Todo", previousKeys: ["WT-2"], updatedAt: after(2) }),
    ]);
    expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "open", watchId: null }]);
  });

  // The watched sighting of the ended watch goes. It does not move to the new key.
  it("opens a sighting for the new key of a watched issue whose watch ended in the move", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
    const [sighting] = await client.sightings.list();
    await client.sightings.decide(sighting!.id, { action: "scope", message: "Go." });
    expect(await client.sightings.list()).toMatchObject([{ issue: "WT-2", status: "watched", watchId: expect.any(String) }]);

    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], updatedAt: after(2) })]);
    expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "open", watchId: null }]);
  });

  // Per-team sync (ADR 0033): the runner of the old team sends POST /issues/remove of the old key, and the runner of the
  // new team sends the PUT of the new key, in either order. The two orders give the same rows.
  describe.each(["remove first", "upsert first"])("a watched issue with a child that moves to another team, %s", (order) => {
    it("gives the new key an open sighting with no watch, and the child the new key as its parent", async () => {
      const { client } = await synced();
      await client.issues.upsert([
        issueInput({ key: "WT-2", updatedAt: after(1) }),
        issueInput({ key: "WT-6", status: "In Progress", parent: "WT-2", updatedAt: after(1) }),
      ]);
      const [sighting] = await client.sightings.list({ status: "open" });
      await client.sightings.decide(sighting!.id, { action: "scope", message: "Go." });
      expect(await client.sightings.list()).toMatchObject([{ issue: "WT-2", status: "watched", watchId: expect.any(String) }]);

      const remove = () => client.issues.remove(["WT-2"], { team: "WT" });
      const upsert = () =>
        client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], movedIn: true, updatedAt: after(2) })]);
      if (order === "remove first") {
        await remove();
        await upsert();
      } else {
        await upsert();
        await remove();
      }
      expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "open", watchId: null }]);
      expect((await client.issues.list()).map((i) => [i.key, i.parent]).sort()).toEqual([
        ["NS-9", null],
        ["WT-1", null],
        ["WT-6", "NS-9"],
      ]);
    });
  });

  // An issue of the first sync, with no sighting, that moves to another team after the first sync and keeps its
  // status. The runner of the new team sends movedIn: the old team is outside its sync. The flag of the new key does
  // not depend on the order of the PUT and of POST /issues/remove.
  describe.each(["remove first", "upsert first"])("an issue of the first sync that moves to another team and keeps its status, %s", (order) => {
    it("gives the new key one open sighting with no watch", async () => {
      const { client, db } = await setup();
      await nsSynced(db);
      await client.issues.upsert([issueInput({ key: "WT-1", status: "Backlog", updatedAt: "2026-10-01T00:00:00.000Z" })]);
      vi.setSystemTime(LATER_SYNC);
      expect(await client.sightings.list()).toEqual([]);

      const remove = () => client.issues.remove(["WT-1"], { team: "WT" });
      const upsert = () =>
        client.issues.upsert([
          issueInput({ key: "NS-9", team: "NS", status: "Backlog", previousKeys: ["WT-1"], movedIn: true, updatedAt: after() }),
        ]);
      if (order === "remove first") {
        await remove();
        await upsert();
      } else {
        await upsert();
        await remove();
      }
      expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "open", watchId: null }]);
    });
  });

  // A change of linear_team (WT-1077): Linear moved the issue to the new Linear team of the same team. The runner keeps
  // the old key out of its remove and sends movedIn false, as the previous key is of the old Linear team of the team.
  it("gives no sighting to an issue of the first sync that moves to the new Linear team of its team and keeps its status", async () => {
    const { client } = await synced();
    expect(await client.sightings.list()).toEqual([]);

    await client.issues.upsert([issueInput({ key: "OPS-1", previousKeys: ["WT-1"], movedIn: false, updatedAt: after() })]);
    expect(await client.sightings.list()).toEqual([]);
    expect((await client.issues.list()).map((i) => [i.key, i.team])).toEqual([["OPS-1", "WT"]]);
  });

  // A rescope (WT-1079): the sync reads all the issues of a new scope of the team, a change of linear_project or of
  // linear_team, and sends rescope=true. The issues that exist when the team starts to see them are not sightings.
  describe("a rescope", () => {
    it("opens no sighting for a new issue that Linear created after the first sync, and one without the flag", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })], { rescope: true });
      expect(await client.sightings.list()).toEqual([]);

      await client.issues.upsert([issueInput({ key: "WT-3", updatedAt: after(2) })], { rescope: false });
      expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-3"]);
    });

    it("opens no sighting for a move in with no stored row of a previous key", async () => {
      const { client } = await synced();
      await client.issues.upsert(
        [issueInput({ key: "WT-2", previousKeys: ["OPS-2"], movedIn: true, updatedAt: after(1) })],
        { rescope: true },
      );
      expect(await client.sightings.list()).toEqual([]);

      await client.issues.upsert([issueInput({ key: "WT-3", previousKeys: ["OPS-3"], movedIn: true, updatedAt: after(2) })]);
      expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-3"]);
    });

    it("keeps the flag of the stored row of a previous key, and its sighting moves", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
      expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-2"]);

      await client.issues.upsert([issueInput({ key: "OPS-2", previousKeys: ["WT-2"], updatedAt: after(2) })], { rescope: true });
      expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["OPS-2"]);
    });

    it("gives a stored row a sighting when the rescope gives it another status after the first sync", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-1", status: "Backlog", updatedAt: after(1) })], { rescope: true });

      expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-1"]);
    });

    it("opens a sighting for the row when a later change gives it another status", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", status: "In Progress", updatedAt: after(1) })], { rescope: true });
      expect(await client.sightings.list()).toEqual([]);

      await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", updatedAt: after(2) })]);
      expect((await client.sightings.list({ status: "open" })).map((s) => s.issue)).toEqual(["WT-2"]);
    });

    it("returns 400 on a rescope that is not true or false", async () => {
      const { call } = await synced();
      const res = await call("PUT", "/issues?rescope=yes", [issueInput({ key: "WT-2", updatedAt: after(1) })]);
      expect(res.status).toBe(400);
    });
  });

  it("opens a sighting for the new key when the move ends a later watch and the sighting points to an earlier done watch", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
    const [sighting] = await client.sightings.list();
    await client.sightings.decide(sighting!.id, { action: "scope", message: "Go." });
    const first = (await client.sightings.list())[0]!.watchId!;
    await client.runs.update((await client.runs.list({ issue: "WT-2" }))[0]!.id, { status: "done" });
    await client.watches.done(first);
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    expect(await client.sightings.list()).toMatchObject([{ issue: "WT-2", status: "watched", watchId: first }]);

    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], updatedAt: after(2) })]);
    expect(await client.sightings.list()).toMatchObject([{ issue: "NS-9", status: "open", watchId: null }]);
  });

  it("opens no sighting for an old issue that moved to another team and kept its status", async () => {
    const { client } = await synced();
    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-1"], updatedAt: after() })]);

    expect(await client.sightings.list()).toEqual([]);
  });

  describe("an issue that moves to a key with a sighting", () => {
    // Issues WT-2 and NS-9, each with an open sighting. A dismiss decides the sighting of a key.
    async function both(decided: { "WT-2"?: boolean; "NS-9"?: boolean } = {}) {
      const ctx = await synced();
      await ctx.client.issues.upsert([
        issueInput({ key: "WT-2", updatedAt: after(1) }),
        issueInput({ key: "NS-9", team: "NS", updatedAt: after(1) }),
      ]);
      const byIssue = new Map((await ctx.client.sightings.list()).map((s) => [s.issue, s]));
      for (const key of ["WT-2", "NS-9"] as const) {
        if (decided[key]) await ctx.client.sightings.decide(byIssue.get(key)!.id, { action: "dismiss", message: key });
      }
      return { ...ctx, wt2: byIssue.get("WT-2")!, ns9: byIssue.get("NS-9")! };
    }
    const move = (client: Awaited<ReturnType<typeof synced>>["client"]) =>
      client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], updatedAt: after(2) })]);

    it("changes no sighting when the previous key has no sighting", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", updatedAt: after(1) })]);
      const before = await client.sightings.list();

      await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-1"], updatedAt: after(2) })]);
      expect(await client.sightings.list()).toEqual(before);
    });

    it("moves the sighting of the previous key when the new key has no sighting", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
      const [sighting] = await client.sightings.list();

      await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2"], updatedAt: after(2) })]);
      expect(await client.sightings.list()).toMatchObject([{ id: sighting!.id, issue: "NS-9", status: "open" }]);
    });

    it("deletes the open sighting of the previous key, with its hints, when the new key has an open sighting", async () => {
      const { client, db, wt2, ns9 } = await both();
      await client.sightings.addHint(wt2.id, { forUpdatedAt: after(1), model: "jev-latest@1.14.0", pDev: 0.3 });

      await move(client);
      expect(await client.sightings.list()).toMatchObject([{ id: ns9.id, issue: "NS-9", status: "open" }]);
      expect(await db.select().from(sightingHints)).toEqual([]);
    });

    it("deletes the open sighting of the previous key when the new key has a decided sighting", async () => {
      const { client, ns9 } = await both({ "NS-9": true });

      await move(client);
      expect(await client.sightings.list()).toMatchObject([{ id: ns9.id, issue: "NS-9", status: "dismissed", message: "NS-9" }]);
      expect(await client.sightings.list({ status: "open" })).toEqual([]);
    });

    it("keeps the decided sighting of the previous key and deletes the open sighting of the new key, with its hints", async () => {
      const { client, db, wt2, ns9 } = await both({ "WT-2": true });
      await client.sightings.addHint(ns9.id, { forUpdatedAt: after(1), model: "jev-latest@1.14.0", pDev: 0.3 });

      await move(client);
      expect(await client.sightings.list()).toMatchObject([{ id: wt2.id, issue: "NS-9", status: "dismissed", message: "WT-2" }]);
      expect(await db.select().from(sightingHints)).toEqual([]);
    });

    it("keeps both sightings when both keys have a decided sighting", async () => {
      const { client, wt2, ns9 } = await both({ "WT-2": true, "NS-9": true });

      await move(client);
      const byId = new Map((await client.sightings.list()).map((s) => [s.id, s]));
      expect(byId.get(wt2.id)).toMatchObject({ issue: "WT-2", status: "dismissed" });
      expect(byId.get(ns9.id)).toMatchObject({ issue: "NS-9", status: "dismissed" });
    });

    it("moves the decided sighting of the previous key when the new key has no sighting", async () => {
      const { client } = await synced();
      await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) })]);
      const [sighting] = await client.sightings.list();
      await client.sightings.decide(sighting!.id, { action: "dismiss", message: "WT-2" });

      await move(client);
      expect(await client.sightings.list()).toMatchObject([{ id: sighting!.id, issue: "NS-9", status: "dismissed", message: "WT-2" }]);
    });

    // Issues WT-2 and WT-3, each with an open sighting. NS-9 has no sighting before the move.
    async function twoPrevious() {
      const ctx = await synced();
      await ctx.client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after(1) }), issueInput({ key: "WT-3", updatedAt: after(1) })]);
      const byIssue = new Map((await ctx.client.sightings.list()).map((s) => [s.issue, s]));
      return { ...ctx, wt2: byIssue.get("WT-2")!, wt3: byIssue.get("WT-3")! };
    }
    const moveFromTwo = (client: Awaited<ReturnType<typeof synced>>["client"]) =>
      client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-2", "WT-3"], updatedAt: after(2) })]);

    it("keeps the decided sighting of two previous keys and deletes the open one, with its hints", async () => {
      const { client, db, wt2, wt3 } = await twoPrevious();
      await client.sightings.addHint(wt2.id, { forUpdatedAt: after(1), model: "jev-latest@1.14.0", pDev: 0.3 });
      await client.sightings.decide(wt3.id, { action: "dismiss", message: "WT-3" });

      await moveFromTwo(client);
      expect(await client.sightings.list()).toMatchObject([{ id: wt3.id, issue: "NS-9", status: "dismissed", message: "WT-3" }]);
      expect(await db.select().from(sightingHints)).toEqual([]);
    });

    it("moves the latest decided sighting when two previous keys have decided sightings", async () => {
      const { client, wt2, wt3 } = await twoPrevious();
      await client.sightings.decide(wt3.id, { action: "dismiss", message: "WT-3" });
      vi.setSystemTime(new Date(Date.parse(LATER_SYNC) + 60_000));
      await client.sightings.decide(wt2.id, { action: "dismiss", message: "WT-2" });

      await moveFromTwo(client);
      const byId = new Map((await client.sightings.list()).map((s) => [s.id, s]));
      expect(byId.get(wt2.id)).toMatchObject({ issue: "NS-9", status: "dismissed", message: "WT-2" });
      expect(byId.get(wt3.id)).toMatchObject({ issue: "WT-3", status: "dismissed" });
    });

    it("keeps one open sighting when two previous keys have open sightings", async () => {
      const { client, wt2, wt3 } = await twoPrevious();

      await moveFromTwo(client);
      const moved = await client.sightings.list();
      expect(moved).toMatchObject([{ issue: "NS-9", status: "open" }]);
      expect([wt2.id, wt3.id]).toContain(moved[0]!.id);
    });
  });

  it("returns 409 on a decided sighting and 404 on an unknown one", async () => {
    const { client, call } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })]);
    const [sighting] = await client.sightings.list();
    await client.sightings.decide(sighting!.id, { action: "dismiss", message: null });

    const again = await call("POST", `/sightings/${sighting!.id}/decision`, { action: "scope", message: "Go." });
    expect(again.status).toBe(409);
    expect(await client.watches.list()).toEqual([]);
    const missing = await call("POST", "/sightings/nope/decision", { action: "dismiss" });
    expect(missing.status).toBe(404);
    const invalid = await call("POST", `/sightings/${sighting!.id}/decision`, { action: "later" });
    expect(invalid.status).toBe(400);
  });
});

describe("the first sync", () => {
  // A time before the first sync, as for a sync that started to get the Linear pages before its first PUT.
  const before = (minutes = 1) => new Date(Date.parse(FIRST_SYNC) - minutes * 60_000).toISOString();

  // The first sync of the team.
  const firstSyncAt = async (db: Awaited<ReturnType<typeof setup>>["db"], team = "WT") =>
    (await db.select({ at: issueSync.firstSyncAt }).from(issueSync).where(eq(issueSync.team, team))).map((r) =>
      new Date(r.at).toISOString(),
    );

  it("starts at fetchStartedAt when the first PUT sends it and it is earlier than the clock", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })], { fetchStartedAt: before(5) });

    expect(await firstSyncAt(db)).toEqual([before(5)]);
  });

  it("starts at the clock when fetchStartedAt is later than the clock", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })], { fetchStartedAt: after(5) });

    expect(await firstSyncAt(db)).toEqual([FIRST_SYNC]);
  });

  it("starts at the clock when the first PUT sends no fetchStartedAt", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);

    expect(await firstSyncAt(db)).toEqual([FIRST_SYNC]);
  });

  it("does not change when a later PUT sends fetchStartedAt", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: after() })], { fetchStartedAt: before(5) });

    expect(await firstSyncAt(db)).toEqual([FIRST_SYNC]);
  });

  it("returns 400 on a fetchStartedAt that is not a time", async () => {
    const { call, db } = await setup();
    const res = await call("PUT", "/issues?fetchStartedAt=yesterday", [issueInput({ key: "WT-1" })]);

    expect(res.status).toBe(400);
    expect(await firstSyncAt(db)).toEqual([]);
  });

  it("opens a sighting for an issue that Linear created during the fetch of the first sync and that a later sync stores", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })], { fetchStartedAt: before(5) });
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", createdAt: before(3), updatedAt: before(2) })]);

    expect(await client.sightings.list({ status: "open" })).toMatchObject([{ issue: "WT-2", status: "open" }]);
  });

  it("opens no sighting for an issue that Linear created before the first sync and changed after it, stored after a first chunk", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "WT-2", status: "Todo", createdAt: before(60), updatedAt: after() })]);

    expect(await client.sightings.list()).toEqual([]);
    expect(await db.select({ sightable: issues.sightable }).from(issues).where(eq(issues.key, "WT-2"))).toEqual([{ sightable: false }]);
  });

  it("opens a sighting for an issue that moved in from a team that is not stored and that Linear changed after the first sync", async () => {
    const { client, db } = await synced();
    // Linear keeps the old createdAt of the issue after the move.
    await client.issues.upsert([issueInput({ key: "WT-9", status: "Todo", createdAt: before(60), updatedAt: after(), movedIn: true })]);

    expect(await client.sightings.list({ status: "open" })).toMatchObject([{ issue: "WT-9", status: "open" }]);
    expect(await db.select({ sightable: issues.sightable }).from(issues).where(eq(issues.key, "WT-9"))).toEqual([{ sightable: true }]);
  });

  it("opens no sighting for an issue that moved in from a team that is not stored and that Linear did not change after the first sync", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([issueInput({ key: "WT-9", status: "Todo", createdAt: before(60), updatedAt: before(1), movedIn: true })]);

    expect(await client.sightings.list()).toEqual([]);
    expect(await db.select({ sightable: issues.sightable }).from(issues).where(eq(issues.key, "WT-9"))).toEqual([{ sightable: false }]);
  });

  it("starts at a fetchStartedAt without milliseconds that is earlier than the clock in the same second", async () => {
    vi.setSystemTime("2026-10-24T10:00:00.500Z");
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })], { fetchStartedAt: "2026-10-24T10:00:00Z" });

    expect(await firstSyncAt(db)).toEqual(["2026-10-24T10:00:00.000Z"]);
  });

  it("makes no issue sightable whose createdAt without milliseconds equals a fetchStartedAt without milliseconds", async () => {
    const { client, db } = await setup();
    const start = before(5).replace(".000Z", "Z");
    expect(start).not.toBe(before(5));
    const later = new Date(Date.parse(start) + 1).toISOString();
    await client.issues.upsert(
      [
        issueInput({ key: "WT-1", status: "Todo", createdAt: start, updatedAt: after() }),
        issueInput({ key: "WT-2", status: "Todo", createdAt: later, updatedAt: after() }),
      ],
      { fetchStartedAt: start },
    );

    const rows = await db.select({ key: issues.key, sightable: issues.sightable }).from(issues).orderBy(issues.key);
    expect(rows).toEqual([
      { key: "WT-1", sightable: false },
      { key: "WT-2", sightable: true },
    ]);
    expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-2"]);
  });

  it("makes a new issue sightable only when its createdAt is after the first sync", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([
      issueInput({ key: "WT-2", status: "In Progress", createdAt: after(), updatedAt: after() }),
      issueInput({ key: "WT-3", status: "In Progress", createdAt: FIRST_SYNC, updatedAt: after() }),
    ]);

    const rows = await db.select({ key: issues.key, sightable: issues.sightable }).from(issues).orderBy(issues.key);
    expect(rows).toEqual([
      { key: "WT-1", sightable: false },
      { key: "WT-2", sightable: true },
      { key: "WT-3", sightable: false },
    ]);
  });

  it("does not read the createdAt of a stored issue or of a moved issue", async () => {
    const { client, db } = await synced();
    // The store has the old issue. The second PUT gives it a new key. It keeps its status, so it does not become sightable.
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Edit", createdAt: after(), updatedAt: after(1) })]);
    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", previousKeys: ["WT-1"], createdAt: after(), updatedAt: after(2) })]);

    expect(await db.select({ key: issues.key, sightable: issues.sightable }).from(issues)).toEqual([{ key: "NS-9", sightable: false }]);
    expect(await client.sightings.list()).toEqual([]);
  });

  it("sets the first sync of the team of the issues only, with fetchStartedAt", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "NS-1", team: "NS" })], { fetchStartedAt: after(1) });

    expect(await firstSyncAt(db)).toEqual([FIRST_SYNC]);
    expect(await firstSyncAt(db, "NS")).toEqual([after(1)]);
  });

  it("sets the first sync of each team of one PUT", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "NS-1", team: "NS" })], { fetchStartedAt: before(5) });

    expect(await firstSyncAt(db)).toEqual([before(5)]);
    expect(await firstSyncAt(db, "NS")).toEqual([before(5)]);
  });

  it("reads the first sync of the team of the issue", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    vi.setSystemTime(LATER_SYNC);
    // The first sync of NS starts at LATER_SYNC, the fetchStartedAt of its first PUT. Both new issues were created
    // between the two first syncs.
    await client.issues.upsert(
      [
        issueInput({ key: "NS-1", team: "NS", status: "Todo", createdAt: after(), updatedAt: after() }),
        issueInput({ key: "WT-2", status: "Todo", createdAt: after(), updatedAt: after() }),
      ],
      { fetchStartedAt: LATER_SYNC },
    );

    const rows = await db.select({ key: issues.key, sightable: issues.sightable }).from(issues).orderBy(issues.key);
    expect(rows).toEqual([
      { key: "NS-1", sightable: false },
      { key: "WT-1", sightable: false },
      { key: "WT-2", sightable: true },
    ]);
    expect((await client.sightings.list()).map((s) => s.issue)).toEqual(["WT-2"]);
  });

  // No first sync of another team stands in for the first sync of a new team.
  it("starts the first sync of a new team at the time of the PUT when the PUT has no fetchStartedAt", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })], { fetchStartedAt: FIRST_SYNC });
    vi.setSystemTime(LATER_SYNC);
    await client.issues.upsert([issueInput({ key: "NS-1", team: "NS", status: "Todo", createdAt: after(), updatedAt: after() })]);

    expect(await firstSyncAt(db, "NS")).toEqual([LATER_SYNC]);
    const rows = await db.select({ key: issues.key, sightable: issues.sightable }).from(issues).orderBy(issues.key);
    expect(rows).toEqual([
      { key: "NS-1", sightable: false },
      { key: "WT-1", sightable: false },
    ]);
    expect(await client.sightings.list()).toEqual([]);
  });
});

describe("sighting hints", () => {
  const MODEL = "jev-latest@1.14.0";

  // A store with one open sighting, on WT-2.
  async function sighted() {
    const ctx = await synced();
    await ctx.client.issues.upsert([issueInput({ key: "WT-2", title: "Add hints", description: "Ask Jev.", updatedAt: after(1) })]);
    const [sighting] = await ctx.client.sightings.list();
    return { ...ctx, sighting: sighting! };
  }

  it("lists an open sighting with no hint as pending, with the title, the description and the updatedAt", async () => {
    const { client, sighting } = await sighted();
    expect(await client.sightings.pendingHints()).toEqual([
      { sightingId: sighting.id, issue: "WT-2", title: "Add hints", description: "Ask Jev.", updatedAt: after(1) },
    ]);
  });

  it("stores the hint and sends it on the sighting, and the sighting is not pending anymore", async () => {
    const { client, sighting } = await sighted();
    const hint = await client.sightings.addHint(sighting.id, { forUpdatedAt: after(1), model: MODEL, pDev: 0.94 });

    expect(hint).toEqual({ sightingId: sighting.id, forUpdatedAt: after(1), model: MODEL, pDev: 0.94, answer: "dev", createdAt: LATER_SYNC });
    expect((await client.sightings.list())[0]?.hint).toEqual(hint);
    expect(await client.sightings.pendingHints()).toEqual([]);
  });

  it("takes a forUpdatedAt with no milliseconds as the same time as the updatedAt of the issue", async () => {
    const { client, sighting } = await sighted();
    const noMs = after(1).replace(".000Z", "Z");
    expect(noMs).not.toBe(after(1));
    await client.sightings.addHint(sighting.id, { forUpdatedAt: noMs, model: MODEL, pDev: 0.94 });

    expect((await client.sightings.list())[0]?.hint).toMatchObject({ forUpdatedAt: after(1), pDev: 0.94 });
    expect(await client.sightings.pendingHints()).toEqual([]);
  });

  it("lists the pending sightings oldest first", async () => {
    const { client } = await sighted();
    vi.setSystemTime(new Date(Date.parse(LATER_SYNC) + 60_000));
    await client.issues.upsert([issueInput({ key: "WT-3", updatedAt: after(2) })]);

    expect((await client.sightings.pendingHints()).map((p) => p.issue)).toEqual(["WT-2", "WT-3"]);
  });

  it.each([
    [0.9, "dev"],
    [0.89, "scoping"],
    [0.1, "scoping"],
  ])("answers %s as %s: dev only when pDev is 0.9 or more", async (pDev, answer) => {
    const { client, sighting } = await sighted();
    expect((await client.sightings.addHint(sighting.id, { forUpdatedAt: after(1), model: MODEL, pDev })).answer).toBe(answer);
  });

  it("asks again when the issue changes, and keeps the old hint in the log", async () => {
    const { client, db, sighting } = await sighted();
    await client.sightings.addHint(sighting.id, { forUpdatedAt: after(1), model: MODEL, pDev: 0.4 });

    await client.issues.upsert([issueInput({ key: "WT-2", title: "Add hints", description: "Ask Jev. Show dev 0.94.", updatedAt: after(2) })]);
    expect((await client.sightings.list())[0]?.hint).toBeNull();
    expect(await client.sightings.pendingHints()).toMatchObject([{ sightingId: sighting.id, description: "Ask Jev. Show dev 0.94.", updatedAt: after(2) }]);

    const fresh = await client.sightings.addHint(sighting.id, { forUpdatedAt: after(2), model: MODEL, pDev: 0.95 });
    expect((await client.sightings.list())[0]?.hint).toEqual(fresh);
    expect((await db.select().from(sightingHints)).map((h) => [h.forUpdatedAt, h.pDev, h.answer])).toEqual([
      [after(1), 0.4, "scoping"],
      [after(2), 0.95, "dev"],
    ]);
  });

  it("keeps the hint of a decided sighting, and lists a decided sighting as not pending", async () => {
    const { client, db, sighting } = await sighted();
    await client.sightings.addHint(sighting.id, { forUpdatedAt: after(1), model: MODEL, pDev: 0.94 });
    const decided = await client.sightings.decide(sighting.id, { action: "dismiss", message: null });
    expect(decided.hint).toMatchObject({ pDev: 0.94, answer: "dev" });

    await client.issues.upsert([issueInput({ key: "WT-2", title: "Changed", updatedAt: after(2) })]);
    expect(await client.sightings.pendingHints()).toEqual([]);
    expect(await db.select().from(sightingHints)).toHaveLength(1);
  });

  it("lists no sighting as pending when the store has no row for its issue", async () => {
    const { client, db } = await synced();
    await client.issues.upsert([issueInput({ key: "NS-9", team: "NS", updatedAt: after(1) })]);
    await orphan(db, "WT-2");

    expect((await client.sightings.pendingHints()).map((p) => p.issue)).toEqual(["NS-9"]);
  });

  it("deletes the hints with an open sighting that leaves the inbox", async () => {
    const { client, db, sighting } = await sighted();
    await client.sightings.addHint(sighting.id, { forUpdatedAt: after(1), model: MODEL, pDev: 0.3 });

    await client.issues.upsert([issueInput({ key: "WT-2", status: "Done", closedAt: after(2), updatedAt: after(2) })]);
    expect(await client.sightings.list()).toEqual([]);
    expect(await db.select().from(sightingHints)).toEqual([]);
  });

  // The test hides the hint from the read before the insert. A store without the write lock could do this.
  // Thus only the unique index can give the 409.
  it("returns 409, not 500, when the hint for the updatedAt comes in after the check", async () => {
    const { client, db, call, sighting } = await sighted();
    const input = { forUpdatedAt: after(1), model: MODEL, pDev: 0.5 };
    await client.sightings.addHint(sighting.id, input);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => unknown) =>
      transaction((tx) =>
        fn(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== "select") return Reflect.get(target, key, receiver);
              return (selection?: Record<string, unknown>) =>
                selection?.id === sightingHints.id
                  ? { from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }
                  : target.select(selection as never);
            },
          }),
        ) as never,
      )) as never);
    expect(await call("POST", `/sightings/${sighting.id}/hints`, input)).toEqual({
      status: 409,
      body: { error: "the sighting has a hint for this updatedAt" },
    });
    expect(await db.select().from(sightingHints)).toHaveLength(1);
  });

  it("returns 409 on a second hint for the same updatedAt or on a decided sighting, 404 on an unknown one", async () => {
    const { client, call, sighting } = await sighted();
    const input = { forUpdatedAt: after(1), model: MODEL, pDev: 0.5 };
    await client.sightings.addHint(sighting.id, input);
    expect(await call("POST", `/sightings/${sighting.id}/hints`, input)).toEqual({
      status: 409,
      body: { error: "the sighting has a hint for this updatedAt" },
    });

    await client.sightings.decide(sighting.id, { action: "dismiss", message: null });
    expect(await call("POST", `/sightings/${sighting.id}/hints`, { ...input, forUpdatedAt: after(2) })).toEqual({
      status: 409,
      body: { error: "the sighting is dismissed" },
    });
    expect((await call("POST", "/sightings/nope/hints", input)).status).toBe(404);
    expect((await call("POST", `/sightings/${sighting.id}/hints`, { ...input, pDev: 1.2 })).status).toBe(400);
  });
});


// WT-1076: a sighting has its own team: the team of the row of its issue. NS has issues with DEV-n keys.
describe("the team of a sighting", () => {
  it("opens a sighting of the row team, filters the lists and the pending hints by it, and keeps it after the row goes", async () => {
    const { client, db, call } = await synced();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await client.issues.upsert([issueInput({ key: "DEV-1", team: "NS", updatedAt: after(1) }), issueInput({ key: "WT-2", updatedAt: after(1) })]);
    expect((await db.select({ issue: sightings.issue, team: sightings.team }).from(sightings).orderBy(sightings.issue))).toEqual([
      { issue: "DEV-1", team: "NS" },
      { issue: "WT-2", team: "WT" },
    ]);
    expect((await client.sightings.list({ team: "NS" })).map((s) => s.issue)).toEqual(["DEV-1"]);
    const pending = async (team: string) => (await call("GET", `/sightings/hints/pending?team=${team}`)).body.map((p: { issue: string }) => p.issue);
    expect(await pending("NS")).toEqual(["DEV-1"]);
    expect(await pending("WT")).toEqual(["WT-2"]);

    // A decided sighting keeps its team after its issue row goes.
    const [sighting] = await client.sightings.list({ team: "NS" });
    await client.sightings.decide(sighting!.id, { action: "dismiss", message: null });
    await client.issues.remove(["DEV-1"], { team: "NS" });
    expect((await client.sightings.list({ team: "NS" })).map((s) => [s.issue, s.status])).toEqual([["DEV-1", "dismissed"]]);
  });

  it("starts the watch of a decision on the team of the sighting when the issue has no row", async () => {
    const { client, db } = await synced();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    const id = randomUUID();
    await db.insert(sightings).values({ id, issue: "DEV-7", team: "NS", status: "open", message: null, watchId: null, createdAt: LATER_SYNC, decidedAt: null });
    const decided = await client.sightings.decide(id, { action: "scope", message: "Go." });
    expect((await client.watches.get(decided.watchId!)).team).toBe("NS");
  });
});
