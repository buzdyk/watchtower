import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { asks, questions, releases, sightings, watches } from "../src/db/schema.ts";
import { agentRun, issueInput, questionInput, setup } from "./helpers.ts";

// The team filter of each list endpoint (WT-998): with a team, only the items of that team. With no team, the items
// of all the teams. The store has items of WT and of NS.

const AT = "2026-10-01T00:00:00.000Z";

// A store with a watch of WT and a watch of NS, each with a running run, and an open chat of each team.
async function twoTeams() {
  const ctx = await setup();
  await ctx.client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
  const wtRun = await agentRun(ctx.client, "WT-1");
  const nsRun = await agentRun(ctx.client, "NS-1");
  const wtChat = (await ctx.client.chats.start({ prompt: "Look into the logs", team: "WT" })).chat;
  const nsChat = (await ctx.client.chats.start({ prompt: "Look into the logs", team: "NS" })).chat;
  return { ...ctx, wtRun, nsRun, wtChat, nsChat };
}

type Ctx = Awaited<ReturnType<typeof twoTeams>>;

const sorted = (values: (string | null)[]) => values.toSorted();

describe("GET /sightings with a team", () => {
  // The team of a sighting is its team column, not the prefix of its key (WT-1076).
  it("gives the sightings of the team, whatever the prefix of their key", async () => {
    const { client, db } = await setup();
    for (const [issue, team] of [["WT-5", "WT"], ["NS-5", "NS"], ["NSX-5", "NSX"], ["DEV-5", "NS"]] as const) {
      await db.insert(sightings).values({ id: randomUUID(), issue, team, status: "open", message: null, watchId: null, createdAt: AT, decidedAt: null });
    }
    expect(sorted((await client.sightings.list({ team: "NS" })).map((s) => s.issue))).toEqual(["DEV-5", "NS-5"]);
    expect((await client.sightings.list({ team: "WT", status: "open" })).map((s) => s.issue)).toEqual(["WT-5"]);
    expect(sorted((await client.sightings.list()).map((s) => s.issue))).toEqual(["DEV-5", "NS-5", "NSX-5", "WT-5"]);
  });
});

describe("GET /issues with a team", () => {
  it("gives the issues whose row is of the team, whatever the prefix of their key", async () => {
    const { client } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-2" }),
      issueInput({ key: "NS-2", team: "NS" }),
      issueInput({ key: "NSX-2", team: "NSX" }),
      issueInput({ key: "DEV-2", team: "NS" }),
    ]);
    expect(sorted((await client.issues.list({ team: "NS" })).map((i) => i.key))).toEqual(["DEV-2", "NS-2"]);
    expect((await client.issues.list({ team: "WT", keys: ["WT-2", "NS-2"] })).map((i) => i.key)).toEqual(["WT-2"]);
    expect(sorted((await client.issues.list()).map((i) => i.key))).toEqual(["DEV-2", "NS-2", "NSX-2", "WT-2"]);
  });
});

describe("GET /questions with a team", () => {
  // A question of a chat run is a record from before ADR 0038: the store gets it directly.
  async function chatQuestion({ db, client, nsChat }: Ctx) {
    const run = (await client.chats.get(nsChat.id)).runs[0]!;
    await db.insert(questions).values({
      id: randomUUID(),
      runId: run.id,
      issue: null,
      question: "Which log?",
      options: [
        { key: "a", label: "api", description: null },
        { key: "b", label: "web", description: null },
      ],
      recommendation: "a",
      context: "",
      status: "open",
      createdAt: AT,
    });
  }

  it("gives the questions of the watches and of the chats of the team, each with its team", async () => {
    const ctx = await twoTeams();
    const { client, wtRun, nsRun } = ctx;
    const wt = await client.questions.create(questionInput(wtRun.id));
    const ns = await client.questions.create(questionInput(nsRun.id));
    await chatQuestion(ctx);
    expect(wt.team).toBe("WT");
    expect(ns.team).toBe("NS");
    const nsList = await client.questions.list({ team: "NS" });
    expect(nsList.map((q) => [q.watchId === null ? "chat" : "watch", q.team])).toEqual(
      expect.arrayContaining([
        ["watch", "NS"],
        ["chat", "NS"],
      ]),
    );
    expect(nsList).toHaveLength(2);
    expect((await client.questions.list({ team: "WT" })).map((q) => q.id)).toEqual([wt.id]);
    expect(sorted((await client.questions.list()).map((q) => q.team))).toEqual(["NS", "NS", "WT"]);
    expect((await client.questions.get(ns.id)).team).toBe("NS");
  });

  it("gives the team on a recorded decision, an answer and an ADR link", async () => {
    const { client, nsRun } = await twoTeams();
    const decision = await client.questions.record({ ...questionInput(nsRun.id), pick: "a", reason: "Small." });
    expect(decision.team).toBe("NS");
    const asked = await client.questions.create(questionInput(nsRun.id));
    expect((await client.questions.update(asked.id, { adr: "https://github.com/buzdyk/watchtower/pull/1" })).team).toBe("NS");
    expect((await client.questions.answer(asked.id, { optionKey: "a", text: null })).team).toBe("NS");
  });
});

