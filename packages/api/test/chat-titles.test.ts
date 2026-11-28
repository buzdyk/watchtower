import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Client, ExtractionStatus } from "@watchtower/contract";
import { chats, extractions, runs } from "../src/db/schema.ts";
import { setup } from "./helpers.ts";

// The summary title of a chat, its refresh, the pending list of the runner and the counts of the extractions.

const report = (client: Client, team: string) => client.runner.report({ claimStop: null, usageLimit: null }, { team });
const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

// A chat with a reply of the main agent: it waits for its first title.
async function chatWithReply(client: Client, prompt = "Look into the logs", team?: string) {
  const { chat, run } = await client.chats.start({ prompt, team });
  await client.runs.addMessage(run.id, { text: "On it" });
  return { chat, run };
}

// A chat with a summary title.
async function titledChat(client: Client, title = "Logs of the runner") {
  const started = await chatWithReply(client);
  await client.chats.setTitle(started.chat.id, { title, model: "claude-haiku-5-5", requestedAt: null });
  return started;
}

// No half of a surrogate pair stands alone: a lone half is a code point of the category Cs.
const wellFormed = (text: string) => !/\p{Cs}/u.test(text);

async function titleColumns(db: Awaited<ReturnType<typeof setup>>["db"], id: string) {
  const [row] = await db
    .select({
      summaryTitle: chats.summaryTitle,
      summaryTitleModel: chats.summaryTitleModel,
      summaryTitleAt: chats.summaryTitleAt,
      titleRequestedAt: chats.titleRequestedAt,
    })
    .from(chats)
    .where(eq(chats.id, id));
  return row!;
}

describe("the title facts of a chat", () => {
  it("title: the summary title, else the first line of the first prompt, else No prompt; titleSource follows", async () => {
    const { client, db } = await setup();
    const prompt = await chatWithReply(client, "\n  Write an ADR  \nabout chats");
    const summary = await titledChat(client, "Logs of the runner");
    const empty = await client.chats.start({ prompt: "Empty" });
    await db.update(runs).set({ prompt: " \n " }).where(eq(runs.id, empty.run.id));
    const list = await client.chats.list();
    const facts = (id: string) => list.find((c) => c.id === id);
    expect(facts(prompt.chat.id)).toMatchObject({ title: "Write an ADR", titleSource: "prompt", titleRefreshing: false });
    expect(facts(summary.chat.id)).toMatchObject({ title: "Logs of the runner", titleSource: "summary", titleRefreshing: false });
    expect(facts(empty.chat.id)).toMatchObject({ title: "No prompt", titleSource: "prompt" });
    expect(await client.chats.get(summary.chat.id)).toMatchObject({ title: "Logs of the runner", titleSource: "summary" });
    expect(await client.chats.get(prompt.chat.id)).toMatchObject({ title: "Write an ADR", titleSource: "prompt" });
  });

  it("titleRefreshing: true while a request waits, in the list and the chat", async () => {
    const { client } = await setup();
    const { chat } = await titledChat(client);
    await client.chats.refreshTitle(chat.id);
    expect((await client.chats.list())[0]).toMatchObject({ titleRefreshing: true, title: "Logs of the runner" });
    expect(await client.chats.get(chat.id)).toMatchObject({ titleRefreshing: true });
  });

  it("extractions: filed counts filed and fixed, total all statuses but dropped", async () => {
    const { client, db } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look" });
    await client.runs.update(run.id, { status: "running" });
    const statuses: ExtractionStatus[] = ["unfiled", "fixing", "filed", "fixed", "dropped", "filed"];
    for (const status of statuses) {
      const row = await client.extractions.record({ runId: run.id, ...extraction, title: `${extraction.title} ${status}` });
      await db.update(extractions).set({ status }).where(eq(extractions.id, row.id));
    }
    const other = await client.chats.start({ prompt: "Other" });
    expect((await client.chats.list()).find((c) => c.id === chat.id)!.extractions).toEqual({ filed: 3, total: 5 });
    expect((await client.chats.list()).find((c) => c.id === other.chat.id)!.extractions).toEqual({ filed: 0, total: 0 });
    expect((await client.chats.get(chat.id)).extractions).toEqual({ filed: 3, total: 5 });
  });
});

