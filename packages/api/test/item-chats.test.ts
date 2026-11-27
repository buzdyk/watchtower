import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Client } from "@watchtower/contract";
import type { Store } from "../src/db/index.ts";
import { asks, chats, extractions, watches } from "../src/db/schema.ts";
import { chatAbout } from "../src/routes/chats.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

// Chat on an extraction or an ask starts a chat about the item (WT-875). The item stays as it is, and has one chat
// at most.

const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;
const ask = { title: "Merge PR #12", body: "The checks pass. Only you can merge it.", url: "https://github.com/o/r/pull/12", urlLabel: "PR #12" };
const PR = "https://github.com/o/r/pull/12";

// A watch on WT-1 with a synced issue, a PR and a running run.
async function running() {
  const t = await setup();
  await t.client.issues.upsert([issueInput({ key: "WT-1", title: "Asks get a link" })]);
  const run = await agentRun(t.client, "WT-1");
  await t.client.watches.setPr(run.watchId!, { prUrl: PR });
  return { ...t, run };
}

const report = (client: Client, team: string) => client.runner.report({ claimStop: null, usageLimit: null }, { team });

describe("POST /extractions/:id/chat", () => {
  it("starts a chat about an unfiled extraction in its team, with the facts of the item, and the extraction stays unfiled", async () => {
    const { call, client, run } = await running();
    await report(client, "NS");
    const e = await client.extractions.record({ runId: run.id, ...extraction, team: "NS" });
    const res = await call("POST", `/extractions/${e.id}/chat`);
    expect(res.status).toBe(201);
    const { chat, run: first } = res.body;
    expect(chat).toMatchObject({ team: "NS", startedBy: "user", closedAt: null, extractionId: e.id, askId: null });
    expect(first).toMatchObject({ chatId: chat.id, kind: "chat", status: "queued" });
    const prompt: string = first.prompt;
    expect(prompt.split("\n")[0]).toBe(`Help the user decide on the extraction "${e.title}". The user takes the action on its card.`);
    for (const fact of [e.title, e.body, "Watch: WT-1 Asks get a link", `PR: ${PR}`, "Team: NS"]) expect(prompt).toContain(fact);
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: false, startedChatId: chat.id });
    // Each read of the extraction has the chat.
    expect((await client.watches.extractions(run.watchId!))[0]!.startedChatId).toBe(chat.id);
    expect((await client.extractions.list()).items[0]!.startedChatId).toBe(chat.id);
  });

  it("starts a chat about an extraction while filing, and after a failed filing", async () => {
    const { client, run } = await running();
    const filing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filing.id);
    const failed = await client.extractions.record({ runId: run.id, ...extraction, title: "Other" });
    await client.extractions.file(failed.id);
    const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.refId === failed.id)!;
    await client.extractions.fail(failed.id, { wakeupId: wakeup.id, error: "Linear is down." });
    expect((await client.extractions.chat(filing.id)).run).not.toBeNull();
    expect((await client.extractions.chat(failed.id)).run).not.toBeNull();
    expect(await client.extractions.get(filing.id)).toMatchObject({ status: "unfiled", filing: true });
    expect(await client.extractions.get(failed.id)).toMatchObject({ status: "unfiled", filing: false, error: "Linear is down." });
  });

  it("names the chat of an extraction of a chat", async () => {
    const { client } = await setup();
    const chatRun = await agentRun(client, null);
    const e = await client.extractions.record({ runId: chatRun.id, ...extraction });
    const { run } = await client.extractions.chat(e.id);
    expect(run!.prompt).toContain(`Chat: ${chatRun.chatId}`);
    expect(run!.prompt).not.toContain("Watch:");
  });

  it("gives 200 with the chat that the extraction has, open or closed, and starts no run", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const { chat, run: first } = await client.extractions.chat(e.id);
    expect(await call("POST", `/extractions/${e.id}/chat`)).toEqual({ status: 200, body: { chat, run: null } });
    await client.runs.update(first!.id, { status: "done" });
    const closed = await client.chats.close(chat.id);
    expect(await call("POST", `/extractions/${e.id}/chat`)).toEqual({ status: 200, body: { chat: closed, run: null } });
    expect((await client.chats.get(chat.id)).runs).toHaveLength(1);
    expect(await client.chats.list({ closed: true })).toHaveLength(1);
    expect(await client.chats.list()).toHaveLength(0);
  });

  it("gives 409 for a filed, dropped, fixing or fixed extraction with no chat", async () => {
    const { call, client, run } = await running();
    await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const filed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filed.id);
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(dropped.id);
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixing.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha: "0123456789abcdef0123456789abcdef01234567" });
    for (const [e, status] of [
      [filed, "filed"],
      [dropped, "dropped"],
      [fixing, "fixing"],
      [fixed, "fixed"],
    ] as const) {
      expect(await call("POST", `/extractions/${e.id}/chat`)).toEqual({ status: 409, body: { error: `extraction is already ${status}` } });
    }
    expect(await client.chats.list()).toEqual([]);
  });

  it("gives 400 for a team with no runner report, and 404 for an unknown ID", async () => {
    const { call, client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await db.update(extractions).set({ team: "NS" }).where(eq(extractions.id, e.id));
    expect(await call("POST", `/extractions/${e.id}/chat`)).toMatchObject({ status: 400, body: { error: "team NS has no runner" } });
    expect(await call("POST", "/extractions/nope/chat")).toEqual({ status: 404, body: { error: "extraction not found" } });
    expect(await db.select().from(chats)).toEqual([]);
  });

  it("keeps File, Drop and Fix here of an extraction with a chat, and the chat stays open", async () => {
    const { client, run } = await running();
    await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    const filing = await client.extractions.record({ runId: run.id, ...extraction });
    const chatIds = [];
    for (const e of [dropped, fixing, filing]) chatIds.push((await client.extractions.chat(e.id)).chat.id);
    expect(await client.extractions.drop(dropped.id)).toMatchObject({ status: "dropped", startedChatId: chatIds[0] });
    expect(await client.extractions.fixHere(fixing.id)).toMatchObject({ status: "fixing", startedChatId: chatIds[1] });
    expect(await client.extractions.file(filing.id, { then: "scope" })).toMatchObject({ filing: true, startedChatId: chatIds[2] });
    expect((await client.chats.list()).map((c) => c.id).sort()).toEqual([...chatIds].sort());
  });
});