describe("GET /asks with a team", () => {
  it("gives the asks of the watches and of the chats of the team", async () => {
    const { client, db, wtRun, nsRun, nsChat } = await twoTeams();
    const wt = await client.asks.record({ runId: wtRun.id, title: "Merge the PR", body: "Merge it." });
    const ns = await client.asks.record({ runId: nsRun.id, title: "Set the token", body: "Set it." });
    // An ask of a chat run is a record from before ADR 0038: the store gets it directly.
    const chatRun = (await client.chats.get(nsChat.id)).runs[0]!;
    const chatAsk = randomUUID();
    await db.insert(asks).values({ id: chatAsk, chatId: nsChat.id, runId: chatRun.id, title: "Log in", body: "Log in.", status: "open", createdAt: AT });
    expect(sorted((await client.asks.list({ team: "NS" })).map((a) => a.id))).toEqual(sorted([ns.id, chatAsk]));
    expect((await client.asks.list({ team: "WT", status: "open" })).map((a) => a.id)).toEqual([wt.id]);
    expect(sorted((await client.asks.list()).map((a) => a.id))).toEqual(sorted([wt.id, ns.id, chatAsk]));
  });
});

describe("GET /extractions with a team", () => {
  it("gives the extractions that get filed to the team, not the extractions of the watches of the team", async () => {
    const { client, wtRun, nsRun } = await twoTeams();
    const toNs = await client.extractions.record({ runId: wtRun.id, title: "Retry the sync", team: "NS" });
    const toWt = await client.extractions.record({ runId: nsRun.id, title: "Log the error", team: "WT" });
    expect((await client.extractions.list({ team: "NS" })).items.map((e) => e.id)).toEqual([toNs.id]);
    expect((await client.extractions.list({ team: "WT", status: ["unfiled"], limit: 5 })).items.map((e) => e.id)).toEqual([toWt.id]);
    expect(sorted((await client.extractions.list()).items.map((e) => e.id))).toEqual(sorted([toNs.id, toWt.id]));
  });
});

describe("GET /in-progress and GET /watches with a team", () => {
  it("gives the watches of the team", async () => {
    const { client, wtRun, nsRun } = await twoTeams();
    expect((await client.inProgress.list({ team: "NS" })).map((w) => w.id)).toEqual([nsRun.watchId]);
    expect((await client.inProgress.list({ team: "WT" })).map((w) => w.id)).toEqual([wtRun.watchId]);
    expect(await client.inProgress.list()).toHaveLength(2);
    expect((await client.watches.list({ team: "NS" })).map((w) => w.id)).toEqual([nsRun.watchId]);
    expect(await client.watches.list({ team: "WT", issue: "NS-1" })).toEqual([]);
    expect(await client.watches.list()).toHaveLength(2);
  });
});

describe("GET /done with a team", () => {
  it("gives the done watches of the team and the closed issues whose row is of the team", async () => {
    const { client, db, wtRun, nsRun } = await twoTeams();
    await db.update(watches).set({ doneAt: AT }).where(eq(watches.id, wtRun.watchId!));
    await db.update(watches).set({ doneAt: AT }).where(eq(watches.id, nsRun.watchId!));
    await client.issues.upsert([
      issueInput({ key: "WT-9", status: "Done", closedAt: AT }),
      issueInput({ key: "NS-9", team: "NS", status: "Done", closedAt: AT }),
      issueInput({ key: "DEV-9", team: "NS", status: "Done", closedAt: AT }),
    ]);
    const key = (row: Awaited<ReturnType<typeof client.done.list>>[number]) =>
      row.kind === "watch" ? `watch ${row.watch.issue}` : `issue ${row.issue.key}`;
    expect(sorted((await client.done.list({ team: "NS" })).map(key))).toEqual(["issue DEV-9", "issue NS-9", "watch NS-1"]);
    expect(sorted((await client.done.list({ team: "WT" })).map(key))).toEqual(["issue WT-9", "watch WT-1"]);
    expect(await client.done.list()).toHaveLength(5);
  });

  it("filters the watches by the team before the limit", async () => {
    const { client, db, wtRun, nsRun } = await twoTeams();
    await db.update(watches).set({ doneAt: AT }).where(eq(watches.id, nsRun.watchId!));
    await db.update(watches).set({ doneAt: "2026-10-02T00:00:00.000Z" }).where(eq(watches.id, wtRun.watchId!));
    const rows = await client.done.list({ team: "NS", limit: 1 });
    expect(rows.map((row) => (row.kind === "watch" ? row.watch.id : row.issue.key))).toEqual([nsRun.watchId]);
  });
});