describe("POST /chats/:id/title/refresh", () => {
  it("202 with the chat and titleRequestedAt now, on a chat with a summary title and no request", async () => {
    const { call, client, db } = await setup();
    const { chat } = await titledChat(client);
    const before = Date.now();
    const res = await call("POST", `/chats/${chat.id}/title/refresh`);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: chat.id, titleRefreshing: true, title: "Logs of the runner", runs: [expect.any(Object)] });
    const at = new Date((await titleColumns(db, chat.id)).titleRequestedAt!).getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("409 while a request waits", async () => {
    const { call, client, db } = await setup();
    const { chat } = await titledChat(client);
    await client.chats.refreshTitle(chat.id);
    const at = (await titleColumns(db, chat.id)).titleRequestedAt;
    expect(await call("POST", `/chats/${chat.id}/title/refresh`)).toEqual({ status: 409, body: { error: "a title request waits" } });
    expect((await titleColumns(db, chat.id)).titleRequestedAt).toBe(at);
  });

  it("409 before the first summary title", async () => {
    const { call, client, db } = await setup();
    const { chat } = await chatWithReply(client);
    expect(await call("POST", `/chats/${chat.id}/title/refresh`)).toEqual({
      status: 409,
      body: { error: "the first title is not there yet" },
    });
    expect((await titleColumns(db, chat.id)).titleRequestedAt).toBeNull();
  });

  it("202 on a closed chat, as on an open one", async () => {
    const { call, client } = await setup();
    const { chat, run } = await titledChat(client);
    await client.runs.update(run.id, { status: "done" });
    await client.chats.close(chat.id);
    const res = await call("POST", `/chats/${chat.id}/title/refresh`);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ titleRefreshing: true, closedAt: expect.any(String) });
  });

  it("404 for an unknown chat", async () => {
    const { call } = await setup();
    expect(await call("POST", "/chats/missing/title/refresh")).toEqual({ status: 404, body: { error: "chat not found" } });
  });
});