describe("POST /asks/:id/chat", () => {
  it("starts a chat about an open ask in the team of its watch, with the facts of the item, and the ask stays open", async () => {
    const { call, client, db, run } = await running();
    await report(client, "NS");
    await db.update(watches).set({ team: "NS" }).where(eq(watches.id, run.watchId!));
    const a = await client.asks.record({ runId: run.id, ...ask });
    expect(a.startedChatId).toBeNull();
    const res = await call("POST", `/asks/${a.id}/chat`);
    expect(res.status).toBe(201);
    const { chat, run: first } = res.body;
    expect(chat).toMatchObject({ team: "NS", startedBy: "user", extractionId: null, askId: a.id });
    expect(first).toMatchObject({ chatId: chat.id, kind: "chat", status: "queued" });
    const prompt: string = first.prompt;
    expect(prompt.split("\n")[0]).toBe(`Help the user decide on the ask "${a.title}". The user takes the action on its card.`);
    for (const fact of [a.title, a.body, "Watch: WT-1 Asks get a link", `PR: ${PR}`, `URL: ${ask.url}`, "Label: PR #12"]) {
      expect(prompt).toContain(fact);
    }
    // Each read of the ask has the chat.
    expect((await client.asks.list())[0]).toMatchObject({ id: a.id, status: "open", startedChatId: chat.id });
    expect((await client.watches.asks(run.watchId!))[0]!.startedChatId).toBe(chat.id);
  });

  it("starts a chat about an ask of a chat in the team of that chat, and names the chat", async () => {
    const { client, db } = await setup();
    await report(client, "NS");
    const { chat: owner, run } = await client.chats.start({ prompt: "Look", team: "NS" });
    await db.insert(asks).values({ id: "a1", chatId: owner.id, runId: run.id, ...ask, status: "open", createdAt: new Date().toISOString() });
    const started = await client.asks.chat("a1");
    expect(started.chat).toMatchObject({ team: "NS", askId: "a1" });
    expect(started.run!.prompt).toContain(`Chat: ${owner.id}`);
  });

  it("gives 200 with the chat that the ask has, also after Done, and Done and Dismiss work as today", async () => {
    const { call, client, run } = await running();
    const a = await client.asks.record({ runId: run.id, ...ask });
    const { chat } = await client.asks.chat(a.id);
    expect(await call("POST", `/asks/${a.id}/chat`)).toEqual({ status: 200, body: { chat, run: null } });
    expect(await client.asks.done(a.id)).toMatchObject({ status: "done", startedChatId: chat.id });
    expect(await call("POST", `/asks/${a.id}/chat`)).toEqual({ status: 200, body: { chat, run: null } });
    const b = await client.asks.record({ runId: run.id, ...ask });
    const other = await client.asks.chat(b.id);
    expect(await client.asks.dismiss(b.id)).toMatchObject({ status: "dismissed", startedChatId: other.chat.id });
    expect((await client.chats.list()).map((c) => c.closedAt)).toEqual([null, null]);
  });

  it("gives 409 for a done or dismissed ask with no chat, 400 for a team with no runner, and 404 for an unknown ID", async () => {
    const { call, client, db, run } = await running();
    const done = await client.asks.record({ runId: run.id, ...ask });
    await client.asks.done(done.id);
    const dismissed = await client.asks.record({ runId: run.id, ...ask });
    await client.asks.dismiss(dismissed.id);
    expect(await call("POST", `/asks/${done.id}/chat`)).toEqual({ status: 409, body: { error: "ask is already done" } });
    expect(await call("POST", `/asks/${dismissed.id}/chat`)).toEqual({ status: 409, body: { error: "ask is already dismissed" } });
    const open = await client.asks.record({ runId: run.id, ...ask });
    await db.update(watches).set({ team: "NS" }).where(eq(watches.id, run.watchId!));
    expect(await call("POST", `/asks/${open.id}/chat`)).toMatchObject({ status: 400, body: { error: "team NS has no runner" } });
    expect(await call("POST", "/asks/nope/chat")).toEqual({ status: 404, body: { error: "ask not found" } });
    expect(await db.select().from(chats)).toEqual([]);
  });
});