describe("GET /chats with a team", () => {
  it("gives the chats of the team", async () => {
    const { client, wtChat, nsChat } = await twoTeams();
    expect((await client.chats.list({ team: "NS" })).map((c) => c.id)).toEqual([nsChat.id]);
    expect((await client.chats.list({ team: "WT" })).map((c) => c.id)).toEqual([wtChat.id]);
    expect(await client.chats.list({ team: "WT", closed: true })).toEqual([]);
    expect(await client.chats.list()).toHaveLength(2);
  });
});

describe("GET /feed with a team", () => {
  it("gives the events of the watches and of the chats of the team", async () => {
    const { client, wtRun, nsRun, wtChat, nsChat } = await twoTeams();
    const owners = async (team?: string) =>
      new Set((await client.feed({ team, limit: 200 })).events.map((e) => e.watchId ?? e.chatId));
    expect(await owners("NS")).toEqual(new Set([nsRun.watchId, nsChat.id]));
    expect(await owners("WT")).toEqual(new Set([wtRun.watchId, wtChat.id]));
    expect(await owners()).toEqual(new Set([wtRun.watchId, wtChat.id, nsRun.watchId, nsChat.id]));
  });

  it("gives an event with no watch and no chat in each team", async () => {
    const { client, db, nsChat } = await twoTeams();
    // The release event of the feed has no chat, and a release on a run of a chat has no watch.
    const run = (await client.chats.get(nsChat.id)).runs[0]!;
    const id = randomUUID();
    await db.insert(releases).values({ id, runId: run.id, team: "WT", status: "done", prs: [], startedAt: AT, finishedAt: AT, tag: "v1" });
    for (const team of ["NS", "WT", "QA"]) {
      expect((await client.feed({ team, limit: 200 })).events.map((e) => e.id)).toContain(`release:${id}-done`);
    }
  });
});

const LISTS = ["/sightings", "/questions", "/extractions", "/asks", "/in-progress", "/watches", "/done", "/chats", "/feed", "/issues"];

describe("a list endpoint with a team", () => {
  const itemsOf = (body: any): unknown[] => (Array.isArray(body) ? body : (body.items ?? body.events));

  it("gives 200 and an empty list for a team with no item, on each list", async () => {
    const { call, client, db, wtRun, nsRun } = await twoTeams();
    // An item of WT and of NS in each list. The store has no feed event with no watch and no chat: such an event is
    // in each team, also in QA.
    for (const run of [wtRun, nsRun]) {
      const team = run === wtRun ? "WT" : "NS";
      await client.questions.create(questionInput(run.id));
      await client.asks.record({ runId: run.id, title: "Merge the PR", body: "Merge it." });
      await client.extractions.record({ runId: run.id, title: "Retry the sync", team });
      await client.issues.upsert([issueInput({ key: `${team}-7`, team }), issueInput({ key: `${team}-8`, team, status: "Done", closedAt: AT })]);
      await db.insert(sightings).values({ id: randomUUID(), issue: `${team}-7`, team, status: "open", message: null, watchId: null, createdAt: AT, decidedAt: null });
    }
    await db.update(watches).set({ doneAt: AT }).where(eq(watches.id, wtRun.watchId!));
    for (const path of LISTS) {
      const all = await call("GET", path);
      expect.soft(itemsOf(all.body).length, path).toBeGreaterThan(0);
      const res = await call("GET", `${path}?team=QA`);
      expect.soft(res.status, path).toBe(200);
      expect.soft(itemsOf(res.body), path).toEqual([]);
    }
  });

  it("gives 400 for a team that is not a valid Team, on each list", async () => {
    const { call } = await setup();
    for (const path of LISTS) {
      const res = await call("GET", `${path}?team=wt`);
      expect.soft(res.status, path).toBe(400);
      expect.soft((res.body as { issues?: { path: string }[] }).issues?.[0]?.path, path).toBe("team");
    }
  });
});