describe("POST /chats/:id/title", () => {
  it("stores the first title when the chat has no summary title and requestedAt is null", async () => {
    const { client, db } = await setup();
    const { chat } = await chatWithReply(client);
    const out = await client.chats.setTitle(chat.id, { title: "  Logs of the runner ", model: "claude-haiku-5-5", requestedAt: null });
    expect(out).toEqual(chat);
    expect(await titleColumns(db, chat.id)).toEqual({
      summaryTitle: "Logs of the runner",
      summaryTitleModel: "claude-haiku-5-5",
      summaryTitleAt: expect.any(String),
      titleRequestedAt: null,
    });
  });

  it("stores the title and clears the request when requestedAt equals titleRequestedAt", async () => {
    const { client, db } = await setup();
    const { chat } = await titledChat(client, "Old title");
    // The wait puts the request after the first title, so the time of the new title is later than the time of the old.
    await new Promise((r) => setTimeout(r, 5));
    await client.chats.refreshTitle(chat.id);
    const [pending] = await client.chats.pendingTitles({ team: "WT" });
    expect(pending!.requestedAt).not.toBeNull();
    await client.chats.setTitle(chat.id, { title: "New title", model: "claude-sonnet-5-5", requestedAt: pending!.requestedAt });
    const after = await titleColumns(db, chat.id);
    expect(after).toMatchObject({ summaryTitle: "New title", summaryTitleModel: "claude-sonnet-5-5", titleRequestedAt: null });
    expect(new Date(after.summaryTitleAt!).getTime()).toBeGreaterThanOrEqual(new Date(pending!.requestedAt!).getTime());
    expect(await client.chats.get(chat.id)).toMatchObject({ title: "New title", titleSource: "summary", titleRefreshing: false });
  });

  it("409 for any other requestedAt: a title is there, or a newer request waits", async () => {
    const { call, client, db } = await setup();
    const { chat } = await titledChat(client, "Old title");
    const body = (requestedAt: string | null) => ({ title: "New title", model: "m", requestedAt });
    const refused = { status: 409, body: { error: "a newer request waits, or a title is there" } };
    // A title is there and no request waits.
    expect(await call("POST", `/chats/${chat.id}/title`, body(null))).toEqual(refused);
    expect(await call("POST", `/chats/${chat.id}/title`, body("2026-01-01T00:00:00.000Z"))).toEqual(refused);
    // A request waits: null and an older request do not answer it.
    await client.chats.refreshTitle(chat.id);
    expect(await call("POST", `/chats/${chat.id}/title`, body(null))).toEqual(refused);
    expect(await call("POST", `/chats/${chat.id}/title`, body("2026-01-01T00:00:00.000Z"))).toEqual(refused);
    // No summary title and no request: a requestedAt answers nothing.
    const fresh = await chatWithReply(client);
    expect(await call("POST", `/chats/${fresh.chat.id}/title`, body("2026-01-01T00:00:00.000Z"))).toEqual(refused);
    expect((await titleColumns(db, chat.id)).summaryTitle).toBe("Old title");
    expect((await titleColumns(db, fresh.chat.id)).summaryTitle).toBeNull();
  });

  it("400 for a title that is blank, longer than 120 characters or more than one line, and for no model", async () => {
    const { call, client } = await setup();
    const { chat } = await chatWithReply(client);
    for (const over of [{ title: "  " }, { title: "x".repeat(121) }, { title: "Two\nlines" }, { title: "Two\rlines" }, { model: "" }]) {
      const res = await call("POST", `/chats/${chat.id}/title`, { title: "Title", model: "m", requestedAt: null, ...over });
      expect(res.status).toBe(400);
    }
    expect((await call("POST", `/chats/${chat.id}/title`, { title: "x".repeat(120), model: "m", requestedAt: null })).status).toBe(200);
  });

  it("404 for an unknown chat", async () => {
    const { call } = await setup();
    expect((await call("POST", "/chats/missing/title", { title: "T", model: "m", requestedAt: null })).status).toBe(404);
  });
});