describe("GET /asks/:id", () => {
  it("gives the ask with the chat that Chat started about it, and 404 for an unknown ID", async () => {
    const { call, client, run } = await running();
    const a = await client.asks.record({ runId: run.id, ...ask });
    expect(await call("GET", `/asks/${a.id}`)).toEqual({ status: 200, body: { ...a, startedChatId: null } });
    const { chat } = await client.asks.chat(a.id);
    expect(await call("GET", `/asks/${a.id}`)).toEqual({ status: 200, body: { ...a, startedChatId: chat.id } });
    expect(await client.asks.get(a.id)).toEqual({ ...a, startedChatId: chat.id });
    expect(await call("GET", "/asks/nope")).toEqual({ status: 404, body: { error: "ask not found" } });
  });
});

describe("the store", () => {
  it("keeps one chat for an item: the unique index stops a second chat", async () => {
    const { client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const { chat } = await client.extractions.chat(e.id);
    const row = { team: "WT" as const, createdAt: new Date().toISOString(), extractionId: e.id };
    await expect(db.insert(chats).values({ id: "c2", ...row })).rejects.toMatchObject({ cause: { constraint: "chats_extraction_unique" } });
    const a = await client.asks.record({ runId: run.id, ...ask });
    await expect(db.insert(chats).values({ id: "c3", ...row, askId: a.id, extractionId: null })).resolves.toBeDefined();
    await expect(db.insert(chats).values({ id: "c4", ...row, askId: a.id, extractionId: null })).rejects.toMatchObject({
      cause: { constraint: "chats_ask_unique" },
    });
    expect((await db.select().from(chats)).map((c) => c.id).sort()).toEqual([chat.id, "c3"].sort());
  });
});

describe("chatAbout", () => {
  // The write lock runs the writes one at a time, so a request reads the chat of the first. The unique index also
  // rejects a second chat: here a rival chat comes after the read, and the insert of Chat in its savepoint breaks it.
  it("gives the rival chat when a rival chat of the item comes after the read", async () => {
    const { client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const result = await db.transaction(async (tx) => {
      const store = new Proxy(tx, {
        get(target, prop) {
          if (prop === "transaction") {
            return async (fn: Parameters<Store["transaction"]>[0]) => {
              await target.insert(chats).values({ id: "rival", team: "WT", createdAt: new Date().toISOString(), extractionId: e.id });
              return target.transaction(fn);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return chatAbout(store, {
        kind: "extraction",
        id: e.id,
        title: e.title,
        body: e.body,
        watchId: e.watchId,
        chatId: e.chatId,
        team: "WT",
        blocked: null,
        facts: [],
      }, { actor: "user", via: null, marked: false });
    });
    expect(result).toMatchObject({ created: false, started: { chat: { id: "rival", extractionId: e.id }, run: null } });
    expect((await db.select().from(chats)).map((c) => c.id)).toEqual(["rival"]);
  });
});