describe("GET /runner/chat-titles/pending", () => {
  it("lists the requests, oldest first, then the chats with no summary title and a main-agent message, newest first", async () => {
    const { client } = await setup();
    await report(client, "NS");
    // The chat that the user refreshes last is the older chat, so the order of the requests is not the order of the
    // chats.
    const newerRequest = await titledChat(client, "B");
    const olderRequest = await titledChat(client, "A");
    await titledChat(client, "Titled, no request");
    const olderFirst = await chatWithReply(client, "Older");
    const newerFirst = await chatWithReply(client, "Newer");
    // A closed chat also gets its first title.
    const closedFirst = await chatWithReply(client, "Closed");
    await client.runs.update(closedFirst.run.id, { status: "done" });
    await client.chats.close(closedFirst.chat.id);
    // No reply of the main agent: only a subagent wrote, or no agent wrote.
    const subagentOnly = await client.chats.start({ prompt: "Subagent" });
    await client.runs.addMessage(subagentOnly.run.id, { text: "Found it", subagent: { id: "t1", label: "Search" } });
    await client.chats.start({ prompt: "Quiet" });
    // Another team: a first title, and a request.
    await chatWithReply(client, "Other team", "NS");
    const otherRequest = await chatWithReply(client, "Other team request", "NS");
    await client.chats.setTitle(otherRequest.chat.id, { title: "Other", model: "m", requestedAt: null });
    await client.chats.refreshTitle(otherRequest.chat.id);
    await client.chats.refreshTitle(olderRequest.chat.id);
    await new Promise((r) => setTimeout(r, 5));
    await client.chats.refreshTitle(newerRequest.chat.id);
    const pending = await client.chats.pendingTitles({ team: "WT" });
    expect(pending.map((p) => p.chatId)).toEqual([
      olderRequest.chat.id,
      newerRequest.chat.id,
      closedFirst.chat.id,
      newerFirst.chat.id,
      olderFirst.chat.id,
    ]);
    expect(pending[0]!.requestedAt).not.toBeNull();
    expect(pending[2]!.requestedAt).toBeNull();
    expect((await client.chats.pendingTitles({ team: "NS" })).map((p) => p.prompt)).toEqual(["Other team request", "Other team"]);
  });

  it("gives at most limit, 10 by default", async () => {
    const { call, client } = await setup();
    for (let i = 0; i < 12; i++) await chatWithReply(client, `Chat ${i}`);
    expect(await client.chats.pendingTitles({ team: "WT" })).toHaveLength(10);
    expect((await client.chats.pendingTitles({ team: "WT", limit: 3 })).map((p) => p.prompt)).toEqual(["Chat 11", "Chat 10", "Chat 9"]);
    expect(await client.chats.pendingTitles({ team: "WT", limit: 50 })).toHaveLength(12);
    for (const limit of ["0", "51", "x"]) expect((await call("GET", `/runner/chat-titles/pending?team=WT&limit=${limit}`)).status).toBe(400);
    expect((await call("GET", "/runner/chat-titles/pending")).status).toBe(400);
  });

  it("fills the rest of limit with first titles after the requests", async () => {
    const { client } = await setup();
    const requested = await titledChat(client);
    await client.chats.refreshTitle(requested.chat.id);
    const first = await chatWithReply(client, "First");
    await chatWithReply(client, "Second");
    expect((await client.chats.pendingTitles({ team: "WT", limit: 1 })).map((p) => p.chatId)).toEqual([requested.chat.id]);
    expect((await client.chats.pendingTitles({ team: "WT", limit: 3 })).map((p) => p.chatId)).toContain(first.chat.id);
  });

  it("gives the latest run, the first prompt and the first 3 main-agent replies, 4,000 characters in all", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.addMessage(run.id, { text: "One" });
    await client.runs.addMessage(run.id, { text: "Sub", subagent: { id: "t1", label: "Search" } });
    await client.chats.send(chat.id, { text: "And the API?" });
    await client.runs.addMessage(run.id, { text: "Two" });
    await client.runs.update(run.id, { status: "done" });
    const second = await client.chats.startRun(chat.id, { prompt: "Go on" });
    await client.runs.addMessage(second.id, { text: "Three" });
    await client.runs.addMessage(second.id, { text: "Four" });
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([
      { chatId: chat.id, runId: second.id, requestedAt: null, prompt: "Look into the logs", replies: ["One", "Two", "Three"] },
    ]);

    const long = await client.chats.start({ prompt: "p".repeat(3000) });
    await client.runs.addMessage(long.run.id, { text: "a".repeat(800) });
    await client.runs.addMessage(long.run.id, { text: "b".repeat(800) });
    await client.runs.addMessage(long.run.id, { text: "c".repeat(800) });
    const [cut] = await client.chats.pendingTitles({ team: "WT", limit: 1 });
    expect(cut!.prompt).toHaveLength(3000);
    expect(cut!.replies).toEqual(["a".repeat(800), "b".repeat(200)]);

    const huge = await client.chats.start({ prompt: "q".repeat(5000) });
    await client.runs.addMessage(huge.run.id, { text: "Reply" });
    const [all] = await client.chats.pendingTitles({ team: "WT", limit: 1 });
    expect(all).toMatchObject({ prompt: "q".repeat(4000), replies: [] });
  });

  it("does not list a chat with only notes of the runner as a chat with no summary title", async () => {
    const { client } = await setup();
    const { run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([]);
  });

  it("gives the first 3 main-agent replies with no note of the runner in them", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    await client.runs.addMessage(run.id, { text: "One" });
    await client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    await client.runs.addMessage(run.id, { text: "Two" });
    await client.runs.addMessage(run.id, { text: "Three" });
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([
      { chatId: chat.id, runId: run.id, requestedAt: null, prompt: "Look into the logs", replies: ["One", "Two", "Three"] },
    ]);
  });

  it("lists a chat with a request and only notes of the runner, with no replies", async () => {
    const { client } = await setup();
    const { chat, run } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    await client.chats.setTitle(chat.id, { title: "Logs", model: "m", requestedAt: null });
    await client.chats.refreshTitle(chat.id);
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([
      { chatId: chat.id, runId: run.id, requestedAt: expect.any(String), prompt: "Look into the logs", replies: [] },
    ]);
  });

  it("does not cut a surrogate pair in two, in the prompt or in a reply", async () => {
    const { client } = await setup();
    const prompt = await client.chats.start({ prompt: `${"a".repeat(3999)}😀 end` });
    await client.runs.addMessage(prompt.run.id, { text: "Reply" });
    const [inPrompt] = await client.chats.pendingTitles({ team: "WT", limit: 1 });
    expect(inPrompt!.prompt).toHaveLength(3999);
    expect(wellFormed(inPrompt!.prompt)).toBe(true);
    // The dropped half leaves room for one character of the reply.
    expect(inPrompt!.replies).toEqual(["R"]);

    const reply = await client.chats.start({ prompt: "p".repeat(3000) });
    await client.runs.addMessage(reply.run.id, { text: `${"r".repeat(999)}😀 end` });
    await client.runs.addMessage(reply.run.id, { text: "Next" });
    const [inReply] = await client.chats.pendingTitles({ team: "WT", limit: 1 });
    expect(inReply!.replies).toEqual(["r".repeat(999), "N"]);
    expect(wellFormed(inReply!.replies[0]!)).toBe(true);

    // One character of room is left: the cut drops the high half of the pair, so the reply gives no text and the
    // room stays for the next reply. An empty reply is not in the list.
    const empty = await client.chats.start({ prompt: "p".repeat(3999) });
    await client.runs.addMessage(empty.run.id, { text: "😀 first" });
    await client.runs.addMessage(empty.run.id, { text: "Next" });
    const [noRoom] = await client.chats.pendingTitles({ team: "WT", limit: 1 });
    expect(noRoom!.replies).toEqual(["N"]);
  });

  it("drops a chat from the list once its title is stored", async () => {
    const { client } = await setup();
    const { chat } = await chatWithReply(client);
    const [pending] = await client.chats.pendingTitles({ team: "WT" });
    await client.chats.setTitle(chat.id, { title: "Logs", model: "m", requestedAt: pending!.requestedAt });
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([]);
    await client.chats.refreshTitle(chat.id);
    const [again] = await client.chats.pendingTitles({ team: "WT" });
    await client.chats.setTitle(chat.id, { title: "Logs again", model: "m", requestedAt: again!.requestedAt });
    expect(await client.chats.pendingTitles({ team: "WT" })).toEqual([]);
  });
});

describe("the chats topic", () => {
  it("changes on a refresh and on a stored title, so the lists load again", async () => {
    const { changes, client } = await setup();
    const { chat } = await chatWithReply(client);
    const topics = new Set<string>();
    changes.subscribe({ change: (topic) => topics.add(topic), ready: () => {}, end: () => {} });
    await client.chats.setTitle(chat.id, { title: "Logs", model: "m", requestedAt: null });
    await vi.waitFor(() => expect(topics).toContain("chats"));
    topics.clear();
    await client.chats.refreshTitle(chat.id);
    await vi.waitFor(() => expect(topics).toContain("chats"));
  });
});
